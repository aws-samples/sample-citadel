/**
 * CLASS test (decision 60f1fad5 follow-up): every EventBridge detail-type
 * emitted anywhere in backend/src or arbiter must have at least one rule
 * targeting a consumer in the synthesized templates — an emitted event with
 * no deployed rule silently stalls forever (exactly what
 * `governance.eval.case.judge.requested` was doing before this change).
 *
 * Discovery is intentionally literal-string-based (grep over `emitGovernance
 * Event("...")` and `DetailType: "..."` call sites in non-test source), not
 * full type-flow analysis — a handful of TS resolvers build `detailType` via
 * a local `emitEvent(eventType: string, ...)` wrapper whose `eventType` is
 * itself a caller-supplied string; tracing every call site of those wrappers
 * is out of scope here and would require a much larger refactor to make
 * statically discoverable (binding the string literal to the constant at the
 * call site). What this test DOES cover: every detail-type that appears as a
 * literal string in an event-emission call — which is how
 * `governance.eval.case.judge.requested` itself is emitted
 * (`eval-case-scorer.ts`/`eval-sample-scorer.ts`) and would have caught this
 * exact gap.
 *
 * ALLOWLIST: eight detail-types are emitted with no EventBridge rule in
 * `backend/lib`: `governance.eval.baseline.designated`,
 * `governance.eval.comparison.completed`, `governance.eval.run.started`,
 * `governance.eval.suite.frozen`, `governance.eval.seed.heal.blocked`,
 * `governance.authority-graph-history.config.changed`,
 * `document.ingestion.failed` and `pdf.created`. The emit sites stay, and
 * docs/EVENTBRIDGE_CATALOG.md records each one ("Events Defined, Not Yet
 * Consumed": source, emitter, payload, intended consumer).
 * The "catalog and allowlist agree" suite fails when an allowlisted event has
 * no catalog entry or a catalog entry is not allowlisted, so the two cannot
 * drift. Adding a consumer for one of them is a distinct piece of work: remove
 * its allowlist entry and update its catalog entry in the same change.
 * `System-Task` is allowlisted too but is not an event (a local-dev fixture).
 *
 * Mirrors dlq-coverage-structural.test.ts's synth-dependent, skip-when-
 * absent convention (run `cdk synth --all` first).
 */
import * as fs from "fs";
import * as path from "path";
import { guardCdkOutInCi } from "../../test/helpers/cdk-out-guard";

const ENV = process.env.SPLIT_GATES_ENV ?? "dev";
const CDK_OUT = path.resolve(__dirname, "..", "..", "cdk.out");
const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");

const STACK_NAMES = [
  `citadel-arbiter-${ENV}`,
  `citadel-backend-${ENV}`,
  `citadel-telemetry-${ENV}`,
  `citadel-governance-${ENV}`,
  `citadel-registry-${ENV}`,
  `citadel-projects-${ENV}`,
  `citadel-services-${ENV}`,
  `citadel-gateway-${ENV}`,
  `citadel-frontend-${ENV}`,
];

// Emitted detail-types that no deployed rule consumes. They are kept, and
// docs/EVENTBRIDGE_CATALOG.md records each under "Events Defined, Not Yet
// Consumed" with its emitter, payload and intended consumer. The "catalog and allowlist agree" suite below fails when
// the two lists differ. `System-Task` is the one entry that is not an event.
const CATALOGED_REASON =
  "documented in EVENTBRIDGE_CATALOG.md as defined, not yet consumed";
const ALLOWLIST: Record<string, string> = {
  "governance.eval.baseline.designated": CATALOGED_REASON,
  "governance.eval.comparison.completed": CATALOGED_REASON,
  "governance.eval.run.started": CATALOGED_REASON,
  "governance.eval.suite.frozen": CATALOGED_REASON,
  "governance.eval.seed.heal.blocked": CATALOGED_REASON,
  "governance.authority-graph-history.config.changed": CATALOGED_REASON,
  "System-Task":
    "Appears only in arbiter/supervisor/index.py's `if __name__ == " +
    "'__main__'` local-dev test-harness fixture (invoking handler() " +
    "directly with a hand-built event for manual testing), never emitted " +
    "via a real PutEvents call in production code. The production path " +
    'matches on source="task.request" (TaskRequestRule, source-only ' +
    "pattern), which this test already treats as covered. Noted in " +
    "EVENTBRIDGE_CATALOG.md under the same heading as the events.",
  "document.ingestion.failed": CATALOGED_REASON,
  "pdf.created": CATALOGED_REASON,
};

