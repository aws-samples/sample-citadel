/**
 * Approval invalidation on agent code change (Continuum 01a22962c85b7f).
 *
 * updateAgentCode replaces the executable source an approved agent runs, but
 * used to leave the agent's Registry approval untouched, so unreviewed code
 * ran under an APPROVED record. Convention applied (same as
 * agent-config-resolver.ts / tool-config-resolver.ts, decisions b9910580 and
 * df5c0472): a content edit to a non-DRAFT Registry record goes through
 * RegistryService.updateResource, which returns the record to DRAFT; the
 * resolver logs "approval invalidated by content edit" and does NOT
 * auto-resubmit. The demotion runs BEFORE the S3 write so a failure leaves
 * the agent demoted (fail-closed) rather than approved with unreviewed code.
 *
 * CIT-625: after the S3 write the resolver stamps codeKey/codeSha256 on the
 * record, so every successful update makes one further Registry write (the
 * stamp) on top of the demotion, if there was one.
 */
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";
import {
  AgentRegistryControlClient,
  GetRegistryRecordCommand,
  UpdateRegistryRecordCommand,
} from "@aws-sdk/client-agent-registry-control";
import { mockClient } from "aws-sdk-client-mock";

const dynamoMock = mockClient(DynamoDBDocumentClient);
const s3Mock = mockClient(S3Client);
const registryMock = mockClient(AgentRegistryControlClient);

import { handler } from "../agent-code-resolver";

type HandlerEvent = Parameters<typeof handler>[0];

const ORG_ID = "org-a";
const WRITER_IDENTITY = {
  sub: "writer-1",
  "custom:organization": ORG_ID,
  "cognito:groups": ["architect"],
};

const META = {
  categories: ["x"],
  icon: "i",
  state: "active",
  manifest: { note: "marks record type=agent" },
  orgId: ORG_ID,
};

function mockRecord(status: string): void {
  registryMock.on(GetRegistryRecordCommand).resolves({
    recordId: "a1",
    name: "a1",
    status,
    descriptors: { custom: { data: JSON.stringify(META) } },
  });
}

function mockUpdateResult(status: string): void {
  registryMock.on(UpdateRegistryRecordCommand).resolves({
    recordId: "a1",
    name: "a1",
    status,
    descriptors: { custom: { data: JSON.stringify(META) } },
  });
}

const makeEvent = (code = "print('x')"): HandlerEvent =>
  ({
    info: { fieldName: "updateAgentCode" },
    arguments: { input: { agentId: "a1", code } },
    identity: WRITER_IDENTITY,
  }) as unknown as HandlerEvent;

