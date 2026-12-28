// path-rules.ts — what the file-system backend counts as part of the vault.
//
// One place for the rule, so the path resolver, the start-up walkers and the
// watcher cannot drift apart (#684): a name that starts with "." (a hidden
// folder or file) is not part of the vault, as in Obsidian, and neither are the
// ignored folders. A symlinked note is not walked or watched either.
import { lstatSync } from "node:fs";

/** Folder names that are never part of the vault (matched as written). */
export const IGNORED_DIRS: ReadonlySet<string> = new Set([".obsidian", ".trash", ".git", "node_modules"]);

/** Whether one path segment (a folder or file name) is outside the vault: an ignored folder or any dot name. */
export function isHiddenOrIgnored(segment: string): boolean {
  return IGNORED_DIRS.has(segment) || segment.startsWith(".");
}

/** Whether the path itself is a symlink (not followed); false when it does not exist. */
export function isSymlink(p: string): boolean {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}
