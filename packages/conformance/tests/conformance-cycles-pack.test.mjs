/**
 * conformance-cycles-pack.test.mjs — #663 part 2: transclusion cycles and
 * redirect cycles are reported; a plain pair of notes that link to each other
 * is not (a semantic cycle is allowed).
 */

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { cyclesPack, CYCLES_PACK_ID, makeResolver, cyclicComponents } from "../src/kernel/packs/cycles.ts";
import { findingKey, FINDING_CLASSES } from "../src/kernel/finding.ts";
import { runEngine, ENGINE_ID } from "../src/kernel/engine.ts";

/** A snapshot from { path: text } (frontmatter parsed only for `type` and simple `key: value` lines, enough for these tests). */
function snap(files) {
  const sources = Object.entries(files).map(([path, text]) => ({ path, text }));
  const notes = sources.map(({ path, text }) => {
    const m = text.match(/^---\n([\s\S]*?)\n---\n/);
    const frontmatter = {};
    if (m) for (const line of m[1].split("\n")) {
      const kv = line.match(/^([A-Za-z_-]+):\s*(.*)$/);
      if (kv) frontmatter[kv[1]] = kv[2].replace(/^"(.*)"$/, "$1");
    }
    return { path, frontmatter };
  });
  return { notes, paths: Object.keys(files), sources };
}

const run = (files, rules) => cyclesPack(rules).run(snap(files));
const keys = (fs) => fs.map(findingKey).sort();

