/**
 * CIT-833 (decision B): a Code-tab save runs the code validator and records
 * its findings on the agent record, bound to the SHA-256 of the code it
 * checked. Nothing refuses the save, and a later save replaces the result.
 */
import { createHash } from "crypto";
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";
import {
  AgentRegistryControlClient,
  GetRegistryRecordCommand,
  UpdateRegistryRecordCommand,
} from "@aws-sdk/client-agent-registry-control";
import { mockClient } from "aws-sdk-client-mock";

jest.mock("../../utils/code-validator-client", () => ({
  validateAgentCode: jest.fn(),
}));

const dynamoMock = mockClient(DynamoDBDocumentClient);
const s3Mock = mockClient(S3Client);
const registryMock = mockClient(AgentRegistryControlClient);

import { handler } from "../agent-code-resolver";
import { validateAgentCode } from "../../utils/code-validator-client";

const validate = validateAgentCode as jest.MockedFunction<
  typeof validateAgentCode
>;

type HandlerEvent = Parameters<typeof handler>[0];

const ORG_ID = "org-a";
const AGENT_ID = "rec-1";
const CODE = "def handler(event, context):\n    return 'ok'\n";
const SHA = createHash("sha256").update(CODE, "utf8").digest("hex");
const OLD_SHA = "c".repeat(64);
const SCOPED_KEY = `agents/${AGENT_ID}/my_agent.py`;
const WRITER = {
  sub: "writer-1",
  "custom:organization": ORG_ID,
  "cognito:groups": ["architect"],
};
const OTHER_ORG_ARCHITECT = {
  sub: "writer-2",
  "custom:organization": "org-b",
  "cognito:groups": ["architect"],
};
const BASE_META = {
  categories: [],
  icon: "",
  state: "active",
  manifest: { note: "marks record type=agent" },
  orgId: ORG_ID,
  createdBy: WRITER.sub,
};

function mockRecord(extra: Record<string, unknown> = {}, status = "DRAFT") {
  registryMock.on(GetRegistryRecordCommand).resolves({
    recordId: AGENT_ID,
    name: AGENT_ID,
    status,
    descriptors: {
      custom: { data: JSON.stringify({ ...BASE_META, ...extra }) },
    },
  });
  registryMock.on(UpdateRegistryRecordCommand).resolves({
    recordId: AGENT_ID,
    name: AGENT_ID,
    status: "DRAFT",
  });
}

function writtenMeta(index: number): Record<string, unknown> {
  const input = registryMock.commandCalls(UpdateRegistryRecordCommand)[index]
    .args[0].input as {
    descriptors?: {
      optionalValue?: {
        custom?: { optionalValue?: { data?: { optionalValue?: string } } };
      };
    };
  };
  return JSON.parse(
    input.descriptors!.optionalValue!.custom!.optionalValue!.data!
      .optionalValue!,
  );
}

const updateEvent = (code: string, identity: unknown = WRITER): HandlerEvent =>
  ({
    info: { fieldName: "updateAgentCode" },
    arguments: { input: { agentId: AGENT_ID, code } },
    identity,
  }) as unknown as HandlerEvent;

