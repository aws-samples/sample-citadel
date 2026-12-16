/**
 * CIT-841: the HTTP telemetry readers (cost query, cost budgets, trace query,
 * replay package) check the caller's token against the live membership row,
 * staged by the live-membership mode.
 *
 * Before: the readers took the organisation (`custom:organization`) and the
 * `admin` group from the claims of the ID token, which lives for 1 h. A user
 * who was moved, removed or demoted (sessions revoked, `revokedBefore` raised)
 * kept reading the old organisation's cost, trace and replay data, and a
 * removed platform admin kept the cross-organisation reads, until the token
 * expired.
 * After: `strict` answers 403 before any data read when `checkLiveAuthority`
 * denies the token (org moved, row missing, `iat` older than `revokedBefore`,
 * lookup failed, `sub` or `iat` missing); `shadow` records the denial and
 * serves the request; `permissive` reads nothing. These tests run the real
 * `checkLiveAuthority` against a mocked membership table.
 */
import {
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import type { APIGatewayProxyEventV2WithJWTAuthorizer } from "aws-lambda";

const ddbMock = mockClient(DynamoDBDocumentClient);

const modeMock = jest.fn();
jest.mock("../../utils/live-membership-mode", () => ({
  getLiveMembershipMode: () => modeMock(),
}));

const emitMetricsMock = jest.fn();
jest.mock("../../utils/emf", () => ({
  emitMetrics: (...args: unknown[]) => emitMetricsMock(...args),
}));

jest.mock("@aws-sdk/s3-request-presigner", () => ({
  getSignedUrl: jest.fn().mockResolvedValue("https://example.invalid/signed"),
}));

import { handler as costQuery } from "../cost-query-handler";
import { handler as costBudget } from "../cost-budget-handler";
import { handler as traceQuery } from "../trace-query-handler";
import { handler as replayPackage } from "../replay-package-handler";

const MEMBERSHIP_TABLE = "membership-test";
const EXECUTIONS_TABLE = "executions-test";

type Handler = (
  event: APIGatewayProxyEventV2WithJWTAuthorizer,
) => Promise<{ statusCode: number; body?: string }>;

interface Surface {
  name: string;
  handler: Handler;
  routeKey: string;
  pathParameters?: Record<string, string>;
  queryStringParameters?: Record<string, string>;
  body?: string;
  /** Claims the caller adds on top of the base claims. */
  extraClaims?: Record<string, unknown>;
  /** True when a served request reads the data table named here. */
  dataRead: () => number;
  /** The status a served request answers (data absent / empty). */
  servedStatus: number;
}

/**
 * Calls of one command type on a table. The handlers read their table names
 * from the environment when they are imported, so the cost ledger is matched
 * as "any table but the membership table".
 */
function dataCalls(table: string | null, command: unknown): number {
  return (
    ddbMock.commandCalls(command as typeof GetCommand) as unknown as Array<{
      args: Array<{ input: { TableName?: string } }>;
    }>
  ).filter((c) =>
    table === null
      ? c.args[0].input.TableName !== MEMBERSHIP_TABLE
      : c.args[0].input.TableName === table,
  ).length;
}

const SURFACES: Surface[] = [
  {
    name: "cost-query GET /cost/summary",
    handler: costQuery,
    routeKey: "GET /cost/summary",
    queryStringParameters: { groupBy: "app" },
    dataRead: () => dataCalls(null, QueryCommand),
    servedStatus: 200,
  },
  {
    name: "cost-budget GET /budgets",
    handler: costBudget,
    routeKey: "GET /budgets",
    dataRead: () => dataCalls(null, QueryCommand),
    servedStatus: 200,
  },
  {
    name: "cost-budget PUT /budgets/{scope} (admin write)",
    handler: costBudget,
    routeKey: "PUT /budgets/{scope}",
    pathParameters: { scope: "org" },
    body: JSON.stringify({
      periodType: "monthly",
      limitMicros: 1_000_000_000,
      thresholds: [0.8],
      currency: "USD",
    }),
    extraClaims: { "cognito:groups": ["admin"] },
    dataRead: () => dataCalls(null, UpdateCommand),
    servedStatus: 200,
  },
  {
    name: "trace-query GET /traces/by-execution/{executionId}",
    handler: traceQuery,
    routeKey: "GET /traces/by-execution/{executionId}",
    pathParameters: { executionId: "exec-1" },
    dataRead: () => dataCalls(EXECUTIONS_TABLE, GetCommand),
    servedStatus: 404,
  },
  {
    name: "replay-package GET /replay/by-execution/{executionId}",
    handler: replayPackage,
    routeKey: "GET /replay/by-execution/{executionId}",
    pathParameters: { executionId: "exec-1" },
    dataRead: () => dataCalls(EXECUTIONS_TABLE, GetCommand),
    servedStatus: 404,
  },
];

function eventFor(
  surface: Surface,
  claims: Record<string, unknown>,
): APIGatewayProxyEventV2WithJWTAuthorizer {
  return {
    version: "2.0",
    routeKey: surface.routeKey,
    rawPath: "/",
    rawQueryString: "",
    headers: {},
    pathParameters: surface.pathParameters,
    queryStringParameters: surface.queryStringParameters ?? {},
    body: surface.body,
    isBase64Encoded: false,
    requestContext: {
      authorizer: { jwt: { claims, scopes: null } },
      http: { method: surface.routeKey.split(" ")[0], path: "/" },
    },
  } as unknown as APIGatewayProxyEventV2WithJWTAuthorizer;
}

/** The claims API Gateway hands over: every value a string or a string list. */
function claimsFor(
  surface: Surface,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    sub: "sub-1",
    iat: "5000",
    "custom:organization": "org-1",
    ...surface.extraClaims,
    ...overrides,
  };
}