describe("transclusion cycles", () => {
  test("two notes that embed each other are one cycle, keyed on the set", () => {
    const fs = run({ "A.md": "![[B]]\n", "B.md": "![[A]]\n" });
    assert.deepEqual(keys(fs), ["link_cycles|transclusion_cycle|A.md|A.md -> B.md"]);
    const [f] = fs;
    assert.equal(f.class, "reference");
    assert.equal(f.severity, "error");
    assert.equal(f.disposition, "nonconforming");
    assert.ok(f.basis.length > 0);
    assert.ok(FINDING_CLASSES.includes(f.class));
  });

  test("two notes that only LINK to each other are no finding (a semantic cycle is allowed)", () => {
    assert.deepEqual(run({ "A.md": "See [[B]].\n", "B.md": "See [[A]].\n" }), []);
  });

  test("a note that embeds itself is a cycle of one", () => {
    assert.deepEqual(keys(run({ "A.md": "Intro\n\n![[A]]\n" })), ["link_cycles|transclusion_cycle|A.md|A.md"]);
  });

  test("a longer loop is one finding with every member", () => {
    const fs = run({ "C.md": "![[A]]\n", "A.md": "![[B]]\n", "B.md": "![[C]]\n", "D.md": "![[A]]\n" });
    assert.deepEqual(keys(fs), ["link_cycles|transclusion_cycle|A.md|A.md -> B.md -> C.md"], "D only feeds the loop and is not in it");
  });

  test("the key does not depend on the order the notes are read in", () => {
    const files = { "A.md": "![[B]]\n", "B.md": "![[C]]\n", "C.md": "![[A]]\n" };
    const reversed = Object.fromEntries(Object.entries(files).reverse());
    assert.deepEqual(keys(run(files)), keys(run(reversed)));
  });

  test("a section embed is a loop only when the section shown holds the embed back", () => {
    const other = {
      "A.md": "![[B#One]]\n",
      "B.md": "# B\n\n## One\n\nplain text\n\n## Two\n\n![[A]]\n",
    };
    assert.deepEqual(run(other), [], "A shows B's section One; B's section Two embeds A: no loop");
    const same = {
      "A.md": "![[B#One]]\n",
      "B.md": "# B\n\n## One\n\n![[A]]\n\n## Two\n\ntext\n",
    };
    assert.deepEqual(keys(run(same)), ["link_cycles|transclusion_cycle|A.md|A.md -> B.md#One"]);
  });

  test("a heading section holds its subsections", () => {
    const fs = run({ "A.md": "![[B#One]]\n", "B.md": "## One\n\n### Sub\n\n![[A]]\n\n## Two\n" });
    assert.deepEqual(keys(fs), ["link_cycles|transclusion_cycle|A.md|A.md -> B.md#One"]);
  });

  test("a same-note embed of the section it sits in is a cycle", () => {
    assert.deepEqual(keys(run({ "A.md": "## H\n\n![[#H]]\n" })), ["link_cycles|transclusion_cycle|A.md#H|A.md#H"]);
    assert.deepEqual(run({ "A.md": "## H\n\ntext\n\n## K\n\n![[#H]]\n" }), [], "K shows H; H does not show K");
  });

  test("a block embed is a loop only when the block holds the embed back", () => {
    const loop = { "A.md": "![[B#^blk]]\n", "B.md": "para line ![[A]] ^blk\n\nother\n" };
    assert.deepEqual(keys(run(loop)), ["link_cycles|transclusion_cycle|A.md|A.md -> B.md#^blk"]);
    const none = { "A.md": "![[B#^blk]]\n", "B.md": "para line ^blk\n\n![[A]]\n" };
    assert.deepEqual(run(none), []);
  });

  test("an embed inside code is not an embed", () => {
    assert.deepEqual(run({ "A.md": "```\n![[B]]\n```\n", "B.md": "![[A]]\n" }), []);
    assert.deepEqual(run({ "A.md": "Use `![[B]]` to embed.\n", "B.md": "![[A]]\n" }), []);
  });

  test("an image embed is not a note embed", () => {
    assert.deepEqual(run({ "A.md": "![[A.png]]\n", "A.png": "" }), []);
  });

  test("an embed with an alias still resolves", () => {
    assert.equal(run({ "A.md": "![[B|shown]]\n", "B.md": "![[A]]\n" }).length, 1);
  });

  test("a name two notes share resolves as Obsidian picks: the linking note's own folder first (#666 review 1)", () => {
    const fs = run({ "d/A.md": "![[B]]\n", "d/B.md": "![[A]]\n", "e/B.md": "text\n" });
    assert.deepEqual(keys(fs), ["link_cycles|transclusion_cycle|d/A.md|d/A.md -> d/B.md"]);
  });

  test("a shared name outside the linking note's folder goes to the shortest path, then the first by path", () => {
    assert.deepEqual(keys(run({ "A.md": "![[B]]\n", "B.md": "![[A]]\n", "deep/er/B.md": "text\n" })), ["link_cycles|transclusion_cycle|A.md|A.md -> B.md"]);
    assert.deepEqual(keys(run({ "A.md": "![[B]]\n", "x/B.md": "![[A]]\n", "y/B.md": "text\n" })), ["link_cycles|transclusion_cycle|A.md|A.md -> x/B.md"]);
  });

  test("a note under a dot folder never wins a link", () => {
    const fs = run({ "A.md": "![[B]]\n", "B.md": "![[A]]\n", ".hidden/B.md": "x\n" });
    assert.equal(fs.length, 1);
  });

  test("an embed inside a comment is not an embed (#666 review 1)", () => {
    for (const a of ["%% ![[B]] %%\n", "<!-- ![[B]] -->\n", "%%\n![[B]]\n%%\n", "<!--\n![[B]]\n-->\n"]) {
      assert.deepEqual(run({ "A.md": a, "B.md": "![[A]]\n" }), [], JSON.stringify(a));
    }
    assert.equal(run({ "A.md": "%% note %% ![[B]]\n", "B.md": "![[A]]\n" }).length, 1, "text after a closed comment still counts");
  });

  test("a fence inside a callout and a double-backtick span are code", () => {
    assert.deepEqual(run({ "A.md": "> [!example]\n> ```\n> ![[B]]\n> ```\n", "B.md": "![[A]]\n" }), []);
    assert.deepEqual(run({ "A.md": "Write ``![[B]]`` to embed.\n", "B.md": "![[A]]\n" }), []);
  });

  test("the table form ![[Note\\|alias]] resolves", () => {
    assert.equal(run({ "A.md": "| ![[B\\|b]] |\n", "B.md": "![[A]]\n" }).length, 1);
  });

  test("a heading link matches a heading with punctuation Obsidian drops", () => {
    const fs = run({ "A.md": "![[B#Rule 1 Scope]]\n", "B.md": "## Rule 1: Scope\n\n![[A]]\n" });
    assert.equal(fs.length, 1);
  });

  test("a block id on a list item covers its nested children", () => {
    const fs = run({ "A.md": "![[B#^x]]\n", "B.md": "- item ^x\n  - child ![[A]]\n- other\n" });
    assert.equal(fs.length, 1);
    assert.deepEqual(run({ "A.md": "![[B#^x]]\n", "B.md": "- item ^x\n- sibling ![[A]]\n" }), [], "a sibling is not a child");
  });

  test("a fence-looking line inside a code fence does not close it (#666 review 2)", () => {
    assert.deepEqual(run({ "A.md": "```md\n> ```js\n> ![[B]]\n> ```\n```\n", "B.md": "![[A]]\n" }), []);
    assert.deepEqual(run({ "A.md": "```md\n```js\n![[B]]\n```\n", "B.md": "![[A]]\n" }), []);
  });

  test("a fence opened in a callout closes with the callout", () => {
    assert.equal(run({ "A.md": "> ```\n> code\n\nafter\n\n![[B]]\n", "B.md": "![[A]]\n" }).length, 1);
  });

  test("an unclosed <!-- in the middle of a line is text", () => {
    assert.equal(run({ "A.md": "Type <!-- to start a comment.\n\n![[B]]\n", "B.md": "![[A]]\n" }).length, 1);
  });

  test("headings that differ only inside code keep their own sections (#666 review 3: a positive case too)", () => {
    assert.deepEqual(run({ "A.md": "![[B#Use `b` here]]\n", "B.md": "## Use `a` here\n\n![[A]]\n\n## Use `b` here\n\ntext\n" }), [], "the `b` section does not embed A");
    const loop = run({ "A.md": "![[B#Use `b` here]]\n", "B.md": "## Use `a` here\n\ntext\n\n## Use `b` here\n\n![[A]]\n" });
    assert.deepEqual(keys(loop), ["link_cycles|transclusion_cycle|A.md|A.md -> B.md#Use `b` here"], "the `b` section embeds A: a loop");
  });

  test("round 3: a callout list item's sibling is not part of its block", () => {
    assert.deepEqual(run({ "A.md": "![[B#^x]]\n", "B.md": "> - item ^x\n> - sibling ![[A]]\n" }), []);
  });

  test("round 3: an id in the middle of a paragraph names no block", () => {
    assert.deepEqual(run({ "A.md": "![[B#^x]]\n", "B.md": "line ^x\nmore ![[A]]\n" }), []);
  });

  test("round 3: an embed after a comment block's closing %% counts", () => {
    assert.equal(run({ "A.md": "![[B]]\n", "B.md": "%%\nhidden\n%% ![[A]]\n" }).length, 1);
  });

  test("round 3: a comment opened mid-line hides to its close within the paragraph", () => {
    assert.deepEqual(run({ "A.md": "![[B]]\n", "B.md": "text <!-- note\n![[A]]\n-->\n" }), []);
    assert.deepEqual(run({ "A.md": "![[B]]\n", "B.md": "text %% note\n![[A]]\n%%\n" }), []);
    assert.equal(run({ "A.md": "![[B]]\n", "B.md": "text <!-- never closed\n\n![[A]]\n" }).length, 1, "the carry ends at the paragraph");
  });

  test("round 3: a relative link resolves exactly or not at all", () => {
    assert.deepEqual(run({ "x/A.md": "![[./B]]\n", "z/x/B.md": "![[x/A]]\n" }), []);
  });

  test("round 3: block ids compare without regard to case", () => {
    assert.equal(run({ "A.md": "![[B#^ABC]]\n", "B.md": "x ![[A]] ^abc\n" }).length, 1);
  });

  test("round 3: a loose list's child after a blank line is part of the item", () => {
    assert.equal(run({ "A.md": "![[B#^x]]\n", "B.md": "- item ^x\n\n  - child ![[A]]\n" }).length, 1);
  });

  test("a relative link resolves from the linking note's folder", () => {
    const fs = run({ "x/A.md": "![[../y/B]]\n", "y/B.md": "![[../x/A]]\n" });
    assert.deepEqual(keys(fs), ["link_cycles|transclusion_cycle|x/A.md|x/A.md -> y/B.md"]);
    assert.equal(run({ "x/A.md": "![[./B]]\n", "x/B.md": "![[A]]\n" }).length, 1);
  });

  test("a redirect stub whose link sits in a table resolves", () => {
    const files = { "A.md": "---\ntype: Meta/Redirect\n---\n| [[B\\|b]] |\n", "B.md": "---\ntype: Meta/Redirect\n---\nSee [[A]]\n" };
    assert.equal(run(files, { keys: [], types: ["Meta/Redirect"], patterns: [] }).length, 1);
  });

  test("a standalone block id names the block above it", () => {
    assert.equal(run({ "A.md": "![[B#^q]]\n", "B.md": "> quote ![[A]]\n\n^q\n" }).length, 1);
    assert.equal(run({ "A.md": "![[B#^t]]\n", "B.md": "| a | b |\n| - | - |\n| ![[A]] | x |\n\n^t\n" }).length, 1);
  });

  test("a path link resolves to its note", () => {
    const fs = run({ "A.md": "![[x/B]]\n", "x/B.md": "![[A]]\n", "y/B.md": "text\n" });
    assert.deepEqual(keys(fs), ["link_cycles|transclusion_cycle|A.md|A.md -> x/B.md"]);
  });

  test("frontmatter is not body", () => {
    assert.deepEqual(run({ "A.md": "---\nnote: \"![[A]]\"\n---\nbody\n" }), []);
  });
});

