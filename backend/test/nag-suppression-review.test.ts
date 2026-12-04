/**
 * CIT-570: a cdk-nag suppression that hides open work must carry a review
 * date, and a passed date must fail CI instead of sitting unnoticed (eight
 * suppressions dated 2026-07-22 and 2026-10-22 had expired without anyone
 * being told).
 *
 * Convention: a suppression reason, or the comment above it, says
 * `reviewBy: YYYY-MM-DD`. This test scans bin/app.ts and lib/*.ts and fails
 * when any such date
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
  const sources = repoSources();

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
});
