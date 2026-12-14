/**
 * CIT-816: the model price refresh raises an alarm when it stops.
 *
 * The daily model-catalog sync publishes Citadel/CostReconciler
 * ModelPricesRefreshed (Count, Dimensions: [{Name: Environment}]) once per run
 * that read the AWS Price List API and wrote the catalog. A failed price step
 * publishes nothing, so absence IS the failure: Sum below 1 in each of three
 * one-day periods, with missing data breaching (the one deliberate exception
 * to the stack's notBreaching default, like citadel-cost-reconciler-stalled).
 */
import * as fs from "fs";
import * as path from "path";
import {
  METRIC_MODEL_PRICES_REFRESHED,
  MODEL_PRICE_METRIC_NAMESPACE,
} from "../src/utils/model-price-metrics-constants";
import { SLO_SUBSYSTEMS } from "../lib/slo-subsystems";
import { createTelemetryTestStack } from "./helpers/telemetry-stack-fixture";

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const REPO_ROOT = path.join(__dirname, "..", "..");
const ANCHOR = "citadel-model-prices-stale";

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

describe("citadel-model-prices-stale alarm (CIT-816)", () => {
  test("watches ModelPricesRefreshed in Citadel/CostReconciler for this environment", () => {
    const a = alarm();
    expect(a.Namespace).toBe("Citadel/CostReconciler");
    expect(a.MetricName).toBe("ModelPricesRefreshed");
    expect(a.Dimensions).toEqual([{ Name: "Environment", Value: "test" }]);
  });

  test("fires when the daily sum is below 1 in three one-day periods", () => {
    const a = alarm();
    expect(a.Statistic).toBe("Sum");
    expect(a.Period).toBe(86400);
    expect(a.Threshold).toBe(1);
    expect(a.EvaluationPeriods).toBe(3);
    expect(a.DatapointsToAlarm).toBe(3);
    expect(a.ComparisonOperator).toBe("LessThanThreshold");
  });

  test("treats missing data as breaching: no refresh datapoint IS the failure", () => {
    expect(alarm().TreatMissingData).toBe("breaching");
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

  test("is a member of the cost SLO subsystem", () => {
    const cost = SLO_SUBSYSTEMS.find((s) => s.id === "cost")!;
    expect(cost.alarms).toContain(ANCHOR);
  });
});

describe("the metric contract between the sync and the alarm", () => {
  test("the shared constants are the ones the alarm reads", () => {
    expect(MODEL_PRICE_METRIC_NAMESPACE).toBe("Citadel/CostReconciler");
    expect(METRIC_MODEL_PRICES_REFRESHED).toBe("ModelPricesRefreshed");
    const a = alarm();
    expect(a.Namespace).toBe(MODEL_PRICE_METRIC_NAMESPACE);
    expect(a.MetricName).toBe(METRIC_MODEL_PRICES_REFRESHED);
  });
});