describe("redirect cycles", () => {
  test("with no redirect rule configured, no redirect is seen", () => {
    assert.deepEqual(run({ "A.md": "---\nredirect-to: \"[[B]]\"\n---\n", "B.md": "---\nredirect-to: \"[[A]]\"\n---\n" }), []);
  });

  test("a key rule: two notes that redirect to each other are a cycle", () => {
    const files = { "A.md": "---\nredirect-to: \"[[B]]\"\n---\n", "B.md": "---\nredirect-to: \"[[A]]\"\n---\n", "C.md": "---\nredirect-to: \"[[A]]\"\n---\n" };
    const fs = run(files, { keys: ["redirect-to"], types: [], patterns: [] });
    assert.deepEqual(keys(fs), ["link_cycles|redirect_cycle|A.md|A.md -> B.md"]);
    assert.equal(fs[0].class, "reference");
  });

  test("a type rule: a stub's first body link is its target", () => {
    const files = {
      "A.md": "---\ntype: Meta/Redirect\n---\n**See [[B]]**\n",
      "B.md": "---\ntype: Meta/Redirect\n---\nMoved: see [[A]] and [[C]].\n",
      "C.md": "text\n",
    };
    assert.deepEqual(keys(run(files, { keys: [], types: ["Meta/Redirect"], patterns: [] })), ["link_cycles|redirect_cycle|A.md|A.md -> B.md"]);
  });

  test("a pattern rule: the first capture group is the target", () => {
    const files = {
      "A.md": "# A\n\n> [!info] Superseded by [[B]]\n",
      "B.md": "# B\n\n> [!info] Superseded by [[A]]\n",
    };
    const rules = { keys: [], types: [], patterns: ["^> \\[!info\\] Superseded by (\\[\\[[^\\]]+\\]\\])"] };
    assert.deepEqual(keys(run(files, rules)), ["link_cycles|redirect_cycle|A.md|A.md -> B.md"]);
  });

  test("a chain that ends is no finding", () => {
    const files = { "A.md": "---\nredirect-to: \"[[B]]\"\n---\n", "B.md": "---\nredirect-to: \"[[C]]\"\n---\n", "C.md": "the end\n" };
    assert.deepEqual(run(files, { keys: ["redirect-to"], types: [], patterns: [] }), []);
  });

  test("a redirect to a heading is a redirect to its note", () => {
    const files = { "A.md": "---\nredirect-to: \"[[B#Part]]\"\n---\n", "B.md": "---\nredirect-to: \"[[A]]\"\n---\n" };
    assert.equal(run(files, { keys: ["redirect-to"], types: [], patterns: [] }).length, 1);
  });

  test("a bad pattern makes the pack fail loudly, never skip", () => {
    const pack = cyclesPack({ keys: [], types: [], patterns: ["(unclosed"] });
    const fs = runEngine([pack], snap({ "A.md": "x\n" }));
    assert.equal(fs.length, 1);
    assert.equal(fs[0].script, ENGINE_ID);
    assert.equal(fs[0].target, CYCLES_PACK_ID);
    assert.equal(fs[0].disposition, "failed");
    const noGroup = runEngine([cyclesPack({ keys: [], types: [], patterns: ["Superseded"] })], snap({ "A.md": "x\n" }));
    assert.match(noGroup[0].detail, /no capture group/);
    const trailing = runEngine([cyclesPack({ keys: [], types: [], patterns: ["(x)\\"] })], snap({ "A.md": "x\n" }));
    assert.match(trailing[0].detail, /not a valid regular expression/, "a pattern ending in a backslash is invalid, not group-less");
  });
});

