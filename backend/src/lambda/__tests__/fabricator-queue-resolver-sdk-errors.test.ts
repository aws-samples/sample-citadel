/**
 * SDK/IAM errors on the fabrication-jobs read must surface to the caller
 * instead of reading as "no jobs" ([]). Only a genuinely empty result set
 * returns []. (Class 1: data-correctness read; DynamoDB has no item-level
 * not-found error, so the not-found allowlist is empty.)
 */
import { DynamoDBDocumentClient, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";

const ddbMock = mockClient(DynamoDBDocumentClient);

jest.mock("../../utils/auth-event", () => ({
  extractOrgFromEvent: jest.fn(),
}));

import { extractOrgFromEvent } from "../../utils/auth-event";

process.env.FABRICATION_JOBS_TABLE = "citadel-fabrication-jobs-test";

import { handler } from "../fabricator-queue-resolver";

type HandlerEvent = Parameters<typeof handler>[0];

const makeEvent = (): HandlerEvent =>
  ({
    info: { fieldName: "getFabricatorQueue" },
    arguments: {},
    identity: { sub: "caller-1", "custom:organization": "org-caller" },
  }) as unknown as HandlerEvent;

const named = (name: string): Error =>
  Object.assign(new Error(`${name} from SDK`), { name });

describe("fabricator-queue-resolver — SDK errors surface", () => {
  let warnSpy: jest.SpyInstance;
  let errorSpy: jest.SpyInstance;

  beforeEach(() => {
    ddbMock.reset();
    jest.clearAllMocks();
    process.env.FABRICATION_JOBS_TABLE = "citadel-fabrication-jobs-test";
    (extractOrgFromEvent as jest.Mock).mockResolvedValue("org-caller");
    warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    warnSpy.mockRestore();
    errorSpy.mockRestore();
  });

  test.each(["AccessDeniedException", "ThrottlingException"])(
    "rejects with %s instead of returning []",
    async (name) => {
      ddbMock.on(QueryCommand).rejects(named(name));
      await expect(handler(makeEvent())).rejects.toMatchObject({ name });
    },
  );

  test("logs the error name before rethrowing", async () => {
    ddbMock.on(QueryCommand).rejects(named("AccessDeniedException"));
    await expect(handler(makeEvent())).rejects.toBeDefined();
    const logged = JSON.stringify([
      ...warnSpy.mock.calls,
      ...errorSpy.mock.calls,
    ]);
    expect(logged).toContain("AccessDeniedException");
  });

  test("a table that does not exist (ResourceNotFoundException) is NOT mapped to an empty queue", async () => {
    ddbMock.on(QueryCommand).rejects(named("ResourceNotFoundException"));
    await expect(handler(makeEvent())).rejects.toMatchObject({
      name: "ResourceNotFoundException",
    });
  });

  test("not-found case: an empty result set still returns []", async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [] });
    await expect(handler(makeEvent())).resolves.toEqual([]);
  });
});
