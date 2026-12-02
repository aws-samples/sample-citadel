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
});
