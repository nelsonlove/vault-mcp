import { test, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";

// #684 review: with followSymlinks off, a vault root that is itself a symlink
// must still be watched, and its events keep the root's own spelling.

let base: string;
let linkRoot: string;
let indexStore: typeof import("../src/fs-backend/index-store.js");
let watcherMod: typeof import("../src/fs-backend/vault-watcher.js");

before(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "vault-mcp-rootlink-")));
  await fs.mkdir(path.join(base, "real-vault"));
  linkRoot = path.join(base, "vault-link");
  await fs.symlink(path.join(base, "real-vault"), linkRoot);
  process.env.VAULT_PATH = linkRoot;
  indexStore = await import("../src/fs-backend/index-store.js");
  watcherMod = await import("../src/fs-backend/vault-watcher.js");
});

after(async () => {
  await fs.rm(base, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("a note added under a symlinked vault root is indexed under the root's own path", async () => {
  await indexStore.buildIndex();
  const seen: string[] = [];
  const w = await watcherMod.startVaultWatcher({ vaultRoot: linkRoot, debounceMs: 20, onMutation: (_e, rel) => seen.push(rel) });
  try {
    await sleep(300);
    await fs.writeFile(path.join(linkRoot, "n.md"), "---\nkind: rootlink\n---\n");
    for (let i = 0; i < 60 && !seen.includes("n.md"); i++) await sleep(50);
  } finally {
    await w.stop();
  }
  assert.deepEqual(seen, ["n.md"]);
  assert.deepEqual(indexStore.searchByFrontmatter("kind", "rootlink").map((n) => n.path), ["n.md"]);
});