describe("helpers", () => {
  test("makeResolver: exact path, path ending, unique basename; ambiguity and absence resolve to nothing", () => {
    const r = makeResolver(["a/One.md", "b/Two.md", "c/Two.md", "Img.png"]);
    assert.equal(r("One"), "a/One.md");
    assert.equal(r("a/One.md"), "a/One.md");
    assert.equal(r("one"), "a/One.md", "case does not matter");
    assert.equal(r("Two"), "b/Two.md", "two notes named Two, the same length: the first by path");
    assert.equal(r("Two", "c/Here.md"), "c/Two.md", "the linking note's own folder wins");
    assert.equal(r("b/Two"), "b/Two.md");
    assert.equal(r("Img"), undefined, "not a note");
    assert.equal(r("Nope"), undefined);
  });

  test("the resolver serves a large vault: same-named notes, every link resolved", () => {
    const paths = Array.from({ length: 25000 }, (_, i) => `f${i % 50}/Note ${i % 500}.md`);
    const r = makeResolver(paths);
    for (let i = 0; i < 500; i++) assert.ok(r(`Note ${i}`, `f${i % 50}/x.md`));
    assert.equal(r("Note 7", "f7/x.md"), "f7/Note 7.md", "the same folder wins among 50 copies");
  });

  test("cyclicComponents: components of two or more, and self-loops, and nothing else", () => {
    const g = new Map([["a", new Set(["b"])], ["b", new Set(["a"])], ["c", new Set(["c"])], ["d", new Set(["a"])]]);
    assert.deepEqual(cyclicComponents(g).map((c) => c.join(",")).sort(), ["a,b", "c"]);
  });

  test("cyclicComponents does not recurse: a long chain does not overflow the stack", () => {
    const g = new Map();
    for (let i = 0; i < 20000; i++) g.set(`n${i}`, new Set([`n${i + 1}`]));
    g.set("n20000", new Set(["n0"]));
    const comps = cyclicComponents(g);
    assert.equal(comps.length, 1);
    assert.equal(comps[0].length, 20001);
  });

  test("the pack needs the snapshot's sources", () => {
    const fs = runEngine([cyclesPack()], { notes: [], paths: [] });
    assert.equal(fs[0].check, "pack_error");
  });
});

