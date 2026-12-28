// The record-immutability ENFORCEMENT SWITCH lives in the probe adapter
// (obsidian-probe.ts's `record()`), which is normally outside the headless
// test boundary — the adapter imports `obsidian` for `TFile`. That convention
// exists because adapters are thin; this one is not thin any more, it decides
// whether a guard runs at all, and an inverted condition here would disable
// record protection vault-wide while every pure-core test stayed green.
//
// So this file reaches it the same sanctioned way tests/link-healing.test.mjs
// reaches the move handlers: install the obsidian stub, then import the real
// adapter and drive it against a fake app. Nothing is re-implemented — the
// assertions are about the shipped `record()`.

import { test } from "node:test";
import assert from "node:assert/strict";
import { installObsidianStub, TFile } from "./obsidian-stub.mjs";

installObsidianStub();

const { obsidianProbe } = await import("../src/kernel/obsidian-probe.ts");

/** A fake app whose one note carries whatever frontmatter the test supplies. */
function appWith(path, frontmatter) {
  const file = new TFile(path);
  return {
    vault: {
      getName: () => "test-vault",
      getAbstractFileByPath: (p) => (p === path ? file : null),
      getMarkdownFiles: () => [file],
    },
    metadataCache: {
      getFileCache: (f) => (f === file ? { frontmatter } : null),
    },
  };
}

const RECORD = "Machinery record/8 Vault-wide events.md";

test("enforcement ON (explicit) — a record: true note reports as a record", () => {
  const probe = obsidianProbe(appWith(RECORD, { record: true }), () => true);
  assert.equal(probe.record(RECORD), true);
});

test("enforcement ON (getter omitted — tests, bare embeds) — still enforced", () => {
  const probe = obsidianProbe(appWith(RECORD, { record: true }));
  assert.equal(
    probe.record(RECORD),
    true,
    "an absent toggle must mean ENFORCED: a build that forgot to wire the setting " +
      "should fail toward protection, never silently unprotect every record"
  );
});

test("enforcement OFF — the flag reads as unknown, which is the fail-open path", () => {
  const probe = obsidianProbe(appWith(RECORD, { record: true }), () => false);
  assert.equal(
    probe.record(RECORD),
    undefined,
    "off must report UNKNOWN rather than false: recordImmutableRefusal only " +
      "refuses on an explicit true, so unknown routes down the already-tested " +
      "fail-open path instead of a second refusal branch"
  );
});

test("the toggle is read PER CALL, so a settings edit lands without a reconnect", () => {
  let enforced = true;
  const probe = obsidianProbe(appWith(RECORD, { record: true }), () => enforced);
  assert.equal(probe.record(RECORD), true);
  enforced = false;
  assert.equal(probe.record(RECORD), undefined);
  enforced = true;
  assert.equal(probe.record(RECORD), true);
});

test("enforcement ON — a note without the flag is not a record", () => {
  const probe = obsidianProbe(appWith("Notes/ordinary.md", { title: "x" }), () => true);
  assert.equal(probe.record("Notes/ordinary.md"), undefined);
});

test("enforcement ON — record: false is not a record", () => {
  const probe = obsidianProbe(appWith(RECORD, { record: false }), () => true);
  assert.equal(probe.record(RECORD), false);
});

test("enforcement ON — the quoted string form still declares a record", () => {
  const probe = obsidianProbe(appWith(RECORD, { record: "true" }), () => true);
  assert.equal(probe.record(RECORD), true);
});

test("a missing file reports unknown in either toggle state", () => {
  for (const enforced of [true, false]) {
    const probe = obsidianProbe(appWith(RECORD, { record: true }), () => enforced);
    assert.equal(probe.record("Nowhere/gone.md"), undefined);
  }
});

test("the toggle gates ONLY record(); rev() is untouched", () => {
  const probe = obsidianProbe(appWith(RECORD, { record: true }), () => false);
  assert.equal(probe.record(RECORD), undefined);
  assert.equal(typeof probe.rev(RECORD), "number", "the journal's revision probe must not be gated");
});

// ── #679: an empty cache for a file that exists ─────────────────────────────
// The cache can have no entry for a markdown file that is on disk (just
// created, or a host whose cache does not index new files). The probe then
// reads the file's text itself; only an unreadable file stays fail-open.

