/**
 * CIT-657 (PR 2 of 6): one site of each kind, through the real resolver or
 * helper, audits a platform admin's use of another organisation's data.
 *
 *   read, resolver-local    agent-resolver getAgentStatus
 *   write, resolver-local   agent-resolver updateAgentStatus
 *   list                    project-resolver listProjects
 *   helper, read and write  utils/row-org-access assertRowOrg
 *   project helper          utils/project-access assertProjectAccess
 *   HTTP API                lambda/utils/cost-http-shared resolveScopedOrg
 *   subscription connect    chatter-subscription-authorizer
 *
 * For each: an org-A admin on an org-B row emits exactly one metric with the
 * right Site and Access; an own-organisation admin and a non-admin emit none;
 * a failure to emit does not fail the call.
 */
process.env.AGENT_STATUS_TABLE = "test-agent-status";
process.env.PROJECTS_TABLE = "test-projects";
process.env.EVENT_BUS_NAME = "test-event-bus";

import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  ScanCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  EventBridgeClient,
  PutEventsCommand,
} from "@aws-sdk/client-eventbridge";
import { mockClient } from "aws-sdk-client-mock";

const dynamoMock = mockClient(DynamoDBDocumentClient);
const eventBridgeMock = mockClient(EventBridgeClient);

jest.mock("../../utils/appsync", () => ({
  getUserId: jest.fn().mockReturnValue("user-123"),
}));
jest.mock("../../utils/write-gate", () => ({
  assertWriteAllowed: jest.fn().mockResolvedValue(undefined),
}));
// A write through assertRowOrg is staged by the role-gate mode (CIT-657 PR 4):
// shadow lets the cross-organisation write through so the audit is what is tested.
jest.mock("../../utils/role-gate-mode", () => ({
  getRoleGateMode: jest.fn().mockResolvedValue("shadow"),
}));
jest.mock("../../utils/live-authz-core", () => ({
  checkLiveAuthority: jest.fn().mockResolvedValue({ allowed: true }),
}));

import { handler as agentResolver } from "../agent-resolver";
import { handler as projectResolver } from "../project-resolver";
import { handler as chatterAuthorizer } from "../chatter-subscription-authorizer";
import { assertRowOrg } from "../../utils/row-org-access";
import { assertProjectAccess } from "../../utils/project-access";
import { resolveScopedOrg } from "../utils/cost-http-shared";

type AnyEvent = Record<string, unknown>;
const call = (h: unknown, event: AnyEvent): Promise<unknown> =>
  (h as (e: AnyEvent) => Promise<unknown>)(event);

function appsync(
  fieldName: string,
  args: Record<string, unknown>,
  who: { groups?: string[]; org?: string; sub?: string },
): AnyEvent {
  return {
    info: { fieldName },
    arguments: args,
    identity: {
      sub: who.sub ?? "user-123",
      ...(who.org ? { "custom:organization": who.org } : {}),
      ...(who.groups ? { "cognito:groups": who.groups } : {}),
    },
  };
}
const adminA = { groups: ["admin"], org: "org-a", sub: "admin-1" };
const memberA = { groups: ["developer"], org: "org-a" };

let logSpy: jest.SpyInstance;
let warnSpy: jest.SpyInstance;

beforeEach(() => {
  dynamoMock.reset();
  eventBridgeMock.reset();
  eventBridgeMock.on(PutEventsCommand).resolves({});
  logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
  warnSpy = jest.spyOn(console, "warn").mockImplementation(() => undefined);
  jest.spyOn(console, "error").mockImplementation(() => undefined);
  jest.spyOn(console, "info").mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
});

/** The audit metrics (EMF lines carrying the audit metric) of this test. */
function metrics(): { Site: string; Access: string }[] {
  return logSpy.mock.calls
    .map((c) => String(c[0]))
    .filter(
      (l) => l.startsWith("{") && l.includes("PlatformAdminCrossOrgAccess"),
    )
    .map((l) => JSON.parse(l) as { Site: string; Access: string });
}

