/**
 * Tests for fabricator-queue-resolver Lambda (mapRow/normalization
 * behavior). Org-scoping / cross-tenant security behavior is covered
 * separately in fabricator-queue-resolver-org-scoping.test.ts.
 *
 * The resolver reads the durable fabrication-jobs table (source of truth for
 * per-agent fabrication status) via the org-scoped `OrgIndex` GSI
 * (orgId PK / submittedAt SK) — always scoped to the caller's own
 * server-derived org. When a projectId is supplied, results are further
 * filtered (client-side, within the org-scoped set) to that project's
 * orchestrationId. Rows map to FabricationQueueItem, sorted by submittedAt
 * descending. SDK/IAM errors are rethrown (never mapped to []).
 */
import {
  DynamoDBDocumentClient,
  QueryCommand,
  ScanCommand,
} from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";

const ddbMock = mockClient(DynamoDBDocumentClient);

jest.mock("../../utils/auth-event", () => ({
  extractOrgFromEvent: jest.fn(),
}));

import { extractOrgFromEvent } from "../../utils/auth-event";

process.env.FABRICATION_JOBS_TABLE = "citadel-fabrication-jobs-test";

import { handler } from "../fabricator-queue-resolver";

type HandlerEvent = Parameters<typeof handler>[0];

const mockExtractOrg = extractOrgFromEvent as jest.MockedFunction<
  typeof extractOrgFromEvent
>;

/** Build the minimal AppSync event the resolver reads (info.fieldName + arguments + identity). */
const makeEvent = (args: { projectId?: string } = {}): HandlerEvent =>
  ({
    info: { fieldName: "getFabricatorQueue" },
    arguments: args,
    identity: { sub: "caller-1", "custom:organization": "org-caller" },
  }) as unknown as HandlerEvent;

const row = (over: Record<string, unknown>) => ({
  orchestrationId: "0",
  agentUseId: "req-1",
  orgId: "org-caller",
  status: "PENDING",
  agentName: "AgentOne",
  taskDescription: "do a thing",
  submittedAt: "2026-06-01T00:00:00.000Z",
  ...over,
});