/** A fake app whose one note has NO cache entry; its text comes from `text`. */
function appWithoutCache(path) {
  const file = new TFile(path);
  return {
    vault: {
      getName: () => "test-vault",
      getAbstractFileByPath: (p) => (p === path ? file : null),
      getMarkdownFiles: () => [file],
    },
    metadataCache: { getFileCache: () => null },
  };
}

const NEW = "Notes/made after start.md";

test("#679 empty cache — a record note on disk still reports as a record", () => {
  const probe = obsidianProbe(appWithoutCache(NEW), () => true, undefined, () => "---\nrecord: true\n---\nbody\n");
  assert.equal(probe.record(NEW), true);
});

test("#679 empty cache — a note that is not a record is not refused", () => {
  const probe = obsidianProbe(appWithoutCache(NEW), () => true, undefined, () => "---\ntitle: x\n---\nbody\n");
  assert.notEqual(probe.record(NEW), true);
  const bare = obsidianProbe(appWithoutCache(NEW), () => true, undefined, () => "no frontmatter at all\n");
  assert.notEqual(bare.record(NEW), true);
});

test("#679 empty cache — an unreadable file stays on the fail-open path", () => {
  const probe = obsidianProbe(appWithoutCache(NEW), () => true, undefined, () => undefined);
  assert.equal(probe.record(NEW), undefined);
});

test("#679 empty cache — enforcement OFF still reports unknown, the file is not read", () => {
  let reads = 0;
  const probe = obsidianProbe(appWithoutCache(NEW), () => false, undefined, () => { reads++; return "---\nrecord: true\n---\n"; });
  assert.equal(probe.record(NEW), undefined);
  assert.equal(reads, 0);
});

test("#679 empty cache — the tag method sees frontmatter and inline tags", () => {
  const tagId = () => ({ enabled: true, method: "tag", property: "record", value: "true", tag: "record" });
  const fmTag = obsidianProbe(appWithoutCache(NEW), () => true, tagId, () => "---\ntags: [record, other]\n---\nbody\n");
  assert.equal(fmTag.record(NEW), true);
  const inline = obsidianProbe(appWithoutCache(NEW), () => true, tagId, () => "---\ntitle: x\n---\nsome text #record here\n");
  assert.equal(inline.record(NEW), true);
  const none = obsidianProbe(appWithoutCache(NEW), () => true, tagId, () => "---\ntags: [other]\n---\n#recording is not it\n");
  assert.equal(none.record(NEW), false);
});

test("#679 empty cache — a non-markdown file is not read", () => {
  let reads = 0;
  const probe = obsidianProbe(appWithoutCache("Views/x.base"), () => true, undefined, () => { reads++; return "record: true\n"; });
  assert.equal(probe.record("Views/x.base"), undefined);
  assert.equal(reads, 0);
});

test("#679 the default reader reads through the adapter's full path", async () => {
  const os = await import("node:os");
  const fsm = await import("node:fs");
  const pathm = await import("node:path");
  const dir = fsm.mkdtempSync(pathm.join(os.tmpdir(), "vmcp-679-"));
  try {
    fsm.mkdirSync(pathm.join(dir, "Notes"));
    fsm.writeFileSync(pathm.join(dir, NEW), "---\nrecord: true\n---\nbody\n");
    const app = appWithoutCache(NEW);
    app.vault.adapter = { getFullPath: (p) => pathm.join(dir, p) };
    assert.equal(obsidianProbe(app, () => true).record(NEW), true);
    const noAdapter = appWithoutCache(NEW);
    assert.equal(obsidianProbe(noAdapter, () => true).record(NEW), undefined, "no adapter path: unreadable, fail open");
  } finally {
    fsm.rmSync(dir, { recursive: true, force: true });
  }
});

test("#679 empty cache — tags as Obsidian reads them: a `Tags:` key and `**#record**` count", () => {
  const tagId = () => ({ enabled: true, method: "tag", property: "record", value: "true", tag: "record" });
  const upper = obsidianProbe(appWithoutCache(NEW), () => true, tagId, () => "---\nTags: [record]\n---\nbody\n");
  assert.equal(upper.record(NEW), true);
  const bold = obsidianProbe(appWithoutCache(NEW), () => true, tagId, () => "---\ntitle: x\n---\nsee **#record** here\n");
  assert.equal(bold.record(NEW), true);
});
