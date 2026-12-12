/**
 * conformance-finding-contract.test.mjs — #663: every finding says four things
 * (basis, class, severity, disposition), and none of them is in the key.
 *
 * The key is the ratchet's identity against the accepted-debt baseline. If a
 * contract field leaked into it, every carried row would read CLEARED and come
 * back as NEW on the next run. So the first group pins key stability; the rest
 * pin that each pack and the engine fill the four fields with legal values.
 */

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  findingKey,
  makeFinding,
  FINDING_CLASSES,
  FINDING_SEVERITIES,
  FINDING_DISPOSITIONS,
} from "../src/kernel/finding.ts";
import { renderBaseline, ratchet } from "../src/kernel/ratchet.ts";
import { runEngine, ENGINE_ID, ENGINE_META } from "../src/kernel/engine.ts";
import { runConformance } from "../src/kernel/cli.ts";
import { buildDebtReport } from "../src/kernel/debt.ts";
import { VOCAB_META } from "../src/kernel/packs/vocab.ts";
import { SCHEME_META } from "../src/kernel/packs/scheme.ts";
import { STRUCTURE_META } from "../src/kernel/packs/structure.ts";
import { STE_META } from "../src/kernel/packs/ste.ts";
import { DRIFT_META, driftPack } from "../src/kernel/packs/drift.ts";
import { SHAPE_META } from "../src/kernel/packs/shape.ts";
import { portPack } from "../src/kernel/packs/port.ts";
import { LEGACY_CONVENTIONS_SEED as SEED } from "../src/kernel/vault-conventions.ts";

const CORE = { script: "vocab_findings", check: "unregistered_tag", target: "Notes/A.md", kind: "rogue", detail: "tag 'rogue' is not registered" };
const META = { basis: "A tag must be declared.", class: "instance", severity: "warning" };

function assertContract(f, where) {
  assert.equal(typeof f.basis, "string", `${where}: basis is a string`);
  assert.ok(f.basis.trim().length > 0, `${where}: basis is not empty`);
  assert.ok(FINDING_CLASSES.includes(f.class), `${where}: class '${f.class}' is one of the six`);
  assert.ok(FINDING_SEVERITIES.includes(f.severity), `${where}: severity '${f.severity}' is error, warning or info`);
  assert.ok(FINDING_DISPOSITIONS.includes(f.disposition), `${where}: disposition '${f.disposition}' is legal`);
}

describe("the contract fields are not in the key", () => {
  test("findingKey is the same with and without the contract fields", () => {
    const f = makeFinding(CORE, META);
    assert.equal(findingKey(f), findingKey(CORE));
    assert.equal(findingKey(f), "vocab_findings|unregistered_tag|Notes/A.md|rogue");
  });

  test("re-classing a check changes no key", () => {
    const a = makeFinding(CORE, META);
    const b = makeFinding(CORE, { basis: "Another statement.", class: "contract", severity: "error" }, "indeterminate");
    assert.equal(findingKey(a), findingKey(b));
  });

  test("the rendered baseline carries keys only, so its text does not change", () => {
    const f = makeFinding(CORE, META);
    assert.equal(renderBaseline([f]), renderBaseline([{ ...CORE, basis: "x", class: "reference", severity: "info", disposition: "failed" }]));
    assert.doesNotMatch(renderBaseline([f]), /instance|warning|nonconforming|A tag must/);
  });

  test("a baseline written before the contract still carries every finding", () => {
    const f = makeFinding(CORE, META);
    const r = ratchet([f], new Set([findingKey(CORE)]));
    assert.equal(r.carried, 1);
    assert.deepEqual(r.newKeys, []);
    assert.deepEqual(r.clearedKeys, []);
  });
});

describe("makeFinding", () => {
  test("a pack's finding is nonconforming by default", () => {
    assert.equal(makeFinding(CORE, META).disposition, "nonconforming");
  });

  test("it keeps the five computed fields and adds the four contract fields", () => {
    assert.deepEqual(makeFinding(CORE, META), { ...CORE, ...META, disposition: "nonconforming" });
  });
});

describe("every pack's table is legal", () => {
  for (const [name, table] of Object.entries({ VOCAB_META, SCHEME_META, STRUCTURE_META, STE_META, DRIFT_META, SHAPE_META, ENGINE_META })) {
    test(`${name}: every entry has a basis, one of the six classes and a legal severity`, () => {
      const entries = Object.entries(table);
      assert.ok(entries.length > 0);
      for (const [code, meta] of entries) assertContract({ ...meta, disposition: "nonconforming" }, `${name}.${code}`);
    });
  }

  test("the six classes are the six the rule names", () => {
    assert.deepEqual([...FINDING_CLASSES].sort(), ["contract", "implementation", "instance", "managed-state", "physical-location", "reference"]);
  });
});

describe("the engine's own findings", () => {
  test("a pack that throws is an implementation finding with the disposition failed", () => {
    const findings = runEngine([{ id: "broken", run: () => { throw new Error("boom"); } }], { notes: [], paths: [] });
    assert.equal(findings.length, 1);
    const [f] = findings;
    assert.equal(f.script, ENGINE_ID);
    assert.equal(f.check, "pack_error");
    assert.equal(f.class, "implementation");
    assert.equal(f.severity, "error");
    assert.equal(f.disposition, "failed");
    assertContract(f, "pack_error");
  });
});

