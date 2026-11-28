// packs/cycles.ts — the cycle pack (#663 part 2): transclusion cycles and
// redirect cycles over the vault's link graph.
//
// The rule: a transclusion cycle and a redirect cycle are both banned. Both are
// machine loops with no reader value: a note that embeds itself, through any
// number of other embeds, can never be rendered, and a redirect that leads back
// to where it started never arrives. A SEMANTIC cycle (two notes that link to
// each other with plain `[[links]]`) is fine and often correct, and is never a
// finding here: only `![[embeds]]` and redirects make edges.
//
// TRANSCLUSIONS. An embed `![[Target]]`, `![[Target#Heading]]` or
// `![[Target#^block]]` (also `![[#Heading]]` inside the same note) shows the
// target, or one section or block of it. So a node of the graph is a note, a
// heading section of a note, or a block of a note; an embed at line L of note
// N makes an edge from EVERY node of N that contains line L (the whole note,
// each heading section around L, the block at L) to the node it embeds. A
// cycle is then exactly a loop Obsidian could not finish rendering: A embeds a
// section of B that embeds A, but A embedding a section of B whose OTHER
// section embeds A is no loop, and is not reported. Only Markdown targets make
// edges (an image or a PDF embed is not a note). Embeds inside code (fenced,
// also in a callout, or inline) and inside comments (`%% %%`, `<!-- -->`) are
// not embeds. A link resolves the way Obsidian picks a note (see makeResolver);
// a target that resolves to no note makes no edge: dangling links are another
// check's subject.
//
// REDIRECTS. A redirect is a note that sends its reader to another note. How a
// vault marks one is the vault's own convention, so it is configuration, empty
// by default (no redirect half runs until one is declared):
//   - `redirectKeys`: frontmatter keys whose value links to the target
//     (`redirect-to: "[[Target]]"`);
//   - `redirectTypes`: `type` values that make a note a redirect stub, whose
//     target is the first wikilink in its body;
//   - `redirectPatterns`: regular expressions run over each body line; the
//     first capture group is the target link's inner text (for example a
//     "Superseded by [[…]]" callout line).
// A note's first match, in that order, is its one redirect edge. A redirect
// to a heading of another note is a redirect to that note.
//
// KEYS. One finding per group of nodes that loop together (a strongly
// connected component: every node in it reaches every other), never per member
// and never per elementary loop, keyed on the group as a set: `target` is its
// smallest member (by code point), `kind` all its members, sorted, joined by
// " -> ". So the key does not depend on traversal order, and a group found again
// on the next run carries. A note that joins a group (a new loop through one of
// its members) changes the group, so the old key clears and the larger group is
// NEW: the loop it reports really did grow.

import { findBlock, findHeadingSection, outlineNote, type NoteOutline } from "@vault-mcp/core";
import { makeFinding, type Finding, type FindingMeta } from "../finding.js";
import type { RulePack, SourceFile, VaultSnapshot } from "../rule-pack.js";
import { requireSources } from "../rule-pack.js";
import { hasDotOrTrashSegment } from "./legacy-scope.js";

export const CYCLES_PACK_ID = "link_cycles";

/** The finding contract of the two checks (#663). */
export const CYCLES_META = {
  transclusion_cycle: { basis: "No note embeds itself, directly or through other embeds.", class: "reference", severity: "error" },
  redirect_cycle: { basis: "A chain of redirects ends at a note that is not a redirect back into the chain.", class: "reference", severity: "error" },
} as const satisfies Record<string, FindingMeta>;

/** How the vault marks a redirect. Every list empty: no redirect is recognised, and the redirect half does not run. */
export interface RedirectRules {
  keys: string[];
  types: string[];
  patterns: string[];
}

export const NO_REDIRECTS: RedirectRules = Object.freeze({ keys: [], types: [], patterns: [] }) as RedirectRules;

// ── note resolution ────────────────────────────────────────────────────────────

/** The part of a path after its last `/`. */
function base(p: string): string {
  const i = p.lastIndexOf("/");
  return i < 0 ? p : p.slice(i + 1);
}

