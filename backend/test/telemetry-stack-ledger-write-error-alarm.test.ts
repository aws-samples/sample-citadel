/**
 * CIT-698: a failed governance-ledger write raises an alarm.
 *
 * utils/governance-ledger-writer.ts emits Citadel/Governance LedgerWriteError
 * (Count) on every LedgerWriteError, under the dimension sets [Scope] and [].
 * The telemetry stack alarms on the dimension-less set, so one alarm sums every
 * scope (an alarm cannot SEARCH). Missing data is not breaching: a platform
 * with no failed ledger write emits nothing.
 */
import * as fs from "fs";
import * as path from "path";
import {
  DIMENSION_SCOPE,
  METRIC_LEDGER_WRITE_ERROR,
  METRIC_NAMESPACE_GOVERNANCE,
} from "../src/utils/metrics-constants";
import { createTelemetryTestStack } from "./helpers/telemetry-stack-fixture";

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const REPO_ROOT = path.join(__dirname, "..", "..");
const ANCHOR = "citadel-ledger-write-error";

let resources: Record<string, Json>;

beforeAll(() => {
  const { template } = createTelemetryTestStack("test");
  resources = (template.toJSON() as { Resources: Record<string, Json> })
    .Resources;
});

const alarm = (): Json => {
  const found = Object.values(resources).find(
    (r) =>
      r.Type === "AWS::CloudWatch::Alarm" &&
      r.Properties.AlarmName === `${ANCHOR}-test`,
  );
  if (!found) throw new Error(`${ANCHOR}-test not found`);
  return found.Properties;
};

describe("citadel-ledger-write-error alarm (CIT-698)", () => {
  test("watches LedgerWriteError on the dimension-less series", () => {
    const a = alarm();
    expect(a.Namespace).toBe("Citadel/Governance");
    expect(a.MetricName).toBe("LedgerWriteError");
    expect(a.Dimensions ?? []).toEqual([]);
  });

  test("fires on a Sum of 1 in a 5 minute period", () => {
    const a = alarm();
    expect(a.Statistic).toBe("Sum");
    expect(a.Period).toBe(300);
    expect(a.Threshold).toBe(1);
    expect(a.EvaluationPeriods).toBe(1);
    expect(a.ComparisonOperator).toBe("GreaterThanOrEqualToThreshold");
  });

  test("treats missing data as not breaching", () => {
    expect(alarm().TreatMissingData).toBe("notBreaching");
  });

  test("notifies the alarm topic", () => {
    const actions = alarm().AlarmActions as unknown[];
    expect(actions).toHaveLength(1);
    expect(JSON.stringify(actions)).toContain("AlarmTopic");
  });

  test("the description links a runbook anchor that exists", () => {
    const m = String(alarm().AlarmDescription).match(
      /RUNBOOKS\.md#([a-z0-9-]+)/,
    );
    expect(m?.[1]).toBe(ANCHOR);
    const doc = fs.readFileSync(
      path.join(REPO_ROOT, "docs", "RUNBOOKS.md"),
      "utf8",
    );
    expect(doc).toContain(`<a id="${ANCHOR}"></a>`);
  });
});

describe("the metric contract between the ledger writer and the alarm", () => {
  test("the shared constants are the ones the alarm reads", () => {
    expect(METRIC_NAMESPACE_GOVERNANCE).toBe("Citadel/Governance");
    expect(METRIC_LEDGER_WRITE_ERROR).toBe("LedgerWriteError");
    expect(DIMENSION_SCOPE).toBe("Scope");
    const a = alarm();
    expect(a.Namespace).toBe(METRIC_NAMESPACE_GOVERNANCE);
    expect(a.MetricName).toBe(METRIC_LEDGER_WRITE_ERROR);
  });
});
