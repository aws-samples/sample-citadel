/**
 * updateAgentCode applies the creator-only DRAFT rule (CIT-774, the write twin
 * of CIT-757; Continuum 01a267329516, option B).
 *
 * Before: updateAgentCode checked the caller's organisation, the architect
 * role and the record kind. Any architect of the organisation who knew a
 * DRAFT's record id replaced the Python of another user's unpublished agent,
 * while getAgentCode and updateAgentConfig hid that record from them.
 *
 * After: a write to a DRAFT follows `callerMayReadRecordById` (its creator or
 * an admin). Anyone else gets the not-found text of getAgentCode and nothing is
 * written. A record that is not DRAFT keeps the architect rule (CIT-464: the
 * write demotes it to DRAFT).
 */
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";
import {
  AgentRegistryControlClient,
  GetRegistryRecordCommand,
  UpdateRegistryRecordCommand,
} from "@aws-sdk/client-agent-registry-control";
import { mockClient } from "aws-sdk-client-mock";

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
const CREATOR_SUB = "creator-1";
const NEW_CODE = "print('replacement')";

const creator = { sub: CREATOR_SUB, groups: ["architect"] };
const otherArchitect = { sub: "arch-3", groups: ["architect"] };
const admin = { sub: "admin-4", groups: ["admin"] };

function identityFor(who: { sub: string; groups: string[] }) {
  return {
    sub: who.sub,
    "custom:organization": ORG_ID,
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
          ...meta,
        }),
      },
    },
  });
}

const makeEvent = (who: { sub: string; groups: string[] }): HandlerEvent =>
  ({
    info: { fieldName: "updateAgentCode" },
    arguments: { input: { agentId: "a1", code: NEW_CODE } },
    identity: identityFor(who),
  }) as unknown as HandlerEvent;

function expectNothingWritten(): void {
  expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(0);
  expect(registryMock.commandCalls(UpdateRegistryRecordCommand)).toHaveLength(
    0,
  );
}

describe("agent-code-resolver updateAgentCode - DRAFT write visibility (CIT-774)", () => {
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
    s3Mock.on(PutObjectCommand).resolves({ VersionId: "v2" });
    registryMock.on(UpdateRegistryRecordCommand).resolves({
      recordId: "a1",
      name: "a1",
      status: "DRAFT",
    });
    jest.spyOn(console, "error").mockImplementation(() => {});
    jest.spyOn(console, "warn").mockImplementation(() => {});
    jest.spyOn(console, "info").mockImplementation(() => {});
    jest.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
    delete process.env.AGENT_BUCKET_NAME;
    delete process.env.AGENT_CONFIG_TABLE;
    delete process.env.REGISTRY_ID;
  });

  test("an architect who is not the creator cannot replace another user's DRAFT code: not found, no S3 write, no registry write", async () => {
    mockRecord("DRAFT");

    await expect(handler(makeEvent(otherArchitect))).rejects.toThrow(
      "Access denied: agent a1 not found",
    );

    expectNothingWritten();
  });

  test("the refusal is the kind guard's message, so the status does not leak", async () => {
    mockRecord("DRAFT");

    const err = await handler(makeEvent(otherArchitect)).then(
      () => undefined,
      (e: unknown) => e,
    );

    expect((err as Error).message).toBe("Access denied: agent a1 not found");
    expect((err as Error).message).not.toMatch(/DRAFT|PENDING|status/i);
  });

  test("a DRAFT with no createdBy and an unknown organisation is refused to a non-admin architect", async () => {
    mockRecord("DRAFT", { createdBy: undefined, orgId: undefined });

    await expect(handler(makeEvent(otherArchitect))).rejects.toThrow();

    expectNothingWritten();
  });

  test("the creator still writes their own DRAFT", async () => {
    mockRecord("DRAFT");

    const res = (await handler(makeEvent(creator))) as { code: string };

    expect(res.code).toBe(NEW_CODE);
    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(1);
  });

  test("an admin still writes another user's DRAFT", async () => {
    mockRecord("DRAFT");

    const res = (await handler(makeEvent(admin))) as { code: string };

    expect(res.code).toBe(NEW_CODE);
    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(1);
  });

  test.each(["PENDING_APPROVAL", "REJECTED"])(
    "an architect who is not the creator still writes a %s agent (the CIT-640 role rule, unchanged)",
    async (status) => {
      mockRecord(status);

      const res = (await handler(makeEvent(otherArchitect))) as {
        code: string;
      };

      expect(res.code).toBe(NEW_CODE);
      expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(1);
    },
  );

  test("an architect still replaces the code of an APPROVED agent, which returns it to DRAFT (CIT-464)", async () => {
    mockRecord("APPROVED");

    const res = (await handler(makeEvent(otherArchitect))) as { code: string };

    expect(res.code).toBe(NEW_CODE);
    expect(
      registryMock.commandCalls(UpdateRegistryRecordCommand),
    ).not.toHaveLength(0);
  });
});