interface CfnResource {
  Type: string;
  Properties?: Record<string, unknown>;
}
interface CfnTemplate {
  Resources: Record<string, CfnResource>;
}

function loadTemplate(stackName: string): CfnTemplate | undefined {
  const p = path.join(CDK_OUT, `${stackName}.template.json`);
  if (!fs.existsSync(p)) return undefined;
  return JSON.parse(fs.readFileSync(p, "utf-8")) as CfnTemplate;
}

/** Every literal detail-type string matched by any `EventPattern` across all templates. */
function discoverRuleDetailTypes(templates: CfnTemplate[]): Set<string> {
  const found = new Set<string>();
  for (const template of templates) {
    for (const res of Object.values(template.Resources)) {
      if (res.Type !== "AWS::Events::Rule") continue;
      const pattern = (res.Properties ?? {})["EventPattern"] as
        Record<string, unknown> | undefined;
      const detailTypes = pattern?.["detail-type"];
      if (Array.isArray(detailTypes)) {
        for (const dt of detailTypes) {
          if (typeof dt === "string") found.add(dt);
        }
      }
    }
  }
  return found;
}

// Source scanners. Each is a pure string -> literals function so the formatting
// matrix below can exercise it without the filesystem or cdk.out.
//
// The TypeScript scanners must not depend on formatting: a repo-wide prettier
// pass rewrote 'x' to "x" and re-wrapped call expressions, which changed what
// a quote-specific scanner could see. They therefore accept either quote
// character (group 1 opens the literal and is back-referenced to close it,
// group 2 is the value), optional quotes around the `DetailType` key
// (prettier's quoteProps "as-needed" unquotes it), and any whitespace
// including newlines between tokens.
//
// The Python scanner is deliberately left double-quote-only: arbiter/ is not
// prettier-formatted and several single-quoted PutEvents sites there are
// consumed through source-only rules, which this test's coverage model
// (detail-type vs rule detail-type) does not express. Widening it needs
// source-aware matching first; it is a separate piece of work.
const EMIT_GOVERNANCE_EVENT_RE = /emitGovernanceEvent\(\s*(["'])([^"'\n]+)\1/g;
const DETAIL_TYPE_RE = /["']?DetailType["']?\s*:\s*(["'])([^"'\n]+)\1/g;
const DETAIL_TYPE_PY_RE = /"DetailType":\s*"([^"\n]+)"/g;

/** The literal value (the last capture group) of every match of `re`. */
function extractLiterals(contents: string, re: RegExp): string[] {
  return Array.from(contents.matchAll(re), (m) => m[m.length - 1]);
}

/** Literal detail-type strings from `emitGovernanceEvent("...")` call sites. */
function discoverEmitGovernanceEventLiterals(root: string): Set<string> {
  const found = new Set<string>();
  walkTsFiles(root, (contents) => {
    for (const dt of extractLiterals(contents, EMIT_GOVERNANCE_EVENT_RE)) {
      found.add(dt);
    }
  });
  return found;
}

/** Literal detail-type strings from `DetailType: "..."` PutEvents call sites (TS). */
function discoverDetailTypeLiteralsTs(root: string): Set<string> {
  const found = new Set<string>();
  walkTsFiles(root, (contents) => {
    for (const dt of extractLiterals(contents, DETAIL_TYPE_RE)) {
      found.add(dt);
    }
  });
  return found;
}

/** Literal detail-type strings from `"DetailType": "..."` PutEvents call sites (Python). */
function discoverDetailTypeLiteralsPy(root: string): Set<string> {
  const found = new Set<string>();
  walkFiles(root, ".py", (contents) => {
    for (const dt of extractLiterals(contents, DETAIL_TYPE_PY_RE)) {
      found.add(dt);
    }
  });
  return found;
}

/** Source-only (no detail-type) literal event sources — matched by `source` alone. */
function discoverSourceOnlyLiterals(templates: CfnTemplate[]): Set<string> {
  const found = new Set<string>();
  for (const template of templates) {
    for (const res of Object.values(template.Resources)) {
      if (res.Type !== "AWS::Events::Rule") continue;
      const pattern = (res.Properties ?? {})["EventPattern"] as
        Record<string, unknown> | undefined;
      if (pattern?.["detail-type"]) continue;
      const sources = pattern?.["source"];
      if (Array.isArray(sources)) {
        for (const s of sources) {
          if (typeof s === "string") found.add(s);
        }
      }
    }
  }
  return found;
}

function walkFiles(
  dir: string,
  ext: string,
  onFile: (contents: string) => void,
): void {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "__tests__" || entry.name === "node_modules") continue;
    if (entry.name === ".hypothesis") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, ext, onFile);
    } else if (entry.name.endsWith(ext)) {
      onFile(fs.readFileSync(full, "utf-8"));
    }
  }
}

