/**
 * CIT-570: a cdk-nag suppression that hides open work must carry a review
 * date, and a passed date must fail CI instead of sitting unnoticed (eight
 * suppressions dated 2026-07-22 and 2026-10-22 had expired without anyone
 * being told).
 *
 * Convention: a suppression reason, or the comment above it, says
 * `reviewBy: YYYY-MM-DD`. This test scans bin/app.ts, lib/*.ts and the mirror
 * in test/cog2-suppression.test.ts, and fails when any such date
 *   - is not a real calendar date,
 *   - has passed, or
 *   - lies more than a year ahead (a date cannot be "renewed" into the
 *     distant future to silence the check).
 *
 * To renew: review the suppression, then move the date forward (at most a
 * year). To close: fix the finding and delete the suppression.
 */
import * as fs from "fs";
import * as path from "path";

const backendDir = path.resolve(__dirname, "..");
const MAX_HORIZON_DAYS = 366;
const REVIEW_BY = /reviewBy: (\d{4}-\d{2}-\d{2})/g;

interface Source {
  name: string;
  text: string;
}

function isRealDate(iso: string): boolean {
  const d = new Date(`${iso}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === iso;
}

function findReviewProblems(sources: Source[], today: Date): string[] {
  const problems: string[] = [];
  const day = (iso: string) => new Date(`${iso}T00:00:00Z`).getTime();
  const todayMs = Date.UTC(
    today.getUTCFullYear(),
    today.getUTCMonth(),
    today.getUTCDate(),
  );
  for (const { name, text } of sources) {
    for (const m of text.matchAll(REVIEW_BY)) {
      const iso = m[1];
      if (!isRealDate(iso)) {
        problems.push(`${name}: reviewBy ${iso} is not a calendar date`);
      } else if (day(iso) < todayMs) {
        problems.push(`${name}: reviewBy ${iso} has passed`);
      } else if (day(iso) - todayMs > MAX_HORIZON_DAYS * 86_400_000) {
        problems.push(
          `${name}: reviewBy ${iso} is more than ${MAX_HORIZON_DAYS} days ahead`,
        );
      }
    }
  }
  return problems;
}

function repoSources(): Source[] {
  const libDir = path.join(backendDir, "lib");
  const files = [
    path.join(backendDir, "bin", "app.ts"),
    ...fs
      .readdirSync(libDir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith(".ts"))
      .map((e) => path.join(libDir, e.name)),
  ];
  return files.map((f) => ({
    name: path.relative(backendDir, f),
    text: fs.readFileSync(f, "utf-8"),
  }));
}

function mirrorSource(): Source {
  const f = path.join(backendDir, "test", "cog2-suppression.test.ts");
  return {
    name: path.relative(backendDir, f),
    text: fs.readFileSync(f, "utf-8"),
  };
}

const DEPLOYMENT_DOC = path.resolve(backendDir, "..", "docs", "DEPLOYMENT.md");
const EDGE_HEADING = "### Edge hardening decisions";

/** The "Edge hardening decisions" section of docs/DEPLOYMENT.md, or undefined. */
function edgeHardeningSection(): string | undefined {
  const doc = fs.readFileSync(DEPLOYMENT_DOC, "utf-8");
  const start = doc.indexOf(EDGE_HEADING);
  if (start === -1) return undefined;
  const rest = doc.slice(start + EDGE_HEADING.length);
  const next = rest.search(/\n#{1,3} /);
  return next === -1 ? rest : rest.slice(0, next);
}

/**
 * Map of `<rule id>|<construct path after the stack name>` to the reason, for
 * every `NagSuppressions.addResourceSuppressionsByPath(scope, `/${...}/<path>`,
 * <inline array | const name>)` call in the source.
 */
function suppressionReasonsByPath(text: string): Map<string, string> {
  const out = new Map<string, string>();
  const call =
    /addResourceSuppressionsByPath\(\s*\w+,\s*`\/\$\{[^}]+\}\/([^`]+)`,\s*(\[[^\]]*\]|\w+)\s*,?\s*\)/g;
  const entry = /id:\s*"(AwsSolutions-[A-Z0-9]+)",\s*reason:\s*"([^"]*)"/g;
  for (const m of text.matchAll(call)) {
    let body = m[2];
    if (!body.startsWith("[")) {
      const decl = new RegExp(`const ${body} = (\\[[^\\]]*\\])`).exec(text);
      if (!decl) continue;
      body = decl[1];
    }
    for (const e of body.matchAll(entry)) {
      out.set(`${e[1]}|${m[1]}`, e[2]);
    }
  }
  return out;
}

describe("findReviewProblems (bite proof)", () => {
  const today = new Date("2026-12-04T10:00:00Z");

  test("flags a date that has passed", () => {
    expect(
      findReviewProblems(
        [{ name: "x.ts", text: "reviewBy: 2026-10-22" }],
        today,
      ),
    ).toEqual(["x.ts: reviewBy 2026-10-22 has passed"]);
  });

  test("accepts today and a date inside the horizon", () => {
    expect(
      findReviewProblems(
        [{ name: "x.ts", text: "reviewBy: 2026-12-04 reviewBy: 2027-03-31" }],
        today,
      ),
    ).toEqual([]);
  });

  test("flags a date more than a year ahead", () => {
    expect(
      findReviewProblems(
        [{ name: "x.ts", text: "reviewBy: 2028-01-01" }],
        today,
      ),
    ).toEqual(["x.ts: reviewBy 2028-01-01 is more than 366 days ahead"]);
  });

  test("flags a date that is not on the calendar", () => {
    expect(
      findReviewProblems(
        [{ name: "x.ts", text: "reviewBy: 2027-02-31" }],
        today,
      ),
    ).toEqual(["x.ts: reviewBy 2027-02-31 is not a calendar date"]);
  });
});

