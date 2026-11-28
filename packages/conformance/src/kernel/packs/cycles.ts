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

import { stripLeadingFrontmatter } from "@vault-mcp/core";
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
 *      of those, the one in the linking note's own folder, else the one with the
 *      shortest path, else the first by path. This is Obsidian's order as observed
 *      (same folder first, then nearest the root); when Obsidian would break a
 *      remaining tie differently, a cycle can be reported on the other copy.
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
    byBase.set(b, [...(byBase.get(b) ?? []), p]);
  }
  return (link: string, from?: string) => {
    let t = link.trim();
    if (t === "") return undefined;
    if (t.startsWith("/")) t = t.slice(1);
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

interface BodyLine {
  /** The line as written. */
  text: string;
  /** The line with code and comments blanked out, for link scanning. */
  scan: string;
}

/** A line's blockquote and callout markers (`> `, `>> `), which a fence inside a callout sits behind. */
function quotePrefix(line: string): string {
  const m = line.match(/^(\s*>)+\s?/);
  return m ? m[0] : "";
}

/**
 * The body's lines (frontmatter removed), each with what is not rendered as text
 * blanked: fenced code (also inside a callout or quote), inline code spans of any
 * number of backticks, Obsidian comments (`%% … %%`) and HTML comments
 * (`<!-- … -->`), each on one line or across lines. An embed in any of them is
 * not an embed. Blanking keeps every column, so line numbers stay true.
 */
function bodyLines(text: string): BodyLine[] {
  const body = stripLeadingFrontmatter(text).replace(/\r\n?/g, "\n");
  const out: BodyLine[] = [];
  let fence: string | null = null;
  let comment: "%%" | "-->" | null = null;
  const blank = (s: string) => " ".repeat(s.length);
  for (const line of body.split("\n")) {
    const q = quotePrefix(line);
    const rest = line.slice(q.length);
    const m = rest.match(/^\s*(`{3,}|~{3,})/);
    if (fence !== null) {
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length) fence = null;
      out.push({ text: line, scan: "" });
      continue;
    }
    if (comment === null && m) {
      fence = m[1];
      out.push({ text: line, scan: "" });
      continue;
    }
    // Walk the line once, blanking code spans and comments, and carrying an open comment to the next line.
    let scan = "";
    let i = 0;
    while (i < line.length) {
      if (comment !== null) {
        const end = line.indexOf(comment, i);
        if (end < 0) {
          scan += blank(line.slice(i));
          i = line.length;
          break;
        }
        scan += blank(line.slice(i, end + comment.length));
        i = end + comment.length;
        comment = null;
        continue;
      }
      if (line.startsWith("%%", i)) {
        comment = "%%";
        scan += "  ";
        i += 2;
        continue;
      }
      if (line.startsWith("<!--", i)) {
        comment = "-->";
        scan += "    ";
        i += 4;
        continue;
      }
      if (line[i] === "`") {
        let n = 0;
        while (line[i + n] === "`") n++;
        const ticks = "`".repeat(n);
        const close = line.indexOf(ticks, i + n);
        if (close >= 0) {
          scan += blank(line.slice(i, close + n));
          i = close + n;
          continue;
        }
        scan += line.slice(i, i + n);
        i += n;
        continue;
      }
      scan += line[i];
      i++;
    }
    out.push({ text: line, scan });
  }
  return out;
}

interface Heading {
  level: number;
  text: string;
  /** First line of the section (the heading line itself). */
  start: number;
  /** Last line of the section, inclusive. */
  end: number;
}

function headings(lines: BodyLine[]): Heading[] {
  const hs: Heading[] = [];
  lines.forEach((l, i) => {
    const m = l.scan.match(/^(#{1,6})[ \t]+(.+?)[ \t]*#*[ \t]*$/);
    if (m) hs.push({ level: m[1].length, text: m[2].trim(), start: i, end: lines.length - 1 });
  });
  for (let i = 0; i < hs.length; i++) {
    for (let j = i + 1; j < hs.length; j++) {
      if (hs[j].level <= hs[i].level) {
        hs[i].end = hs[j].start - 1;
        break;
      }
    }
  }
  return hs;
}

function indentOf(s: string): number {
  return s.match(/^[ \t]*/)![0].replace(/\t/g, "    ").length;
}

/**
 * The lines of the block that `^id` names:
 *   - on a list item, the item and its nested children (lines indented deeper, to the next line that is not);
 *   - on a line holding only `^id`, the block just above it (a table, a quote or callout, a paragraph), past one blank line;
 *   - else the paragraph the id ends.
 */
function blockRange(lines: BodyLine[], id: string): [number, number] | undefined {
  const re = new RegExp(`(^|\\s)\\^${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`);
  const at = lines.findIndex((l) => re.test(l.scan));
  if (at < 0) return undefined;
  const stop = (i: number) => lines[i].scan.trim() === "" || /^#{1,6}\s/.test(lines[i].scan);
  if (lines[at].scan.trim() === `^${id}`) {
    let e = at - 1;
    if (e >= 0 && lines[e].scan.trim() === "") e--;
    if (e < 0 || stop(e)) return [at, at];
    let s = e;
    while (s > 0 && !stop(s - 1)) s--;
    return [s, at];
  }
  const body = lines[at].scan.replace(/^(\s*>)+\s?/, "");
  if (/^\s*([-*+]|\d+[.)])\s/.test(body)) {
    const ind = indentOf(lines[at].scan);
    let e = at;
    while (e + 1 < lines.length && lines[e + 1].scan.trim() !== "" && indentOf(lines[e + 1].scan) > ind) e++;
    return [at, e];
  }
  let s = at;
  while (s > 0 && !stop(s - 1)) s--;
  return [s, at];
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
      // `\|` is the alias bar inside a table cell.
      const inner = m[1].replace(/\\\|/g, "|").split("|")[0];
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

interface NoteInfo {
  lines: BodyLine[];
  heads: Heading[];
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
export function transclusionEdges(sources: SourceFile[], resolve: (link: string, from?: string) => string | undefined, cache?: Map<string, BodyLine[]>): Map<string, Set<string>> {
  const info = new Map<string, NoteInfo>();
  const raw: { from: string; embed: Embed }[] = [];
  for (const s of sources) {
    const lines = cache?.get(s.path) ?? bodyLines(s.text);
    info.set(s.path, { lines, heads: headings(lines) });
    for (const e of embeds(lines)) raw.push({ from: s.path, embed: e });
  }
  // Pass 1: the nodes that are embedded (every target), resolved to a note and, where named, a section or block that exists.
  type Target = { path: string; anchor: string; range: [number, number] };
  const resolved: { from: string; line: number; to: Target }[] = [];
  const targetsByNote = new Map<string, Target[]>();
  for (const { from, embed } of raw) {
    const path = embed.note === "" ? from : resolve(embed.note, from);
    if (path === undefined) continue;
    const ni = info.get(path);
    if (!ni) continue; // a Markdown path outside the scanned sources: no body to follow
    let anchor = "";
    let range: [number, number] = [0, ni.lines.length - 1];
    if (embed.anchor.startsWith("^")) {
      const r = blockRange(ni.lines, embed.anchor.slice(1));
      if (!r) continue;
      anchor = embed.anchor;
      range = r;
    } else if (embed.anchor.startsWith("#")) {
      const want = headingKey(embed.anchor.slice(1));
      const h = ni.heads.find((x) => headingKey(x.text) === want);
      if (!h) continue;
      anchor = `#${h.text}`;
      range = [h.start, h.end];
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
  // A whole note contains all its sections, so showing a section of a note shows nothing the whole note does not,
  // but the reverse is not true: there is no edge from a section to its whole note.
  return edges;
}

/** The redirect graph: at most one edge per note, from the first rule that matches. */
export function redirectEdges(
  sources: SourceFile[],
  notes: VaultSnapshot["notes"],
  rules: RedirectRules,
  resolve: (link: string, from?: string) => string | undefined,
  cache?: Map<string, BodyLine[]>,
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
    return inner.split("|")[0].split("#")[0].trim() || undefined;
  };
  for (const s of sources) {
    const front = fm.get(s.path) ?? null;
    const lines = cache?.get(s.path) ?? bodyLines(s.text);
    let link: string | undefined;
    for (const k of rules.keys) {
      if (front && k in front) link = linkInner(front[k]);
      if (link) break;
    }
    if (!link && front && rules.types.length) {
      const types = Array.isArray(front.type) ? front.type : [front.type];
      if (types.some((t) => typeof t === "string" && rules.types.includes(t.trim()))) {
        for (const l of lines) {
          const m = l.scan.match(/(?<!!)\[\[([^\]]+?)\]\]/);
          if (m) {
            link = linkInner(`[[${m[1]}]]`);
            break;
          }
        }
      }
    }
    if (!link && patterns.length) {
      outer: for (const l of lines) {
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
      const cache = new Map(sources.map((src) => [src.path, bodyLines(src.text)] as const));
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
