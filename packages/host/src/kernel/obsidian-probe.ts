// The kernel's TargetProbe over live Obsidian state. Split from kernel/index.ts
// so the kernel itself imports nothing from `obsidian` and stays unit-testable
// headlessly (the same reason ObsidianBackend is separate from registerFsTools).

import * as fs from "node:fs";
import * as nodePath from "node:path";
import { TFile, getAllTags, type App } from "obsidian";
import type { TargetProbe } from "./index.js";
import { DEFAULT_RECORD_IDENTIFICATION, identifiesRecord, type RecordIdentification } from "./record-guard.js";
// The one text reader for record evidence, shared with the moves (records.ts),
// so a note is a record to both guards or to neither (#679).
import { recordEvidenceFromText } from "../mcp/records.js";
import type { ServerIdentity } from "./install-id.js";
import type { UidSource } from "./uid-index.js";

/**
 * The transport's own identity, for the journal's actor block: which vault,
 * which install, which plugin version. Lives here rather than in the kernel
 * because `app.vault.getName()` is the one Obsidian call it needs — same reason
 * obsidianProbe does.
 */
export function obsidianServerIdentity(app: App, install: string, version: string): ServerIdentity {
  return { vault: app.vault.getName(), install, version };
}

/** The one Obsidian call both the probe and the uid index's source need. */
function frontmatterUid(app: App, path: string): string | undefined {
  const f = app.vault.getAbstractFileByPath(path);
  if (!(f instanceof TFile)) return undefined;
  const v = app.metadataCache.getFileCache(f)?.frontmatter?.uid;
  return typeof v === "string" && v ? v : undefined;
}

/**
 * The uid index's source over Obsidian's metadata cache — every markdown file's
 * frontmatter `uid`, already parsed by the host. Cache lookups only: building
 * the index must never read the vault, or plugin load would pay seconds to learn
 * what Obsidian already knows.
 *
 * Lives here, with the probe, for the same reason: it is the only part of the
 * uid index that touches `obsidian`, and keeping it here leaves uid-index.ts
 * headlessly testable.
 */
export function obsidianUidSource(app: App): UidSource {
  return {
    paths: () => app.vault.getMarkdownFiles().map((f) => f.path),
    uidOf: (path) => frontmatterUid(app, path),
  };
}

export function obsidianProbe(
  app: App,
  /**
   * Live read of the record-immutability enforcement setting (#264). Absent ⇒
   * enforced, which is what every test and bare embed gets. See `record()`.
   */
  recordImmutability?: () => boolean,
  /**
   * Live read of how a note declares itself a record (#397): a frontmatter
   * property with a value, or a tag — the operator's convention, not the
   * plugin's. Absent ⇒ the shipped default `record: true`, which is what every
   * test and bare embed gets.
   */
  recordIdentification?: () => RecordIdentification,
  /**
   * Synchronous read of a note's text, for the record check's fallback when the
   * metadata cache has no entry for a file that exists (#679). Absent ⇒ a read
   * from disk through the vault adapter's full path (desktop and Node hosts).
   * Returns undefined when the file cannot be read.
   */
  readText: (path: string) => string | undefined = (p) => readFromAdapter(app, p)
): TargetProbe {
  const fileAt = (path: string): TFile | null => {
    const f = app.vault.getAbstractFileByPath(path);
    return f instanceof TFile ? f : null;
  };
  return {
    // Cache lookup only — never a read from disk. When the cache hasn't parsed
    // the file yet the journal simply carries no uid, which is the documented
    // "when cheaply available" contract. The uid INDEX is consulted first by the
    // kernel; this stays the fallback for a path the index has not caught up to.
    uid(path) {
      return frontmatterUid(app, path);
    },
    // mtime is Obsidian's own cheap revision token; a durable rev lands with the
    // identity substrate (Delivery step 2).
    rev(path) {
      return fileAt(path)?.stat.mtime;
    },
    // Cache lookup first; when the cache has no entry for an existing markdown
    // file, a read of the file itself (#679). `undefined` when the file is
    // missing or cannot be read — the kernel's record check (#264) fails OPEN
    // on that, so an unreadable file can never refuse an unrelated operation. What counts as "true" is record-guard.ts's decision,
    // not this adapter's.
    record(path) {
      // The enforcement toggle lands HERE rather than in the kernel: reporting
      // "cannot show this is a record" routes a disabled guard down the same
      // fail-open path an unreadable cache already takes (recordImmutableRefusal
      // never sees a flag), so the off switch adds no second refusal path to
      // reason about. Read live per call, so flipping it needs no reconnect.
      if (recordImmutability && !recordImmutability()) return undefined;
      const f = fileAt(path);
      if (!f) return undefined;
      const id = recordIdentification?.() ?? DEFAULT_RECORD_IDENTIFICATION;
      const cache = app.metadataCache.getFileCache(f);
      if (!cache) {
        // #679: an empty cache for a markdown file that EXISTS is not "cannot
        // tell" — the cache has simply not read it (just created, or a host
        // whose cache does not index new files). Read the file itself; only a
        // file that cannot be read stays on the fail-open path.
        if (!path.toLowerCase().endsWith(".md")) return undefined;
        const text = readText(path);
        if (text === undefined) return undefined;
        return identifiesRecord(id, recordEvidenceFromText(text));
      }
      // How a note declares itself a record is the OPERATOR'S convention, read
      // live per call (#397): a frontmatter property with a value, or a tag —
      // the same choice TaskNotes offers for its task identifier. This adapter
      // only GATHERS the evidence; `identifiesRecord` (record-guard.ts) decides,
      // so the decision is unit-tested without a cache. getAllTags folds
      // frontmatter `tags` and inline `#tags` together, with the leading `#`.
      return identifiesRecord(id, { frontmatter: cache.frontmatter, tags: getAllTags(cache) ?? [] });
    },
  };
}

/**
 * The default text reader for the record fallback (#679): the vault adapter's
 * full path for the note, read synchronously. The record check runs inside the
 * kernel's synchronous dequeue step, so the async vault read cannot be used
 * here. Undefined when the adapter has no file-system path or the read fails.
 */
export function readFromAdapter(app: App, path: string): string | undefined {
  try {
    const adapter = app.vault.adapter as unknown as {
      getFullPath?: (p: string) => string;
      getBasePath?: () => string;
    };
    const full =
      adapter?.getFullPath?.(path) ?? (adapter?.getBasePath ? nodePath.join(adapter.getBasePath(), path) : undefined);
    if (!full) return undefined;
    return fs.readFileSync(full, "utf8");
  } catch {
    return undefined;
  }
}