function walkTsFiles(dir: string, onFile: (contents: string) => void): void {
  walkFiles(dir, ".ts", onFile);
}

// Does not need cdk.out, so it always runs (the suite below skips without it).
describe("emit-site scanner is independent of source formatting", () => {
  const scanEmitGovernanceEvent = (src: string) =>
    extractLiterals(src, EMIT_GOVERNANCE_EVENT_RE);
  const scanDetailTypeTs = (src: string) =>
    extractLiterals(src, DETAIL_TYPE_RE);
  const scanDetailTypePy = (src: string) =>
    extractLiterals(src, DETAIL_TYPE_PY_RE);

  describe("DetailType in TypeScript", () => {
    it("finds a double-quoted literal", () => {
      expect(scanDetailTypeTs(`DetailType: "pdf.created",`)).toEqual([
        "pdf.created",
      ]);
    });

    it("finds a single-quoted literal (pre-format style)", () => {
      expect(scanDetailTypeTs(`DetailType: 'pdf.created',`)).toEqual([
        "pdf.created",
      ]);
    });

    it("finds a literal whose value starts on the next line", () => {
      expect(
        scanDetailTypeTs(`DetailType:\n      "document.ingestion.failed",`),
      ).toEqual(["document.ingestion.failed"]);
    });

    it("finds a literal when the property key itself is quoted", () => {
      expect(
        scanDetailTypeTs(`"DetailType": "a.b", 'DetailType': 'c.d'`),
      ).toEqual(["a.b", "c.d"]);
    });

    it("finds the same literal in the compact and prettier-wrapped layouts", () => {
      const compact =
        "await c.send(new PutEventsCommand({ Entries: [{ Source: 'citadel.documents', DetailType: 'x.y.z', Detail: '{}' }] }));";
      const wrapped = [
        "await c.send(",
        "  new PutEventsCommand({",
        "    Entries: [",
        "      {",
        '        Source: "citadel.documents",',
        '        DetailType: "x.y.z",',
        '        Detail: "{}",',
        "      },",
        "    ],",
        "  }),",
        ");",
      ].join("\n");
      expect(scanDetailTypeTs(compact)).toEqual(["x.y.z"]);
      expect(scanDetailTypeTs(wrapped)).toEqual(["x.y.z"]);
    });

    it("ignores a non-literal value", () => {
      expect(scanDetailTypeTs("DetailType: detailType,")).toEqual([]);
    });

    it("ignores a value with mismatched quotes", () => {
      expect(scanDetailTypeTs(`DetailType: "oops',`)).toEqual([]);
    });

    it("ignores a lower-case detailType property (not a PutEvents entry)", () => {
      expect(scanDetailTypeTs(`detailType: "not.an.entry",`)).toEqual([]);
    });

    it("does not capture sibling string properties such as Source", () => {
      expect(
        scanDetailTypeTs(`Source: 'citadel.documents', DetailType: 'a.b'`),
      ).toEqual(["a.b"]);
    });
  });

  describe("emitGovernanceEvent call sites", () => {
    it("finds a double-quoted first argument", () => {
      expect(
        scanEmitGovernanceEvent(`emitGovernanceEvent("g.a.b", {})`),
      ).toEqual(["g.a.b"]);
    });

    it("finds a single-quoted first argument", () => {
      expect(
        scanEmitGovernanceEvent(`emitGovernanceEvent('g.a.b', {})`),
      ).toEqual(["g.a.b"]);
    });

    it("finds a first argument wrapped onto its own line", () => {
      expect(
        scanEmitGovernanceEvent(`emitGovernanceEvent(\n  "g.a.b",\n  {},\n)`),
      ).toEqual(["g.a.b"]);
    });

    it("ignores a non-literal first argument", () => {
      expect(scanEmitGovernanceEvent("emitGovernanceEvent(type, {})")).toEqual(
        [],
      );
    });
  });

  describe("DetailType in Python", () => {
    it("finds a double-quoted key and value", () => {
      expect(scanDetailTypePy(`{"DetailType": "task.request"}`)).toEqual([
        "task.request",
      ]);
    });

    it("finds a value on the next line", () => {
      expect(scanDetailTypePy(`"DetailType":\n    "task.request",`)).toEqual([
        "task.request",
      ]);
    });

    it("ignores a variable value", () => {
      expect(scanDetailTypePy(`{"DetailType": detail_type}`)).toEqual([]);
    });
  });
});