describe("the pack in a whole run", () => {
  test("runConformance runs link_cycles with the conventions' redirect rules", async () => {
    const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const path = (await import("node:path")).default;
    const { runConformance } = await import("../src/kernel/cli.ts");
    const { EMPTY_VAULT_CONVENTIONS } = await import("../src/kernel/vault-conventions.ts");
    const root = await mkdtemp(path.join(tmpdir(), "conf-cycles-"));
    try {
      await writeFile(path.join(root, "A.md"), "---\ntitle: A\nredirect-to: \"[[B]]\"\n---\n![[B]]\n");
      await writeFile(path.join(root, "B.md"), "---\ntitle: B\nredirect-to: \"[[A]]\"\n---\n![[A]]\n");
      const res = await runConformance({
        root,
        conventions: { ...EMPTY_VAULT_CONVENTIONS, redirectKeys: ["redirect-to"] },
        baselineText: "",
        vocabularies: [],
        schemes: [],
        legacyPacks: false,
      });
      const cycles = res.findings.filter((f) => f.script === CYCLES_PACK_ID).map(findingKey).sort();
      assert.deepEqual(cycles, ["link_cycles|redirect_cycle|A.md|A.md -> B.md", "link_cycles|transclusion_cycle|A.md|A.md -> B.md"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("list-item blocks inside a callout", () => {
  test("a child under a callout list item belongs to the item's block (#666 review 2)", () => {
    assert.equal(run({ "A.md": "![[B#^x]]\n", "B.md": "> - item ^x\n>   - child ![[A]]\n" }).length, 1);
  });
});

describe("found on the real vault", () => {
  test("an empty ![[ ]] (here inside an image's alt text) is no embed, not a self-embed", () => {
    assert.deepEqual(run({ "A.md": "![Embed a base with ![[ ]] notation.](https://example.com/x.jpg)\n" }), []);
    assert.deepEqual(run({ "A.md": "![[#]]\n" }), []);
  });
});