describe("fabricator-queue-resolver", () => {
  beforeEach(() => {
    ddbMock.reset();
    jest.clearAllMocks();
    process.env.FABRICATION_JOBS_TABLE = "citadel-fabrication-jobs-test";
    mockExtractOrg.mockResolvedValue("org-caller");
  });

  test("Queries the org GSI (never a Scan) and maps rows when no projectId is given", async () => {
    ddbMock.on(QueryCommand).resolves({
      Items: [
        row({ agentUseId: "req-1", submittedAt: "2026-06-01T00:00:00.000Z" }),
        row({
          agentUseId: "req-2",
          status: "COMPLETED",
          agentName: "AgentTwo",
          agentId: "AgentTwo",
          submittedAt: "2026-06-02T00:00:00.000Z",
        }),
      ],
    });

    const result = await handler(makeEvent());

    expect(ddbMock.commandCalls(ScanCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(1);
    const input = ddbMock.commandCalls(QueryCommand)[0].args[0].input;
    expect(input.IndexName).toBeDefined();
    // Sorted by submittedAt descending → req-2 first.
    expect(result.map((r) => r.requestId)).toEqual(["req-2", "req-1"]);
    expect(result[0]).toMatchObject({
      requestId: "req-2",
      agentName: "AgentTwo",
      status: "COMPLETED",
      taskDescription: "do a thing",
      submittedAt: "2026-06-02T00:00:00.000Z",
      metadata: { orchestrationId: "0", agentId: "AgentTwo" },
    });
  });

  test("filters to the requested project (within the caller's own org rows) when projectId is provided", async () => {
    ddbMock.on(QueryCommand).resolves({
      Items: [
        row({
          agentUseId: "req-9",
          orchestrationId: "proj-42",
          status: "FAILED",
          errorMessage: "boom",
        }),
        row({ agentUseId: "req-other", orchestrationId: "some-other-proj" }),
      ],
    });

    const result = await handler(makeEvent({ projectId: "proj-42" }));

    expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(1);
    expect(ddbMock.commandCalls(ScanCommand)).toHaveLength(0);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      requestId: "req-9",
      status: "FAILED",
      errorMessage: "boom",
    });
  });

  test("falls back agentName to agentId when agentName is absent", async () => {
    ddbMock.on(QueryCommand).resolves({
      Items: [
        {
          orchestrationId: "0",
          agentUseId: "req-1",
          orgId: "org-caller",
          status: "PROCESSING",
          agentId: "FabricatedAgentX",
          updatedAt: "2026-06-10T00:00:00.000Z",
        },
      ],
    });

    const result = await handler(makeEvent());

    expect(result[0].agentName).toBe("FabricatedAgentX");
  });

  test("falls back agentName to agentUseId when only agentUseId is present", async () => {
    ddbMock.on(QueryCommand).resolves({
      Items: [
        {
          orchestrationId: "0",
          agentUseId: "agent-use-77",
          orgId: "org-caller",
          status: "PROCESSING",
          updatedAt: "2026-06-10T00:00:00.000Z",
        },
      ],
    });

    const result = await handler(makeEvent());

    expect(result[0].agentName).toBe("agent-use-77");
  });

  test("falls back submittedAt to updatedAt when submittedAt is absent", async () => {
    ddbMock.on(QueryCommand).resolves({
      Items: [
        {
          orchestrationId: "0",
          agentUseId: "req-1",
          orgId: "org-caller",
          status: "PROCESSING",
          agentId: "FabricatedAgentX",
          updatedAt: "2026-06-10T12:34:56.000Z",
        },
      ],
    });

    const result = await handler(makeEvent());

    expect(result[0].submittedAt).toBe("2026-06-10T12:34:56.000Z");
  });

  test("uses agentName and submittedAt as-is when both are present", async () => {
    ddbMock.on(QueryCommand).resolves({
      Items: [
        row({
          agentName: "RealName",
          agentId: "OtherId",
          submittedAt: "2026-06-05T00:00:00.000Z",
          updatedAt: "2026-06-10T00:00:00.000Z",
        }),
      ],
    });

    const result = await handler(makeEvent());

    expect(result[0].agentName).toBe("RealName");
    expect(result[0].submittedAt).toBe("2026-06-05T00:00:00.000Z");
  });

  test("rejects on a DynamoDB error instead of returning [] (see fabricator-queue-resolver-sdk-errors.test.ts)", async () => {
    ddbMock.on(QueryCommand).rejects(new Error("ddb down"));
    await expect(handler(makeEvent())).rejects.toThrow("ddb down");
  });

  test("returns [] when FABRICATION_JOBS_TABLE is unset", async () => {
    delete process.env.FABRICATION_JOBS_TABLE;
    const result = await handler(makeEvent());
    expect(result).toEqual([]);
    expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(0);
  });

  describe("status normalization (badge-stuck incident hardening)", () => {
    // The durable table holds all-time rows; anything the resolver cannot
    // attribute to a real lifecycle state must NOT read as in-flight work,
    // or the queue badge wedges on phantom "active" rows. Unknown values
    // must also never pass through verbatim (invalid GraphQL enum member).

    test("a row with a missing status is not surfaced as active work (normalized to FAILED, not PENDING)", async () => {
      ddbMock.on(QueryCommand).resolves({
        Items: [
          {
            orchestrationId: "0",
            agentUseId: "req-no-status",
            orgId: "org-caller",
            agentName: "AgentNoStatus",
            submittedAt: "2026-06-01T00:00:00.000Z",
          },
        ],
      });

      const result = await handler(makeEvent());

      expect(result[0].status).toBe("FAILED");
    });

    test("a row with an unrecognized status is normalized to a valid enum member instead of passing through verbatim", async () => {
      ddbMock.on(QueryCommand).resolves({
        Items: [row({ agentUseId: "req-bad-status", status: "DONE" })],
      });

      const result = await handler(makeEvent());

      expect(result[0].status).toBe("FAILED");
    });

    test.each(["PENDING", "PROCESSING", "COMPLETED", "FAILED"] as const)(
      "a valid %s status passes through unchanged",
      async (status) => {
        ddbMock.on(QueryCommand).resolves({
          Items: [row({ agentUseId: `req-${status}`, status })],
        });

        const result = await handler(makeEvent());

        expect(result[0].status).toBe(status);
      },
    );
  });
});
