/**
 * CIT-697: an approval that the separation-of-duties rule would refuse, made
 * while the mode is shadow or permissive, raises an alarm.
 *
 * utils/separation-of-duties.ts emits Citadel/Authz SeparationOfDutiesWouldBlock
 * (Count) under the dimension sets [Path] and []. The telemetry stack alarms on
 * the dimension-less set, so one alarm sums both paths. Missing data is not
 * breaching: strict, or a platform where nobody approves their own work, emits
 * nothing.
 */
import * as fs from "fs";
import * as path from "path";
import {
  METRIC_NAMESPACE_AUTHZ,
  METRIC_SEPARATION_OF_DUTIES_WOULD_BLOCK,
} from "../src/utils/metrics-constants";
import { createTelemetryTestStack } from "./helpers/telemetry-stack-fixture";

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const REPO_ROOT = path.join(__dirname, "..", "..");
const ANCHOR = "citadel-separation-of-duties-would-block";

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

describe("citadel-separation-of-duties-would-block alarm (CIT-697)", () => {
  test("watches the dimension-less SeparationOfDutiesWouldBlock series", () => {
    const a = alarm();
    expect(a.Namespace).toBe("Citadel/Authz");
    expect(a.MetricName).toBe("SeparationOfDutiesWouldBlock");
    expect(a.Dimensions).toBeUndefined();
  });

  test("fires on a Sum of 1 in one 15 minute period", () => {
    const a = alarm();
    expect(a.Statistic).toBe("Sum");
    expect(a.Period).toBe(900);
    expect(a.Threshold).toBe(1);
    expect(a.EvaluationPeriods).toBe(1);
    expect(a.DatapointsToAlarm).toBe(1);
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

  test("the shared constants are the ones the alarm reads", () => {
    const a = alarm();
    expect(a.Namespace).toBe(METRIC_NAMESPACE_AUTHZ);
    expect(a.MetricName).toBe(METRIC_SEPARATION_OF_DUTIES_WOULD_BLOCK);
  });

  test("it rolls up into the governance SLO composite alarm", () => {
    const composite = Object.values(resources).find(
      (r) =>
        r.Type === "AWS::CloudWatch::CompositeAlarm" &&
        r.Properties.AlarmName === "citadel-slo-governance-test",
    );
    expect(JSON.stringify(composite?.Properties.AlarmRule)).toContain(
      "SeparationOfDutiesWouldBlockAlarm",
    );
  });
});
