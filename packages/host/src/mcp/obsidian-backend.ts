/**
 * ObsidianBackend — implements VaultBackend using Obsidian's live app.* APIs.
 *
 * Each of the 17 fs-expressible methods calls the same Obsidian API that the
 * previous inline tool handlers called. Behavior is unchanged; this is a
 * pure structural move so the shared registerFsTools registrar can drive them.
 *
 * ── The read boundary (slice 3.0) ────────────────────────────────────────────
 *
 * Half of these methods ENUMERATE the vault instead of being told a path:
 * `searchNotes` reads every markdown file, `listNotes` with no subdir lists them
 * all, `findByTag` / `searchByFrontmatter` sweep the metadata cache. The guard
 * checks the paths an operation NAMES IN ITS ARGUMENTS (guard.ts), so it never
 * saw any of them — a session allowlisted to `Projects` could call
 * `obsidian_search_notes` and read a secret straight out of a note it was
 * sandboxed away from. The allowlist was a write boundary and only half a read
 * boundary.
 *
 * So the backend bounds its own iteration, the same way `obsidian_repoint_link`
 * bounds its scan: `visible` is the injected filter (wired to `visiblePaths` in
 * server.ts) and it is applied BEFORE anything is read — a hidden note is never
 * opened, not merely omitted from the answer afterwards. Methods that RESOLVE a
 * path rather than discover one (`resolve`, `getOutlinks`) fail closed to
 * "unresolved" instead of naming where they landed, and `getBacklinks` filters
 * the linkers it reports: a note you can read must not name the notes you can't.
 *
 * `visible` defaults to identity, and `visiblePaths` returns the caller's own
 * array when no allowlist is configured — see `allowed()` below, which turns
 * that identity into "don't filter at all", so an unsandboxed session's reads
 * are unchanged down to the object.
 */

import { assertCreateName, assertMoveName } from "./name-checks.js";
import { moveWithLinks, type LinkCheck } from "./move-with-links.js";
import { recordTest, type RecordRules } from "./records.js";
import { indexedLinkers, linkIndexReady, LinkIndexLoadingError } from "./link-index.js";
import { TFile, TFolder, getAllTags, parseYaml, type App } from "obsidian";
import {
  CHARACTER_LIMIT,
  assertNotTruncatedRead,
  assertPatchRangeRead,
  truncateForRead,
  acceptTransitionNeedsBefore,
  deriveJdIdFromPath,
  type FsJdModel,
  parseGuardFrontmatter,
  unverifiableProtectedPropertyIn, unverifiableBeforeReason,
  assertFilePath,
  assertMovePair,
  isBinaryAttachmentPath,
  looksBinary,
  validateFileContent,
  applyFileEdit,
  planReplaceText,
} from "@vault-mcp/core";
import { sectionIn, assertNotH1Replace, lineEndingOf, frontmatterOf } from "@vault-mcp/core";
import { noteStructure, writeIfUnchanged, type MetadataSource, type WriteTarget } from "./note-structure.js";
import { AcceptForbiddenError, acceptTransitionReason } from "./write-notes-compose.js";
import type {
  VaultBackend,
  NoteRef,
  SearchHit,
  SearchMode,
  ResolveResult,
  OutlinkEntry,
  FrontmatterSearchResult,
  FrontmatterEditValue,
  ManageFrontmatterResult,
  PatchAnchor,
  PatchOp,
  FileBackend,
  FileEdit,
  FileEditResult,
  TextReplaceBackend,
  ReplaceTextResult,
} from "@vault-mcp/core";

/** Every markdown path under `folder`, so the count can be filtered before it is reported. */
function markdownPathsRecursive(folder: TFolder, out: string[] = []): string[] {
  for (const child of folder.children) {
    if (child instanceof TFolder) markdownPathsRecursive(child, out);
    else if (child instanceof TFile && child.extension === "md") out.push(child.path);
  }
  return out;
}

/**
 * The subset of `paths` a session may be told about. Injected rather than
 * imported so this class stays testable against a plain function, and so the
 * ONE rule lives in guard.ts. Identity by default (no allowlist ⇒ no boundary).
 */
export type VisibleFilter = (paths: string[]) => string[];

async function ensureParentFolders(app: App, filePath: string): Promise<void> {
  const parts = filePath.split("/");
  parts.pop();
  let cur = "";
  for (const part of parts) {
    cur = cur ? `${cur}/${part}` : part;
    if (!app.vault.getAbstractFileByPath(cur)) {
      try { await app.vault.createFolder(cur); } catch { /* exists / race */ }
    }
  }
}

// ── ObsidianBackend ───────────────────────────────────────────────────────────

export class ObsidianBackend implements VaultBackend, FileBackend, TextReplaceBackend {
  constructor(
    private readonly app: App,
    private readonly visible: VisibleFilter = (paths) => paths,
    /**
     * Fired after a successful writeNote with the exact base and proposed
     * bytes (WP6b: proposal production). Observability only — a throw here
     * is logged and never fails the write, the same rule capture follows.
     */
    private readonly onWriteNote?: (facts: { path: string; baseBytes: Uint8Array | null; proposedBytes: Uint8Array; created: boolean }) => void,
    /** The operator's record identification (#397), for moveNote's record test (records.ts). Absent ⇒ the default `record: true`. */
    private readonly recordIdentification?: () => RecordRules,
    /**
     * The JD model `matched_by: "jd-id"` is judged by: built from the host's
     * own `schemes` (`jdModelFromSchemes`), read per call. Absent ⇒ none, so
     * no ref is reported as matched by a JD id. Never the file-system server's
     * VAULT_MCP_SCHEMES: that variable is not this plugin's setting.
     */
    private readonly jdModel: () => FsJdModel | null = () => null,
  ) {}