function membershipRow(item: Record<string, unknown> | undefined): void {
  ddbMock.on(GetCommand, { TableName: MEMBERSHIP_TABLE }).resolves({
    Item: item,
  });
}

/** Every DynamoDB call the request made went to the membership table. */
function onlyMembershipRead(): boolean {
  const calls = ddbMock.calls() as unknown as Array<{
    args: Array<{ input: { TableName?: string } }>;
  }>;
  return calls.every((c) => c.args[0].input.TableName === MEMBERSHIP_TABLE);
}

let warnSpy: jest.SpyInstance;

beforeEach(() => {
  ddbMock.reset();
  modeMock.mockReset();
  emitMetricsMock.mockReset();
  modeMock.mockResolvedValue("strict");
  ddbMock.on(QueryCommand).resolves({ Items: [] });
  ddbMock.on(UpdateCommand).resolves({});
  ddbMock.on(GetCommand).resolves({ Item: undefined });
  process.env.USER_ORG_MEMBERSHIP_TABLE = MEMBERSHIP_TABLE;
  process.env.EXECUTIONS_TABLE = EXECUTIONS_TABLE;
  process.env.CONVERSATIONS_TABLE = "conversations-test";
  process.env.PROJECTS_TABLE = "projects-test";
  process.env.ENVIRONMENT = "test";
  warnSpy = jest.spyOn(console, "warn").mockImplementation(() => undefined);
  jest.spyOn(console, "error").mockImplementation(() => undefined);
  jest.spyOn(console, "log").mockImplementation(() => undefined);
});

afterEach(() => {
  delete process.env.USER_ORG_MEMBERSHIP_TABLE;
  jest.restoreAllMocks();
});