describe("cdk-nag suppression review dates (CIT-570)", () => {
  const sources = [...repoSources(), mirrorSource()];

  test("the scan finds the review dates it is meant to police", () => {
    const dates = sources.flatMap((s) => [...s.text.matchAll(REVIEW_BY)]);
    expect(dates.length).toBeGreaterThanOrEqual(6);
  });

  test("no suppression is past its review date or dated more than a year ahead", () => {
    expect(findReviewProblems(sources, new Date())).toEqual([]);
  });

  test("the suppressions the edge work closed are gone", () => {
    const app = sources.find((s) => s.name === path.join("bin", "app.ts"))!;
    expect(app.text).not.toMatch(/AwsSolutions-CFR2/);
    expect(app.text).not.toMatch(/AwsSolutions-CFR7/);
  });

  test("cog2-suppression.test.ts carries the same SMG4 and COG8 reasons as bin/app.ts", () => {
    const app = sources.find((x) => x.name === path.join("bin", "app.ts"))!;
    const appReasons = suppressionReasonsByPath(app.text);
    const mirrorReasons = suppressionReasonsByPath(mirrorSource().text);
    // AdminPasswordSecret, GatewayOAuthSecret, UserPool, GatewayUserPool.
    expect(mirrorReasons.size).toBeGreaterThanOrEqual(4);
    for (const [key, reason] of mirrorReasons) {
      expect({ key, reason: appReasons.get(key) }).toEqual({ key, reason });
    }
  });

  test("docs/DEPLOYMENT.md records the Edge hardening decisions with a valid review date", () => {
    const section = edgeHardeningSection();
    expect(section).toBeDefined();
    expect(section).toMatch(/COG8/);
    const dates = [...section!.matchAll(/review ?by:? (\d{4}-\d{2}-\d{2})/gi)];
    expect(dates.length).toBeGreaterThan(0);
    const normalized = dates.map((d) => `reviewBy: ${d[1]}`).join("\n");
    expect(
      findReviewProblems(
        [{ name: "docs/DEPLOYMENT.md", text: normalized }],
        new Date(),
      ),
    ).toEqual([]);
  });
});

describe("Cognito Essentials owner decision (CIT-654)", () => {
  const DECISION_DATE = "2026-12-08";

  test("both COG8 suppressions in bin/app.ts cite the owner decision and its date", () => {
    const app = repoSources().find(
      (x) => x.name === path.join("bin", "app.ts"),
    )!;
    const reasons = [...suppressionReasonsByPath(app.text)].filter(([key]) =>
      key.startsWith("AwsSolutions-COG8|"),
    );
    expect(reasons.map(([key]) => key).sort()).toEqual([
      "AwsSolutions-COG8|GatewayUserPool/Resource",
      "AwsSolutions-COG8|UserPool/Resource",
    ]);
    for (const [key, reason] of reasons) {
      expect({ key, owner: /owner decision/i.test(reason) }).toEqual({
        key,
        owner: true,
      });
      expect({ key, date: reason.includes(DECISION_DATE) }).toEqual({
        key,
        date: true,
      });
    }
  });

  test("docs/DEPLOYMENT.md COG8 row records the owner decision, not a non-sign-off", () => {
    const section = edgeHardeningSection()!;
    const row = section.split("\n").find((l) => l.startsWith("| COG8"))!;
    expect(row).toContain(DECISION_DATE);
    expect(row).toMatch(/owner decision/i);
    expect(section).not.toMatch(/COG8[^\n]*not an owner sign-off/);
  });

  test("docs/DEPLOYMENT.md documents Cognito Plus with the real CDK property names", () => {
    const section = edgeHardeningSection()!;
    expect(section).toContain("Cognito Plus (not enabled)");
    for (const name of [
      "FeaturePlan.PLUS",
      "standardThreatProtectionMode",
      "StandardThreatProtectionMode.FULL_FUNCTION",
      "AwsSolutions-COG8",
      "https://aws.amazon.com/cognito/pricing/",
    ]) {
      expect(section).toContain(name);
    }
    expect(section).toMatch(/not tested/i);
  });
});

describe("suppressionReasonsByPath (bite proof)", () => {
  test("reads inline arrays and shared consts, keyed by rule id and path", () => {
    const text = [
      'const shared = [{ id: "AwsSolutions-COG8", reason: "R1" }];',
      "NagSuppressions.addResourceSuppressionsByPath(a, `/${a.stackName}/UserPool/Resource`, shared);",
      "NagSuppressions.addResourceSuppressionsByPath(",
      "  b,",
      "  `/${b.stackName}/Sec/Resource`,",
      '  [{ id: "AwsSolutions-SMG4", reason: "R2" }],',
      ");",
    ].join("\n");
    expect([...suppressionReasonsByPath(text)]).toEqual([
      ["AwsSolutions-COG8|UserPool/Resource", "R1"],
      ["AwsSolutions-SMG4|Sec/Resource", "R2"],
    ]);
  });
});