  /**
   * A membership test for `paths`, or `null` when nothing is being filtered.
   *
   * `visiblePaths` hands back the CALLER'S OWN ARRAY when no allowlist is
   * configured (guard.ts documents that identity), so a `null` here means "no
   * boundary is active" and every loop below skips the check entirely. That is
   * what keeps an unsandboxed vault-wide search exactly as cheap as it was.
   */
  private allowed(paths: string[]): Set<string> | null {
    const vis = this.visible(paths);
    return vis === paths ? null : new Set(vis);
  }

  /** One path's visibility, for the answers that name a single note. */
  private isVisible(path: string): boolean {
    return this.visible([path]).length === 1;
  }

  // ── accept-forbidden guard (the "accept verb is in no API" scar) ─────────────
  //
  // Enforced HERE, at the shared write primitive every fs-expressible write tool
  // (write_note / append / manage_frontmatter / patch / move) routes through —
  // and which obsidian_write_notes' per-item guarded dispatch also reaches via
  // writeNote — so the invariant holds on EVERY write surface, not just the one
  // it originally shipped on. The check is over the note that WOULD LAND ON DISK
  // (frontmatter parsed from the final markdown, a body-embedded fence included),
  // for every value-type, and it is a TRANSITION: introducing or changing
  // acceptance to the accepted-family is blocked; carrying an existing
  // (human-granted) accepted value forward UNCHANGED is allowed.

  /**
   * Parse the leading frontmatter of a markdown string for the accept guard,
   * using the SAME fail-closed recognizer the fs write path uses
   * (`parseGuardFrontmatter`) rather than a YAML-parser-backed reader. This is
   * the #155 live-exercise fix: `frontmatterOf(markdown, obsidian.parseYaml)`
   * decides over what `obsidian.parseYaml` produces, and that parser does NOT
   * treat a lone carriage return (0x0d with no following 0x0a) inside a scalar
   * as a line break — so it saw ONE scalar with no acceptance key while
   * Obsidian's metadataCache honorer split the same bytes into TWO keys, one of
   * them an acceptance assertion. The guard passed a write the vault then
   * honored. `parseGuardFrontmatter` splits on `\r?\n` (a lone `\r` is never a
   * line break to it) and FAILS CLOSED on any raw control character — and on
   * every other construct it cannot confidently classify under the honorer's
   * interpretation — throwing `AcceptForbiddenError`. Converging all three write
   * paths (this backend, `parseGuardFrontmatter` on the fs path, and the CLI's
   * `scanForAcceptFence`) onto one recognizer means they decide identically:
   * the class is "both sides must look at the same document" (#104/#126/#129/#137).
   */
  private fmOf(markdown: string): Record<string, unknown> | null {
    return parseGuardFrontmatter(markdown);
  }

  /**
   * The note's current on-disk frontmatter, parsed from its raw text; null when
   * the note is new/absent/unparseable. An unparseable before whose block
   * textually mentions a declared protected property REFUSES instead (#224 —
   * null-before decides introduce/change correctly but would let a REMOVAL
   * through, and the write cannot be verified to carry the property forward).
   */
  private async diskFrontmatter(path: string): Promise<Record<string, unknown> | null> {
    const f = this.app.vault.getAbstractFileByPath(path);
    if (!(f instanceof TFile)) return null;
    let raw: string;
    try {
      raw = await this.app.vault.read(f);
    } catch {
      return null; // unreadable note — same as absent (historical behavior)
    }
    try {
      return this.fmOf(raw);
    } catch {
      const k = unverifiableProtectedPropertyIn(raw);
      if (k) {
        throw new AcceptForbiddenError(unverifiableBeforeReason(k));
      }
      return null;
    }
  }

  /**
   * Reject a full-content write whose RESULTING frontmatter introduces/changes
   * acceptance. The on-disk value is read ONLY when the result asserts
   * acceptance at all (the common write pays no extra read), and preservation is
   * tested against it so a legitimate edit carrying an existing accepted value
   * forward is allowed.
   */
  private async guardWrittenContent(path: string, resultingContent: string): Promise<void> {
    const after = this.fmOf(resultingContent);
    // Result-only shortcut delegated to the shared helper: with declared
    // protected properties (#224) an ABSENT key can be a removal, decidable
    // only against the on-disk frontmatter, so the before read is required.
    if (!acceptTransitionNeedsBefore(after)) return;
    const reason = acceptTransitionReason(await this.diskFrontmatter(path), after);
    if (reason) throw new AcceptForbiddenError(reason);
  }

  /** Reject a frontmatter-level edit (manage_frontmatter set / patch) whose result introduces/changes acceptance. */
  private guardResultingFrontmatter(before: Record<string, unknown> | null, after: Record<string, unknown>): void {
    const reason = acceptTransitionReason(before, after);
    if (reason) throw new AcceptForbiddenError(reason);
  }

