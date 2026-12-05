/**
 * alarm-thresholds.test.ts — CIT-565.
 *
 * The four platform-health alarm thresholds (node failure, queue wait,
 * AppSync 5XX, DLQ not empty) were dev-calibrated constants inlined in
 * telemetry-stack.ts, so production ran dev numbers. They are now per
 * environment settings (lib/alarm-thresholds.ts): a dev set and a prod set,
 * chosen by environment name, with ALARM_THRESHOLD_PROFILE to force one.
 *
 * Both sets are pinned here number by number. Changing one is a deliberate act
 * that has to change this file, and the table in docs/OBSERVABILITY.md.
 */
import * as fs from "fs";
import * as path from "path";
import {
  ALARM_THRESHOLDS,
  DEV_ALARM_THRESHOLDS,
  PROD_ALARM_THRESHOLDS,
  alarmThresholdProfile,
  resolveAlarmThresholds,
} from "../lib/alarm-thresholds";

describe("the dev set is exactly what telemetry-stack.ts used to hard-code", () => {
  test("node failure: >= 1 failure in a 5 minute period, any 1 of 3 periods", () => {
    expect(DEV_ALARM_THRESHOLDS.nodeFailure).toEqual({
      threshold: 1,
      evaluationPeriods: 3,
      datapointsToAlarm: 1,
    });
  });

  test("queue wait: > 30 000 ms for 3 consecutive periods", () => {
    expect(DEV_ALARM_THRESHOLDS.queueWaitMs).toEqual({
      threshold: 30000,
      evaluationPeriods: 3,
      datapointsToAlarm: 3,
    });
  });

  test("AppSync 5XX: >= 5 in one period", () => {
    expect(DEV_ALARM_THRESHOLDS.appSync5xx).toEqual({
      threshold: 5,
      evaluationPeriods: 1,
      datapointsToAlarm: 1,
    });
  });

  test("DLQ not empty: any message", () => {
    expect(DEV_ALARM_THRESHOLDS.dlqNotEmpty).toEqual({
      threshold: 1,
      evaluationPeriods: 1,
      datapointsToAlarm: 1,
    });
  });
});

describe("the prod defaults", () => {
  test("node failure: >= 3 failures in a 5 minute period, any 1 of 3 periods", () => {
    expect(PROD_ALARM_THRESHOLDS.nodeFailure).toEqual({
      threshold: 3,
      evaluationPeriods: 3,
      datapointsToAlarm: 1,
    });
  });

  test("queue wait: the same 30 000 ms bound for 3 consecutive periods", () => {
    expect(PROD_ALARM_THRESHOLDS.queueWaitMs).toEqual({
      threshold: 30000,
      evaluationPeriods: 3,
      datapointsToAlarm: 3,
    });
  });

  test("AppSync 5XX: >= 10 in a period, 2 consecutive periods", () => {
    expect(PROD_ALARM_THRESHOLDS.appSync5xx).toEqual({
      threshold: 10,
      evaluationPeriods: 2,
      datapointsToAlarm: 2,
    });
  });

  test("DLQ not empty: any message, in prod too", () => {
    expect(PROD_ALARM_THRESHOLDS.dlqNotEmpty).toEqual({
      threshold: 1,
      evaluationPeriods: 1,
      datapointsToAlarm: 1,
    });
  });

  test("the two sets are different (otherwise there is no per-environment setting)", () => {
    expect(PROD_ALARM_THRESHOLDS).not.toEqual(DEV_ALARM_THRESHOLDS);
  });
});

describe.each([
  ["dev", DEV_ALARM_THRESHOLDS],
  ["prod", PROD_ALARM_THRESHOLDS],
] as const)("%s set is internally valid", (_name, set) => {
  test.each(Object.entries(set))("%s", (_key, t) => {
    expect(t.threshold).toBeGreaterThan(0);
    expect(Number.isInteger(t.evaluationPeriods)).toBe(true);
    expect(t.datapointsToAlarm).toBeGreaterThanOrEqual(1);
    expect(t.datapointsToAlarm).toBeLessThanOrEqual(t.evaluationPeriods);
  });

  test("is frozen, so a stack cannot mutate the shared defaults", () => {
    expect(Object.isFrozen(set)).toBe(true);
    expect(Object.isFrozen(set.nodeFailure)).toBe(true);
  });
});