describe("drift L takes its severity per key", () => {
  test("created is a warning and modified is info, as 00.92 says", () => {
    const text = "---\nuid: 0d9b3a2e-1c4f-4b7a-9e2d-3f5a6b7c8d9e\ntitle: X\n---\nbody\n";
    const snapshot = { notes: [], paths: ["A.md"], sources: [{ path: "A.md", text }], dirs: [], walkOrder: ["A.md"], files: ["A.md"] };
    const findings = driftPack({ ...SEED, systemRoot: "" }).run(snapshot).filter((f) => f.check === "L");
    const byKind = Object.fromEntries(findings.map((f) => [f.kind, f.severity]));
    assert.equal(byKind["created-missing"], "warning");
    assert.equal(byKind["modified-missing"], "info");
    for (const f of findings) assertContract(f, `drift L ${f.kind}`);
  });
});

describe("the port pack", () => {
  test("each pattern's hit is a reference finding", () => {
    const text = "We used Templater once.\n";
    const findings = portPack().run({ notes: [], paths: ["A.md"], sources: [{ path: "A.md", text }] });
    assert.ok(findings.length >= 1);
    for (const f of findings) {
      assert.equal(f.class, "reference");
      assertContract(f, `port ${f.check}`);
    }
  });
});

describe("a whole run over a fixture vault", () => {
  async function vault() {
    const root = await mkdtemp(path.join(tmpdir(), "conf-contract-"));
    await mkdir(path.join(root, "Notes"), { recursive: true });
    await writeFile(path.join(root, "Notes", "A.md"), "---\ntitle: A\ntags:\n  - rogue\n---\nWe used Templater once.\n");
    await writeFile(path.join(root, "Notes", "B.md"), "---\ntitle: B\n---\nbody\n");
    return root;
  }

  test("every finding of every pack, and of the engine, carries all four parts", async () => {
    const root = await vault();
    try {
      const res = await runConformance({
        root,
        conventions: SEED,
        baselineText: "",
        vocabularies: [{ id: "reg", provider: "blueprint", root: "Reg" }],
        schemes: [],
      });
      assert.ok(res.findings.length > 0, "the fixture produces findings");
      for (const f of res.findings) assertContract(f, findingKey(f));
      // The dead conventions of a fixture vault are indeterminate: the packs that read them did not run.
      const dead = res.findings.filter((f) => f.check === "dead_convention");
      assert.ok(dead.length > 0, "the fixture vault has dead conventions");
      for (const f of dead) assert.equal(f.disposition, "indeterminate");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a carried debt item carries its finding's basis, class and severity", async () => {
    const f = makeFinding(CORE, META);
    const report = buildDebtReport({
      live: [f],
      baselineKeys: new Set([findingKey(f)]),
      sidecar: { entries: {} },
      now: new Date("2026-11-28T00:00:00Z"),
    });
    assert.equal(report.items.length, 1);
    assert.equal(report.items[0].basis, META.basis);
    assert.equal(report.items[0].class, "instance");
    assert.equal(report.items[0].severity, "warning");
    assert.equal(report.items[0].disposition, "nonconforming");
  });

  test("a code with no table entry degrades that one finding, never its pack", () => {
    const f = makeFinding({ ...CORE, check: "from_a_js_provider" }, undefined);
    assertContract(f, "unclassified");
    assert.equal(f.disposition, "indeterminate");
    assert.equal(f.class, "implementation");
    assert.equal(findingKey(f), "vocab_findings|from_a_js_provider|Notes/A.md|rogue");
  });
});

describe("the repair field (#663 step 3, Nelson's B: the fix is named, never applied)", () => {
  test("a misfiled note whose address names one free folder carries the move as its repair", async () => {
    const { schemePack } = await import("../src/kernel/packs/scheme.ts");
    const { makeRegistry } = await import("@vault-mcp/core");
    const instances = makeRegistry([{ id: "jd", provider: "johnny-decimal" }]).instances();
    const paths = ["00-09 System/06 Agent tooling/06.11 A.md", "00-09 System/Inbox/06.20 Oops.md"];
    const fs = schemePack(instances).run({ notes: [], paths });
    const f = fs.find((x) => x.check === "misfiled");
    assert.ok(f, "reported misfiled");
    assert.deepEqual(f.repair.change, { op: "move", path: "00-09 System/Inbox/06.20 Oops.md", to: "00-09 System/06 Agent tooling/06.20 Oops.md" });
    assert.match(f.repair.authority, /scheme 'jd'.*exactly one folder, '00-09 System\/06 Agent tooling'/);
    assert.equal(findingKey(f), "scheme_findings|misfiled|00-09 System/Inbox/06.20 Oops.md|", "the repair is not in the key");
    for (const other of fs.filter((x) => x !== f)) assert.equal(other.repair, undefined, other.check);
  });

  test("two folders claiming the category: the note is misfiled, and no repair is offered", async () => {
    const { schemePack } = await import("../src/kernel/packs/scheme.ts");
    const { makeRegistry } = await import("@vault-mcp/core");
    const instances = makeRegistry([{ id: "jd", provider: "johnny-decimal" }]).instances();
    const paths = ["00-09 System/06 Agent tooling/06.11 A.md", "00-09 System/06 Misfiled/06.20 Oops.md"];
    const f = schemePack(instances).run({ notes: [], paths }).find((x) => x.check === "misfiled");
    assert.ok(f);
    assert.equal(f.repair, undefined);
  });

  test("a debt item carries its live finding's repair", () => {
    const repair = { authority: "x", change: { op: "move", path: "a.md", to: "b/a.md" } };
    const f = { ...makeFinding(CORE, META), repair };
    const report = buildDebtReport({ live: [f], baselineKeys: new Set([findingKey(f)]), sidecar: { entries: {} }, now: new Date("2026-12-12T00:00:00Z") });
    assert.deepEqual(report.items[0].repair, repair);
  });
});
