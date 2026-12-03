/**
 * Tests for reconcile-apps-meta-scheduled-handler — verifies the handler
 * delegates to runReconciliation with apply:true, returns the summary in
 * the expected envelope on success, and re-throws on failure so the
 * Lambda retry policy / DLQ pathway can take over.
 */

import { mockClient } from "aws-sdk-client-mock";
import {
  CloudWatchClient,
  PutMetricDataCommand,
} from "@aws-sdk/client-cloudwatch";

const cwMock = mockClient(CloudWatchClient);
const mockRunReconciliation = jest.fn();
jest.mock("../../../scripts/reconcile-apps-meta", () => ({
  runReconciliation: mockRunReconciliation,
}));

const mockRunProjectionOrphanSweep = jest.fn();
jest.mock("../../../scripts/lib/projection-orphan-sweep", () => ({
  runProjectionOrphanSweep: mockRunProjectionOrphanSweep,
  realProjectionOrphanDeps: jest.fn(() => ({ fake: "deps" })),
}));

import { handler } from "../reconcile-apps-meta-scheduled-handler";

describe("reconcile-apps-meta-scheduled-handler", () => {
  let logSpy: jest.SpyInstance;
  let errSpy: jest.SpyInstance;

  beforeEach(() => {
    mockRunReconciliation.mockReset();
    cwMock.reset();
    cwMock.on(PutMetricDataCommand).resolves({});
    logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
    errSpy = jest.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    logSpy.mockRestore();
    errSpy.mockRestore();
  });

  it("returns statusCode 200 with the summary body on success", async () => {
    const summary = {
      mode: "apply" as const,
      scannedRegistry: 3,
      scannedMeta: 3,
      inSync: 3,
      missing: 0,
      stale: 0,
      orphan: 0,
      fixed: 0,
      errors: 0,
    };
    mockRunReconciliation.mockResolvedValue(summary);

    const result = await handler();

    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body)).toEqual(summary);
  });

  it("always passes apply:true to runReconciliation", async () => {
    mockRunReconciliation.mockResolvedValue({
      mode: "apply",
      scannedRegistry: 0,
      scannedMeta: 0,
      inSync: 0,
      missing: 0,
      stale: 0,
      orphan: 0,
      fixed: 0,
      errors: 0,
    });

    await handler();

    expect(mockRunReconciliation).toHaveBeenCalledTimes(1);
    expect(mockRunReconciliation).toHaveBeenCalledWith({ apply: true });
  });

  it("re-throws and logs when runReconciliation rejects", async () => {
    const boom = new Error("registry exploded");
    mockRunReconciliation.mockRejectedValue(boom);

    await expect(handler()).rejects.toThrow("registry exploded");
    expect(errSpy).toHaveBeenCalledWith(
      "[reconcile-apps-meta-scheduled] failed:",
      boom,
    );
  });

  describe("metrics", () => {
    const summaryWithRefusals = {
      mode: "apply" as const,
      scannedRegistry: 78,
      scannedMeta: 76,
      inSync: 1,
      missing: 0,
      stale: 0,
      orphan: 65,
      fixed: 0,
      errors: 2,
      refused: 10,
      skippedNonApp: 67,
    };

    const published = (): Record<string, number | undefined> => {
      const calls = cwMock.commandCalls(PutMetricDataCommand);
      expect(calls).toHaveLength(1);
      expect(calls[0].args[0].input.Namespace).toBe("Citadel/Reconciler");
      return Object.fromEntries(
        (calls[0].args[0].input.MetricData ?? []).map((m) => [
          m.MetricName,
          m.Value,
        ]),
      );
    };

    it("publishes the run's InSync, Orphan, Refused, Errors and SkippedNonApp counts", async () => {
      mockRunReconciliation.mockResolvedValue(summaryWithRefusals);

      await handler();

      expect(published()).toEqual({
        InSync: 1,
        Orphan: 65,
        Refused: 10,
        Errors: 2,
        SkippedNonApp: 67,
      });
    });

    it("still returns 200 with the summary when publishing the metrics fails", async () => {
      mockRunReconciliation.mockResolvedValue(summaryWithRefusals);
      cwMock.on(PutMetricDataCommand).rejects(new Error("CW down"));

      const result = await handler();

      expect(result.statusCode).toBe(200);
      expect(JSON.parse(result.body)).toEqual(summaryWithRefusals);
    });

    it("publishes Errors=1 and zero counts, then re-throws, when the run itself fails", async () => {
      mockRunReconciliation.mockRejectedValue(new Error("registry exploded"));

      await expect(handler()).rejects.toThrow("registry exploded");

      expect(published()).toEqual({
        InSync: 0,
        Orphan: 0,
        Refused: 0,
        Errors: 1,
        SkippedNonApp: 0,
      });
    });

    it("re-throws the original error when publishing after a failed run also fails", async () => {
      mockRunReconciliation.mockRejectedValue(new Error("registry exploded"));
      cwMock.on(PutMetricDataCommand).rejects(new Error("CW down"));

      await expect(handler()).rejects.toThrow("registry exploded");
    });
  });

  describe("projection orphan sweep", () => {
    const APPS_SUMMARY = {
      mode: "apply" as const,
      scannedRegistry: 1,
      scannedMeta: 1,
      inSync: 1,
      missing: 0,
      stale: 0,
      orphan: 0,
      fixed: 0,
      errors: 0,
      refused: 0,
      refusedMeta: 0,
      skippedNonApp: 0,
    };
    const SWEEP_SUMMARY = {
      mode: "dry-run" as const,
      agentRowsScanned: 5,
      toolRowsScanned: 4,
      agentOrphans: 2,
      toolOrphans: 1,
      deleted: 0,
      changedSinceScan: 0,
      refused: 0,
      errors: 0,
    };
    const ENV_KEYS = [
      "AGENT_CONFIG_TABLE",
      "TOOLS_CONFIG_TABLE",
      "REGISTRY_ID",
      "PROJECTION_ORPHAN_SWEEP_APPLY",
    ] as const;
    const saved: Record<string, string | undefined> = {};

    const sweepMetrics = (): Record<string, number | undefined> | undefined => {
      const call = cwMock
        .commandCalls(PutMetricDataCommand)
        .find((c) =>
          (c.args[0].input.MetricData ?? []).some((m) =>
            String(m.MetricName).startsWith("Projection"),
          ),
        );
      if (!call) return undefined;
      return Object.fromEntries(
        (call.args[0].input.MetricData ?? []).map((m) => [
          m.MetricName,
          m.Value,
        ]),
      );
    };

    beforeEach(() => {
      for (const k of ENV_KEYS) saved[k] = process.env[k];
      process.env.AGENT_CONFIG_TABLE = "citadel-agents-test";
      process.env.TOOLS_CONFIG_TABLE = "citadel-tools-test";
      process.env.REGISTRY_ID = "reg-1";
      delete process.env.PROJECTION_ORPHAN_SWEEP_APPLY;
      process.env.AWS_REGION = "us-west-2";
      mockRunReconciliation.mockResolvedValue(APPS_SUMMARY);
      mockRunProjectionOrphanSweep.mockReset();
      mockRunProjectionOrphanSweep.mockResolvedValue(SWEEP_SUMMARY);
    });

    afterEach(() => {
      for (const k of ENV_KEYS) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    });

    it("runs as a dry run by default and publishes the orphan counts", async () => {
      await handler();

      expect(mockRunProjectionOrphanSweep).toHaveBeenCalledTimes(1);
      expect(mockRunProjectionOrphanSweep.mock.calls[0][0]).toEqual({
        agentsTable: "citadel-agents-test",
        toolsTable: "citadel-tools-test",
        apply: false,
      });
      expect(sweepMetrics()).toEqual({
        ProjectionOrphanAgents: 2,
        ProjectionOrphanTools: 1,
        ProjectionOrphanDeleted: 0,
        ProjectionOrphanRefused: 0,
        ProjectionSweepErrors: 0,
      });
    });

    it('applies only when PROJECTION_ORPHAN_SWEEP_APPLY is exactly "true"', async () => {
      process.env.PROJECTION_ORPHAN_SWEEP_APPLY = "TRUE";
      await handler();
      expect(mockRunProjectionOrphanSweep.mock.calls[0][0].apply).toBe(false);

      mockRunProjectionOrphanSweep.mockClear();
      process.env.PROJECTION_ORPHAN_SWEEP_APPLY = "true";
      await handler();
      expect(mockRunProjectionOrphanSweep.mock.calls[0][0].apply).toBe(true);
    });

    it("skips the sweep when a table name is not configured", async () => {
      delete process.env.TOOLS_CONFIG_TABLE;

      const result = await handler();

      expect(result.statusCode).toBe(200);
      expect(mockRunProjectionOrphanSweep).not.toHaveBeenCalled();
      expect(sweepMetrics()).toBeUndefined();
    });

    it("a sweep that throws publishes ProjectionSweepErrors=1 and does not fail the apps-meta run", async () => {
      mockRunProjectionOrphanSweep.mockRejectedValue(new Error("scan denied"));

      const result = await handler();

      expect(result.statusCode).toBe(200);
      expect(JSON.parse(result.body)).toEqual(APPS_SUMMARY);
      expect(sweepMetrics()).toEqual({
        ProjectionOrphanAgents: 0,
        ProjectionOrphanTools: 0,
        ProjectionOrphanDeleted: 0,
        ProjectionOrphanRefused: 0,
        ProjectionSweepErrors: 1,
      });
    });

    it("still runs the sweep when the apps-meta run fails, and re-throws that failure", async () => {
      mockRunReconciliation.mockRejectedValue(new Error("registry exploded"));

      await expect(handler()).rejects.toThrow("registry exploded");

      expect(mockRunProjectionOrphanSweep).toHaveBeenCalledTimes(1);
    });
  });
});
