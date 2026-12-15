/**
 * move-scan-bytes.test.mjs — the byte prefilter of a move's vault scan (#675).
 *
 * A move looks at every note for the moved note's name. Reading each note as a
 * string to lower-case it allocated about 2 GB per move on a 24,000-note vault,
 * so the scan now tests the note's BYTES and reads as text only the notes that
 * may name the note. The one property that matters: a note whose lower-cased
 * text holds a needle is never skipped.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { installObsidianStub, TFile } from "./obsidian-stub.mjs";

installObsidianStub();
const { probeOf, bytesHold, needles, TextCache, hasTextLinkers } = await import("../src/mcp/move-with-links.ts");

const enc = (s) => new TextEncoder().encode(s);
const ascii = (u8) => String.fromCharCode(...u8);

/** What the scan did before #675, for one needle: the truth the prefilter must never contradict. */
const textHolds = (text, name) => needles(name).some((n) => text.toLowerCase().includes(n));
/** What the prefilter says for a name: true = "read the text". */
function bytesSay(text, name) {
  const probes = needles(name).map(probeOf);
  if (probes.some((p) => p === null)) return true;
  const found = bytesHold(enc(text), probes);
  return found === null || found.some(Boolean);
}

describe("probeOf", () => {
  test("the longest ASCII run of the needle", () => {
    assert.equal(ascii(probeOf("café notes")), " notes");
    assert.equal(ascii(probeOf("plain name")), "plain name");
    assert.equal(ascii(probeOf("a%20long%20name")), "a%20long%20name");
  });
  test("no run of three ASCII bytes: null", () => {
    assert.equal(probeOf("日本語"), null);
    assert.equal(probeOf("éa"), null);
    assert.equal(probeOf("ab"), null);
  });
});

describe("bytesHold", () => {
  test("finds the probe in any ASCII case, at the start, the middle and the end", () => {
    const p = [probeOf("road map")];
    assert.deepEqual(bytesHold(enc("Road Map is here"), p), [true]);
    assert.deepEqual(bytesHold(enc("see [[ROAD MAP]]"), p), [true]);
    assert.deepEqual(bytesHold(enc("the road map"), p), [true]);
    assert.deepEqual(bytesHold(enc("the road  map"), p), [false]);
    assert.deepEqual(bytesHold(enc("road ma"), p), [false]);
    assert.deepEqual(bytesHold(enc(""), p), [false]);
  });
  test("a probe that starts with a non-letter, and a false start before the match", () => {
    assert.deepEqual(bytesHold(enc("x 2026 plan"), [probeOf("2026 plan")]), [true]);
    assert.deepEqual(bytesHold(enc("roroad map"), [probeOf("road map")]), [true]);
  });
  test("several probes are answered in order", () => {
    assert.deepEqual(bytesHold(enc("alpha and gamma"), [probeOf("alpha"), probeOf("beta"), probeOf("gamma")]), [true, false, true]);
  });
  test("a character whose lower case is an ASCII letter: bytes cannot decide", () => {
    assert.equal(bytesHold(enc("Kelvin"), [probeOf("kelvin")]), null); // KELVIN SIGN lower-cases to k
    assert.equal(bytesHold(enc("İstanbul"), [probeOf("istanbul")]), null); // dotted capital I lower-cases to i + mark
  });
  test("other text outside ASCII does not stop the scan", () => {
    assert.deepEqual(bytesHold(enc("résumé — see [[Road Map]] ✓"), [probeOf("road map")]), [true]);
    assert.deepEqual(bytesHold(enc("résumé — nothing ✓"), [probeOf("road map")]), [false]);
  });
});

describe("the prefilter never skips a note the text scan would read", () => {
  const namesToTry = ["Road Map", "café notes", "Ünïcode title here", "日本語", "K2 summit", "İstanbul trip", "a.b (c) [d]", "x", "100% done", "Tab\there"];
  const texts = [
    "", "nothing here", "[[Road Map]]", "[[road map|alias]]", "[x](Road%20Map.md)", "ROAD MAP", "roadmap",
    "[[café notes]]", "[[CAFÉ NOTES]]", "[[café notes]]", "[x](caf%C3%A9%20notes.md)",
    "[[Ünïcode title here]]", "[[ÜNÏCODE TITLE HERE]]", "[[日本語]]", "日本語 only",
    "[[K2 summit]]", "[[K2 summit]]", "[[k2 SUMMIT]]",
    "[[İstanbul trip]]", "[[i̇stanbul trip]]", "[[ISTANBUL TRIP]]",
    "[[a.b (c) [d]]]", "[[x]]", "[[100% done]]", "[x](100%25%20done.md)", "[[Tab\there]]",
    "long " + "filler ".repeat(500) + "[[Road Map]]", "emoji 🙂 then [[Road Map]] 🙂",
  ];
  test("for every name and every text, text-holds implies bytes-say-read", () => {
    let positives = 0;
    for (const name of namesToTry) {
      for (const text of texts) {
        if (!textHolds(text, name)) continue;
        positives++;
        assert.equal(bytesSay(text, name), true, `skipped: name ${JSON.stringify(name)} in text ${JSON.stringify(text.slice(0, 60))}`);
      }
    }
    assert.ok(positives >= 25, `the corpus must hold real matches (found ${positives})`);
  });
  test("and it does skip: an ASCII name that the text does not hold", () => {
    assert.equal(bytesSay("nothing here — résumé", "Road Map"), false);
  });
});

