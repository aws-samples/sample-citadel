/**
 * CIT-657 (PR 2 of 6): a platform admin's cross-organisation WRITE raises an
 * alarm.
 *
 * utils/platform-admin-audit.ts emits Citadel/Authz PlatformAdminCrossOrgAccess
 * (Count) under the dimension sets [Site, Access] and [Access]. The telemetry
 * stack alarms on the Access-only set with Access=write, so one alarm sums
 * every site. Reads stay audited in the metric and the log, and do not page.
 * Missing data is not breaching: a healthy platform emits nothing.
 */
import * as fs from "fs";
import * as path from "path";
import {
  DIMENSION_ACCESS,
  METRIC_NAMESPACE_AUTHZ,
  METRIC_PLATFORM_ADMIN_CROSS_ORG_ACCESS,
} from "../src/utils/metrics-constants";
import { createTelemetryTestStack } from "./helpers/telemetry-stack-fixture";

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const REPO_ROOT = path.join(__dirname, "..", "..");
const ANCHOR = "citadel-platform-admin-cross-org-write";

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

describe("citadel-platform-admin-cross-org-write alarm (CIT-657)", () => {
  test("watches PlatformAdminCrossOrgAccess with Access=write only", () => {
    const a = alarm();
    expect(a.Namespace).toBe("Citadel/Authz");
    expect(a.MetricName).toBe("PlatformAdminCrossOrgAccess");
    expect(a.Dimensions).toEqual([{ Name: "Access", Value: "write" }]);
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

  test("no alarm watches Access=read", () => {
    const readAlarms = Object.values(resources).filter(
      (r) =>
        r.Type === "AWS::CloudWatch::Alarm" &&
        r.Properties.MetricName === "PlatformAdminCrossOrgAccess" &&
        JSON.stringify(r.Properties.Dimensions).includes('"read"'),
    );
    expect(readAlarms).toHaveLength(0);
  });
});

describe("the metric contract between the audit helper and the alarm", () => {
  test("the shared constants are the ones the alarm reads", () => {
    expect(METRIC_NAMESPACE_AUTHZ).toBe("Citadel/Authz");
    expect(METRIC_PLATFORM_ADMIN_CROSS_ORG_ACCESS).toBe(
      "PlatformAdminCrossOrgAccess",
    );
    expect(DIMENSION_ACCESS).toBe("Access");
    const a = alarm();
    expect(a.Namespace).toBe(METRIC_NAMESPACE_AUTHZ);
    expect(a.MetricName).toBe(METRIC_PLATFORM_ADMIN_CROSS_ORG_ACCESS);
  });
});