function dir(p: string): string {
  const i = p.lastIndexOf("/");
  return i < 0 ? "" : p.slice(0, i);
}

/**
 * Resolve a link's note part the way Obsidian picks a note, case-insensitive:
 *   1. an exact vault path (with or without `.md`);
 *   2. else every note whose path ends with the link (a bare name is a path ending too);
 *      of those, the one in the linking note's own folder, else the one whose path
 *      is the shortest string, else the first by path. Obsidian's own order for a
 *      name several notes share is not checked here; when it breaks a tie
 *      differently, a cycle can be reported on the other copy.
 * A link starting `./` or `../` is joined to the linking note's folder first.
 * Undefined when no note matches. Only `.md` paths are notes, and paths under a
 * dot folder are not in the vault Obsidian shows, so they never win a link.
 */
export function makeResolver(paths: string[]): (link: string, from?: string) => string | undefined {
  const notes = paths.filter((p) => p.toLowerCase().endsWith(".md") && !p.split("/").some((seg) => seg.startsWith(".")));
  const byPath = new Map<string, string>();
  const byBase = new Map<string, string[]>();
  for (const p of notes) {
    const lp = p.toLowerCase();
    if (!byPath.has(lp)) byPath.set(lp, p);
    const b = base(lp);
    const list = byBase.get(b);
    if (list) list.push(p);
    else byBase.set(b, [p]);
  }
  return (link: string, from?: string) => {
    let t = link.trim();
    if (t === "") return undefined;
    if (t.startsWith("/")) t = t.slice(1);
    else if ((t.startsWith("./") || t.startsWith("../")) && from !== undefined) {
      // A relative link (Obsidian's "relative path" link format) is joined to the linking note's folder.
      const parts = dir(from) === "" ? [] : dir(from).split("/");
      for (const seg of t.split("/")) {
        if (seg === "." || seg === "") continue;
        if (seg === "..") {
          if (parts.length === 0) return undefined;
          parts.pop();
        } else parts.push(seg);
      }
      t = parts.join("/");
      // A relative link is a path, nothing else: it resolves exactly or not at all.
      return byPath.get((t.toLowerCase().endsWith(".md") ? t : `${t}.md`).toLowerCase());
    }
    const want = (t.toLowerCase().endsWith(".md") ? t : `${t}.md`).toLowerCase();
    const exact = byPath.get(want);
    if (exact) return exact;
    const cands = (byBase.get(base(want)) ?? []).filter((p) => {
      const lp = p.toLowerCase();
      return lp === want || lp.endsWith(`/${want}`);
    });
    if (cands.length === 0) return undefined;
    if (cands.length === 1) return cands[0];
    if (from !== undefined) {
      const here = cands.filter((p) => dir(p) === dir(from));
      if (here.length === 1) return here[0];
    }
    return [...cands].sort((x, y) => x.length - y.length || (x < y ? -1 : x > y ? 1 : 0))[0];
  };
}

// ── body scanning ──────────────────────────────────────────────────────────────
//
// Block structure comes from core's `outlineNote`, the one parser the patch
// tools use (#593): it hides the front matter, code fences (also inside a
// callout, quote or list item, closed with their container), `$$` math, `%%`
// comment blocks and HTML blocks, finds headings with their true text, and
// finds `^id` blocks as Obsidian reads them. On the lines it leaves visible,
// this pack blanks what is still not rendered as text inline: code spans of
// any number of backticks, and `%% … %%` and `<!-- … -->` opened in the
// middle of a line, carried to their close but never past the paragraph's end
// (see blankInline). Blanking keeps every column.

interface BodyLine {
  /** The line as written. */
  text: string;
  /** The line with code and comments blanked out, for link scanning; "" on a hidden line. */
  scan: string;
}

interface Scanned {
  lines: BodyLine[];
  outline: NoteOutline;
  length: number;
}

type OpenComment = "%%" | "-->" | null;