describe.each(SURFACES)("$name", (surface) => {
  const call = (claims: Record<string, unknown>) =>
    surface.handler(eventFor(surface, claims));

  test("strict: a token issued before revokedBefore answers 403 and reads no data", async () => {
    membershipRow({ orgName: "org-1", revokedBefore: 6000 });
    const res = await call(claimsFor(surface, { iat: "5000" }));
    expect(res.statusCode).toBe(403);
    expect(onlyMembershipRead()).toBe(true);
    expect(surface.dataRead()).toBe(0);
  });

  test("strict: a user moved to another organisation answers 403 and reads no data", async () => {
    membershipRow({ orgName: "org-2" });
    const res = await call(claimsFor(surface));
    expect(res.statusCode).toBe(403);
    expect(onlyMembershipRead()).toBe(true);
    expect(surface.dataRead()).toBe(0);
  });

  test("strict: a user whose membership row is gone answers 403", async () => {
    membershipRow(undefined);
    const res = await call(claimsFor(surface));
    expect(res.statusCode).toBe(403);
    expect(surface.dataRead()).toBe(0);
  });

  test("strict: a failed membership read answers 403 (fails closed)", async () => {
    ddbMock
      .on(GetCommand, { TableName: MEMBERSHIP_TABLE })
      .rejects(new Error("throttled"));
    const res = await call(claimsFor(surface));
    expect(res.statusCode).toBe(403);
    expect(surface.dataRead()).toBe(0);
  });

  test("strict: a token without sub answers 403", async () => {
    membershipRow({ orgName: "org-1" });
    const res = await call(claimsFor(surface, { sub: undefined }));
    expect(res.statusCode).toBe(403);
    expect(surface.dataRead()).toBe(0);
  });

  test("strict: a token without iat answers 403", async () => {
    membershipRow({ orgName: "org-1" });
    const res = await call(claimsFor(surface, { iat: undefined }));
    expect(res.statusCode).toBe(403);
    expect(surface.dataRead()).toBe(0);
  });

  test("strict: a current token of the row's organisation is served", async () => {
    membershipRow({ orgName: "org-1", revokedBefore: 4000 });
    const res = await call(claimsFor(surface, { iat: "5000" }));
    expect(res.statusCode).toBe(surface.servedStatus);
    expect(surface.dataRead()).toBeGreaterThan(0);
  });

  test("shadow: a stale token is served, and the denial is logged and counted", async () => {
    modeMock.mockResolvedValue("shadow");
    membershipRow({ orgName: "org-1", revokedBefore: 6000 });
    const res = await call(claimsFor(surface, { iat: "5000" }));
    expect(res.statusCode).toBe(surface.servedStatus);
    expect(surface.dataRead()).toBeGreaterThan(0);

    const logged = warnSpy.mock.calls
      .map((c) => String(c[0]))
      .filter((s) => s.includes("live_authz_denied"))
      .map((s) => JSON.parse(s));
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({
      field: surface.routeKey,
      sub: "sub-1",
      reason: "session_revoked",
      mode: "shadow",
    });
    expect(emitMetricsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        namespace: "Citadel/Authz",
        dimensions: { Reason: "session_revoked", Mode: "shadow" },
      }),
    );
  });

  test("permissive: the membership row is not read", async () => {
    modeMock.mockResolvedValue("permissive");
    membershipRow({ orgName: "org-2", revokedBefore: 6000 });
    const res = await call(claimsFor(surface, { iat: "5000" }));
    expect(res.statusCode).toBe(surface.servedStatus);
    expect(dataCalls(MEMBERSHIP_TABLE, GetCommand)).toBe(0);
  });
});

describe("a removed platform admin (cross-organisation read)", () => {
  const summary = SURFACES[0];
  const adminClaims = {
    sub: "sub-admin",
    iat: "5000",
    "custom:organization": "org-1",
    "cognito:groups": ["admin"],
  };
  const crossOrg = () =>
    eventFor(
      { ...summary, queryStringParameters: { groupBy: "app", orgId: "org-2" } },
      adminClaims,
    );

  test("strict: the admin whose sessions were revoked cannot read another organisation's cost", async () => {
    membershipRow({ orgName: "org-1", revokedBefore: 6000 });
    const res = await costQuery(crossOrg());
    expect(res.statusCode).toBe(403);
    expect(dataCalls(null, QueryCommand)).toBe(0);
  });

  test("strict: an admin with a current token still reads another organisation's cost", async () => {
    membershipRow({ orgName: "org-1", revokedBefore: 4000 });
    const res = await costQuery(crossOrg());
    expect(res.statusCode).toBe(200);
    const [read] = ddbMock.commandCalls(QueryCommand);
    expect(read.args[0].input.ExpressionAttributeValues?.[":org"]).toBe(
      "ORG#org-2",
    );
  });
});