describe("updateAgentCode records the code validator's findings (CIT-833)", () => {
  beforeEach(() => {
    dynamoMock.reset();
    s3Mock.reset();
    registryMock.reset();
    validate.mockReset();
    process.env.AGENT_BUCKET_NAME = "test-bucket";
    process.env.AGENT_CONFIG_TABLE = "test-agent-config";
    process.env.REGISTRY_ID = "test-registry-id";
    dynamoMock.on(GetCommand).resolves({
      Item: { agentId: AGENT_ID, config: { filename: "my_agent.py" } },
    });
    s3Mock.on(PutObjectCommand).resolves({ VersionId: "v2" });
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    jest.spyOn(console, "info").mockImplementation(() => undefined);
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.restoreAllMocks();
    delete process.env.AGENT_BUCKET_NAME;
    delete process.env.AGENT_CONFIG_TABLE;
    delete process.env.REGISTRY_ID;
  });

  it("stores the findings with the digest of the code that was checked", async () => {
    mockRecord();
    validate.mockResolvedValue({
      status: "findings",
      findings: ["import of 'subprocess' is not allowed"],
    });

    await handler(updateEvent(CODE));

    const meta = writtenMeta(0);
    expect(meta.codeSha256).toBe(SHA);
    expect(meta.codeValidation).toMatchObject({
      codeSha256: SHA,
      status: "findings",
      findings: ["import of 'subprocess' is not allowed"],
    });
    expect(
      typeof (meta.codeValidation as { checkedAt: string }).checkedAt,
    ).toBe("string");
  });

  it("stores a pass, bound to the digest", async () => {
    mockRecord();
    validate.mockResolvedValue({ status: "passed", findings: [] });

    await handler(updateEvent(CODE));

    expect(writtenMeta(0).codeValidation).toMatchObject({
      codeSha256: SHA,
      status: "passed",
      findings: [],
    });
  });

  it("validates, hashes and writes the same bytes", async () => {
    mockRecord();
    validate.mockResolvedValue({ status: "passed", findings: [] });

    await handler(updateEvent(CODE));

    expect(validate).toHaveBeenCalledTimes(1);
    expect(validate).toHaveBeenCalledWith(CODE);
    expect(s3Mock.commandCalls(PutObjectCommand)[0].args[0].input.Body).toBe(
      CODE,
    );
    const meta = writtenMeta(0);
    expect((meta.codeValidation as { codeSha256: string }).codeSha256).toBe(
      meta.codeSha256,
    );
  });

  it("does not refuse the save when the validator finds problems", async () => {
    mockRecord();
    validate.mockResolvedValue({
      status: "findings",
      findings: ["bad"],
    });

    const result = (await handler(updateEvent(CODE))) as { code: string };

    expect(result.code).toBe(CODE);
    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(1);
  });

  it("saves and records not-checked when the validator cannot be reached", async () => {
    mockRecord();
    validate.mockResolvedValue({ status: "unchecked", findings: [] });

    const result = (await handler(updateEvent(CODE))) as { code: string };

    expect(result.code).toBe(CODE);
    expect(writtenMeta(0).codeValidation).toMatchObject({
      codeSha256: SHA,
      status: "unchecked",
      findings: [],
    });
  });

  it("saves even when the validator call throws", async () => {
    mockRecord();
    validate.mockRejectedValue(new Error("unexpected"));

    const result = (await handler(updateEvent(CODE))) as { code: string };

    expect(result.code).toBe(CODE);
    expect(writtenMeta(0).codeValidation).toMatchObject({
      status: "unchecked",
    });
  });

  it("replaces the findings of an earlier save", async () => {
    mockRecord({
      codeSha256: OLD_SHA,
      codeKey: SCOPED_KEY,
      codeValidation: {
        codeSha256: OLD_SHA,
        status: "findings",
        findings: ["old finding"],
        checkedAt: "2026-12-01T00:00:00.000Z",
      },
    });
    validate.mockResolvedValue({ status: "passed", findings: [] });

    await handler(updateEvent(CODE));

    const stored = writtenMeta(0).codeValidation as Record<string, unknown>;
    expect(stored.codeSha256).toBe(SHA);
    expect(stored.status).toBe("passed");
    expect(JSON.stringify(stored)).not.toContain("old finding");
  });

  it("replaces the findings when the same code is saved again and now passes", async () => {
    mockRecord({
      codeSha256: SHA,
      codeKey: SCOPED_KEY,
      codeValidation: {
        codeSha256: SHA,
        status: "findings",
        findings: ["old finding"],
        checkedAt: "2026-12-01T00:00:00.000Z",
      },
    });
    validate.mockResolvedValue({ status: "passed", findings: [] });

    await handler(updateEvent(CODE));

    expect(writtenMeta(0).codeValidation).toMatchObject({
      status: "passed",
      findings: [],
    });
  });

  it("keeps a recorded result for the same code when the validator is unreachable", async () => {
    mockRecord({
      codeSha256: SHA,
      codeKey: SCOPED_KEY,
      codeValidation: {
        codeSha256: SHA,
        status: "findings",
        findings: ["still true"],
        checkedAt: "2026-12-01T00:00:00.000Z",
      },
    });
    validate.mockResolvedValue({ status: "unchecked", findings: [] });

    await handler(updateEvent(CODE));

    expect(registryMock.commandCalls(UpdateRegistryRecordCommand)).toHaveLength(
      0,
    );
  });

  it("replaces another digest's result with not-checked when the validator is unreachable", async () => {
    mockRecord({
      codeSha256: OLD_SHA,
      codeKey: SCOPED_KEY,
      codeValidation: {
        codeSha256: OLD_SHA,
        status: "findings",
        findings: ["old finding"],
        checkedAt: "2026-12-01T00:00:00.000Z",
      },
    });
    validate.mockResolvedValue({ status: "unchecked", findings: [] });

    await handler(updateEvent(CODE));

    const stored = writtenMeta(0).codeValidation as Record<string, unknown>;
    expect(stored.status).toBe("unchecked");
    expect(JSON.stringify(stored)).not.toContain("old finding");
  });

  it("stamps the result in the same write as the digest, after an approval is withdrawn", async () => {
    mockRecord({ codeSha256: OLD_SHA, codeKey: SCOPED_KEY }, "APPROVED");
    validate.mockResolvedValue({ status: "findings", findings: ["bad"] });

    await handler(updateEvent(CODE));

    const calls = registryMock.commandCalls(UpdateRegistryRecordCommand);
    expect(calls).toHaveLength(2);
    expect(writtenMeta(0).codeUpdatedAt).toBeDefined();
    const last = writtenMeta(1);
    expect(last.codeSha256).toBe(SHA);
    expect((last.codeValidation as { codeSha256: string }).codeSha256).toBe(
      SHA,
    );
  });

  it("stores finding text as plain text, without control or override characters", async () => {
    mockRecord();
    validate.mockResolvedValue({
      status: "findings",
      findings: ["bad\u202e import\u0000\n<script>alert(1)</script>"],
    });

    await handler(updateEvent(CODE));

    const stored = writtenMeta(0).codeValidation as { findings: string[] };
    expect(stored.findings).toEqual(["bad import <script>alert(1)</script>"]);
  });

  it("does not run the validator for a caller the gate refuses", async () => {
    mockRecord();
    validate.mockResolvedValue({ status: "passed", findings: [] });
    jest.spyOn(console, "error").mockImplementation(() => undefined);

    await expect(
      handler(updateEvent(CODE, OTHER_ORG_ARCHITECT)),
    ).rejects.toThrow();

    expect(validate).not.toHaveBeenCalled();
    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(0);
  });
});
