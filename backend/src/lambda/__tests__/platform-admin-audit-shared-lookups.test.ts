/**
 * CIT-657 (PR 2 of 6), review 1: a lookup that both a reader and a writer use
 * must report the caller's real access. A platform admin of org-a who changes
 * a standalone org-b workflow or execution must raise Access=write (the alarm
 * metric), and reading the same row must raise Access=read.
 *
 *   workflow-resolver   getWorkflow (read) vs updateWorkflow (write)
 *   execution-resolver  getExecution (read) vs approveExecution (write)
 *   document-upload     listProjectDocuments, getDocumentIngestionStatus (read)
 */
process.env.WORKFLOWS_TABLE = "citadel-workflows-test";
process.env.EXECUTIONS_TABLE = "citadel-executions-test";
process.env.APPS_TABLE = "citadel-apps-test";
process.env.AGENT_CONFIG_TABLE = "citadel-agents-test";
process.env.PROJECTS_TABLE = "test-projects";
process.env.EVENT_BUS_NAME = "citadel-bus-test";
process.env.USER_POOL_ID = "us-east-1_test";

import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  EventBridgeClient,
  PutEventsCommand,
} from "@aws-sdk/client-eventbridge";
import { S3Client } from "@aws-sdk/client-s3";
import { SSMClient } from "@aws-sdk/client-ssm";
import { BedrockAgentClient } from "@aws-sdk/client-bedrock-agent";
import { mockClient } from "aws-sdk-client-mock";

const ddbMock = mockClient(DynamoDBDocumentClient);
const ebMock = mockClient(EventBridgeClient);
mockClient(S3Client);
mockClient(SSMClient);
mockClient(BedrockAgentClient);