/**
 * Blank a visible line's inline code spans and inline comments. A comment
 * opened in the middle of a line and not closed on it is carried to the next
 * line, but only within its paragraph: the carry ends at a blank line (the
 * caller resets it), so a comment that never closes hides at most one
 * paragraph. Returns the scan line and the comment still open at its end.
 */
function blankInline(line: string, carried: OpenComment): [string, OpenComment] {
  // Most lines hold nothing to blank: no walk, no copy.
  if (carried === null && !line.includes("`") && !line.includes("%%") && !line.includes("<!--")) return [line, null];
  const blank = (x: string) => " ".repeat(x.length);
  let out = "";
  let i = 0;
  let open: OpenComment = carried;
  while (i < line.length) {
    if (open !== null) {
      const close = line.indexOf(open, i);
      if (close < 0) return [out + blank(line.slice(i)), open];
      out += blank(line.slice(i, close + open.length));
      i = close + open.length;
      open = null;
      continue;
    }
    if (line[i] === "`") {
      let n = 0;
      while (line[i + n] === "`") n++;
      const close = line.indexOf("`".repeat(n), i + n);
      if (close >= 0) {
        out += blank(line.slice(i, close + n));
        i = close + n;
      } else {
        out += line.slice(i, i + n);
        i += n;
      }
      continue;
    }
    if (line.startsWith("%%", i)) {
      open = "%%";
      out += "  ";
      i += 2;
      continue;
    }
    if (line.startsWith("<!--", i)) {
      open = "-->";
      out += "    ";
      i += 4;
      continue;
    }
    out += line[i];
    i++;
  }
  return [out, open];
}

function scanNote(text: string): Scanned {
  const norm = text.replace(/\r\n?/g, "\n");
  const outline = outlineNote(norm, { frontmatter: true });
  let open: OpenComment = null;
  const lines: BodyLine[] = outline.lines.map((line, i) => {
    // A `%%` comment block that closes on this line: the line is marked hidden, but Obsidian reads what
    // follows the close as a new block, so that part is scanned.
    const closeAt = outline.commentClose[i];
    if (outline.hidden[i] && closeAt < 0) {
      open = null;
      return { text: line, scan: "" };
    }
    if (line.trim() === "") {
      open = null;
      return { text: line, scan: "" };
    }
    const from = closeAt >= 0 ? closeAt : 0;
    const [rest, still] = blankInline(line.slice(from), open);
    open = still;
    return { text: line, scan: " ".repeat(from) + rest };
  });
  return { lines, outline, length: norm.length };
}

/**
 * Normalise a heading for matching. Obsidian matches a heading link without
 * regard to case or runs of spaces, and a link cannot hold the characters it
 * drops when it writes a heading link (`#`, `|`, `^`, `:`, `%`, `[`, `]`), so
 * those are dropped on both sides.
 */
