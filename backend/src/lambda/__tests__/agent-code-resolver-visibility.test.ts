/**
 * getAgentCode applies the by-id visibility rule of getAgentConfig (CIT-757,
 * the unfinished half of CIT-738, decision 98fed078).
 *
 * Before: getAgentCode checked the caller's organisation and the record kind
 * only, so a developer who did not create an agent read the full source of
 * another user's DRAFT or PENDING_APPROVAL agent while getAgentConfig returned
 * null for the same record.
 *
 * After: the code read follows `callerMayReadRecordById`, with the same
 * refusal message as the kind guard so the record's existence does not leak.
 * updateAgentCode (architect role gate) is unchanged.
 */
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import { S3Client, GetObjectCommand } from "@aws-sdk/client-s3";
import {
  AgentRegistryControlClient,
  GetRegistryRecordCommand,
} from "@aws-sdk/client-agent-registry-control";
import { mockClient } from "aws-sdk-client-mock";
import { createHash } from "crypto";

const mockRoleGateMode = jest.fn();
jest.mock("../../utils/role-gate-mode", () => ({
  ...jest.requireActual("../../utils/role-gate-mode"),
  getRoleGateMode: () => mockRoleGateMode(),
}));

const dynamoMock = mockClient(DynamoDBDocumentClient);
const s3Mock = mockClient(S3Client);
const registryMock = mockClient(AgentRegistryControlClient);

import { handler } from "../agent-code-resolver";

type HandlerEvent = Parameters<typeof handler>[0];

const ORG_ID = "org-a";
const OTHER_ORG = "org-b";
const CREATOR_SUB = "creator-1";
const SOURCE = "print('unreviewed source')";
// A record is read only from the key and digest it names (CIT-750).
const SOURCE_SHA256 = createHash("sha256").update(SOURCE).digest("hex");

const developer = { sub: "dev-2", groups: ["developer"] };
const creator = { sub: CREATOR_SUB, groups: ["developer"] };
const architect = { sub: "arch-3", groups: ["architect"] };
const admin = { sub: "admin-4", groups: ["admin"] };

function identityFor(
  who: { sub: string; groups: string[] },
  org: string = ORG_ID,
) {
  return {
    sub: who.sub,
    "custom:organization": org,
    "cognito:groups": who.groups,
  };
}

function mockRecord(status: string, meta: Record<string, unknown> = {}): void {
  registryMock.on(GetRegistryRecordCommand).resolves({
    recordId: "a1",
    name: "a1",
    status,
    descriptors: {
      custom: {
        data: JSON.stringify({
          categories: ["x"],
          icon: "i",
          state: "active",
          manifest: { note: "marks record type=agent" },
          citadelKind: "agent",
          orgId: ORG_ID,
          createdBy: CREATOR_SUB,
          codeKey: "agents/a1/my_agent.py",
          codeSha256: SOURCE_SHA256,
          ...meta,
        }),
      },
    },
  });
}

const makeEvent = (
  who: { sub: string; groups: string[] },
  org?: string,
): HandlerEvent =>
  ({
    info: { fieldName: "getAgentCode" },
    arguments: { agentId: "a1" },
    identity: identityFor(who, org),
  }) as unknown as HandlerEvent;

function expectNoCodeRead(): void {
  expect(dynamoMock.commandCalls(GetCommand)).toHaveLength(0);
  expect(s3Mock.commandCalls(GetObjectCommand)).toHaveLength(0);
}