describe("alarmThresholdProfile", () => {
  test.each(["dev", "test", "sandbox", "pr-123", "perf"])(
    "%s uses the dev set",
    (env) => {
      expect(alarmThresholdProfile(env, {})).toBe("dev");
    },
  );

  test.each(["prod", "production", "prod-eu", "prd", "staging", "stage"])(
    "%s uses the prod set",
    (env) => {
      expect(alarmThresholdProfile(env, {})).toBe("prod");
    },
  );

  // Near misses: names that merely contain the letters.
  test.each(["reprod", "nonprod-sandbox", "devprod"])(
    "%s is not mistaken for a production environment",
    (env) => {
      expect(alarmThresholdProfile(env, {})).toBe("dev");
    },
  );

  // CIT-614: names that START like a production name are ambiguous. The
  // classifier refuses to guess; ENVIRONMENT_CLASS (or the profile override)
  // resolves them.
  test.each(["product-demo", "product-demo-dev"])(
    "%s is ambiguous and throws until ENVIRONMENT_CLASS says which it is",
    (env) => {
      expect(() => alarmThresholdProfile(env, {})).toThrow(
        /ENVIRONMENT_CLASS=production/,
      );
      expect(
        alarmThresholdProfile(env, { ENVIRONMENT_CLASS: "development" }),
      ).toBe("dev");
      expect(
        alarmThresholdProfile(env, { ENVIRONMENT_CLASS: "production" }),
      ).toBe("prod");
      expect(
        alarmThresholdProfile(env, { ALARM_THRESHOLD_PROFILE: "dev" }),
      ).toBe("dev");
    },
  );

  test("ALARM_THRESHOLD_PROFILE forces a profile for any environment", () => {
    expect(
      alarmThresholdProfile("perf", { ALARM_THRESHOLD_PROFILE: "prod" }),
    ).toBe("prod");
    expect(
      alarmThresholdProfile("prod", { ALARM_THRESHOLD_PROFILE: "dev" }),
    ).toBe("dev");
  });

  test("an invalid ALARM_THRESHOLD_PROFILE fails instead of falling back", () => {
    expect(() =>
      alarmThresholdProfile("prod", { ALARM_THRESHOLD_PROFILE: "loose" }),
    ).toThrow(/ALARM_THRESHOLD_PROFILE/);
  });

  test("an empty ALARM_THRESHOLD_PROFILE means unset", () => {
    expect(alarmThresholdProfile("prod", { ALARM_THRESHOLD_PROFILE: "" })).toBe(
      "prod",
    );
  });
});

describe("resolveAlarmThresholds", () => {
  test("returns the set of the environment's profile", () => {
    expect(resolveAlarmThresholds("dev", {})).toBe(DEV_ALARM_THRESHOLDS);
    expect(resolveAlarmThresholds("prod", {})).toBe(PROD_ALARM_THRESHOLDS);
    expect(resolveAlarmThresholds("staging", {})).toBe(PROD_ALARM_THRESHOLDS);
  });

  test("ALARM_THRESHOLDS maps each profile to its set", () => {
    expect(ALARM_THRESHOLDS.dev).toBe(DEV_ALARM_THRESHOLDS);
    expect(ALARM_THRESHOLDS.prod).toBe(PROD_ALARM_THRESHOLDS);
  });
});

describe("docs/OBSERVABILITY.md documents both sets", () => {
  const doc = fs.readFileSync(
    path.join(__dirname, "..", "..", "docs", "OBSERVABILITY.md"),
    "utf8",
  );

  test("has an alarm thresholds section naming the module", () => {
    expect(doc).toMatch(/alarm-thresholds\.ts/);
    expect(doc).toMatch(/ALARM_THRESHOLD_PROFILE/);
  });

  test.each([
    ["dev", DEV_ALARM_THRESHOLDS],
    ["prod", PROD_ALARM_THRESHOLDS],
  ] as const)("the %s numbers appear in its table", (name, set) => {
    const row = doc
      .split("\n")
      .find((l) => l.startsWith(`| ${name} `) && l.includes("30000"));
    expect(row).toBeDefined();
    const cells = row!.split("|").map((c) => c.trim());
    expect(cells).toEqual(
      expect.arrayContaining([
        `${set.nodeFailure.threshold}`,
        `${set.queueWaitMs.threshold}`,
        `${set.appSync5xx.threshold}`,
        `${set.dlqNotEmpty.threshold}`,
      ]),
    );
  });
});
