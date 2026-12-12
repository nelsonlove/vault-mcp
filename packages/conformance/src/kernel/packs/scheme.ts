// packs/scheme.ts — the scheme rule pack: adapts kernel/scheme/findings.ts's
// pure `schemeFindings` to the canonical Finding shape, one run per configured
// scheme instance.
//
// Mapping (the frozen contract): a SchemeFinding {code, path, detail} becomes
// { script: "scheme_findings", check: code, target: path, kind: "" }. The
// (code, path) pair is already unique per finding — duplicate_address emits one
// finding per extra claimant path — so no `kind` discriminant is needed. The
// finding logic lives in the module; this only re-homes the output.
//
// worker-3 authored kernel/scheme/findings.ts; this adapter is the agreed
// `--pack scheme` slot on the RulePack interface.

import { schemeFindings } from "@vault-mcp/core";
import type { SchemeFinding, SchemeInstance } from "@vault-mcp/core";
import { makeFinding, type Finding, type FindingMeta } from "../finding.js";
import type { RulePack, VaultSnapshot } from "../rule-pack.js";

export const SCHEME_PACK_ID = "scheme_findings";

/** The finding contract per scheme code (#663). Keyed by the kernel's code union. */
export const SCHEME_META: Record<SchemeFinding["code"], FindingMeta> = {
  misfiled: { basis: "A note sits in the folder its address names.", class: "physical-location", severity: "warning" },
  duplicate_address: { basis: "An address belongs to one note.", class: "reference", severity: "error" },
  malformed_name: { basis: "A note's name follows its scheme's address pattern.", class: "physical-location", severity: "warning" },
  unaddressed: { basis: "A note in an addressed scope carries an address.", class: "physical-location", severity: "info" },
  name_colon: { basis: "A file name contains no colon.", class: "physical-location", severity: "warning" },
  name_trailing_space: { basis: "A file name has no trailing space.", class: "physical-location", severity: "warning" },
};

export function schemePack(instances: SchemeInstance[]): RulePack {
  return {
    id: SCHEME_PACK_ID,
    run(snapshot: VaultSnapshot): Finding[] {
      const out: Finding[] = [];
      for (const instance of instances) {
        for (const f of schemeFindings(instance, snapshot.paths)) {
          const finding = makeFinding(
            { script: SCHEME_PACK_ID, check: f.code, target: f.path, kind: "", detail: f.detail },
            SCHEME_META[f.code] as FindingMeta | undefined,
          );
          // A misfiled note whose address names exactly one folder, with that slot free (the kernel sets
          // `moveTo` only then): the fix is named, never applied.
          if (f.code === "misfiled" && f.moveTo) {
            const folder = f.moveTo.slice(0, f.moveTo.lastIndexOf("/"));
            finding.repair = {
              authority: `scheme '${instance.id}': the note's address names exactly one folder, '${folder}'`,
              change: { op: "move", path: f.path, to: f.moveTo },
            };
          }
          out.push(finding);
        }
      }
      return out;
    },
  };
}
