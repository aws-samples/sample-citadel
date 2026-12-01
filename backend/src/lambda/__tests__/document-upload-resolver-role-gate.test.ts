/**
 * Role gate + upload-key canonicalisation for document-upload-resolver.
 *
 * generateDocumentUploadUrl and deleteDocument must pass through the same
 * project write gate as project-resolver's uploadDocument (strict denies,
 * shadow logs and proceeds), and the key an upload is signed for must be the
 * exact key deleteDocument later resolves. Uses the REAL write-gate with the
 * role-gate mode read from a mocked SSM parameter.
 */
import {
  S3Client,
  PutObjectCommand,
  DeleteObjectCommand,
} from "@aws-sdk/client-s3";
import {
  BedrockAgentClient,
  DeleteKnowledgeBaseDocumentsCommand,
} from "@aws-sdk/client-bedrock-agent";
import { SSMClient, GetParameterCommand } from "@aws-sdk/client-ssm";
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";

const s3Mock = mockClient(S3Client);
const bedrockMock = mockClient(BedrockAgentClient);
const ssmMock = mockClient(SSMClient);
const ddbMock = mockClient(DynamoDBDocumentClient);

jest.mock("@aws-sdk/s3-request-presigner", () => ({
  getSignedUrl: jest
    .fn()
    .mockResolvedValue("https://signed-url.example.com/upload"),
}));

jest.mock("../../utils/appsync", () => ({
  getUserId: jest.fn().mockReturnValue("user-123"),
}));

const assertProjectAccessMock = jest.fn();
jest.mock("../../utils/project-access", () => ({
  assertProjectAccess: (...args: unknown[]) => assertProjectAccessMock(...args),
  ProjectAccessDeniedError: class ProjectAccessDeniedError extends Error {},
}));

jest.mock("../../utils/emf", () => ({ emitMetrics: jest.fn() }));

import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { handler } from "../document-upload-resolver";
import { __resetRoleGateModeForTest } from "../../utils/role-gate-mode";

type HandlerEvent = Parameters<typeof handler>[0];
const invoke = handler as (event: HandlerEvent) => Promise<unknown>;

const PROJECT = "proj-1";
const GATE_PARAM = "/citadel/authz/role-gate/test";

function makeEvent(
  fieldName: string,
  args: Record<string, unknown>,
  groups: string[],
): HandlerEvent {
  return {
    info: { fieldName },
    arguments: args,
    identity: { sub: "user-123", claims: { "cognito:groups": groups } },
  } as unknown as HandlerEvent;
}

function uploadEvent(groups: string[], fileName = "report.pdf") {
  return makeEvent(
    "generateDocumentUploadUrl",
    {
      input: {
        projectId: PROJECT,
        fileName,
        fileType: "application/pdf",
        fileSize: 1024,
      },
    },
    groups,
  );
}

function deleteEvent(groups: string[], documentKey = `${PROJECT}/a.pdf`) {
  return makeEvent(
    "deleteDocument",
    { projectId: PROJECT, documentKey },
    groups,
  );
}

function deniedLogs(warn: jest.SpyInstance): Array<Record<string, unknown>> {
  return warn.mock.calls
    .map((c) => c[0])
    .filter((s) => typeof s === "string" && s.includes("role_gate_denied"))
    .map((s) => JSON.parse(s as string));
}

function setMode(mode: string) {
  ssmMock.on(GetParameterCommand).callsFake((input) => ({
    Parameter: { Value: input.Name === GATE_PARAM ? mode : "kb-or-ds-id" },
  }));
}

/** The documents table returns the row for whatever key is asked for. */
function ddbEchoesKey() {
  ddbMock.on(GetCommand).callsFake((input) => ({
    Item: { projectId: PROJECT, documentKey: input.Key.documentKey },
  }));
}

