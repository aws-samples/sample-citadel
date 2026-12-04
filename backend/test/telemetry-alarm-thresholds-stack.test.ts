/**
 * CIT-565 — the synthesized platform-health alarms use the threshold set of
 * their environment. The numbers themselves are pinned in
 * test/alarm-thresholds.test.ts; this suite pins that TelemetryStack reads them
 * for a dev-named and a prod-named environment, and that
 * ALARM_THRESHOLD_PROFILE reaches the stack.
 */
import { Template } from "aws-cdk-lib/assertions";
import {
  DEV_ALARM_THRESHOLDS,
  PROD_ALARM_THRESHOLDS,
  type TelemetryAlarmThresholds,
} from "../lib/alarm-thresholds";
import { createTelemetryTestStack } from "./helpers/telemetry-stack-fixture";

interface AlarmProps {
  AlarmName?: string;
  Threshold?: number;
  EvaluationPeriods?: number;
  DatapointsToAlarm?: number;
}

function alarmProps(template: Template, name: string): AlarmProps {
  const alarms = template.findResources("AWS::CloudWatch::Alarm") as Record<
    string,
    { Properties: AlarmProps }
  >;
  const found = Object.values(alarms).find(
    (a) => a.Properties.AlarmName === name,
  );
  expect(found).toBeDefined();
  return found!.Properties;
}

const shape = (p: AlarmProps) => ({
  threshold: p.Threshold,
  evaluationPeriods: p.EvaluationPeriods,
  datapointsToAlarm: p.DatapointsToAlarm,
});

const SET_BY_ALARM: Array<[string, keyof TelemetryAlarmThresholds]> = [
  ["citadel-workflow-node-failure", "nodeFailure"],
  ["citadel-workflow-queue-wait", "queueWaitMs"],
  ["citadel-appsync-5xx", "appSync5xx"],
  ["citadel-dlq-not-empty", "dlqNotEmpty"],
  ["citadel-dlq-not-empty-shared", "dlqNotEmpty"],
];

describe("TelemetryStack — per-environment alarm thresholds (CIT-565)", () => {
  describe.each([
    ["dev", DEV_ALARM_THRESHOLDS],
    ["prod", PROD_ALARM_THRESHOLDS],
  ] as const)("environment %s", (environment, set) => {
    let template: Template;
    beforeAll(() => {
      ({ template } = createTelemetryTestStack(environment));
    });

    test.each(SET_BY_ALARM)("%s uses the %s setting", (alarm, key) => {
      expect(shape(alarmProps(template, `${alarm}-${environment}`))).toEqual(
        set[key],
      );
    });
  });

  describe("ALARM_THRESHOLD_PROFILE", () => {
    const saved = { ...process.env };
    afterEach(() => {
      process.env = { ...saved };
    });

    test("forces the prod set on an environment named like a sandbox", () => {
      process.env.ALARM_THRESHOLD_PROFILE = "prod";
      const { template } = createTelemetryTestStack("perf");
      expect(shape(alarmProps(template, "citadel-appsync-5xx-perf"))).toEqual(
        PROD_ALARM_THRESHOLDS.appSync5xx,
      );
    });

    test("an invalid value fails the synth", () => {
      process.env.ALARM_THRESHOLD_PROFILE = "loose";
      expect(() => createTelemetryTestStack("dev")).toThrow(
        /ALARM_THRESHOLD_PROFILE/,
      );
    });
  });
});
