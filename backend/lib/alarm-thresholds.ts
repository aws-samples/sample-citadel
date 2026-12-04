/**
 * Per-environment thresholds of the four platform-health alarms in
 * telemetry-stack.ts (CIT-565).
 *
 * They used to be dev-calibrated constants inlined next to each alarm, so
 * production ran dev numbers. There are now two sets, chosen by environment
 * name at synth time:
 *
 *   dev   every environment that is not production-like (dev, test, a PR
 *         stack, a sandbox). This is exactly what was hard-coded before.
 *   prod  `staging`, and `prod` / `production` / `prd` on their own or
 *         followed by `-`, `_`, `.` or a digit and more (`prod-eu`, `prd1`).
 *         A name that only starts with those letters (`product-demo`) is
 *         not production. These are documented STARTING defaults, not
 *         calibrated values: they are less twitchy than dev (a single failed node or a
 *         lone 5XX burst should not page a production on-call) and keep the
 *         user-visible bounds (queue wait, any DLQ message) as they were.
 *
 * `ALARM_THRESHOLD_PROFILE=dev|prod` forces a set for any environment (for
 * example a load-test environment that should alarm like production). An
 * invalid value fails the synth.
 *
 * Neither set is final. The calibration procedure (two weeks of real traffic,
 * p90/p99 baseline, an ADR) is in docs/OBSERVABILITY.md. Change a number here,
 * in test/alarm-thresholds.test.ts and in the table in that document together;
 * the tests fail if they disagree.
 */
export interface AlarmThreshold {
  /** Value the alarm compares against. */
  readonly threshold: number;
  /** Periods the alarm looks at (each period is 5 minutes). */
  readonly evaluationPeriods: number;
  /** Periods within `evaluationPeriods` that must breach to alarm. */
  readonly datapointsToAlarm: number;
}

export interface TelemetryAlarmThresholds {
  /** Terminal workflow node failures per 5 minutes. */
  readonly nodeFailure: AlarmThreshold;
  /** Worker dispatch queue wait, milliseconds (max per 5 minutes). */
  readonly queueWaitMs: AlarmThreshold;
  /** AppSync 5XX responses per 5 minutes. */
  readonly appSync5xx: AlarmThreshold;
  /** Messages visible in any dead-letter queue (per-queue and shared sets). */
  readonly dlqNotEmpty: AlarmThreshold;
}

export type AlarmThresholdProfile = "dev" | "prod";

function freeze(set: TelemetryAlarmThresholds): TelemetryAlarmThresholds {
  for (const t of Object.values(set)) Object.freeze(t);
  return Object.freeze(set);
}

export const DEV_ALARM_THRESHOLDS: TelemetryAlarmThresholds = freeze({
  nodeFailure: { threshold: 1, evaluationPeriods: 3, datapointsToAlarm: 1 },
  queueWaitMs: { threshold: 30000, evaluationPeriods: 3, datapointsToAlarm: 3 },
  appSync5xx: { threshold: 5, evaluationPeriods: 1, datapointsToAlarm: 1 },
  dlqNotEmpty: { threshold: 1, evaluationPeriods: 1, datapointsToAlarm: 1 },
});

export const PROD_ALARM_THRESHOLDS: TelemetryAlarmThresholds = freeze({
  nodeFailure: { threshold: 3, evaluationPeriods: 3, datapointsToAlarm: 1 },
  queueWaitMs: { threshold: 30000, evaluationPeriods: 3, datapointsToAlarm: 3 },
  appSync5xx: { threshold: 10, evaluationPeriods: 2, datapointsToAlarm: 2 },
  dlqNotEmpty: { threshold: 1, evaluationPeriods: 1, datapointsToAlarm: 1 },
});

export const ALARM_THRESHOLDS: Readonly<
  Record<AlarmThresholdProfile, TelemetryAlarmThresholds>
> = Object.freeze({ dev: DEV_ALARM_THRESHOLDS, prod: PROD_ALARM_THRESHOLDS });

/**
 * `staging`, or `prod` / `production` / `prd` on their own or followed by a
 * separator or digit (prod-eu, prod_2, prd1). A name that merely starts with
 * the letters (`product-demo`) is not production.
 */
function isProductionLike(environment: string): boolean {
  return (
    environment === "staging" ||
    /^(prod(uction)?|prd)([-_.\d].*)?$/.test(environment)
  );
}

/**
 * The profile for `environment`: ALARM_THRESHOLD_PROFILE when set, else `prod`
 * for a production-like name and `dev` for everything else.
 */
export function alarmThresholdProfile(
  environment: string,
  env: Record<string, string | undefined> = process.env,
): AlarmThresholdProfile {
  const forced = env.ALARM_THRESHOLD_PROFILE;
  if (forced !== undefined && forced !== "") {
    if (forced !== "dev" && forced !== "prod") {
      throw new Error(
        `Invalid ALARM_THRESHOLD_PROFILE '${forced}'. Must be 'dev' or 'prod'.`,
      );
    }
    return forced;
  }
  return isProductionLike(environment) ? "prod" : "dev";
}

export function resolveAlarmThresholds(
  environment: string,
  env: Record<string, string | undefined> = process.env,
): TelemetryAlarmThresholds {
  return ALARM_THRESHOLDS[alarmThresholdProfile(environment, env)];
}