  // ── listing & navigation ────────────────────────────────────────────────────

  async listNotes(
    subdir: string | undefined,
    limit: number,
    offset: number,
  ): Promise<{ total: number; notes: NoteRef[] }> {
    const prefix = subdir ? subdir.replace(/\/$/, "") + "/" : "";
    // Filtered BEFORE the page is cut, so `total` is the visible total: an
    // unfiltered count would still say how much lives outside the allowlist,
    // which is the cardinality oracle the uid totals already close.
    const all = this.visible(
      this.app.vault
        .getMarkdownFiles()
        .filter((f) => (prefix ? f.path.startsWith(prefix) : true))
        .map((f) => f.path),
    ).sort();
    const total = all.length;
    const page = all.slice(offset, offset + limit);
    return { total, notes: page.map((path) => ({ path })) };
  }

  async listFolders(
    subdir: string | undefined,
  ): Promise<Array<{ path: string; note_count: number }>> {
    const base = subdir
      ? this.app.vault.getAbstractFileByPath(subdir.replace(/\/$/, ""))
      : this.app.vault.getRoot();
    if (!(base instanceof TFolder)) throw new Error(`not a folder: ${subdir}`);
    const children = base.children.filter((c): c is TFolder => c instanceof TFolder);
    // With no subdir this is the vault ROOT — the one listing no argument can
    // scope. A folder outside the allowlist is neither named nor counted, and
    // the counts that survive count only visible notes, so neither the name nor
    // the size of a hidden area leaks. A folder that merely CONTAINS the
    // allowlist is outside it too, exactly as a `scope` is (tools-links.ts).
    const shown = this.allowed(children.map((f) => f.path));
    return children
      .filter((f) => !shown || shown.has(f.path))
      .map((f) => ({ path: f.path, note_count: this.visible(markdownPathsRecursive(f)).length }))
      .sort((a, b) => a.path.localeCompare(b.path));
  }

  // ── note reading ────────────────────────────────────────────────────────────

  async readNote(relPath: string): Promise<string> {
    return truncateForRead(await this.readNoteWhole(relPath), CHARACTER_LIMIT);
  }

  /** The whole note, never cut (#443); the cut read is this, cut. */
  async readNoteWhole(relPath: string): Promise<string> {
    const f = this.app.vault.getAbstractFileByPath(relPath);
    if (!(f instanceof TFile)) throw new Error(`not found: ${relPath}`);
    return this.app.vault.read(f);
  }

  // ── search ──────────────────────────────────────────────────────────────────