// Does not need cdk.out, so it always runs. The catalog is the place a reader
// looks for a detail-type's consumer; the allowlist is what lets the guard
// below pass without one. Each must name exactly the same detail-types.
describe("EVENTBRIDGE_CATALOG.md and the allowlist agree", () => {
  const CATALOG_PATH = path.join(REPO_ROOT, "docs", "EVENTBRIDGE_CATALOG.md");
  const SECTION_HEADING = "## Events Defined, Not Yet Consumed";
  const NOT_AN_EVENT = new Set(["System-Task"]);
  const NO_CONSUMER_LINE =
    "- Consumers: none yet (defined, not yet consumed); intended: ";

  const catalog = fs.readFileSync(CATALOG_PATH, "utf-8");
  const start = catalog.indexOf(SECTION_HEADING);
  const rest =
    start === -1 ? "" : catalog.slice(start + SECTION_HEADING.length);
  const nextH2 = rest.search(/^## /m);
  const section = nextH2 === -1 ? rest : rest.slice(0, nextH2);

  /** `### \`detail.type\`` entries, each with the text up to the next h3. */
  const entries = new Map<string, string>();
  for (const part of section.split(/^### /m).slice(1)) {
    const heading = part.match(/^`([^`\n]+)`\s*$/m);
    if (heading) entries.set(heading[1], part);
  }
  const allowlistedEvents = Object.keys(ALLOWLIST).filter(
    (dt) => !NOT_AN_EVENT.has(dt),
  );

  it('has an "Events Defined, Not Yet Consumed" section', () => {
    expect(start).toBeGreaterThanOrEqual(0);
    expect(entries.size).toBeGreaterThan(0);
  });

  it("has an entry for every allowlisted event detail-type", () => {
    const missing = allowlistedEvents.filter((dt) => !entries.has(dt));
    expect(missing.sort()).toEqual([]);
  });

  it("allowlists every detail-type that has an entry (no catalog-only entries)", () => {
    const extra = [...entries.keys()].filter((dt) => !(dt in ALLOWLIST));
    expect(extra.sort()).toEqual([]);
  });

  it("mentions every non-event allowlist entry in the section", () => {
    const unmentioned = [...NOT_AN_EVENT].filter(
      (dt) => !section.includes(`\`${dt}\``),
    );
    expect(unmentioned).toEqual([]);
  });

  it("states 'none yet (defined, not yet consumed)' and an intended consumer in each entry", () => {
    const without = [...entries.entries()]
      .filter(([, body]) => {
        const line = body
          .split("\n")
          .find((l) => l.startsWith(NO_CONSUMER_LINE));
        return !line || line.slice(NO_CONSUMER_LINE.length).trim() === "";
      })
      .map(([dt]) => dt);
    expect(without.sort()).toEqual([]);
  });

  it("gives each event entry a source, an emitter file and a payload", () => {
    const incomplete = [...entries.entries()]
      .filter(
        ([, body]) =>
          !/^- Source: `[^`]+`/m.test(body) ||
          !/^- Emitter: `backend\/src\/[^`]+\.ts`/m.test(body) ||
          !/^- Payload: /m.test(body),
      )
      .map(([dt]) => dt);
    expect(incomplete.sort()).toEqual([]);
  });

  it("names a real emitter file for each entry", () => {
    const missingFiles = [...entries.entries()]
      .map(([dt, body]) => ({
        dt,
        file: body.match(/^- Emitter: `(backend\/src\/[^`]+)`/m)?.[1],
      }))
      .filter(({ file }) => !file || !fs.existsSync(path.join(REPO_ROOT, file)))
      .map(({ dt }) => dt);
    expect(missingFiles.sort()).toEqual([]);
  });

  it("records the agreed reason on every allowlisted event", () => {
    const off = allowlistedEvents.filter(
      (dt) => ALLOWLIST[dt] !== CATALOGED_REASON,
    );
    expect(off).toEqual([]);
  });

  it("a detail-type missing from the catalog would fail the guard (negative control)", () => {
    const synthetic = "synthetic.detail.type.with.no.entry.v1";
    expect(entries.has(synthetic)).toBe(false);
    expect(synthetic in ALLOWLIST).toBe(false);
  });
});

describe("every emitted EventBridge detail-type has a deployed consumer rule", () => {
  const loadedTemplates = STACK_NAMES.map((name) => ({
    name,
    template: loadTemplate(name),
  }));
  const allTemplatesPresent = loadedTemplates.every((t) => t.template);

  if (!allTemplatesPresent) {
    const missing = loadedTemplates
      .filter((t) => !t.template)
      .map((t) => t.name)
      .join(", ");
    guardCdkOutInCi(missing, "cdk synth --all");
    it.skip(
      `skipped: one or more synthesized templates missing under cdk.out/ ` +
        `(run 'cdk synth --all' first). missing=[${missing}]`,
      () => {},
    );
    return;
  }

  const templates = loadedTemplates.map((t) => t.template as CfnTemplate);
  const ruleDetailTypes = discoverRuleDetailTypes(templates);
  const sourceOnlyLiterals = discoverSourceOnlyLiterals(templates);

  const backendSrcRoot = path.join(REPO_ROOT, "backend", "src");
  const arbiterRoot = path.join(REPO_ROOT, "arbiter");

  const emittedDetailTypes = new Set<string>([
    ...discoverEmitGovernanceEventLiterals(backendSrcRoot),
    ...discoverDetailTypeLiteralsTs(backendSrcRoot),
    ...discoverDetailTypeLiteralsPy(arbiterRoot),
  ]);

  it("discovers at least one emitted detail-type and at least one rule (sanity check the discovery walk)", () => {
    expect(emittedDetailTypes.size).toBeGreaterThan(0);
    expect(ruleDetailTypes.size).toBeGreaterThan(0);
  });

  it("governance.eval.case.judge.requested now has a deployed consumer rule (the gap this test was added to close)", () => {
    expect(ruleDetailTypes.has("governance.eval.case.judge.requested")).toBe(
      true,
    );
  });

  it("every emitted detail-type is either rule-covered, source-matched, or explicitly allowlisted", () => {
    const uncovered = [...emittedDetailTypes].filter(
      (dt) =>
        !ruleDetailTypes.has(dt) &&
        !sourceOnlyLiterals.has(dt) &&
        !(dt in ALLOWLIST),
    );
    expect(uncovered.sort()).toEqual([]);
  });

  it("the allowlist contains no entry that is actually covered (stale-allowlist guard)", () => {
    const staleEntries = Object.keys(ALLOWLIST).filter(
      (dt) => ruleDetailTypes.has(dt) || sourceOnlyLiterals.has(dt),
    );
    expect(staleEntries).toEqual([]);
  });

  it("a synthetic unconsumed detail-type would fail the guard (negative control)", () => {
    const synthetic = "synthetic.detail.type.with.no.rule.v1";
    expect(ruleDetailTypes.has(synthetic)).toBe(false);
    expect(sourceOnlyLiterals.has(synthetic)).toBe(false);
    expect(synthetic in ALLOWLIST).toBe(false);
  });
});