describe("agent-code-resolver — approval invalidation on code change", () => {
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
    s3Mock.on(PutObjectCommand).resolves({ VersionId: "v2" });
  });

  afterEach(() => {
    delete process.env.AGENT_BUCKET_NAME;
    delete process.env.AGENT_CONFIG_TABLE;
    delete process.env.REGISTRY_ID;
  });

  test("APPROVED agent: code change writes the Registry record (demotes to DRAFT) and then the code", async () => {
    mockRecord("APPROVED");
    mockUpdateResult("DRAFT");
    const info = jest.spyOn(console, "info").mockImplementation(() => {});

    await handler(makeEvent());

    // The demotion, then the digest stamp.
    expect(registryMock.commandCalls(UpdateRegistryRecordCommand)).toHaveLength(
      2,
    );
    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(1);
    expect(info).toHaveBeenCalledWith(
      "approval invalidated by content edit",
      JSON.stringify({ agentId: "a1", from: "APPROVED", to: "DRAFT" }),
    );
    info.mockRestore();
  });

  test("demotion write preserves the existing custom metadata (orgId, manifest) and stamps codeUpdatedAt", async () => {
    mockRecord("APPROVED");
    mockUpdateResult("DRAFT");

    await handler(makeEvent());

    // [0] is the demotion write; [1] is the CIT-625 digest stamp.
    const input = registryMock.commandCalls(UpdateRegistryRecordCommand)[0]
      .args[0].input as {
      descriptors?: {
        optionalValue?: {
          custom?: { optionalValue?: { data?: { optionalValue?: string } } };
        };
      };
    };
    const written = JSON.parse(
      input.descriptors!.optionalValue!.custom!.optionalValue!.data!
        .optionalValue!,
    );
    expect(written).toMatchObject(META);
    expect(typeof written.codeUpdatedAt).toBe("string");
    expect(Number.isNaN(Date.parse(written.codeUpdatedAt))).toBe(false);
  });

  test("the Registry demotion happens BEFORE the S3 write", async () => {
    mockRecord("APPROVED");
    const order: string[] = [];
    registryMock.on(UpdateRegistryRecordCommand).callsFake(async () => {
      order.push("registry");
      return { recordId: "a1", name: "a1", status: "DRAFT" };
    });
    s3Mock.on(PutObjectCommand).callsFake(async () => {
      order.push("s3");
      return { VersionId: "v2" };
    });

    await handler(makeEvent());

    // demotion, code write, digest stamp
    expect(order).toEqual(["registry", "s3", "registry"]);
  });

  test("PENDING_APPROVAL agent: code change also invalidates (the approver must not approve code they did not review)", async () => {
    mockRecord("PENDING_APPROVAL");
    mockUpdateResult("DRAFT");

    await handler(makeEvent());

    expect(registryMock.commandCalls(UpdateRegistryRecordCommand)).toHaveLength(
      2,
    );
    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(1);
  });

  test("DRAFT agent: code change writes S3 and only stamps the digest (no demotion write)", async () => {
    mockRecord("DRAFT");
    mockUpdateResult("DRAFT");

    await handler(makeEvent());

    // One Registry write: the CIT-625 stamp. A DRAFT record has no approval
    // to invalidate.
    expect(registryMock.commandCalls(UpdateRegistryRecordCommand)).toHaveLength(
      1,
    );
    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(1);
  });

  test("fail-closed: if the Registry demotion write fails, the code is NOT written", async () => {
    mockRecord("APPROVED");
    registryMock
      .on(UpdateRegistryRecordCommand)
      .rejects(new Error("registry down"));
    jest.spyOn(console, "error").mockImplementation(() => {});

    await expect(handler(makeEvent())).rejects.toThrow(
      /Failed to update agent code/,
    );
    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(0);
  });

  test("fail-closed: if the Registry still reports APPROVED after the write, the code is NOT written", async () => {
    mockRecord("APPROVED");
    mockUpdateResult("APPROVED");
    jest.spyOn(console, "error").mockImplementation(() => {});

    await expect(handler(makeEvent())).rejects.toThrow(
      /approval was not invalidated/,
    );
    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(0);
  });

  // CIT-483: the agent mutator must not reach an app record. An architect
  // without app editor access could otherwise send an APPROVED app back to
  // DRAFT through the approval invalidation above.
  describe("CIT-483 — non-agent records are rejected before approval invalidation", () => {
    function mockRecordWithMeta(
      status: string,
      meta: Record<string, unknown>,
    ): void {
      registryMock.on(GetRegistryRecordCommand).resolves({
        recordId: "a1",
        name: "a1",
        status,
        descriptors: { custom: { data: JSON.stringify(meta) } },
      });
    }

    test("explicit citadelKind=app record: rejected, app is NOT demoted and no code is written", async () => {
      mockRecordWithMeta("APPROVED", {
        ...META,
        citadelKind: "app",
        appId: "a1",
      });
      mockUpdateResult("DRAFT");
      jest.spyOn(console, "error").mockImplementation(() => {});

      await expect(handler(makeEvent())).rejects.toThrow(/not found/);

      expect(
        registryMock.commandCalls(UpdateRegistryRecordCommand),
      ).toHaveLength(0);
      expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(0);
      expect(dynamoMock.commandCalls(GetCommand)).toHaveLength(0);
    });

    test("legacy app record (no citadelKind, shape-inferred via manifest.agentBindings): rejected", async () => {
      mockRecordWithMeta("PENDING_APPROVAL", {
        ...META,
        manifest: { agentBindings: [] },
      });
      mockUpdateResult("DRAFT");
      jest.spyOn(console, "error").mockImplementation(() => {});
      jest.spyOn(console, "warn").mockImplementation(() => {});

      await expect(handler(makeEvent())).rejects.toThrow(/not found/);

      expect(
        registryMock.commandCalls(UpdateRegistryRecordCommand),
      ).toHaveLength(0);
      expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(0);
    });

    test("explicit citadelKind=agent record still invalidates approval and writes the code", async () => {
      mockRecordWithMeta("APPROVED", { ...META, citadelKind: "agent" });
      mockUpdateResult("DRAFT");

      await handler(makeEvent());

      // demotion + digest stamp
      expect(
        registryMock.commandCalls(UpdateRegistryRecordCommand),
      ).toHaveLength(2);
      expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(1);
    });

    test("the org gate still runs first: a cross-org caller on an app record gets the org denial, not a kind signal", async () => {
      mockRecordWithMeta("APPROVED", {
        ...META,
        citadelKind: "app",
        orgId: "org-other",
      });
      jest.spyOn(console, "error").mockImplementation(() => {});

      const err = await handler(makeEvent()).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).not.toMatch(/not found/);

      expect(
        registryMock.commandCalls(UpdateRegistryRecordCommand),
      ).toHaveLength(0);
    });
  });
});
