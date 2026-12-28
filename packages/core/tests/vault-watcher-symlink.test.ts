import { test, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";

// #684: the watcher never indexes a note reached through a symlink, so the
// index agrees with resolveInVault, which refuses the same paths.

let tmpRoot: string;
let outside: string;
let indexStore: typeof import("../src/fs-backend/index-store.js");
let watcherMod: typeof import("../src/fs-backend/vault-watcher.js");

before(async () => {
  tmpRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "vault-mcp-watch-")));
  outside = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "vault-mcp-outside-")));
  process.env.VAULT_PATH = tmpRoot;
  indexStore = await import("../src/fs-backend/index-store.js");
  watcherMod = await import("../src/fs-backend/vault-watcher.js");
});

after(async () => {
  await fs.rm(tmpRoot, { recursive: true, force: true });
  await fs.rm(outside, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("a note added through a symlinked folder or file (hidden or outside) is not indexed, and a plain note is", async () => {
  await fs.mkdir(path.join(tmpRoot, ".hidden"));
  await fs.mkdir(path.join(tmpRoot, "Notes"));
  await fs.symlink(path.join(tmpRoot, ".hidden"), path.join(tmpRoot, "HidDir"));
  await fs.symlink(outside, path.join(tmpRoot, "OutDir"));
  await fs.writeFile(path.join(tmpRoot, "Notes", "Target.md"), "# Target\n");
  await indexStore.buildIndex();
  const seen: string[] = [];
  const w = await watcherMod.startVaultWatcher({ vaultRoot: tmpRoot, debounceMs: 20, onMutation: (_e, rel) => seen.push(rel) });
  try {
    await sleep(300);
    await fs.writeFile(path.join(tmpRoot, ".hidden", "s.md"), "---\nsecret: tok\n---\n[[Target]]\n");
    await fs.writeFile(path.join(outside, "o.md"), "---\nsecret: out\n---\n[[Target]]\n");
    await fs.writeFile(path.join(outside, "f.md"), "---\nsecret: file\n---\n");
    await fs.symlink(path.join(outside, "f.md"), path.join(tmpRoot, "Notes", "Linked.md"));
    await fs.writeFile(path.join(tmpRoot, "Notes", "plain.md"), "---\nsecret: plain\n---\n[[Target]]\n");
    for (let i = 0; i < 50 && !seen.includes("Notes/plain.md"); i++) await sleep(50);
    await sleep(300);
  } finally {
    await w.stop();
  }
  assert.ok(seen.includes("Notes/plain.md"), "the watcher is live: a plain note is indexed");
  assert.deepEqual(indexStore.searchByFrontmatter("secret", "tok"), []);
  assert.deepEqual(indexStore.searchByFrontmatter("secret", "out"), []);
  assert.deepEqual(indexStore.searchByFrontmatter("secret", "file"), []);
  assert.deepEqual(indexStore.getBacklinks("Notes/Target.md"), ["Notes/plain.md"]);
});

test("a plain note replaced in place by a symlink drops out of the index, and its target is not read", async () => {
  await fs.writeFile(path.join(outside, "swap.md"), "---\nsecret: swapped\n---\n");
  const seen: string[] = [];
  const w = await watcherMod.startVaultWatcher({ vaultRoot: tmpRoot, debounceMs: 20, onMutation: (_e, rel) => seen.push(rel) });
  try {
    await sleep(300);
    await fs.writeFile(path.join(tmpRoot, "Notes", "x.md"), "---\nsecret: before\n---\n");
    for (let i = 0; i < 50 && !seen.includes("Notes/x.md"); i++) await sleep(50);
    assert.equal(indexStore.searchByFrontmatter("secret", "before").length, 1, "the plain note is indexed first");
    seen.length = 0;
    await fs.symlink(path.join(outside, "swap.md"), path.join(tmpRoot, "Notes", "x.tmp"));
    await fs.rename(path.join(tmpRoot, "Notes", "x.tmp"), path.join(tmpRoot, "Notes", "x.md"));
    for (let i = 0; i < 50 && !seen.includes("Notes/x.md"); i++) await sleep(50);
    await sleep(200);
  } finally {
    await w.stop();
  }
  assert.deepEqual(indexStore.searchByFrontmatter("secret", "before"), []);
  assert.deepEqual(indexStore.searchByFrontmatter("secret", "swapped"), []);
});

test("a folder swapped at once for a link into a hidden folder does not bring hidden notes into the index", async () => {
  await fs.mkdir(path.join(tmpRoot, "F"));
  await fs.writeFile(path.join(tmpRoot, "F", "f.md"), "plain\n");
  await fs.mkdir(path.join(tmpRoot, ".hidden2"));
  await fs.writeFile(path.join(tmpRoot, ".hidden2", "s.md"), "---\nsecret: folderswap\n---\n[[Target]]\n");
  await indexStore.buildIndex();
  const seen: string[] = [];
  const w = await watcherMod.startVaultWatcher({ vaultRoot: tmpRoot, debounceMs: 20, onMutation: (_e, rel) => seen.push(rel) });
  try {
    await sleep(300);
    await fs.rename(path.join(tmpRoot, "F"), path.join(tmpRoot, "F-old"));
    await fs.symlink(path.join(tmpRoot, ".hidden2"), path.join(tmpRoot, "F"));
    await sleep(800);
  } finally {
    await w.stop();
  }
  assert.deepEqual(indexStore.searchByFrontmatter("secret", "folderswap"), []);
  assert.ok(!indexStore.getBacklinks("Notes/Target.md").includes("F/s.md"));
});

test("the queued index read refuses a note under a folder that is now a link into a hidden folder", async () => {
  await fs.mkdir(path.join(tmpRoot, ".hidden3"));
  await fs.writeFile(path.join(tmpRoot, ".hidden3", "q.md"), "---\nsecret: queued\n---\n");
  await fs.symlink(path.join(tmpRoot, ".hidden3"), path.join(tmpRoot, "G"));
  await indexStore.buildIndex();
  await indexStore.applyAddOrChange(path.join(tmpRoot, "G", "q.md"));
  assert.deepEqual(indexStore.searchByFrontmatter("secret", "queued"), []);
});