describe("document-upload-resolver role gate", () => {
  let warn: jest.SpyInstance;

  beforeEach(() => {
    s3Mock.reset();
    bedrockMock.reset();
    ssmMock.reset();
    ddbMock.reset();
    assertProjectAccessMock.mockReset().mockResolvedValue(undefined);
    (getSignedUrl as jest.Mock).mockClear();
    __resetRoleGateModeForTest();
    process.env.DOCUMENT_BUCKET = "test-docs-bucket";
    process.env.KB_ID_PARAM = "/citadel/kb/id";
    process.env.DS_ID_PARAM = "/citadel/ds/id";
    process.env.INGESTION_TABLE = "citadel-document-ingestion-test";
    process.env.ROLE_GATE_PARAMETER = GATE_PARAM;
    ddbEchoesKey();
    warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    jest.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    delete process.env.DOCUMENT_BUCKET;
    delete process.env.KB_ID_PARAM;
    delete process.env.DS_ID_PARAM;
    delete process.env.INGESTION_TABLE;
    delete process.env.ROLE_GATE_PARAMETER;
    jest.restoreAllMocks();
  });

  describe("strict mode", () => {
    beforeEach(() => setMode("strict"));

    test("generateDocumentUploadUrl denies a read-only member and signs nothing", async () => {
      await expect(invoke(uploadEvent(["developer"]))).rejects.toThrow(
        "project:update permission required",
      );
      expect(getSignedUrl).not.toHaveBeenCalled();
      expect(deniedLogs(warn)).toHaveLength(1);
    });

    test("deleteDocument denies a read-only member and touches no data", async () => {
      await expect(invoke(deleteEvent(["developer"]))).rejects.toThrow(
        "project:update permission required",
      );
      expect(ddbMock.commandCalls(GetCommand)).toHaveLength(0);
      expect(s3Mock.commandCalls(DeleteObjectCommand)).toHaveLength(0);
      expect(
        bedrockMock.commandCalls(DeleteKnowledgeBaseDocumentsCommand),
      ).toHaveLength(0);
    });

    test("generateDocumentUploadUrl allows a writer", async () => {
      await expect(
        invoke(uploadEvent(["project_manager"])),
      ).resolves.toMatchObject({ documentKey: `${PROJECT}/report.pdf` });
      expect(deniedLogs(warn)).toEqual([]);
    });

    test("deleteDocument allows a writer", async () => {
      await expect(
        invoke(deleteEvent(["project_manager"])),
      ).resolves.toMatchObject({ status: "DELETED" });
      expect(s3Mock.commandCalls(DeleteObjectCommand)).toHaveLength(1);
      expect(deniedLogs(warn)).toEqual([]);
    });

    test("the tenant check still runs before the role gate and its denial wins", async () => {
      assertProjectAccessMock.mockRejectedValue(new Error("Access denied"));
      await expect(invoke(uploadEvent(["project_manager"]))).rejects.toThrow(
        "Access denied",
      );
      expect(getSignedUrl).not.toHaveBeenCalled();
    });
  });

  describe("shadow mode", () => {
    beforeEach(() => setMode("shadow"));

    test("generateDocumentUploadUrl logs a read-only member's denial and proceeds", async () => {
      await expect(invoke(uploadEvent(["developer"]))).resolves.toMatchObject({
        documentKey: `${PROJECT}/report.pdf`,
      });
      const logs = deniedLogs(warn);
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatchObject({
        kind: "project",
        field: "generateDocumentUploadUrl",
        reason: "missing_permission:project:update",
        mode: "shadow",
      });
    });

    test("deleteDocument logs a read-only member's denial and proceeds", async () => {
      await expect(invoke(deleteEvent(["developer"]))).resolves.toMatchObject({
        status: "DELETED",
      });
      const logs = deniedLogs(warn);
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatchObject({
        kind: "project",
        field: "deleteDocument",
        mode: "shadow",
      });
    });

    test("a writer produces no denial log", async () => {
      await invoke(uploadEvent(["architect"]));
      await invoke(deleteEvent(["architect"]));
      expect(deniedLogs(warn)).toEqual([]);
    });
  });

  describe("upload key canonicalisation", () => {
    beforeEach(() => setMode("strict"));

    test.each([
      ["a plain name", "report.pdf"],
      ["a name with several dots", "archive.tar.gz"],
      ["a name with no extension", "README"],
      ["a name with a space", "my report.pdf"],
      ["a percent-encoded space", "my%20report.pdf"],
    ])(
      "the signed key for %s is the key deleteDocument resolves",
      async (_label, fileName) => {
        const { documentKey } = (await invoke(
          uploadEvent(["project_manager"], fileName),
        )) as { documentKey: string };

        const put = (getSignedUrl as jest.Mock).mock.calls[0][1];
        expect(put).toBeInstanceOf(PutObjectCommand);
        expect(put.input.Key).toBe(documentKey);

        const deleted = (await invoke(
          deleteEvent(["project_manager"], documentKey),
        )) as { documentKey: string };
        expect(deleted.documentKey).toBe(documentKey);
        expect(
          s3Mock.commandCalls(DeleteObjectCommand)[0].args[0].input.Key,
        ).toBe(documentKey);
      },
    );

    test("keeps the whole name for multi-dot names (no dropped segments)", async () => {
      await expect(
        invoke(uploadEvent(["project_manager"], "archive.tar.gz")),
      ).resolves.toMatchObject({ documentKey: `${PROJECT}/archive.tar.gz` });
    });

    test("uses a name with no extension as-is", async () => {
      await expect(
        invoke(uploadEvent(["project_manager"], "README")),
      ).resolves.toMatchObject({ documentKey: `${PROJECT}/README` });
    });

    test.each([
      ["empty", ""],
      ["whitespace only", "   "],
      ["parent traversal", "../other/x.pdf"],
      ["encoded traversal", "%2e%2e%2fx.pdf"],
      ["a forward slash", "sub/x.pdf"],
      ["a leading slash", "/x.pdf"],
      ["an encoded slash", "sub%2Fx.pdf"],
      ["a backslash", "sub\\x.pdf"],
      ["the project prefix as a path", `${PROJECT}/x.pdf`],
      ["a control character", "x\u0000.pdf"],
      ["invalid percent-encoding", "100%.pdf"],
      [
        "a double-encoded name that delete would resolve differently",
        "a%2520b.pdf",
      ],
    ])("rejects a fileName that is %s", async (_label, fileName) => {
      await expect(
        invoke(uploadEvent(["project_manager"], fileName)),
      ).rejects.toThrow();
      expect(getSignedUrl).not.toHaveBeenCalled();
    });

    test("rejects a bad fileName in shadow mode too", async () => {
      setMode("shadow");
      __resetRoleGateModeForTest();
      await expect(
        invoke(uploadEvent(["developer"], "../x.pdf")),
      ).rejects.toThrow();
      expect(getSignedUrl).not.toHaveBeenCalled();
    });
  });
});