jest.mock("../../utils/write-gate", () => ({
  assertWriteAllowed: jest.fn().mockResolvedValue(undefined),
  assertAppOwner: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("../../utils/appsync", () => ({
  getUserId: jest.fn().mockReturnValue("admin-1"),
}));
// assertRowOrg stages the platform-admin write confinement by the role-gate
// mode (CIT-657 PR 4); the mode is stubbed so each test names it. The audit
// tests below run in shadow, where the cross-organisation write proceeds.
const mockRoleGateMode = jest.fn();
jest.mock("../../utils/role-gate-mode", () => ({
  ...jest.requireActual("../../utils/role-gate-mode"),
  getRoleGateMode: () => mockRoleGateMode(),
}));
jest.mock("../../utils/live-authz-core", () => ({
  checkLiveAuthority: jest.fn().mockResolvedValue({ allowed: true }),
}));
jest.mock("../../utils/governance-ledger-writer", () => ({
  ...jest.requireActual("../../utils/governance-ledger-writer"),
  writeAuditRow: jest.fn().mockResolvedValue("finding-1"),
}));

import { handler as workflowResolver } from "../workflow-resolver";
import { handler as executionResolver } from "../execution-resolver";
import { handler as documentResolver } from "../document-upload-resolver";

type AnyEvent = Record<string, unknown>;
const call = (h: unknown, event: AnyEvent): Promise<unknown> =>
  (h as (e: AnyEvent) => Promise<unknown>)(event);

function appsync(
  fieldName: string,
  args: Record<string, unknown>,
  who: { groups?: string[]; org?: string },
): AnyEvent {
  return {
    info: { fieldName },
    arguments: args,
    identity: {
      sub: "admin-1",
      ...(who.org ? { "custom:organization": who.org } : {}),
      ...(who.groups ? { "cognito:groups": who.groups } : {}),
    },
  };
}
const adminA = { groups: ["admin"], org: "org-a" };
const adminB = { groups: ["admin"], org: "org-b" };

let logSpy: jest.SpyInstance;

beforeEach(() => {
  mockRoleGateMode.mockResolvedValue("shadow");
  ddbMock.reset();
  ebMock.reset();
  logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
  jest.spyOn(console, "error").mockImplementation(() => undefined);
  jest.spyOn(console, "info").mockImplementation(() => undefined);
  ddbMock.on(UpdateCommand).resolves({ Attributes: {} });
  ddbMock.on(PutCommand).resolves({});
  ddbMock.on(QueryCommand).resolves({ Items: [] });
});

afterEach(() => {
  jest.restoreAllMocks();
});

function metrics(): { Site: string; Access: string }[] {
  return logSpy.mock.calls
    .map((c) => String(c[0]))
    .filter(
      (l) => l.startsWith("{") && l.includes("PlatformAdminCrossOrgAccess"),
    )
    .map((l) => JSON.parse(l) as { Site: string; Access: string });
}

/** Run a call whose later steps are not under test; only the audit matters. */
async function run(h: unknown, event: AnyEvent): Promise<void> {
  await call(h, event).catch(() => undefined);
}

const WORKFLOW = {
  workflowId: "wf-1",
  orgId: "org-b",
  name: "wf",
  status: "DRAFT",
  version: 1,
  definition: JSON.stringify({
    nodes: [{ id: "n1", agentId: "agent-1", type: "agent" }],
    edges: [],
  }),
};
const EXECUTION = {
  executionId: "ex-1",
  workflowId: "wf-1",
  orgId: "org-b",
  status: "awaiting_approval",
};

function seedRows(): void {
  ddbMock.on(GetCommand).callsFake((i: { TableName?: string }) => {
    if (i.TableName === "citadel-workflows-test") return { Item: WORKFLOW };
    if (i.TableName === "citadel-executions-test") return { Item: EXECUTION };
    if (i.TableName === "test-projects") {
      return { Item: { id: "proj-1", organization: "org-b" } };
    }
    return {};
  });
}

describe("workflow-resolver: the shared getWorkflow lookup reports the caller's access", () => {
  beforeEach(seedRows);

  test.each([
    ["getWorkflow", { workflowId: "wf-1" }, "read"],
    ["exportWorkflow", { workflowId: "wf-1" }, "read"],
    ["getWorkflowVersion", { workflowId: "wf-1", version: 1 }, "read"],
    ["updateWorkflow", { input: { workflowId: "wf-1", name: "x" } }, "write"],
    ["deleteWorkflow", { workflowId: "wf-1" }, "write"],
    ["publishWorkflow", { workflowId: "wf-1" }, "write"],
    ["unpublishWorkflow", { workflowId: "wf-1" }, "write"],
    [
      "updateWorkflowConfiguration",
      { workflowId: "wf-1", configuration: "{}" },
      "write",
    ],
  ])(
    "an org-a admin on a standalone org-b workflow via %s (%j) emits one %s metric",
    async (fieldName, args, access) => {
      await run(workflowResolver, appsync(fieldName, args, adminA));
      const seen = metrics().filter((m) => m.Site.includes("assertRowOrg"));
      expect(seen).toHaveLength(1);
      expect(seen[0].Access).toBe(access);
    },
  );

  test("an org-b admin on the org-b workflow via updateWorkflow emits nothing", async () => {
    await run(
      workflowResolver,
      appsync(
        "updateWorkflow",
        { input: { workflowId: "wf-1", name: "x" } },
        adminB,
      ),
    );
    expect(metrics()).toHaveLength(0);
  });
});

describe("execution-resolver: the shared getExecution lookup reports the caller's access", () => {
  beforeEach(() => {
    seedRows();
    ddbMock.on(GetCommand).callsFake((i: { TableName?: string }) => {
      if (i.TableName === "citadel-executions-test") return { Item: EXECUTION };
      if (i.TableName === "citadel-workflows-test") return { Item: WORKFLOW };
      return {};
    });
  });

  test.each([
    ["getExecution", { executionId: "ex-1" }, "read"],
    ["cancelExecution", { executionId: "ex-1" }, "write"],
    ["resumeExecution", { executionId: "ex-1" }, "write"],
    [
      "pauseExecution",
      { executionId: "ex-1", nodeId: "n1", reason: "r" },
      "write",
    ],
    ["approveExecution", { executionId: "ex-1", nodeId: "n1" }, "write"],
    [
      "denyExecution",
      { executionId: "ex-1", nodeId: "n1", reason: "r" },
      "write",
    ],
  ])(
    "an org-a admin on an org-b execution via %s (%j) emits one %s metric",
    async (fieldName, args, access) => {
      await run(executionResolver, appsync(fieldName, args, adminA));
      const seen = metrics().filter((m) => m.Site.includes("assertRowOrg"));
      expect(seen).toHaveLength(1);
      expect(seen[0].Access).toBe(access);
    },
  );

  test("an org-b admin on the org-b execution via approveExecution emits nothing", async () => {
    await run(
      executionResolver,
      appsync(
        "approveExecution",
        { executionId: "ex-1", nodeId: "n1" },
        adminB,
      ),
    );
    expect(metrics()).toHaveLength(0);
  });
});

describe("CIT-657 PR 4: strict refuses the write operations of the shared lookups before any write", () => {
  const writeCalls = (): number =>
    ddbMock.commandCalls(PutCommand).length +
    ddbMock.commandCalls(UpdateCommand).length +
    ebMock.commandCalls(PutEventsCommand).length;

  beforeEach(() => {
    mockRoleGateMode.mockResolvedValue("strict");
    seedRows();
    ddbMock.on(GetCommand).callsFake((i: { TableName?: string }) => {
      if (i.TableName === "citadel-executions-test") return { Item: EXECUTION };
      if (i.TableName === "citadel-workflows-test") return { Item: WORKFLOW };
      return {};
    });
  });

  test.each([
    ["updateWorkflow", { input: { workflowId: "wf-1", name: "x" } }],
    ["deleteWorkflow", { workflowId: "wf-1" }],
    ["publishWorkflow", { workflowId: "wf-1" }],
    ["unpublishWorkflow", { workflowId: "wf-1" }],
    [
      "updateWorkflowConfiguration",
      { workflowId: "wf-1", configuration: "{}" },
    ],
  ])(
    "workflow %s: an org-a admin on an org-b workflow is refused, with no write and no write metric",
    async (fieldName, args) => {
      await expect(
        call(workflowResolver, appsync(fieldName, args, adminA)),
      ).rejects.toThrow("Access denied");
      expect(writeCalls()).toBe(0);
      expect(metrics().filter((m) => m.Access === "write")).toHaveLength(0);
    },
  );

  test.each([
    ["cancelExecution", { executionId: "ex-1" }],
    ["resumeExecution", { executionId: "ex-1" }],
    ["pauseExecution", { executionId: "ex-1", nodeId: "n1", reason: "r" }],
    ["approveExecution", { executionId: "ex-1", nodeId: "n1" }],
    ["denyExecution", { executionId: "ex-1", nodeId: "n1", reason: "r" }],
  ])(
    "execution %s: an org-a admin on an org-b execution is refused, with no write and no write metric",
    async (fieldName, args) => {
      await expect(
        call(executionResolver, appsync(fieldName, args, adminA)),
      ).rejects.toThrow("Access denied");
      expect(writeCalls()).toBe(0);
      expect(metrics().filter((m) => m.Access === "write")).toHaveLength(0);
    },
  );

  test("an admin with no organisation claim is refused a workflow write", async () => {
    await expect(
      call(
        workflowResolver,
        appsync(
          "deleteWorkflow",
          { workflowId: "wf-1" },
          { groups: ["admin"] },
        ),
      ),
    ).rejects.toThrow("Access denied");
    expect(writeCalls()).toBe(0);
  });

  test.each([
    [workflowResolver, "getWorkflow", { workflowId: "wf-1" }],
    [executionResolver, "getExecution", { executionId: "ex-1" }],
  ])(
    "strict still lets an org-a admin READ an org-b row via %#:%s",
    async (resolver, fieldName, args) => {
      await expect(
        call(resolver, appsync(fieldName, args, adminA)),
      ).resolves.toBeDefined();
      const reads = metrics().filter((m) => m.Site.includes("assertRowOrg"));
      expect(reads).toHaveLength(1);
      expect(reads[0].Access).toBe("read");
    },
  );
});

describe("document-upload-resolver: listing and status are content reads (CIT-657 PR 8)", () => {
  beforeEach(seedRows);

  test.each([
    ["listProjectDocuments", { projectId: "proj-1" }],
    ["getDocumentIngestionStatus", { projectId: "proj-1", documentKey: "k" }],
  ])(
    "an org-a admin on an org-b project via %s (%j) emits one content-read metric (shadow)",
    async (fieldName, args) => {
      await run(documentResolver, appsync(fieldName, args, adminA));
      const seen = metrics();
      expect(seen).toHaveLength(1);
      expect(seen[0].Access).toBe("content-read");
    },
  );

  test.each([
    ["listProjectDocuments", { projectId: "proj-1" }],
    ["getDocumentIngestionStatus", { projectId: "proj-1", documentKey: "k" }],
  ])(
    "strict refuses an org-a admin on an org-b project via %s (%j), with no cross-organisation use recorded",
    async (fieldName, args) => {
      mockRoleGateMode.mockResolvedValue("strict");
      await expect(
        call(documentResolver, appsync(fieldName, args, adminA)),
      ).rejects.toThrow("Access denied");
      expect(metrics()).toHaveLength(0);
    },
  );

  test("an org-a admin uploading to an org-b project (generateDocumentUploadUrl) emits one write metric", async () => {
    await run(
      documentResolver,
      appsync(
        "generateDocumentUploadUrl",
        {
          input: {
            projectId: "proj-1",
            fileName: "a.pdf",
            contentType: "application/pdf",
          },
        },
        adminA,
      ),
    );
    const seen = metrics();
    expect(seen).toHaveLength(1);
    expect(seen[0].Access).toBe("write");
  });
});