function headingKey(t: string): string {
  return t.replace(/[#|^:%[\]]/g, " ").replace(/\s+/g, " ").trim().toLowerCase();
}

/** The lines [start, end] (inclusive) of the heading section a link names, and its heading's true text. */
function headingRange(note: Scanned, wanted: string): { text: string; range: [number, number] } | undefined {
  const want = headingKey(wanted);
  const h = note.outline.headings.find((x) => headingKey(x.heading) === want);
  if (!h) return undefined;
  const sec = findHeadingSection(note.outline, note.length, h.heading);
  if (!sec) return undefined;
  return { text: h.heading, range: [h.line, sec.endLine - 1] };
}

/** A line's indent after its blockquote and callout markers, tabs as four spaces. */
function innerIndent(line: string): number {
  const rest = line.replace(/^(\s*>)+\s?/, "");
  return rest.match(/^[ \t]*/)![0].replace(/\t/g, "    ").length;
}

/** A list item's marker line, also inside a callout or quote. */
const LIST_MARKER = /^(\s*>)*\s*(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/;

/**
 * The lines [start, end] (inclusive) of the block `^id` names, or undefined
 * when the note has no such block. Ids compare lowercased, as Obsidian keys
 * its block cache.
 *   - An id on a list item's line names that item with its nested children
 *     (lines indented deeper, past blank lines in a loose list, also inside a
 *     callout), as Obsidian shows it. Siblings are not part of it.
 *   - Otherwise the block is core's `findBlock` result, under the rule of core's
 *     `resolveBlock`: the id must end its block (or stand alone after it), since
 *     Obsidian takes an id in the middle of a paragraph as no block at all.
 */
function blockRange(note: Scanned, id: string): [number, number] | undefined {
  const want = id.toLowerCase();
  const b = findBlock(note.outline, (x) => x.toLowerCase() === want);
  if (!b) return undefined;
  const lines = note.outline.lines;
  if (!b.standalone && LIST_MARKER.test(lines[b.anchorLine])) {
    const ind = innerIndent(lines[b.anchorLine]);
    let end = b.anchorLine;
    for (let j = b.anchorLine + 1; j < lines.length; j++) {
      if (note.outline.headingLine[j]) break;
      if (lines[j].replace(/^(\s*>)+\s?/, "").trim() === "") continue;
      if (innerIndent(lines[j]) <= ind) break;
      end = j;
    }
    return [b.anchorLine, end];
  }
  if (!(b.standalone || b.anchorLine === b.endLine - 1)) return undefined;
  return [b.startLine, b.endLine - 1];
}

interface Embed {
  line: number;
  /** The note part of the link (empty for a same-note embed). */
  note: string;
  /** "" (whole note), "#Heading" or "^block". */
  anchor: string;
}

const EMBED = /!\[\[([^\]]+?)\]\]/g;

function embeds(lines: BodyLine[]): Embed[] {
  const out: Embed[] = [];
  lines.forEach((l, i) => {
    for (const m of l.scan.matchAll(EMBED)) {
      // The match is found on the scan line (so an embed in code is skipped), and read from the line as
      // written at the same columns, so a heading anchor keeps its inline code.
      const written = l.text.slice(m.index! + 3, m.index! + m[0].length - 2);
      // `\|` is the alias bar inside a table cell.
      const inner = written.replace(/\\\|/g, "|").split("|")[0];
      const hash = inner.indexOf("#");
      const note = hash < 0 ? inner : inner.slice(0, hash);
      let frag = hash < 0 ? "" : inner.slice(hash + 1);
      let anchor = "";
      if (frag.startsWith("^")) anchor = frag;
      else if (frag !== "") {
        // `#A#B` is a heading path; the section shown is the last heading named.
        const parts = frag.split("#").filter((p) => p.trim() !== "");
        frag = parts.length ? parts[parts.length - 1] : "";
        anchor = frag === "" ? "" : `#${frag}`;
      }
      // `![[ ]]` (or `![[#]]`) names nothing: it is no embed, not a whole-note embed of the note it sits in.
      if (note.trim() === "" && anchor === "") continue;
      out.push({ line: i, note: note.trim(), anchor });
    }
  });
  return out;
}

// ── the graph ──────────────────────────────────────────────────────────────────

/** A node's label: the note path, plus `#Heading` or `#^block` for a section or a block. */
function label(path: string, anchor: string): string {
  return anchor === "" ? path : anchor.startsWith("^") ? `${path}#${anchor}` : `${path}${anchor}`;
}

/** Strongly connected components with a cycle in them (Tarjan, iterative): every component of two or more nodes, and every node with an edge to itself. */
export function cyclicComponents(edges: Map<string, Set<string>>): string[][] {
  const nodes = new Set<string>(edges.keys());
  for (const ts of edges.values()) for (const t of ts) nodes.add(t);
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const out: string[][] = [];
  let next = 0;
  for (const root of [...nodes].sort()) {
    if (index.has(root)) continue;
    const work: { v: string; it: Iterator<string> }[] = [];
    const open = (v: string) => {
      index.set(v, next);
      low.set(v, next);
      next++;
      stack.push(v);
      onStack.add(v);
      work.push({ v, it: [...(edges.get(v) ?? [])].sort()[Symbol.iterator]() });
    };
    open(root);
    while (work.length) {
      const top = work[work.length - 1];
      const step = top.it.next();
      if (!step.done) {
        const w = step.value;
        if (!index.has(w)) open(w);
        else if (onStack.has(w)) low.set(top.v, Math.min(low.get(top.v)!, index.get(w)!));
        continue;
      }
      work.pop();
      if (work.length) {
        const parent = work[work.length - 1].v;
        low.set(parent, Math.min(low.get(parent)!, low.get(top.v)!));
      }
      if (low.get(top.v) === index.get(top.v)) {
        const comp: string[] = [];
        let w: string;
        do {
          w = stack.pop()!;
          onStack.delete(w);
          comp.push(w);
        } while (w !== top.v);
        if (comp.length > 1 || edges.get(top.v)?.has(top.v)) out.push(comp.sort());
      }
    }
  }
  return out;
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** The transclusion graph: an edge from every node containing an embed to the node it shows. */
export function transclusionEdges(
  sources: SourceFile[],
  resolve: (link: string, from?: string) => string | undefined,
  cache?: Map<string, Scanned>,
): Map<string, Set<string>> {
  const info = new Map<string, Scanned>();
  const raw: { from: string; embed: Embed }[] = [];
  for (const s of sources) {
    const note = cache?.get(s.path) ?? scanNote(s.text);
    info.set(s.path, note);
    for (const e of embeds(note.lines)) raw.push({ from: s.path, embed: e });
  }
  // Pass 1: the nodes that are embedded (every target), resolved to a note and, where named, a section or block that exists.
  type Target = { path: string; anchor: string; range: [number, number] };
  const resolved: { from: string; line: number; to: Target }[] = [];
  const targetsByNote = new Map<string, Target[]>();
  for (const { from, embed } of raw) {
    const path = embed.note === "" ? from : resolve(embed.note, from);
    if (path === undefined) continue;
    const note = info.get(path);
    if (!note) continue; // a Markdown path outside the scanned sources: no body to follow
    let anchor = "";
    let range: [number, number] = [0, note.lines.length - 1];
    if (embed.anchor.startsWith("^")) {
      const r = blockRange(note, embed.anchor.slice(1));
      if (!r) continue;
      anchor = embed.anchor;
      range = r;
    } else if (embed.anchor.startsWith("#")) {
      const h = headingRange(note, embed.anchor.slice(1));
      if (!h) continue;
      anchor = `#${h.text}`;
      range = h.range;
    }
    const to: Target = { path, anchor, range };
    resolved.push({ from, line: embed.line, to });
    const list = targetsByNote.get(path) ?? [];
    if (!list.some((t) => t.anchor === anchor)) list.push(to);
    targetsByNote.set(path, list);
  }
  // Pass 2: each embed at line L of note N runs from every node of N that contains L.
  const edges = new Map<string, Set<string>>();
  const add = (a: string, b: string) => {
    const set = edges.get(a) ?? new Set<string>();
    set.add(b);
    edges.set(a, set);
  };
  for (const { from, line, to } of resolved) {
    const toLabel = label(to.path, to.anchor);
    add(label(from, ""), toLabel);
    for (const t of targetsByNote.get(from) ?? []) {
      if (t.anchor !== "" && line >= t.range[0] && line <= t.range[1]) add(label(from, t.anchor), toLabel);
    }
  }
  // A whole note contains all its sections, but there is no edge from a section to its whole note.
  return edges;
}

/** The redirect graph: at most one edge per note, from the first rule that matches. */
export function redirectEdges(
  sources: SourceFile[],
  notes: VaultSnapshot["notes"],
  rules: RedirectRules,
  resolve: (link: string, from?: string) => string | undefined,
  cache?: Map<string, Scanned>,
): Map<string, Set<string>> {
  const edges = new Map<string, Set<string>>();
  if (rules.keys.length === 0 && rules.types.length === 0 && rules.patterns.length === 0) return edges;
  const fm = new Map(notes.map((n) => [n.path, (n.frontmatter ?? null) as Record<string, unknown> | null]));
  const patterns = rules.patterns.map((p) => new RegExp(p));
  const linkInner = (v: unknown): string | undefined => {
    const s = Array.isArray(v) ? v[0] : v;
    if (typeof s !== "string") return undefined;
    const m = s.match(/\[\[([^\]]+?)\]\]/);
    const inner = m ? m[1] : s;
    return inner.replace(/\\\|/g, "|").split("|")[0].split("#")[0].trim() || undefined;
  };
  for (const s of sources) {
    const front = fm.get(s.path) ?? null;
    // Scanned only when a body rule needs it.
    let scanned: BodyLine[] | undefined;
    const lines = (): BodyLine[] => (scanned ??= (cache?.get(s.path) ?? scanNote(s.text)).lines);
    let link: string | undefined;
    for (const k of rules.keys) {
      if (front && k in front) link = linkInner(front[k]);
      if (link) break;
    }
    if (!link && front && rules.types.length) {
      const types = Array.isArray(front.type) ? front.type : [front.type];
      if (types.some((t) => typeof t === "string" && rules.types.includes(t.trim()))) {
        for (const l of lines()) {
          const m = l.scan.match(/(?<!!)\[\[([^\]]+?)\]\]/);
          if (m) {
            link = linkInner(`[[${m[1]}]]`);
            break;
          }
        }
      }
    }
    if (!link && patterns.length) {
      outer: for (const l of lines()) {
        for (const re of patterns) {
          const m = l.scan.match(re);
          if (m && m[1]) {
            link = linkInner(m[1].includes("[[") ? m[1] : `[[${m[1]}]]`);
            if (link) break outer;
          }
        }
      }
    }
    if (!link) continue;
    const to = resolve(link, s.path);
    if (to === undefined) continue;
    edges.set(s.path, new Set([to]));
  }
  return edges;
}

/** Check that each pattern compiles and has a capture group; a bad pattern is refused, never skipped. */
export function redirectPatternErrors(patterns: string[]): string[] {
  const errs: string[] = [];
  for (const p of patterns) {
    try {
      new RegExp(p);
      // Compiled, so `p|` compiles too; matching it on "" counts the pattern's groups.
      const n = new RegExp(`${p}|`).exec("")!.length - 1;
      if (n < 1) errs.push(`redirect pattern ${JSON.stringify(p)} has no capture group for the target`);
    } catch (e) {
      errs.push(`redirect pattern ${JSON.stringify(p)} is not a valid regular expression: ${(e as Error).message}`);
    }
  }
  return errs;
}

export function cyclesPack(rules: RedirectRules = NO_REDIRECTS): RulePack {
  return {
    id: CYCLES_PACK_ID,
    run(snapshot: VaultSnapshot): Finding[] {
      const bad = redirectPatternErrors(rules.patterns);
      if (bad.length) throw new Error(bad.join("; "));
      const sources = requireSources(snapshot, CYCLES_PACK_ID).filter((s) => !hasDotOrTrashSegment(s.path));
      const resolve = makeResolver(snapshot.paths);
      // Each body is split and scanned once, for both graphs.
      const cache = new Map(sources.map((src) => [src.path, scanNote(src.text)] as const));
      const out: Finding[] = [];
      const emit = (check: keyof typeof CYCLES_META, comp: string[], what: string) => {
        const members = [...comp].sort(cmp);
        out.push(
          makeFinding(
            {
              script: CYCLES_PACK_ID,
              check,
              target: members[0],
              kind: members.join(" -> "),
              detail: `${what} cycle of ${members.length} ${members.length === 1 ? "node (it reaches itself)" : "nodes"}: ${members.join(", ")}`,
            },
            CYCLES_META[check],
          ),
        );
      };
      for (const comp of cyclicComponents(transclusionEdges(sources, resolve, cache))) emit("transclusion_cycle", comp, "transclusion");
      for (const comp of cyclicComponents(redirectEdges(sources, snapshot.notes, rules, resolve, cache))) emit("redirect_cycle", comp, "redirect");
      return out;
    },
  };
}
