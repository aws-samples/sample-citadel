/**
 * CIT-850: a Create Worker request carries a Project of the caller's
 * organisation.
 *
 * `requestAgentCreation` takes an optional `projectId`. The resolver checks it
 * with `assertProjectOrgAccess` BEFORE the SQS send and the PENDING status
 * write, then forwards it as `agent_input.projectId`, where the fabricator's
 * design-assessment gate reads it. Before this change the id came only from an
 * app (`appId`), whose lookup cannot work in the registry stack, and the wizard
 * sent neither, so strict governance refused every request.
 */
import { SQSClient, SendMessageCommand } from "@aws-sdk/client-sqs";
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
} from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";

const sqsMock = mockClient(SQSClient);
const ddbMock = mockClient(DynamoDBDocumentClient);

import { handler } from "../fabricator-request-resolver";

const PROJECTS_TABLE = "citadel-projects-test";
const APPS_TABLE = "citadel-apps-test";

const architect = {
  sub: "user-123",
  "custom:organization": "org-caller",
  "cognito:groups": ["architect"],
};
const platformAdmin = {
  sub: "admin-1",
  "custom:organization": "org-caller",
  "cognito:groups": ["admin"],
};

const makeEvent = (
  input: Record<string, unknown>,
  identity: Record<string, unknown> = architect,
) => ({
  info: { fieldName: "requestAgentCreation" },
  arguments: {
    input: { agentName: "Worker", taskDescription: "Do the work", ...input },
  },
  identity,
});

function projectRow(id: string, organization?: string, owner = "someone") {
  return { id, owner, ...(organization ? { organization } : {}) };
}

function stubProjects(rows: Record<string, unknown>) {
  ddbMock
    .on(GetCommand, { TableName: PROJECTS_TABLE })
    .callsFake((cmd: { Key: { id: string } }) => ({ Item: rows[cmd.Key.id] }));
}

function sqsBodies() {
  return sqsMock
    .commandCalls(SendMessageCommand)
    .map((c) => JSON.parse(c.args[0].input.MessageBody!));
}

