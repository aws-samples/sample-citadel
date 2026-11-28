/**
 * getLegacyAgentRow must not map SDK/IAM errors to null. app-publish-handler
 * skips the record-approval check when the lookup returns null, so a swallowed
 * AccessDenied would fail OPEN (an unapproved legacy agent publishes). Only a
 * genuinely absent row returns null. (Class 1; DynamoDB GetItem has no
 * item-level not-found error, so the allowlist is empty.)
 */
process.env.REGISTRY_ID = "test-registry-id";
process.env.APPS_TABLE = "citadel-apps-test";
process.env.WORKFLOWS_TABLE = "citadel-workflows-test";
process.env.AGENT_CONFIG_TABLE = "citadel-agents-test";
process.env.EVENT_BUS_NAME = "citadel-agents-test";
process.env.USER_POOL_ID = "us-east-1_test";
process.env.AUTHORITY_UNITS_TABLE = "test-authority-units";
process.env.APPSYNC_ENDPOINT =
  "https://test-api.appsync-api.us-east-1.amazonaws.com/graphql";
process.env.AWS_REGION = "us-east-1";
process.env.MODEL_CATALOG_TABLE = "citadel-model-catalog-test";

import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";

const ddbMock = mockClient(DynamoDBDocumentClient);

jest.mock("../../utils/appsync", () => ({
  getUserId: jest.fn().mockReturnValue("user-123"),
}));
jest.mock("../../utils/appsync-publish", () => ({
  publishAppStatusEvent: jest.fn().mockResolvedValue({}),
}));

import { getLegacyAgentRow } from "../registry-agent-record-resolver";

const named = (name: string): Error =>
  Object.assign(new Error(`${name} from SDK`), { name });

describe("getLegacyAgentRow — SDK errors surface", () => {
  let warnSpy: jest.SpyInstance;

  beforeEach(() => {
    ddbMock.reset();
    warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => warnSpy.mockRestore());

  test.each(["AccessDeniedException", "ThrottlingException"])(
    "rejects with %s instead of returning null (no fail-open)",
    async (name) => {
      ddbMock.on(GetCommand).rejects(named(name));
      await expect(getLegacyAgentRow("legacy_agent")).rejects.toMatchObject({
        name,
      });
    },
  );

  test("logs the error name before rethrowing", async () => {
    ddbMock.on(GetCommand).rejects(named("AccessDeniedException"));
    await expect(getLegacyAgentRow("legacy_agent")).rejects.toBeDefined();
    expect(JSON.stringify(warnSpy.mock.calls)).toContain(
      "AccessDeniedException",
    );
  });

  test("not-found case: an absent row still returns null", async () => {
    ddbMock.on(GetCommand).resolves({});
    await expect(getLegacyAgentRow("legacy_agent")).resolves.toBeNull();
  });

  test("a present row maps state and registryStatus", async () => {
    ddbMock.on(GetCommand).resolves({
      Item: { agentId: "legacy_agent", state: "active" },
    });
    await expect(getLegacyAgentRow("legacy_agent")).resolves.toMatchObject({
      state: "active",
    });
  });
});
