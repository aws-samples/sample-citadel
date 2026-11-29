/**
 * getAssessmentProgress must reconcile the client-supplied sessionId (which
 * is the project id) against the caller before reading session-memory rows.
 * Uses the real project-access gate over a mocked DynamoDB client.
 */
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";

const dynamoMock = mockClient(DynamoDBDocumentClient);

type Handler = (event: unknown) => Promise<
  Array<{
    dimension: string;
    completionPercentage: number;
    isComplete: boolean;
  }>
>;

// The resolver reads SESSION_MEMORY_TABLE at module load, so set it before
// requiring the module (a static import would be hoisted above this line).
process.env.SESSION_MEMORY_TABLE = "session-memory-test";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { handler } = require("../assessment-progress-resolver") as {
  handler: Handler;
};
const loadHandler = (): Handler => handler;

const makeEvent = (
  sessionId: string,
  identity: Record<string, unknown>,
): unknown => ({
  info: { fieldName: "getAssessmentProgress" },
  arguments: { sessionId },
  identity,
});

const memberOfOrgA = {
  sub: "user-a",
  claims: { "custom:organization": "org-a" },
};

describe("assessment-progress-resolver authorization", () => {
  beforeEach(() => {
    dynamoMock.reset();
    process.env.PROJECTS_TABLE = "projects-test";
    jest.spyOn(console, "log").mockImplementation(() => {});
    jest.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
    delete process.env.PROJECTS_TABLE;
  });

  const stubTables = (project: Record<string, unknown> | undefined) => {
    dynamoMock
      .on(GetCommand, { TableName: "projects-test" })
      .resolves({ Item: project });
    dynamoMock
      .on(GetCommand, { TableName: "session-memory-test" })
      .resolves({ Item: { completion_percentage: 100 } });
  };

  const sessionReads = () =>
    dynamoMock
      .commandCalls(GetCommand)
      .filter((c) => c.args[0].input.TableName === "session-memory-test");

  test("denies a caller whose org does not own the project and reads nothing", async () => {
    stubTables({ id: "proj-b", owner: "user-b", organization: "org-b" });

    await expect(
      loadHandler()(makeEvent("proj-b", memberOfOrgA)),
    ).rejects.toThrow(/access denied/i);
    expect(sessionReads()).toHaveLength(0);
  });

  test("denies when the project does not exist (existence is not revealed)", async () => {
    stubTables(undefined);

    await expect(
      loadHandler()(makeEvent("missing", memberOfOrgA)),
    ).rejects.toThrow(/access denied/i);
    expect(sessionReads()).toHaveLength(0);
  });

  test("denies when PROJECTS_TABLE is not configured (fail closed)", async () => {
    delete process.env.PROJECTS_TABLE;
    stubTables({ id: "proj-a", owner: "user-a", organization: "org-a" });

    await expect(
      loadHandler()(makeEvent("proj-a", memberOfOrgA)),
    ).rejects.toThrow(/access denied/i);
    expect(sessionReads()).toHaveLength(0);
  });

  test("returns progress for a same-org caller", async () => {
    stubTables({ id: "proj-a", owner: "user-x", organization: "org-a" });

    const result = await loadHandler()(makeEvent("proj-a", memberOfOrgA));

    expect(result).toHaveLength(4);
    expect(result.every((r) => r.isComplete)).toBe(true);
    expect(sessionReads()).toHaveLength(4);
  });

  test("does not log the session-memory rows it read", async () => {
    stubTables({ id: "proj-a", owner: "user-a", organization: "org-a" });
    dynamoMock.on(GetCommand, { TableName: "session-memory-test" }).resolves({
      Item: { completion_percentage: 40, answer: "confidential-answer" },
    });
    const log = console.log as jest.Mock;

    await loadHandler()(makeEvent("proj-a", memberOfOrgA));

    expect(JSON.stringify(log.mock.calls)).not.toContain("confidential-answer");
  });
});
