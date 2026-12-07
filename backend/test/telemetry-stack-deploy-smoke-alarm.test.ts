/**
 * CIT-647: a failed post-deploy smoke raises an alarm.
 *
 * deploy.sh publishes one datapoint of Citadel/Deploy SmokeFailed (dimension
 * Environment; 1 failed, 0 passed) after every smoke that ran. The telemetry
 * stack alarms on it, so a failed probe reaches the alarm topic and not only
 * the person who ran deploy.sh. Missing data is not breaching: no deploy
 * means no datapoint.
 */
import * as fs from "fs";
import * as path from "path";
import {
  METRIC_DEPLOY_SMOKE_FAILED,
  METRIC_NAMESPACE_DEPLOY,
} from "../src/utils/metrics-constants";
import { createTelemetryTestStack } from "./helpers/telemetry-stack-fixture";

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const REPO_ROOT = path.join(__dirname, "..", "..");
const ANCHOR = "citadel-deploy-smoke-failed";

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
      r.Properties.AlarmName === "citadel-deploy-smoke-failed-test",
  );
  if (!found) throw new Error("citadel-deploy-smoke-failed-test not found");
  return found.Properties;
};

describe("citadel-deploy-smoke-failed alarm (CIT-647)", () => {
  test("watches Citadel/Deploy SmokeFailed with the Environment dimension", () => {
    const a = alarm();
    expect(a.Namespace).toBe("Citadel/Deploy");
    expect(a.MetricName).toBe("SmokeFailed");
    expect(a.Dimensions).toEqual([{ Name: "Environment", Value: "test" }]);
  });

  test("fires when a failed smoke (value 1) lands in one period", () => {
    const a = alarm();
    expect(a.Statistic).toBe("Maximum");
    expect(a.Period).toBe(300);
    expect(a.Threshold).toBe(1);
    expect(a.EvaluationPeriods).toBe(1);
    expect(a.ComparisonOperator).toBe("GreaterThanOrEqualToThreshold");
  });

  test("treats missing data as not breaching (no deploy, no datapoint)", () => {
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

describe("the metric contract between deploy.sh and the alarm", () => {
  const deploySh = fs.readFileSync(path.join(REPO_ROOT, "deploy.sh"), "utf8");

  test("the shared constants are the ones the alarm reads", () => {
    expect(METRIC_NAMESPACE_DEPLOY).toBe("Citadel/Deploy");
    expect(METRIC_DEPLOY_SMOKE_FAILED).toBe("SmokeFailed");
    const a = alarm();
    expect(a.Namespace).toBe(METRIC_NAMESPACE_DEPLOY);
    expect(a.MetricName).toBe(METRIC_DEPLOY_SMOKE_FAILED);
  });

  test("deploy.sh publishes the same namespace and metric name", () => {
    expect(deploySh).toContain(`--namespace ${METRIC_NAMESPACE_DEPLOY}`);
    expect(deploySh).toContain(`--metric-name ${METRIC_DEPLOY_SMOKE_FAILED}`);
  });

  test("deploy.sh publishes the Environment dimension the alarm filters on", () => {
    expect(deploySh).toContain('--dimensions "Environment=$ENVIRONMENT"');
  });
});