describe("agent-code-resolver getAgentCode - by-id visibility (CIT-757)", () => {
  beforeEach(() => {
    dynamoMock.reset();
    s3Mock.reset();
    registryMock.reset();
    mockRoleGateMode.mockReset();
    mockRoleGateMode.mockResolvedValue("strict");
    process.env.AGENT_BUCKET_NAME = "test-bucket";
    process.env.AGENT_CONFIG_TABLE = "test-agent-config";
    process.env.REGISTRY_ID = "test-registry-id";
    dynamoMock.on(GetCommand).resolves({
      Item: { agentId: "a1", config: { filename: "my_agent.py" } },
    });
    s3Mock.on(GetObjectCommand).resolves({
      Body: {
        transformToByteArray: async () => new TextEncoder().encode(SOURCE),
      } as never,
      VersionId: "v1",
    });
    jest.spyOn(console, "error").mockImplementation(() => {});
    jest.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
    delete process.env.AGENT_BUCKET_NAME;
    delete process.env.AGENT_CONFIG_TABLE;
    delete process.env.REGISTRY_ID;
  });

  describe.each(["DRAFT", "PENDING_APPROVAL"])(
    "a %s agent of another user",
    (status) => {
      test("a developer who is not the creator is refused as not found, with no config or S3 read", async () => {
        mockRecord(status);

        await expect(handler(makeEvent(developer))).rejects.toThrow(
          "Access denied: agent a1 not found",
        );

        expectNoCodeRead();
      });

      test("the refusal is the kind guard's message, so the status does not leak", async () => {
        mockRecord(status);

        const err = await handler(makeEvent(developer)).then(
          () => undefined,
          (e: unknown) => e,
        );

        expect((err as Error).message).toBe(
          "Access denied: agent a1 not found",
        );
        expect((err as Error).message).not.toMatch(/DRAFT|PENDING|status/i);
      });

      test("a caller with no groups is refused", async () => {
        mockRecord(status);

        await expect(
          handler(makeEvent({ sub: "x-9", groups: [] })),
        ).rejects.toThrow(/not found/);

        expectNoCodeRead();
      });

      test("an admin of the organisation still reads it", async () => {
        mockRecord(status);

        const res = (await handler(makeEvent(admin))) as { code: string };

        expect(res.code).toBe(SOURCE);
      });
    },
  );

  test("the creator reads their own DRAFT", async () => {
    mockRecord("DRAFT");

    const res = (await handler(makeEvent(creator))) as { code: string };

    expect(res.code).toBe(SOURCE);
  });

  test("the creator reads their own PENDING_APPROVAL agent", async () => {
    mockRecord("PENDING_APPROVAL");

    const res = (await handler(makeEvent(creator))) as { code: string };

    expect(res.code).toBe(SOURCE);
  });

  test("an architect of the organisation reads a PENDING_APPROVAL agent (the approver must see what they approve)", async () => {
    mockRecord("PENDING_APPROVAL");

    const res = (await handler(makeEvent(architect))) as { code: string };

    expect(res.code).toBe(SOURCE);
  });

  test("an architect who is not the creator is refused another user's DRAFT", async () => {
    mockRecord("DRAFT");

    await expect(handler(makeEvent(architect))).rejects.toThrow(/not found/);

    expectNoCodeRead();
  });

  test.each(["APPROVED", "REJECTED", "DEPRECATED"])(
    "a %s agent is readable by any member of the organisation",
    async (status) => {
      mockRecord(status);

      const res = (await handler(makeEvent(developer))) as { code: string };

      expect(res.code).toBe(SOURCE);
    },
  );

  test("a record with no createdBy and no status fields is not hidden by the visibility rule (legacy APPROVED)", async () => {
    mockRecord("APPROVED", { createdBy: undefined });

    const res = (await handler(makeEvent(developer))) as { code: string };

    expect(res.code).toBe(SOURCE);
  });

  test("the organisation check still comes first: a cross-organisation caller on a DRAFT gets the organisation denial", async () => {
    mockRecord("DRAFT");

    const err = await handler(makeEvent(developer, OTHER_ORG)).then(
      () => undefined,
      (e: unknown) => e,
    );

    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).not.toBe(
      "Access denied: agent a1 not found",
    );
    expectNoCodeRead();
  });

  test("a DRAFT whose organisation is unknown is refused to a developer", async () => {
    mockRecord("DRAFT", { orgId: undefined });

    await expect(handler(makeEvent(developer))).rejects.toThrow();

    expectNoCodeRead();
  });
});