/** A small vault that counts how each note is read. */
function vault(files) {
  const reads = { text: [], bytes: [] };
  const tfiles = Object.keys(files).map((p, i) => { const f = new TFile(p); f.stat = { mtime: 1000 + i, size: files[p].length }; return f; });
  const byPath = new Map(tfiles.map((f) => [f.path, f]));
  const app = {
    vault: {
      getMarkdownFiles: () => [...byPath.values()],
      cachedRead: async (f) => { reads.text.push(f.path); return files[f.path]; },
      readBinary: async (f) => { reads.bytes.push(f.path); return enc(files[f.path]).buffer; },
    },
    metadataCache: {
      getFirstLinkpathDest: (lp) => byPath.get(lp) ?? byPath.get(`${lp}.md`) ?? [...byPath.values()].find((f) => f.path.replace(/\.md$/, "").split("/").pop().toLowerCase() === lp.toLowerCase()) ?? null,
    },
  };
  const write = (p, t) => { files[p] = t; const f = byPath.get(p); f.stat = { mtime: f.stat.mtime + 1, size: t.length }; };
  return { app, reads, byPath, write, files };
}

describe("TextCache.mayName", () => {
  test("only notes that may name the note are read as text", async () => {
    const v = vault({ "Target.md": "x", "a.md": "see [[Target]]", "b.md": "nothing", "c.md": "TARGET practice, no link", "d.md": "résumé only" });
    assert.equal(await hasTextLinkers(v.app, v.byPath.get("Target.md"), new TextCache(v.app)), true);
    assert.deepEqual(v.reads.text, ["a.md"]); // found at the first linker; b and d never became strings
    const v2 = vault({ "Target.md": "x", "b.md": "nothing", "c.md": "TARGET practice, no link", "d.md": "résumé only" });
    assert.equal(await hasTextLinkers(v2.app, v2.byPath.get("Target.md"), new TextCache(v2.app)), false);
    assert.deepEqual(v2.reads.text, ["c.md"]);
    assert.deepEqual(v2.reads.bytes.sort(), ["b.md", "c.md", "d.md"]);
  });

  test("one scan of the bytes serves every needle registered before it", async () => {
    const v = vault({ "a.md": "[[One]] and [[Two]]", "b.md": "[[Two]]", "c.md": "zzz" });
    const texts = new TextCache(v.app);
    const one = texts.register(needles("One"));
    const two = texts.register(needles("Two"));
    const files = v.app.vault.getMarkdownFiles();
    assert.deepEqual(await Promise.all(files.map((f) => texts.mayName(f, one))), [true, false, false]);
    assert.deepEqual(await Promise.all(files.map((f) => texts.mayName(f, two))), [true, true, false]);
    assert.equal(v.reads.bytes.length, 3, "each note's bytes are read once for both needles");
  });

  test("a needle registered after a scan makes the note be scanned again", async () => {
    const v = vault({ "a.md": "[[Late]]" });
    const texts = new TextCache(v.app);
    const f = v.byPath.get("a.md");
    assert.equal(await texts.mayName(f, texts.register(needles("Early"))), false);
    assert.equal(await texts.mayName(f, texts.register(needles("Late"))), true);
    assert.equal(v.reads.bytes.length, 2);
  });

  test("a note written after its scan is scanned again; forget and rename keep the answers right", async () => {
    const v = vault({ "a.md": "none", "b.md": "[[Name]]" });
    const texts = new TextCache(v.app);
    const keys = texts.register(needles("Name"));
    const a = v.byPath.get("a.md"), b = v.byPath.get("b.md");
    assert.equal(await texts.mayName(a, keys), false);
    v.write("a.md", "now [[Name]]");
    assert.equal(await texts.mayName(a, keys), true);
    assert.equal(await texts.mayName(b, keys), true);
    texts.rename("b.md", "moved.md"); b.path = "moved.md"; v.files["moved.md"] = v.files["b.md"];
    const before = v.reads.bytes.length;
    assert.equal(await texts.mayName(b, keys), true);
    assert.equal(v.reads.bytes.length, before, "a renamed note keeps its scan");
    texts.forget("moved.md");
    assert.equal(await texts.mayName(b, keys), true);
    assert.equal(v.reads.bytes.length, before + 1, "a forgotten note is scanned again");
  });

  test("a name with no ASCII run, or a vault that cannot read bytes: every note is read as text, as before", async () => {
    const v = vault({ "日本語.md": "x", "a.md": "[[日本語]]", "b.md": "none" });
    const texts = new TextCache(v.app);
    assert.equal(texts.register(needles("日本語")), null);
    assert.equal(await texts.mayName(v.byPath.get("b.md"), null), true);
    assert.equal(await hasTextLinkers(v.app, v.byPath.get("日本語.md"), texts), true);
    assert.equal(v.reads.bytes.length, 0);
    const w = vault({ "Target.md": "x", "b.md": "none" });
    delete w.app.vault.readBinary;
    assert.equal(await hasTextLinkers(w.app, w.byPath.get("Target.md"), new TextCache(w.app)), false);
    assert.deepEqual(w.reads.text, ["b.md"]);
  });
});