describe("fabricator-request-resolver: projectId on a Create Worker request (CIT-850)", () => {
  let logSpy: jest.SpyInstance;
  let warnSpy: jest.SpyInstance;
  let errSpy: jest.SpyInstance;

  beforeEach(() => {
    sqsMock.reset();
    ddbMock.reset();
    process.env.FABRICATOR_QUEUE_URL =
      "https://sqs.us-west-2.amazonaws.com/123/test-queue";
    process.env.PROJECTS_TABLE = PROJECTS_TABLE;
    process.env.FABRICATION_JOBS_TABLE = "citadel-fabrication-jobs-test";
    delete process.env.ROLE_GATE_PARAMETER; // unresolved mode: strict
    sqsMock.on(SendMessageCommand).resolves({});
    ddbMock.on(PutCommand).resolves({});
    logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
    warnSpy = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    errSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    delete process.env.FABRICATOR_QUEUE_URL;
    delete process.env.PROJECTS_TABLE;
    delete process.env.FABRICATION_JOBS_TABLE;
    delete process.env.APPS_TABLE;
    logSpy.mockRestore();
    warnSpy.mockRestore();
    errSpy.mockRestore();
  });

  function expectNothingSent() {
    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
  }

  test("a project of the caller's organisation is forwarded as agent_input.projectId", async () => {
    stubProjects({ "proj-1": projectRow("proj-1", "org-caller") });

    const result = await handler(makeEvent({ projectId: "proj-1" }));

    expect(result.success).toBe(true);
    const [body] = sqsBodies();
    expect(body.agent_input.projectId).toBe("proj-1");
    expect(body.org_id).toBe("org-caller");
    const gets = ddbMock.commandCalls(GetCommand);
    expect(gets).toHaveLength(1);
    expect(gets[0].args[0].input.TableName).toBe(PROJECTS_TABLE);
    expect(gets[0].args[0].input.Key).toEqual({ id: "proj-1" });
  });

  test("a project of another organisation is refused before anything is sent", async () => {
    stubProjects({ "proj-x": projectRow("proj-x", "org-other") });

    await expect(handler(makeEvent({ projectId: "proj-x" }))).rejects.toThrow(
      /Access denied/,
    );
    expectNothingSent();
  });

  test("a project that does not exist is refused before anything is sent", async () => {
    stubProjects({});

    await expect(
      handler(makeEvent({ projectId: "proj-missing" })),
    ).rejects.toThrow(/Access denied/);
    expectNothingSent();
  });

  test("an empty project id is refused before anything is sent", async () => {
    stubProjects({ "": projectRow("", "org-caller") });

    await expect(handler(makeEvent({ projectId: "" }))).rejects.toThrow(
      /Access denied/,
    );
    expectNothingSent();
  });

  test("a project id that is not a string is refused before anything is sent", async () => {
    await expect(handler(makeEvent({ projectId: 42 }))).rejects.toThrow(
      /Access denied/,
    );
    expectNothingSent();
  });

  test("a legacy project with no organisation, owned by someone else, is refused", async () => {
    stubProjects({ "proj-legacy": projectRow("proj-legacy", undefined, "u-2") });

    await expect(
      handler(makeEvent({ projectId: "proj-legacy" })),
    ).rejects.toThrow(/Access denied/);
    expectNothingSent();
  });

  test("a missing PROJECTS_TABLE refuses a request that names a project", async () => {
    delete process.env.PROJECTS_TABLE;
    stubProjects({ "proj-1": projectRow("proj-1", "org-caller") });

    await expect(handler(makeEvent({ projectId: "proj-1" }))).rejects.toThrow(
      /Access denied/,
    );
    expectNothingSent();
  });

  test("a platform admin is refused another organisation's project under strict", async () => {
    stubProjects({ "proj-x": projectRow("proj-x", "org-other") });

    await expect(
      handler(makeEvent({ projectId: "proj-x" }, platformAdmin)),
    ).rejects.toThrow(/Access denied/);
    expectNothingSent();
  });

  test("a platform admin may name a project of its own organisation", async () => {
    stubProjects({ "proj-1": projectRow("proj-1", "org-caller") });

    const result = await handler(
      makeEvent({ projectId: "proj-1" }, platformAdmin),
    );

    expect(result.success).toBe(true);
    expect(sqsBodies()[0].agent_input.projectId).toBe("proj-1");
  });

  test("a request without a project id sends none and reads no project", async () => {
    const result = await handler(makeEvent({}));

    expect(result.success).toBe(true);
    expect(sqsBodies()[0].agent_input).not.toHaveProperty("projectId");
    expect(ddbMock.commandCalls(GetCommand)).toHaveLength(0);
  });

  test("a null project id counts as no project", async () => {
    const result = await handler(makeEvent({ projectId: null }));

    expect(result.success).toBe(true);
    expect(sqsBodies()[0].agent_input).not.toHaveProperty("projectId");
    expect(ddbMock.commandCalls(GetCommand)).toHaveLength(0);
  });

  test("when a request names both a project and an app, the project is used and the app is not read", async () => {
    process.env.APPS_TABLE = APPS_TABLE;
    stubProjects({ "proj-1": projectRow("proj-1", "org-caller") });
    ddbMock.on(GetCommand, { TableName: APPS_TABLE }).resolves({
      Item: { appId: "app-1", orgId: "org-caller", sourceProjectId: "proj-app" },
    });

    await handler(makeEvent({ projectId: "proj-1", appId: "app-1" }));

    expect(sqsBodies()[0].agent_input.projectId).toBe("proj-1");
    const tables = ddbMock
      .commandCalls(GetCommand)
      .map((c) => c.args[0].input.TableName);
    expect(tables).toEqual([PROJECTS_TABLE]);
  });
});
