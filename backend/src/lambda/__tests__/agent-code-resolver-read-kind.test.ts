/**
 * getAgentCode must not serve code for records that are not agents. Apps share
 * the Registry and its recordId namespace with agents, so an app record id would
 * otherwise resolve to an agent code key. Mirrors the write-side kind check
 * (CIT-483) in updateAgentCode.
 */
import { createHash } from "crypto";
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import { S3Client, GetObjectCommand } from "@aws-sdk/client-s3";
import {
  AgentRegistryControlClient,
  GetRegistryRecordCommand,
} from "@aws-sdk/client-agent-registry-control";
import { mockClient } from "aws-sdk-client-mock";

const dynamoMock = mockClient(DynamoDBDocumentClient);
const s3Mock = mockClient(S3Client);
const registryMock = mockClient(AgentRegistryControlClient);

import { handler } from "../agent-code-resolver";

type HandlerEvent = Parameters<typeof handler>[0];

const ORG_ID = "org-a";
const READER_IDENTITY = {
  sub: "reader-1",
  "custom:organization": ORG_ID,
  "cognito:groups": ["developer"],
};

const AGENT_CODE = "print('agent')";
// The record names its code: its own scoped key and the digest of the object.
const BINDING = {
  codeKey: "agents/a1/my_agent.py",
  codeSha256: createHash("sha256").update(AGENT_CODE, "utf8").digest("hex"),
};

const META = {
  categories: ["x"],
  icon: "i",
  state: "active",
  manifest: { note: "marks record type=agent" },
  orgId: ORG_ID,
};

function mockRecordWithMeta(meta: Record<string, unknown>): void {
  registryMock.on(GetRegistryRecordCommand).resolves({
    recordId: "a1",
    name: "a1",
    status: "APPROVED",
    descriptors: { custom: { data: JSON.stringify(meta) } },
  });
}

const makeEvent = (): HandlerEvent =>
  ({
    info: { fieldName: "getAgentCode" },
    arguments: { agentId: "a1" },
    identity: READER_IDENTITY,
  }) as unknown as HandlerEvent;

describe("agent-code-resolver getAgentCode - kind guard", () => {
  beforeEach(() => {
    dynamoMock.reset();
    s3Mock.reset();
    registryMock.reset();
    process.env.AGENT_BUCKET_NAME = "test-bucket";
    process.env.AGENT_CONFIG_TABLE = "test-agent-config";
    process.env.REGISTRY_ID = "test-registry-id";
    dynamoMock.on(GetCommand).resolves({
      Item: { agentId: "a1", config: { filename: "my_agent.py" } },
    });
    s3Mock.on(GetObjectCommand).resolves({
      Body: {
        transformToByteArray: async () => Buffer.from(AGENT_CODE, "utf-8"),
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

  test("explicit citadelKind=app record: rejected as not found, no config or S3 read", async () => {
    mockRecordWithMeta({ ...META, citadelKind: "app", appId: "a1" });

    await expect(handler(makeEvent())).rejects.toThrow(/not found/);

    expect(dynamoMock.commandCalls(GetCommand)).toHaveLength(0);
    expect(s3Mock.commandCalls(GetObjectCommand)).toHaveLength(0);
  });

  test("legacy app record (no citadelKind, shape-inferred via manifest.agentBindings): rejected", async () => {
    mockRecordWithMeta({ ...META, manifest: { agentBindings: [] } });

    await expect(handler(makeEvent())).rejects.toThrow(/not found/);

    expect(s3Mock.commandCalls(GetObjectCommand)).toHaveLength(0);
  });

  test("explicit citadelKind=agent record still returns its code", async () => {
    mockRecordWithMeta({ ...META, ...BINDING, citadelKind: "agent" });

    const res = (await handler(makeEvent())) as { code: string };

    expect(res.code).toBe("print('agent')");
  });

  test("the org gate still runs first: a cross-org caller on an app record gets the org denial, not a kind signal", async () => {
    mockRecordWithMeta({ ...META, citadelKind: "app", orgId: "org-other" });

    const err = await handler(makeEvent()).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).not.toMatch(/not found/);
  });
});
