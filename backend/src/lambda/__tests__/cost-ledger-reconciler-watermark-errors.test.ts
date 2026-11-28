/**
 * The reconciler watermark read must not map SDK/IAM errors to "cold start".
 * A swallowed AccessDenied (the 7b800fbb incident) made the reconciler
 * silently restart from the default window. Absent row => cold start still
 * works; any thrown error surfaces and the run fails.
 */
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import { CloudWatchClient } from "@aws-sdk/client-cloudwatch";
import { mockClient } from "aws-sdk-client-mock";

process.env.COST_LEDGER_TABLE = "citadel-cost-ledger-test";
process.env.ENVIRONMENT = "test";
process.env.SETTLE_LAG_MINUTES = "15";
process.env.MAX_WINDOWS_PER_RUN = "6";
process.env.METRIC_NAMESPACE = "Citadel/CostReconciler";
process.env.COST_RECONCILER_TIER_B_ENABLED = "false";

import { ScanCommand, PutCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import {
  GetMetricDataCommand,
  PutMetricDataCommand,
} from "@aws-sdk/client-cloudwatch";
import { handler } from "../cost-ledger-reconciler";

const ddbMock = mockClient(DynamoDBDocumentClient);
const cwMock = mockClient(CloudWatchClient);

const named = (name: string): Error =>
  Object.assign(new Error(`${name} from SDK`), { name });

describe("cost-ledger-reconciler watermark read — SDK errors surface", () => {
  let nowSpy: jest.SpyInstance;
  let warnSpy: jest.SpyInstance;
  let errorSpy: jest.SpyInstance;

  beforeEach(() => {
    ddbMock.reset();
    cwMock.reset();
    nowSpy = jest
      .spyOn(Date, "now")
      .mockReturnValue(Date.parse("2026-07-25T14:20:00.000Z"));
    warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    ddbMock.on(ScanCommand).resolves({ Items: [] });
    ddbMock.on(PutCommand).resolves({});
    ddbMock.on(UpdateCommand).resolves({});
    cwMock.on(GetMetricDataCommand).resolves({ MetricDataResults: [] });
    cwMock.on(PutMetricDataCommand).resolves({});
  });

  afterEach(() => {
    nowSpy.mockRestore();
    warnSpy.mockRestore();
    errorSpy.mockRestore();
  });

  test.each(["AccessDeniedException", "ThrottlingException"])(
    "%s on the watermark GetItem fails the run instead of acting as a cold start",
    async (name) => {
      ddbMock.on(GetCommand).rejects(named(name));
      await expect(handler()).rejects.toMatchObject({ name });
      // No window marker may be written off a failed watermark read.
      expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
    },
  );

  test("logs the error name before rethrowing", async () => {
    ddbMock.on(GetCommand).rejects(named("AccessDeniedException"));
    await expect(handler()).rejects.toBeDefined();
    const logged = JSON.stringify([
      ...warnSpy.mock.calls,
      ...errorSpy.mock.calls,
    ]);
    expect(logged).toContain("AccessDeniedException");
  });

  test("not-found case: an absent watermark row is still a cold start", async () => {
    ddbMock.on(GetCommand).resolves({ Item: undefined });
    await handler();
    const markerPuts = ddbMock
      .commandCalls(PutCommand)
      .filter((c) => String(c.args[0].input.Item?.SK).startsWith("WINDOW#"));
    expect(markerPuts).toHaveLength(1);
  });
});
