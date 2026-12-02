/**
 * The presigned upload URL must bind the object to the declared size.
 *
 * Uses the REAL @aws-sdk/s3-request-presigner (no mock) with static fake
 * credentials so the signed header list can be inspected without any network
 * call. The sibling document-upload-resolver.test.ts mocks the presigner and
 * cannot observe what is actually signed.
 */
process.env.AWS_REGION = "us-east-1";
process.env.AWS_ACCESS_KEY_ID = "test-key-id";
process.env.AWS_SECRET_ACCESS_KEY = "test-secret";
process.env.DOCUMENT_BUCKET = "test-docs-bucket";

jest.mock("../../utils/appsync", () => ({
  getUserId: jest.fn().mockReturnValue("user-123"),
}));

jest.mock("../../utils/project-access", () => ({
  assertProjectAccess: jest.fn().mockResolvedValue(undefined),
  ProjectAccessDeniedError: class ProjectAccessDeniedError extends Error {},
}));

// The role gate has its own suites (utils/__tests__/write-gate.test.ts and the
// *-role-gate*.test.ts files). With no ROLE_GATE_PARAMETER the gate now fails
// closed to strict, so this suite stubs it and tests only resolver behaviour.
jest.mock("../../utils/write-gate", () => ({
  assertWriteAllowed: jest.fn().mockResolvedValue(undefined),
}));

import { handler } from "../document-upload-resolver";

type HandlerEvent = Parameters<typeof handler>[0];
const invokeHandler = handler as (event: HandlerEvent) => Promise<unknown>;

function uploadEvent(fileSize: unknown, fileType = "application/pdf") {
  return {
    info: { fieldName: "generateDocumentUploadUrl" },
    arguments: {
      input: {
        projectId: "proj-1",
        fileName: "report.pdf",
        fileType,
        fileSize,
      },
    },
    identity: { sub: "user-123" },
  } as unknown as HandlerEvent;
}

describe("generateDocumentUploadUrl — signed upload size", () => {
  test("the presigned URL signs the content-length header", async () => {
    const result = (await invokeHandler(uploadEvent(1024))) as {
      uploadUrl: string;
    };

    const url = new URL(result.uploadUrl);
    const signedHeaders = (
      url.searchParams.get("X-Amz-SignedHeaders") ?? ""
    ).split(";");
    expect(signedHeaders).toContain("content-length");
  });

  test("accepts the maximum allowed size exactly", async () => {
    await expect(
      invokeHandler(uploadEvent(10 * 1024 * 1024)),
    ).resolves.toBeDefined();
  });

  test.each([
    ["zero", 0],
    ["negative", -1],
    ["fractional", 1.5],
    ["numeric string", "10"],
    ["null", null],
    ["NaN", Number.NaN],
    ["over the limit", 10 * 1024 * 1024 + 1],
  ])("rejects an invalid fileSize (%s)", async (_label, fileSize) => {
    await expect(invokeHandler(uploadEvent(fileSize))).rejects.toThrow(
      /fileSize|File size/,
    );
  });
});