  async searchNotes(query: string, limit: number, mode: SearchMode): Promise<SearchHit[]> {
    const needle = query.toLowerCase();
    const hits: SearchHit[] = [];
    // THE hole this slice closes: an argument-less search read every note in the
    // vault and returned matching LINES, so a sandboxed session could lift a
    // secret out of a note it had no path to. The filter is applied before
    // `cachedRead`, not to the hits afterwards — a hidden note is never opened.
    const files = this.app.vault.getMarkdownFiles();
    const shown = this.allowed(files.map((f) => f.path));
    outer: for (const f of files) {
      if (shown && !shown.has(f.path)) continue;
      const content = await this.app.vault.cachedRead(f);
      const lines = content.split("\n");
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].toLowerCase().includes(needle)) {
          hits.push({ path: f.path, line: i + 1, snippet: lines[i].trim().slice(0, 300) });
          if (hits.length >= limit) break outer;
          if (mode === "one_per_note") continue outer;
        }
      }
    }
    return hits;
  }

  async findByTag(tag: string, limit: number): Promise<NoteRef[]> {
    const want = tag.replace(/^#/, "").toLowerCase();
    const notes: NoteRef[] = [];
    // Same boundary as searchNotes: the tag is the only argument, so the guard
    // has nothing to check and the sweep has to bound itself.
    const files = this.app.vault.getMarkdownFiles();
    const shown = this.allowed(files.map((f) => f.path));
    for (const f of files) {
      if (shown && !shown.has(f.path)) continue;
      const cache = this.app.metadataCache.getFileCache(f);
      if (!cache) continue;
      const tags = (getAllTags(cache) ?? []).map((t) => t.replace(/^#/, "").toLowerCase());
      if (tags.includes(want)) {
        notes.push({ path: f.path });
        if (notes.length >= limit) break;
      }
    }
    return notes;
  }

  async searchByFrontmatter(property: string, value: string): Promise<FrontmatterSearchResult[]> {
    const wantKey = property.toLowerCase();
    const results: FrontmatterSearchResult[] = [];
    // As above — and the leak here is wider than a path: the result carries the
    // matching note's WHOLE frontmatter block.
    const files = this.app.vault.getMarkdownFiles();
    const shown = this.allowed(files.map((f) => f.path));
    for (const f of files) {
      if (shown && !shown.has(f.path)) continue;
      const fm = this.app.metadataCache.getFileCache(f)?.frontmatter;
      if (!fm) continue;
      const key = Object.keys(fm).find((k) => k.toLowerCase() === wantKey);
      if (!key) continue;
      const fv = fm[key];
      const hit = Array.isArray(fv)
        ? fv.some((v) => String(v) === value)
        : String(fv) === value;
      if (hit) results.push({ path: f.path, frontmatter: fm });
    }
    // Intentionally uncapped: registerFsTools applies the limit.
    return results;
  }

  // ── link resolution ─────────────────────────────────────────────────────────

  async resolve(refs: string[], from?: string): Promise<ResolveResult[]> {
    // Obsidian's getFirstLinkpathDest(linkpath, sourcePath) uses the source note
    // path for context-sensitive resolution (e.g. preferring notes in the same
    // folder for ambiguous basenames). Pass `from` through so callers that
    // provide it get the context-aware result; fall back to "" (vault-root
    // context) when omitted.
    return refs.map((ref): ResolveResult => {
      // Strip [[ ]] wrapping then extract display alias (|Alias) and fragment (#...).
      let working = ref.replace(/^\[\[/, "").replace(/\]\]$/, "");

      let alias: string | undefined;
      const pipeIdx = working.indexOf("|");
      if (pipeIdx >= 0) {
        alias = working.slice(pipeIdx + 1).trim() || undefined;
        working = working.slice(0, pipeIdx);
      }

      const fragmentIdx = working.indexOf("#");
      const clean = fragmentIdx >= 0 ? working.slice(0, fragmentIdx) : working;
      const fragment = fragmentIdx >= 0 ? working.slice(fragmentIdx + 1) : undefined;

      const dest = this.app.metadataCache.getFirstLinkpathDest(clean, from ?? "");
      // A ref is link TEXT, not a path — `[[Projects]]` passes the guard's
      // prefix check and can still resolve to `Archive/Projects.md`, so the
      // resolver's answer is checked, not just the question. Out of the
      // allowlist reads as UNRESOLVED rather than as a refusal: refusing would
      // confirm that a note by that name exists somewhere you can't see.
      if (!dest || !this.isVisible(dest.path)) {
        return {
          ref,
          ...(fragment ? { fragment } : {}),
          ...(alias ? { alias } : {}),
        };
      }

      // Determine matched_by — mirrors the discriminants used by index-store._resolveRefs
      // so both backends emit the same vocabulary: "path" | "basename" | "alias" | "jd-id".
      // The JD id is derived from the filename + note-kind (filename-canonical),
      // not read from a frontmatter property.
      let matched_by: ResolveResult["matched_by"];
      if (clean === dest.path || clean + ".md" === dest.path) {
        matched_by = "path";
      } else {
        const jdId = deriveJdIdFromPath(dest.path, dest.basename, this.jdModel());
        if (jdId !== undefined && jdId === clean) {
          matched_by = "jd-id";
        } else if (dest.basename.toLowerCase() === clean.toLowerCase()) {
          matched_by = "basename";
        } else {
          // Obsidian resolved via alias (or another indirect match)
          matched_by = "alias";
        }
      }

      return {
        ref,
        path: dest.path,
        matched_by,
        ...(fragment ? { fragment } : {}),
        ...(alias ? { alias } : {}),
      };
    });
  }

  async getBacklinks(notePath: string): Promise<string[]> {
    const file = this.app.vault.getAbstractFileByPath(notePath);
    if (!(file instanceof TFile)) throw new Error(`not found: ${notePath}`);
    // From Obsidian's own link index, never `getBacklinksForFile` (see
    // link-index.ts, #451). Refused, not answered short, while the index is
    // still loading after a start.
    if (!linkIndexReady(this.app)) throw new LinkIndexLoadingError();
    const linkers = indexedLinkers(this.app, file.path).map((l) => l.src);
    // The ARGUMENT is guarded; the ANSWER is a list of other notes' paths, and
    // "who links to this" is exactly how a visible note names hidden ones. A
    // linker you cannot read is not disclosed — the same fail-closed choice
    // `obsidian_check_links` makes about whose notes it reports from.
    return this.visible(linkers);
  }

  async getOutlinks(notePath: string): Promise<OutlinkEntry[]> {
    const file = this.app.vault.getAbstractFileByPath(notePath);
    if (!(file instanceof TFile)) throw new Error(`not found: ${notePath}`);
    const cache = this.app.metadataCache.getFileCache(file);
    const refs = [...(cache?.links ?? []), ...(cache?.embeds ?? [])];
    // `ref` is the link text as WRITTEN in a note this session can read, so it
    // is reported verbatim — the same reasoning obsidian_check_links applies to
    // a dangling link's text. What is withheld is where it LANDS: a link out of
    // the allowlist comes back with no `resolved_path`, indistinguishable from
    // a dangling one. That leaves the same residual one-bit oracle the link
    // report already documents (a resolved link resolved to something), and no
    // path.
    return refs.map((r): OutlinkEntry => {
      const linkpath = r.link.split("#")[0];
      const dest = linkpath
        ? this.app.metadataCache.getFirstLinkpathDest(linkpath, notePath)
        : null;
      return { ref: r.link, resolved_path: dest && this.isVisible(dest.path) ? dest.path : undefined };
    });
  }

  // ── index management ────────────────────────────────────────────────────────

  async forceReindex(): Promise<void> {
    // No-op: the plugin keeps no index of its own, and this does not ask the
    // host to re-read any file. On a host whose metadata cache is stale (#679)
    // it changes nothing.
  }

  // ── frontmatter ─────────────────────────────────────────────────────────────

  async manageFrontmatter(
    relPath: string,
    key: string,
    op: "get" | "set" | "delete",
    value?: FrontmatterEditValue,
  ): Promise<ManageFrontmatterResult> {
    if (!relPath.endsWith(".md")) throw new Error("path must end in .md");
    const file = this.app.vault.getAbstractFileByPath(relPath);
    if (!(file instanceof TFile)) throw new Error(`not found: ${relPath}`);

    if (op === "get") {
      // #679: an empty cache must not read as "no such key" for a note that has
      // it. A READ parses leniently and never throws: the write guard's strict
      // parser (diskFrontmatter) is for set and delete only.
      const cache = this.app.metadataCache.getFileCache(file);
      let fm: Record<string, unknown> | null | undefined = cache?.frontmatter;
      if (!cache) {
        try {
          fm = frontmatterOf(await this.app.vault.read(file), parseYaml);
        } catch {
          fm = null;
        }
      }
      return { value: fm ? (fm[key] as FrontmatterEditValue | undefined) : undefined };
    }

    if (op === "set") {
      if (value === undefined) throw new Error("`value` is required for op='set'");
      // #679: the cache can be empty for a note that exists (just created, or a
      // host whose cache does not index it); read the note itself then, so the
      // guard judges the real before-state rather than "no frontmatter".
      const beforeFm = await this.cachedOrDiskFrontmatter(file, relPath);
      // Accept-forbidden guard over the RESULTING frontmatter (before with this
      // one field set): setting acceptance-status=accepted or an accepted-* field
      // is rejected unless the note already held that exact value.
      this.guardResultingFrontmatter(beforeFm, { ...(beforeFm ?? {}), [key]: value });
      const hadFm = !!beforeFm;
      let previous: FrontmatterEditValue | undefined;
      await this.app.fileManager.processFrontMatter(file, (fm) => {
        previous = fm[key];
        fm[key] = value;
      });
      return { previous, created_frontmatter: !hadFm };
    }

    // op === "delete"
    // #224: removing a declared protected property is a mutation — route the
    // RESULTING frontmatter (before with this one field deleted) through the
    // same transition predicate the set path uses, before anything lands. The
    // accepted family is untouched: the floor's rule only inspects the RESULT's
    // keys, so deleting an accepted-* field stays allowed exactly as before.
    {
      // #679: with an empty cache this check used to be skipped, so a delete of
      // a protected property went through unchecked; read the note itself.
      const beforeFm = await this.cachedOrDiskFrontmatter(file, relPath);
      if (beforeFm && Object.prototype.hasOwnProperty.call(beforeFm, key)) {
        const afterFm: Record<string, unknown> = { ...beforeFm };
        delete afterFm[key];
        this.guardResultingFrontmatter(beforeFm, afterFm);
      }
    }
    let existed = false;
    let previous: FrontmatterEditValue | undefined;
    await this.app.fileManager.processFrontMatter(file, (fm) => {
      existed = Object.prototype.hasOwnProperty.call(fm, key);
      previous = fm[key];
      delete fm[key];
    });
    return { previous, existed };
  }

  /**
   * The note's frontmatter from the metadata cache; only when the cache has NO
   * entry for the file (#679: just created, or a host whose cache does not
   * index new files), the note's own text. A cache entry without frontmatter
   * is trusted as "none", as before.
   */
  private async cachedOrDiskFrontmatter(file: TFile, relPath: string): Promise<Record<string, unknown> | null> {
    const cache = this.app.metadataCache.getFileCache(file);
    if (cache) return (cache.frontmatter as Record<string, unknown> | undefined) ?? null;
    return this.diskFrontmatter(relPath);
  }

  // ── patching ─────────────────────────────────────────────────────────────────

  async patchNote(
    relPath: string,
    anchor: PatchAnchor,
    op: PatchOp,
    content: string,
    opts: { rangeRuleStandsAside?: boolean; wholeSection?: boolean } = {},
  ): Promise<{ found: boolean; anchor: PatchAnchor; op: PatchOp; previous?: string }> {
    if (!relPath.endsWith(".md")) throw new Error("path must end in .md");
    // A cut read handed back as the fragment is refused first (#441).
    assertNotTruncatedRead(relPath, content);
    const file = this.app.vault.getAbstractFileByPath(relPath);
    if (!(file instanceof TFile)) throw new Error(`not found: ${relPath}`);
    const text = await this.app.vault.read(file);

    let start: number;
    let end: number;
    let headingLevel = 0;

    // The positions are Obsidian's own reading of the text just read (#593):
    // the cache describes the text Obsidian last parsed, which after a recent
    // write is not this one. Where that reading cannot be had, the cache is
    // used only when it still holds for this text; otherwise the call fails
    // with cache_mismatch and nothing is written (note-structure.ts).
    const struct = await noteStructure(
      this.app.metadataCache as unknown as MetadataSource, file, text,
      anchor.type === "block" ? anchor.value : undefined,
    );
    if (anchor.type === "heading") {
      const section = sectionIn(struct.headings, text.length, anchor.value);
      if (!section) return { found: false, anchor, op };
      start = section.start; // just after the heading line
      end = section.end;
      headingLevel = section.level;
    } else {
      if (!struct.block) return { found: false, anchor, op };
      start = struct.block.start;
      end = struct.block.end;
    }

    const previous = text.slice(start, end);
    // A replace whose section runs past the read limit on a long note would
    // replace text no cut read showed (#441).
    // The rule stands aside on the transport's word alone (`opts`, from the
    // guard's proof decided at dequeue, #443); this backend infers nothing.
    if (op === "replace" && !opts.rangeRuleStandsAside) {
      assertPatchRangeRead(relPath, text.length, end, CHARACTER_LIMIT);
    }
    // A replace on the H1 replaces the whole note (#601).
    if (anchor.type === "heading") assertNotH1Replace(relPath, anchor.value, headingLevel, op, opts.wholeSection);
    // The inserted text and the separators take the note's own line ending.
    const nl = lineEndingOf(text);
    const ins = nl === "\n" ? content : content.replace(/\r?\n/g, nl);
    let next: string;
    if (op === "replace") {
      const body = anchor.type === "heading" ? `${nl}${nl}${ins}${nl}` : ins;
      next = text.slice(0, start) + body + text.slice(end);
    } else if (op === "prepend") {
      const add = anchor.type === "heading" ? `${nl}${nl}${ins}` : `${ins}${nl}`;
      next = text.slice(0, start) + add + text.slice(start);
    } else {
      // append: preserve any blank line before a following heading
      const head = text.slice(0, end).replace(/(?:\r?\n)*$/, nl);
      const tail = text.slice(end);
      const sep = tail.length === 0 || tail.startsWith("\n") || tail.startsWith("\r\n") ? nl : nl + nl;
      next = head + ins + sep + tail;
    }

    // Accept-forbidden guard: a patch anchors on a heading/block and cannot
    // normally touch the leading frontmatter, but the invariant is enforced over
    // the note that would land regardless — so the resulting frontmatter is
    // checked against the current one, and a preserved value passes untouched.
    this.guardResultingFrontmatter(this.fmOf(text), this.fmOf(next) ?? {});
    // Written only if the note still holds the text the patch was placed on:
    // an edit that landed while the place was found is never overwritten.
    await writeIfUnchanged(this.app.vault as unknown as WriteTarget, file, text, next);
    return { found: true, anchor, op, previous };
  }

  // ── exact-text replace ───────────────────────────────────────────────────────

  /**
   * Replace exact text in an existing note (`obsidian_replace_text`). The plan (matches, the
   * frontmatter rule, the long-note rule, the cut-read rule over `replacement`) is core's
   * replace-text.ts; the write is this class's own `writeNote` with overwrite, so the accept guard
   * (parsed from the raw text on disk and in the result), the protected properties and the
   * write-facts report run exactly as on obsidian_write_note. Never creates a note.
   */
  async replaceText(
    relPath: string,
    old: string,
    replacement: string,
    opts: { all: boolean; rangeRuleStandsAside?: boolean },
  ): Promise<ReplaceTextResult> {
    if (!relPath.endsWith(".md")) throw new Error("path must end in .md");
    const file = this.app.vault.getAbstractFileByPath(relPath);
    if (!(file instanceof TFile)) throw new Error(`not found: ${relPath}`);
    // The note's own text, whole: never a cut read of it.
    const text = await this.app.vault.read(file);
    const plan = planReplaceText(relPath, text, old, replacement, {
      all: opts.all,
      limit: CHARACTER_LIMIT,
      // The rule stands aside on the transport's word alone (the guard's proof, #443).
      ...(opts.rangeRuleStandsAside ? { rangeRuleStandsAside: true } : {}),
    });
    await this.writeNote(relPath, plan.text, true);
    return plan.result;
  }

  // ── full note ops ────────────────────────────────────────────────────────────

  async writeNote(
    relPath: string,
    content: string,
    overwrite: boolean,
  ): Promise<{ path: string; created: boolean }> {
    if (!relPath.endsWith(".md")) throw new Error("path must end in .md");
    // A cut read handed back as the content is refused first (#441).
    assertNotTruncatedRead(relPath, content);
    // Accept-forbidden guard over the whole note being written (S1/S2): a body
    // that embeds `---\nacceptance-status: accepted\n---` lands verbatim, so the
    // guard parses the FINAL content, not a structured argument.
    await this.guardWrittenContent(relPath, content);
    const existing = this.app.vault.getAbstractFileByPath(relPath);
    if (existing instanceof TFile) {
      if (!overwrite) throw new Error(`exists (set overwrite=true to replace): ${relPath}`);
      // Base bytes are read BEFORE the modify — after it they are gone, and a
      // proposal's base digest must cover what was actually replaced.
      const baseText = this.onWriteNote ? await this.app.vault.read(existing) : null;
      await this.app.vault.modify(existing, content);
      this.reportWrite(relPath, baseText, content, false);
      return { path: relPath, created: false };
    }
    // A new note may not take a name Obsidian Sync refuses; an existing one stays writable in place.
    assertCreateName(this.app, relPath);
    await ensureParentFolders(this.app, relPath);
    await this.app.vault.create(relPath, content);
    this.reportWrite(relPath, null, content, true);
    return { path: relPath, created: true };
  }

  /** Never the caller's problem — same rule as capture. */
  private reportWrite(path: string, baseText: string | null, content: string, created: boolean): void {
    if (!this.onWriteNote) return;
    try {
      this.onWriteNote({
        path,
        baseBytes: baseText === null ? null : new TextEncoder().encode(baseText),
        proposedBytes: new TextEncoder().encode(content),
        created,
      });
    } catch (e) {
      console.error("[vault-mcp] write-facts hook failed (observability only)", e);
    }
  }

  async appendNote(
    relPath: string,
    content: string,
  ): Promise<{ path: string; created: boolean }> {
    if (!relPath.endsWith(".md")) throw new Error("path must end in .md");
    // A cut read handed back as the fragment is refused first (#441).
    assertNotTruncatedRead(relPath, content);
    const existing = this.app.vault.getAbstractFileByPath(relPath);
    if (existing instanceof TFile) {
      // Appended text lands at the END, so it normally cannot touch frontmatter
      // — EXCEPT when the note is empty (or frontmatter-less), where the
      // appended leading `---` fence becomes the note's real frontmatter (S5).
      // So guard the FINAL content (existing + appended) uniformly, the exact
      // transition check writeNote uses: introduce/change-to-accepted is
      // rejected, a genuine preserve of an existing accepted still passes.
      const before = await this.app.vault.read(existing);
      // #682: the host's vault.append joins the texts with nothing between
      // them, so a note that ends on its closing `---` fence with no line
      // break lost the fence (`---\nrecord: true\n---x`): its frontmatter,
      // and a `record: true` with it, was gone through the one tool the record
      // guard lets through. Start the appended text on a new line when the
      // note does not already end with one. An empty note stays as before.
      const sep = before.length > 0 && !/[\r\n]$/.test(before) ? "\n" : "";
      await this.guardWrittenContent(relPath, before + sep + content);
      await this.app.vault.append(existing, sep + content);
      return { path: relPath, created: false };
    }
    // Creating the note: the appended content IS the whole note, so its own
    // leading fence would become real frontmatter — guard it like a write.
    await this.guardWrittenContent(relPath, content);
    assertCreateName(this.app, relPath);
    await ensureParentFolders(this.app, relPath);
    await this.app.vault.create(relPath, content);
    return { path: relPath, created: true };
  }

  async moveNote(
    fromRel: string,
    toRel: string,
    options: { update_backlinks: boolean; overwrite: boolean },
  ): Promise<{
    from: string;
    to: string;
    backlinks_updated: number | null;
    backlinks_files_touched: number | null;
    link_check?: LinkCheck;
  }> {
    if (!fromRel.endsWith(".md")) throw new Error("source must end in .md");
    if (!toRel.endsWith(".md")) throw new Error("destination must end in .md");
    if (fromRel === toRel) throw new Error("from and to are the same path");
    // Before anything is trashed or any folder is made: a refused name moves nothing.
    await assertMoveName(this.app, fromRel, toRel, options.overwrite);

    const file = this.app.vault.getAbstractFileByPath(fromRel);
    if (!(file instanceof TFile)) throw new Error(`not found: ${fromRel}`);

    const dest = this.app.vault.getAbstractFileByPath(toRel);
    let trashedDest = false;
    if (dest) {
      if (!options.overwrite) throw new Error(`destination exists (set overwrite=true): ${toRel}`);
      // Recoverable delete: if the subsequent rename fails, the overwritten note is in trash.
      if (dest instanceof TFile) {
        await this.app.vault.trash(dest, true);
        trashedDest = true;
      }
    }

    await ensureParentFolders(this.app, toRel);
    let check: LinkCheck;
    try {
      // A file-level rename plus our own backlink rewrite and damage check
      // (move-with-links.ts): renameFile waits for a clean metadata cache,
      // which under the fleet's write load took minutes per move.
      // update_backlinks: false is now honoured (rename only).
      check = await moveWithLinks(this.app, file, toRel, {
        updateBacklinks: options.update_backlinks,
        visible: (p) => this.visible([p]).length === 1,
        isRecord: recordTest(this.recordIdentification),
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (trashedDest) {
        throw new Error(
          `${msg} (the note previously at '${toRel}' was already moved to the system trash and is recoverable there)`,
        );
      }
      throw e;
    }

    return {
      from: fromRel,
      to: toRel,
      backlinks_updated: check.links_rewritten,
      backlinks_files_touched: check.files_rewritten.length,
      link_check: check,
    };
  }

  async deleteNote(relPath: string, confirm: true): Promise<{ path: string; deleted: true }> {
    if (!relPath.endsWith(".md")) throw new Error("path must end in .md");
    const file = this.app.vault.getAbstractFileByPath(relPath);
    if (!(file instanceof TFile)) throw new Error(`not found: ${relPath}`);
    await this.app.vault.delete(file);
    return { path: relPath, deleted: true };
  }

  // ── .base and .canvas files (#575) ──────────────────────────────────────────
  //
  // Through the vault API, so Obsidian's index and Sync see one clean change. The content is
  // validated before anything is written (core's file-formats.ts, the same code the file-system
  // server runs). These files carry no frontmatter, so the accept guard has nothing to read; the
  // write-facts hook (the governance provider's proposals) is about notes and is not told.

  async writeFile(relPath: string, content: string, overwrite: boolean): Promise<{ path: string; created: boolean }> {
    assertFilePath(relPath);
    // A cut read handed back as the content is refused first (#441), as for a note.
    assertNotTruncatedRead(relPath, content);
    validateFileContent(relPath, content);
    const existing = this.app.vault.getAbstractFileByPath(relPath);
    if (existing) {
      if (!(existing instanceof TFile)) throw new Error(`not a file: ${relPath}`);
      if (!overwrite) throw new Error(`exists (set overwrite=true to replace): ${relPath}`);
      await this.app.vault.modify(existing, content);
      return { path: relPath, created: false };
    }
    // A new file may not take a name Obsidian Sync refuses; an existing one stays writable in place.
    assertCreateName(this.app, relPath);
    await ensureParentFolders(this.app, relPath);
    await this.app.vault.create(relPath, content);
    return { path: relPath, created: true };
  }

  async editFile(relPath: string, edit: FileEdit): Promise<FileEditResult & { path: string }> {
    assertFilePath(relPath);
    if (edit.item !== undefined) assertNotTruncatedRead(relPath, edit.item);
    const file = this.app.vault.getAbstractFileByPath(relPath);
    if (!(file instanceof TFile)) throw new Error(`not found: ${relPath}`);
    // Read, edit and write in one `process` call, so the edit applies to the text as it is now.
    // A refused edit throws inside it, and nothing is written; a remove of an absent item
    // returns the text unchanged.
    let result: FileEditResult | undefined;
    await this.app.vault.process(file, (data) => {
      const out = applyFileEdit(relPath, data, edit);
      result = out.result;
      return out.text ?? data;
    });
    return { path: relPath, ...(result as FileEditResult) };
  }

  async moveFile(
    fromRel: string,
    toRel: string,
    options: { update_backlinks: boolean; overwrite: boolean; extensions?: readonly string[] },
  ): Promise<{ from: string; to: string; backlinks_updated: number | null; backlinks_files_touched: number | null; link_check?: LinkCheck }> {
    // A .base or .canvas file, or an attachment whose extension is on the operator's list (core's
    // assertMovePair; a note is refused, it moves with obsidian_move_note); the extension kept, and
    // an attachment is never replaced (overwrite only for .base and .canvas).
    assertMovePair(fromRel, toRel, options.extensions ?? [], options.overwrite);
    if (fromRel === toRel) throw new Error("from and to are the same path");
    // Before anything is trashed or any folder is made: a refused name moves nothing.
    await assertMoveName(this.app, fromRel, toRel, options.overwrite);
    const file = this.app.vault.getAbstractFileByPath(fromRel);
    if (!(file instanceof TFile)) throw new Error(`not found: ${fromRel}`);
    const dest = this.app.vault.getAbstractFileByPath(toRel);
    let trashedDest = false;
    if (dest) {
      if (!options.overwrite) throw new Error(`destination exists (set overwrite=true): ${toRel}`);
      if (!(dest instanceof TFile)) throw new Error(`destination is a folder: ${toRel}`);
      await this.app.vault.trash(dest, true);
      trashedDest = true;
    }
    await ensureParentFolders(this.app, toRel);
    let check: LinkCheck;
    try {
      // The same rename and backlink rewrite as a note's move: links in notes that reach the file
      // are rewritten and checked. The file's own text is YAML or JSON, not Markdown, so its own
      // links are never rewritten (`ownLinks: false`).
      check = await moveWithLinks(this.app, file, toRel, {
        updateBacklinks: options.update_backlinks,
        ownLinks: false,
        // An attachment is linked by its full name (`![[Scan.pdf]]`), so the name test (on a note's
        // properties, or on its text when the note is read for it, #675) uses the full name; a
        // .base or .canvas keeps the basename it had (#580).
        ...(file.extension === "base" || file.extension === "canvas" ? {} : { needleName: file.name }),
        visible: (p) => this.visible([p]).length === 1,
        isRecord: recordTest(this.recordIdentification),
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (trashedDest) {
        throw new Error(`${msg} (the file previously at '${toRel}' was already moved to the system trash and is recoverable there)`);
      }
      throw e;
    }
    return {
      from: fromRel,
      to: toRel,
      backlinks_updated: check.links_rewritten,
      backlinks_files_touched: check.files_rewritten.length,
      link_check: check,
    };
  }

  /**
   * `{ size }` for a binary file, else null (VaultBackend.binaryInfo): an attachment type is decided
   * by its extension without a read; another file that is not a note by a NUL byte in its first
   * bytes. obsidian_read_note then returns its rev and size and no content.
   */
  async binaryInfo(relPath: string, extensions: readonly string[]): Promise<{ size: number } | null> {
    const f = this.app.vault.getAbstractFileByPath(relPath);
    if (!(f instanceof TFile) || f.extension === "md") return null;
    if (isBinaryAttachmentPath(relPath, extensions)) return { size: f.stat.size };
    if (f.extension === "base" || f.extension === "canvas") return null;
    const vault = this.app.vault as unknown as { readBinary?: (file: TFile) => Promise<ArrayBuffer> };
    const binary = vault.readBinary
      ? looksBinary(new Uint8Array(await vault.readBinary(f)))
      : (await this.app.vault.read(f)).slice(0, 8000).includes("\u0000");
    return binary ? { size: f.stat.size } : null;
  }
}

