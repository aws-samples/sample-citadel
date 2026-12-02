/**
 * governance.eval.seed.heal.blocked must reach the platform bus.
 *
 * seed-eval-suites-contract.test.ts mocks emitGovernanceEvent, so it cannot see
 * where the event is sent. This file runs the real emitter (notifier-base.ts)
 * against a mocked EventBridge client and checks the PutEvents entry the seed
 * handler produces on the blocked-heal path.
 */
import { mockClient } from "aws-sdk-client-mock";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  PutCommand,
  GetCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  EventBridgeClient,
  PutEventsCommand,
} from "@aws-sdk/client-eventbridge";
import type { CloudFormationCustomResourceEvent, Context } from "aws-lambda";

// Mock https.request for the CFN response while preserving https.Agent (see
// the same mock in seed-eval-suites-contract.test.ts).
jest.mock("https", () => ({
  ...jest.requireActual("https"),
  request: (_options: unknown, callback?: () => void) => {
    if (typeof callback === "function") {
      callback();
    }
    return { on: jest.fn(), write: jest.fn(), end: jest.fn() };
  },
}));

const PLATFORM_BUS = "citadel-agents-test";

process.env.EVAL_SUITES_TABLE = "citadel-eval-suites-test";
process.env.EVAL_CASES_TABLE = "citadel-eval-cases-test";

import { handler, SEED_EVAL_SUITES } from "../seed-eval-suites";
import { __resetGovernanceNotifierForTest } from "../../utils/notifier-base";

const ddbClientMock = mockClient(DynamoDBClient);
const ddbMock = mockClient(DynamoDBDocumentClient);
const ebMock = mockClient(EventBridgeClient);

const invokeHandler = handler as (
  event: CloudFormationCustomResourceEvent,
  context: Context,
) => Promise<void>;

const event = {
  RequestType: "Update",
  ServiceToken:
    "arn:aws:lambda:us-east-1:123456789012:function:seed-eval-suites",
  ResponseURL:
    "https://cloudformation-custom-resource-response-useast1.s3.amazonaws.com/response",
  StackId: "arn:aws:cloudformation:us-east-1:123456789012:stack/test/guid",
  RequestId: "unique-id-1234",
  ResourceType: "Custom::SeedEvalSuites",
  LogicalResourceId: "SeedEvalSuitesResource",
  ResourceProperties: {
    ServiceToken:
      "arn:aws:lambda:us-east-1:123456789012:function:seed-eval-suites",
    Version: "v1.0.0",
  },
} as CloudFormationCustomResourceEvent;

const context = {
  callbackWaitsForEmptyEventLoop: false,
  functionName: "seed-eval-suites",
  awsRequestId: "req-123",
  getRemainingTimeInMillis: () => 30000,
} as unknown as Context;

/** Make every suite Put fail its condition and every read return a FROZEN row. */
function blockEverySuite(): void {
  const conditionalError = new Error("The conditional request failed");
  conditionalError.name = "ConditionalCheckFailedException";
  ddbMock.on(PutCommand).rejects(conditionalError);
  ddbMock.on(GetCommand).resolves({
    Item: {
      suiteId: "frozen-suite-id",
      name: "Intake Agent Baseline Suite",
      status: "FROZEN",
      references: [],
      seedVersion: 1,
    },
  });
}

describe("seed-eval-suites — blocked-heal PutEvents entry", () => {
  const savedBus = process.env.EVENT_BUS_NAME;
  let logSpy: jest.SpyInstance;

  beforeEach(() => {
    ddbMock.reset();
    ebMock.reset();
    ebMock.on(PutEventsCommand).resolves({ FailedEntryCount: 0, Entries: [] });
    __resetGovernanceNotifierForTest();
    logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
  });

  afterEach(() => {
    logSpy.mockRestore();
    if (savedBus === undefined) delete process.env.EVENT_BUS_NAME;
    else process.env.EVENT_BUS_NAME = savedBus;
  });

  afterAll(() => {
    ddbMock.restore();
    ddbClientMock.restore();
    ebMock.restore();
  });

  test("each entry carries EventBusName set to the platform bus from EVENT_BUS_NAME", async () => {
    process.env.EVENT_BUS_NAME = PLATFORM_BUS;
    blockEverySuite();

    await invokeHandler(event, context);

    const entries = ebMock
      .commandCalls(PutEventsCommand)
      .flatMap((c) => c.args[0].input.Entries ?? []);
    expect(entries).toHaveLength(SEED_EVAL_SUITES.length);
    for (const entry of entries) {
      expect(entry).toMatchObject({
        EventBusName: PLATFORM_BUS,
        Source: "citadel.backend",
        DetailType: "governance.eval.seed.heal.blocked",
      });
    }
  });

  test("without EVENT_BUS_NAME the entry goes to the default bus (the failure mode the CDK env var prevents)", async () => {
    delete process.env.EVENT_BUS_NAME;
    blockEverySuite();

    await invokeHandler(event, context);

    const entries = ebMock
      .commandCalls(PutEventsCommand)
      .flatMap((c) => c.args[0].input.Entries ?? []);
    expect(entries.length).toBeGreaterThan(0);
    expect(entries.every((e) => e.EventBusName === "default")).toBe(true);
  });
});
