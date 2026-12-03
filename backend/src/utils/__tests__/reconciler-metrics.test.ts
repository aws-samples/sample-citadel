/**
 * Tests for the apps-meta reconciler metric publisher: one PutMetricData call
 * in the Citadel/Reconciler namespace carrying the five run counts, never
 * throwing.
 */
import { mockClient } from "aws-sdk-client-mock";
import {
  CloudWatchClient,
  PutMetricDataCommand,
} from "@aws-sdk/client-cloudwatch";

import {
  publishAppsMetaReconcilerMetrics,
  publishProjectionOrphanMetrics,
} from "../reconciler-metrics";

const cwMock = mockClient(CloudWatchClient);

const COUNTS = {
  inSync: 1,
  orphan: 75,
  refused: 10,
  errors: 0,
  skippedNonApp: 67,
};

describe("publishAppsMetaReconcilerMetrics", () => {
  const originalEnv = process.env.ENVIRONMENT;
  let errSpy: jest.SpyInstance;

  beforeEach(() => {
    cwMock.reset();
    cwMock.on(PutMetricDataCommand).resolves({});
    process.env.ENVIRONMENT = "test";
    errSpy = jest.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    errSpy.mockRestore();
    if (originalEnv === undefined) delete process.env.ENVIRONMENT;
    else process.env.ENVIRONMENT = originalEnv;
  });

  it("sends one PutMetricData call to Citadel/Reconciler", async () => {
    await publishAppsMetaReconcilerMetrics(COUNTS);

    const calls = cwMock.commandCalls(PutMetricDataCommand);
    expect(calls).toHaveLength(1);
    expect(calls[0].args[0].input.Namespace).toBe("Citadel/Reconciler");
  });

  it("emits the five counts as Count metrics with the run's values", async () => {
    await publishAppsMetaReconcilerMetrics(COUNTS);

    const data =
      cwMock.commandCalls(PutMetricDataCommand)[0].args[0].input.MetricData!;
    const byName = Object.fromEntries(
      data.map((m) => [m.MetricName, [m.Value, m.Unit]]),
    );
    expect(byName).toEqual({
      InSync: [1, "Count"],
      Orphan: [75, "Count"],
      Refused: [10, "Count"],
      Errors: [0, "Count"],
      SkippedNonApp: [67, "Count"],
    });
  });

  it("emits a zero datapoint rather than omitting a clean count", async () => {
    await publishAppsMetaReconcilerMetrics({
      inSync: 3,
      orphan: 0,
      refused: 0,
      errors: 0,
      skippedNonApp: 0,
    });

    const data =
      cwMock.commandCalls(PutMetricDataCommand)[0].args[0].input.MetricData!;
    expect(data.map((m) => m.MetricName).sort()).toEqual([
      "Errors",
      "InSync",
      "Orphan",
      "Refused",
      "SkippedNonApp",
    ]);
  });

  it("dimensions every metric by Environment only", async () => {
    await publishAppsMetaReconcilerMetrics(COUNTS);

    const data =
      cwMock.commandCalls(PutMetricDataCommand)[0].args[0].input.MetricData!;
    for (const m of data) {
      expect(m.Dimensions).toEqual([{ Name: "Environment", Value: "test" }]);
    }
  });

  it("falls back to the dev environment when ENVIRONMENT is unset", async () => {
    delete process.env.ENVIRONMENT;

    await publishAppsMetaReconcilerMetrics(COUNTS);

    const data =
      cwMock.commandCalls(PutMetricDataCommand)[0].args[0].input.MetricData!;
    expect(data[0].Dimensions).toEqual([{ Name: "Environment", Value: "dev" }]);
  });

  it("treats a missing or non-finite count as zero", async () => {
    await publishAppsMetaReconcilerMetrics({
      inSync: 2,
      orphan: Number.NaN,
    } as unknown as typeof COUNTS);

    const data =
      cwMock.commandCalls(PutMetricDataCommand)[0].args[0].input.MetricData!;
    const byName = Object.fromEntries(data.map((m) => [m.MetricName, m.Value]));
    expect(byName).toEqual({
      InSync: 2,
      Orphan: 0,
      Refused: 0,
      Errors: 0,
      SkippedNonApp: 0,
    });
  });

  it("logs and swallows a CloudWatch failure", async () => {
    cwMock.on(PutMetricDataCommand).rejects(new Error("CW down"));

    await expect(
      publishAppsMetaReconcilerMetrics(COUNTS),
    ).resolves.toBeUndefined();
    expect(errSpy).toHaveBeenCalledWith(
      "[reconcile-apps-meta-scheduled] failed to publish metrics:",
      expect.any(Error),
    );
  });
});

describe("publishProjectionOrphanMetrics", () => {
  const originalEnv = process.env.ENVIRONMENT;
  let errSpy: jest.SpyInstance;

  beforeEach(() => {
    cwMock.reset();
    cwMock.on(PutMetricDataCommand).resolves({});
    process.env.ENVIRONMENT = "test";
    errSpy = jest.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    errSpy.mockRestore();
    if (originalEnv === undefined) delete process.env.ENVIRONMENT;
    else process.env.ENVIRONMENT = originalEnv;
  });

  it("sends one Citadel/Reconciler call with the five orphan counts as Count metrics", async () => {
    await publishProjectionOrphanMetrics({
      agentOrphans: 2,
      toolOrphans: 1,
      deleted: 3,
      refused: 0,
      errors: 1,
    });

    const calls = cwMock.commandCalls(PutMetricDataCommand);
    expect(calls).toHaveLength(1);
    expect(calls[0].args[0].input.Namespace).toBe("Citadel/Reconciler");
    const data = calls[0].args[0].input.MetricData!;
    expect(
      Object.fromEntries(data.map((m) => [m.MetricName, [m.Value, m.Unit]])),
    ).toEqual({
      ProjectionOrphanAgents: [2, "Count"],
      ProjectionOrphanTools: [1, "Count"],
      ProjectionOrphanDeleted: [3, "Count"],
      ProjectionOrphanRefused: [0, "Count"],
      ProjectionSweepErrors: [1, "Count"],
    });
    expect(data[0].Dimensions).toEqual([
      { Name: "Environment", Value: "test" },
    ]);
  });

  it("never throws when CloudWatch fails", async () => {
    cwMock.on(PutMetricDataCommand).rejects(new Error("CW down"));

    await expect(
      publishProjectionOrphanMetrics({
        agentOrphans: 0,
        toolOrphans: 0,
        deleted: 0,
        refused: 0,
        errors: 0,
      }),
    ).resolves.toBeUndefined();
    expect(errSpy).toHaveBeenCalled();
  });
});
