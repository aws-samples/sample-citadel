/**
 * getAgentConfig (registry-enabled) must not answer "not found" when the
 * registry could not be read.
 *
 * getAgentConfigRegistry falls back to the legacy DynamoDB table when the
 * registry read throws. A registry record has no legacy row, so after a
 * transient registry failure (5xx, throttling, timeout, network) the fallback
 * found nothing and the resolver returned null: the same answer as "this agent
 * does not exist". The app detail Agents tab then showed "Missing agent <id>"
 * with an Unbind action for an agent that was only unreachable for a moment.
 *
 * Now a transient registry failure that the legacy table cannot answer throws
 * an explicit lookup error, which the client reports as "Could not load agent"
 * with a Retry action. A definitive answer is unchanged: the registry's 404,
 * a non-transient registry error, or a legacy row all behave as before.
 */
import { GetCommand, DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";

const dynamoMock = mockClient(DynamoDBDocumentClient);

const mockGetResource = jest.fn();

jest.mock("../../services/registry-service", () => {
  const MockRS = jest.fn().mockImplementation(() => ({
    getResource: mockGetResource,
    mapToAgentConfig: (record: { recordId: string }) => ({
      agentId: record.recordId,
      orgId: "org-a",
      config: "{}",
      state: "active",
      categories: [] as string[],
    }),
  }));
  MockRS.isThrottlingError = () => false;
  return {
    RegistryService: MockRS,
    RegistryRecordStatusValues: {
      DRAFT: "DRAFT",
      PENDING_APPROVAL: "PENDING_APPROVAL",
      APPROVED: "APPROVED",
      REJECTED: "REJECTED",
      DEPRECATED: "DEPRECATED",
      CREATING: "CREATING",
      UPDATING: "UPDATING",
      CREATE_FAILED: "CREATE_FAILED",
      UPDATE_FAILED: "UPDATE_FAILED",
    },
    RegistryThrottledError: class RegistryThrottledError extends Error {
      retryable = true;
      constructor(message: string) {
        super(message);
        this.name = "RegistryThrottledError";
      }
    },
  };
});

import {
  getAgentConfigRegistry,
  handler,
  _resetRegistryService,
} from "../agent-config-resolver";

const orgAEvent = {
  identity: { claims: { "custom:organization": "org-a" } },
};

function awsError(
  name: string,
  httpStatusCode?: number,
): Error & { $metadata?: { httpStatusCode: number } } {
  const err = new Error(`${name} from registry`) as Error & {
    $metadata?: { httpStatusCode: number };
  };
  err.name = name;
  if (httpStatusCode !== undefined) err.$metadata = { httpStatusCode };
  return err;
}

describe("getAgentConfigRegistry: registry read failures", () => {
  beforeEach(() => {
    process.env.AGENT_CONFIG_TABLE = "test-agents";
    process.env.REGISTRY_ENABLED = "true";
    process.env.REGISTRY_ID = "test-registry";
    _resetRegistryService();
    jest.clearAllMocks();
    dynamoMock.reset();
    dynamoMock.on(GetCommand).resolves({});
    jest.spyOn(console, "warn").mockImplementation(() => {});
    jest.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe("transient registry failure and no legacy row", () => {
    const transient: Array<[string, Error]> = [
      ["a 503 response", awsError("ServiceUnavailableException", 503)],
      ["a 500 status with an unknown name", awsError("UnknownError", 500)],
      ["a throttling exception", awsError("ThrottlingException", 400)],
      ["too many requests", awsError("TooManyRequestsException", 429)],
      ["an internal server exception", awsError("InternalServerException")],
      ["a timeout", awsError("TimeoutError")],
      ["a networking error", awsError("NetworkingError")],
      ["a connection reset", awsError("ECONNRESET")],
      ["a registry throttled error", awsError("RegistryThrottledError")],
    ];

    test.each(transient)(
      "throws an explicit lookup error for %s",
      async (_label, err) => {
        mockGetResource.mockRejectedValue(err);

        await expect(
          getAgentConfigRegistry("agent-1", orgAEvent),
        ).rejects.toThrow(/^AgentLookupError: .*agent-1/);
      },
    );

    test("the lookup error names the agent and says the lookup can be retried", async () => {
      mockGetResource.mockRejectedValue(
        awsError("ServiceUnavailableException", 503),
      );

      await expect(
        getAgentConfigRegistry("agent-1", orgAEvent),
      ).rejects.toThrow(/retry/i);
    });

    test("the lookup error does not leak the underlying registry message", async () => {
      mockGetResource.mockRejectedValue(
        awsError("ServiceUnavailableException", 503),
      );

      await expect(
        getAgentConfigRegistry("agent-1", orgAEvent),
      ).rejects.not.toThrow(/ServiceUnavailableException/);
    });
  });

  describe("answers that are still definitive", () => {
    test("the registry's own not-found (null) with no legacy row stays null", async () => {
      mockGetResource.mockResolvedValue(null);

      await expect(
        getAgentConfigRegistry("agent-1", orgAEvent),
      ).resolves.toBeNull();
    });

    test("a non-transient registry error with no legacy row stays null (a legacy id the registry rejects)", async () => {
      mockGetResource.mockRejectedValue(awsError("ValidationException", 400));

      await expect(
        getAgentConfigRegistry("legacy-agent", orgAEvent),
      ).resolves.toBeNull();
    });

    test("a transient registry error with a legacy row still serves the legacy row", async () => {
      mockGetResource.mockRejectedValue(
        awsError("ServiceUnavailableException", 503),
      );
      dynamoMock.on(GetCommand).resolves({
        Item: {
          agentId: "agent-1",
          orgId: "org-a",
          config: "{}",
          state: "active",
        },
      });

      const result = await getAgentConfigRegistry("agent-1", orgAEvent);

      expect(result?.agentId).toBe("agent-1");
    });

    test("a transient registry error with a legacy row of another organisation stays null", async () => {
      mockGetResource.mockRejectedValue(
        awsError("ServiceUnavailableException", 503),
      );
      dynamoMock.on(GetCommand).resolves({
        Item: {
          agentId: "agent-1",
          orgId: "org-b",
          config: "{}",
          state: "active",
        },
      });

      await expect(
        getAgentConfigRegistry("agent-1", orgAEvent),
      ).resolves.toBeNull();
    });

    test("a registry record is returned without touching the legacy table", async () => {
      mockGetResource.mockResolvedValue({
        recordId: "agent-1",
        name: "A",
        status: "APPROVED",
        customDescriptorContent: JSON.stringify({ citadelKind: "agent" }),
      });

      const result = await getAgentConfigRegistry("agent-1", orgAEvent);

      expect(result?.agentId).toBe("agent-1");
      expect(dynamoMock.commandCalls(GetCommand)).toHaveLength(0);
    });
  });

  describe("the getAgentConfig field", () => {
    test("rejects with the lookup error so the client can tell it from not-found", async () => {
      mockGetResource.mockRejectedValue(
        awsError("ServiceUnavailableException", 503),
      );

      await expect(
        handler({
          info: { fieldName: "getAgentConfig" },
          arguments: { agentId: "agent-1" },
          ...orgAEvent,
        } as unknown as Parameters<typeof handler>[0]),
      ).rejects.toThrow(/AgentLookupError/);
    });

    test("resolves null for an agent that is not in the registry", async () => {
      mockGetResource.mockResolvedValue(null);

      await expect(
        handler({
          info: { fieldName: "getAgentConfig" },
          arguments: { agentId: "agent-1" },
          ...orgAEvent,
        } as unknown as Parameters<typeof handler>[0]),
      ).resolves.toBeNull();
    });
  });
});