/** Make the audit's own metric line and log line throw; other output is untouched. */
function failAuditEmission(): void {
  const guard = (line: unknown): void => {
    if (String(line).includes("PlatformAdminCrossOrgAccess")) {
      throw new Error("stdout closed");
    }
  };
  logSpy.mockImplementation(guard);
  warnSpy.mockImplementation((line: unknown) => {
    if (String(line).includes("platform_admin_cross_org_access")) {
      throw new Error("stderr closed");
    }
  });
}

function auditLogs(): Record<string, unknown>[] {
  return warnSpy.mock.calls
    .map((c) => String(c[0]))
    .filter((l) => l.includes("platform_admin_cross_org_access"))
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe("read, resolver-local: agent-resolver getAgentStatus", () => {
  const project = { id: "proj-1", organization: "org-b" };
  beforeEach(() => {
    dynamoMock
      .on(GetCommand)
      .callsFake((i: { TableName?: string }) =>
        i.TableName === "test-projects" ? { Item: project } : {},
      );
  });
  const ask = (who: object) =>
    call(
      agentResolver,
      appsync("getAgentStatus", { projectId: "proj-1", agentId: "a-1" }, who),
    );

  test("an org-a admin on an org-b project emits exactly one read metric for the site", async () => {
    await ask(adminA);
    expect(metrics()).toEqual([
      expect.objectContaining({
        Site: "agent-resolver#getAgentStatus",
        Access: "read",
      }),
    ]);
    expect(auditLogs()[0]).toMatchObject({
      callerOrg: "org-a",
      targetOrgs: ["org-b"],
    });
  });

  test("an org-b admin on an org-b project emits nothing", async () => {
    await ask({ ...adminA, org: "org-b" });
    expect(metrics()).toHaveLength(0);
  });

  test("a non-admin of org-a is refused and emits nothing", async () => {
    await expect(ask(memberA)).rejects.toThrow("Access denied");
    expect(metrics()).toHaveLength(0);
  });

  test("a failure to emit does not fail the call", async () => {
    failAuditEmission();
    await expect(ask(adminA)).resolves.toBeDefined();
  });
});

describe("write, resolver-local: agent-resolver updateAgentStatus", () => {
  beforeEach(() => {
    dynamoMock
      .on(GetCommand)
      .callsFake((i: { TableName?: string }) =>
        i.TableName === "test-projects"
          ? { Item: { id: "proj-1", organization: "org-b" } }
          : {},
      );
    dynamoMock.on(PutCommand).resolves({});
  });
  const ask = (who: object) =>
    call(
      agentResolver,
      appsync(
        "updateAgentStatus",
        {
          projectId: "proj-1",
          agentId: "a-1",
          status: { status: "COMPLETED", progress: 100 },
        },
        who,
      ),
    );

  test("an org-a admin writing into an org-b project emits exactly one write metric", async () => {
    await ask(adminA);
    expect(metrics()).toEqual([
      expect.objectContaining({
        Site: "agent-resolver#updateAgentStatus",
        Access: "write",
      }),
    ]);
  });

  test("a non-admin of org-a is refused before any write and emits nothing", async () => {
    await expect(ask(memberA)).rejects.toThrow("Access denied");
    expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(0);
    expect(metrics()).toHaveLength(0);
  });
});

describe("list: project-resolver listProjects", () => {
  beforeEach(() => {
    dynamoMock.on(ScanCommand).resolves({
      Items: [
        { id: "p1", organization: "org-a", archetypeStatus: "PENDING" },
        { id: "p2", organization: "org-b", archetypeStatus: "PENDING" },
        { id: "p3", organization: "org-b", archetypeStatus: "PENDING" },
        { id: "p4", organization: "org-c", archetypeStatus: "PENDING" },
      ],
    });
  });

  test("one metric for the whole list, naming only the other organisations", async () => {
    await call(projectResolver, appsync("listProjects", {}, adminA));
    expect(metrics()).toEqual([
      expect.objectContaining({
        Site: "project-resolver#listProjects",
        Access: "read",
      }),
    ]);
    expect(auditLogs()[0].targetOrgs).toEqual(["org-b", "org-c"]);
  });
});

describe("helper, read and write: row-org-access assertRowOrg", () => {
  const row = { orgId: "org-b" };

  test("the caller's access decides the metric's Access", async () => {
    await assertRowOrg(row, appsync("x", {}, adminA), "read");
    await assertRowOrg(row, appsync("x", {}, adminA), "write");
    expect(metrics()).toEqual([
      expect.objectContaining({
        Site: "row-org-access#assertRowOrg",
        Access: "read",
      }),
      expect.objectContaining({
        Site: "row-org-access#assertRowOrg",
        Access: "write",
      }),
    ]);
  });

  test("an own-organisation admin emits nothing", async () => {
    await assertRowOrg({ orgId: "org-a" }, appsync("x", {}, adminA), "write");
    expect(metrics()).toHaveLength(0);
  });

  test("a non-admin of another organisation is refused and emits nothing", async () => {
    await expect(
      assertRowOrg(row, appsync("x", {}, memberA), "write"),
    ).rejects.toThrow("Access denied");
    expect(metrics()).toHaveLength(0);
  });

  test("a failure to emit does not fail the call", async () => {
    failAuditEmission();
    await expect(
      assertRowOrg(row, appsync("x", {}, adminA), "write"),
    ).resolves.toBeUndefined();
  });
});

describe("project helper: utils/project-access assertProjectAccess", () => {
  test("an org-a admin on an org-b project emits one Access=content-read metric (shadow mode); a missing project still fails for an admin", async () => {
    dynamoMock
      .on(GetCommand, { Key: { id: "proj-b" } })
      .resolves({ Item: { id: "proj-b", owner: "o", organization: "org-b" } });
    dynamoMock.on(GetCommand, { Key: { id: "nope" } }).resolves({});
    const event = appsync("x", {}, adminA);

    await assertProjectAccess("proj-b", "admin-1", event, "content-read");
    expect(metrics()).toEqual([
      expect.objectContaining({
        Site: "project-access#assertProjectAccess",
        Access: "content-read",
      }),
    ]);

    await expect(
      assertProjectAccess(
        "nope",
        "admin-1",
        appsync("x", {}, adminA),
        "content-read",
      ),
    ).rejects.toThrow("Access denied");
  });
});

describe("HTTP API: cost-http-shared resolveScopedOrg", () => {
  const http = (groups: string[], org: string) =>
    ({
      requestContext: {
        authorizer: {
          jwt: {
            claims: { "cognito:groups": groups, "custom:organization": org },
          },
        },
      },
    }) as never;

  test("an admin asking for another organisation emits one read metric", () => {
    expect(resolveScopedOrg(http(["admin"], "org-a"), "org-b")).toEqual({
      ok: true,
      orgId: "org-b",
    });
    expect(metrics()).toEqual([
      expect.objectContaining({
        Site: "cost-http-shared#resolveScopedOrg",
        Access: "read",
      }),
    ]);
  });

  test("an admin asking for their own organisation, and a non-admin, emit nothing", () => {
    resolveScopedOrg(http(["admin"], "org-a"), "org-a");
    resolveScopedOrg(http(["developer"], "org-a"), "org-b");
    expect(metrics()).toHaveLength(0);
  });
});

describe("subscription connect: chatter-subscription-authorizer", () => {
  const ask = (who: object, orgId: string) =>
    call(chatterAuthorizer, appsync("onChatter", { orgId }, who));

  // Tenant content: the audit records a content-read (CIT-657 PR 7). The
  // role-gate mode is shadow here, so the subscribe passes.
  test("an org-a admin subscribing to org-b emits one content-read metric", async () => {
    await expect(ask(adminA, "org-b")).resolves.toBeNull();
    expect(metrics()).toEqual([
      expect.objectContaining({
        Site: "chatter-subscription-authorizer#handler",
        Access: "content-read",
      }),
    ]);
  });

  test("a member subscribing to their own organisation emits nothing; to another is refused", async () => {
    await expect(ask(memberA, "org-a")).resolves.toBeNull();
    await expect(ask(memberA, "org-b")).rejects.toThrow();
    expect(metrics()).toHaveLength(0);
  });
});
