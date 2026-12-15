/**
 * broker-agent-caller.test.ts — CIT-826 (D20 option C).
 *
 * A broker serves the signed session of an agent role, `citadel-agent-<id>`,
 * for an integration that the agent's own record declares. DynamoDB is an
 * in-memory fake that honours the conditions the broker relies on. No test
 * makes an AWS call.
 */
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import {
  createCapabilityBroker,
  type CapabilityContext,
  type CapabilityHandler,
} from "../broker";

const ACCOUNT = "123456789012";
const FUNCTION_ARN = `arn:aws:lambda:us-east-1:${ACCOUNT}:function:citadel-cap-test-dev`;
const OTHER_FUNCTION_ARN = `arn:aws:lambda:us-east-1:${ACCOUNT}:function:citadel-cap-other-dev`;
const INT_A = "0b6f3c1e-8f0e-4a39-9d52-3c1f6a7b9d10";
const INT_B = "7c2d9a44-1e5b-4f08-b6a3-52d8e0c4f711";
const INT_C = "5a1f0c22-77d3-4c5e-8a0b-91d2c3e4f5a6";
const AGENT_1 = "doc-reader-1";
const AGENT_2 = "doc-reader-2";
const AGENT_3 = "doc-reader-3";
const ORG_A = "org-a";
const ORG_B = "org-b";
const INTEGRATIONS_TABLE = "citadel-integrations-test";
const AGENTS_TABLE = "citadel-agents-test";
const COUNTERS_TABLE = "citadel-capability-counters-test";
const LEDGER_TABLE = "citadel-governance-ledger-test";

interface IntegrationRow {
  PK: string;
  SK: string;
  integrationId: string;
  integrationType: string;
  status: string;
  orgId: string;
  config: Record<string, unknown>;
}
function integration(
  id: string,
  org: string,
  overrides: Partial<IntegrationRow> = {},
): IntegrationRow {
  return {
    PK: `ORG#${org}`,
    SK: `INTEGRATION#AWS_LAMBDA#${id}`,
    integrationId: id,
    integrationType: "AWS_LAMBDA",
    status: "TESTED",
    orgId: org,
    config: { lambdaArn: FUNCTION_ARN },
    ...overrides,
  };
}
function agentRow(
  agentId: string,
  orgId: unknown,
  integrations: unknown[],
): Record<string, unknown> {
  return {
    agentId,
    orgId,
    config: JSON.stringify({ requiredPermissions: { integrations } }),
    systemPrompt: "never projected",
  };
}

const db = {
  integrations: [] as IntegrationRow[],
  agents: new Map<string, Record<string, unknown>>(),
  counters: new Map<string, number>(),
  ledger: [] as Record<string, unknown>[],
  order: [] as string[],
  failAgentRead: false,
};

const ddbMock = mockClient(DynamoDBDocumentClient);

function conditionFailed(): Error {
  return Object.assign(new Error("The conditional request failed"), {
    name: "ConditionalCheckFailedException",
  });
}

/** `attribute_not_exists(#c) OR #c < :limit` with `ADD #c :one SET #t = :ttl`. */
function applyCounterUpdate(update: {
  TableName: string;
  Key: { pk: string };
  ConditionExpression: string;
  ExpressionAttributeValues: Record<string, number>;
}): boolean {
  expect(update.TableName).toBe(COUNTERS_TABLE);
  const pk = update.Key.pk;
  const current = db.counters.get(pk);
  expect(update.ConditionExpression).toBe(
    "attribute_not_exists(#count) OR #count < :limit",
  );
  if (current !== undefined && !(current < update.ExpressionAttributeValues[":limit"])) {
    return false;
  }
  db.counters.set(pk, (current ?? 0) + 1);
  return true;
}

function installFakeDdb(): void {
  ddbMock.reset();
  ddbMock.on(GetCommand).callsFake((input) => {
    db.order.push("agent");
    if (db.failAgentRead) throw new Error("throttled");
    expect(input.TableName).toBe(AGENTS_TABLE);
    const item = db.agents.get(input.Key.agentId);
    return { Item: item };
  });
  ddbMock.on(QueryCommand).callsFake((input) => {
    db.order.push("integration");
    expect(input.TableName).toBe(INTEGRATIONS_TABLE);
    const id = input.ExpressionAttributeValues[":id"];
    return { Items: db.integrations.filter((i) => i.integrationId === id) };
  });
  ddbMock.on(UpdateCommand).callsFake((input) => {
    db.order.push("counter");
    if (!applyCounterUpdate(input)) throw conditionFailed();
    return {};
  });
  ddbMock.on(TransactWriteCommand).callsFake((input) => {
    db.order.push("transaction");
    const [mutation, ledger] = input.TransactItems;
    if (!applyCounterUpdate(mutation.Update)) {
      throw Object.assign(new Error("Transaction cancelled"), {
        name: "TransactionCanceledException",
        CancellationReasons: [{ Code: "ConditionalCheckFailed" }, { Code: "None" }],
      });
    }
    db.ledger.push(ledger.Put.Item);
    return {};
  });
  ddbMock.on(PutCommand).callsFake((input) => {
    db.order.push("ledger");
    db.ledger.push(input.Item);
    return {};
  });
}

const now = Date.parse("2026-12-12T10:00:30.000Z");

beforeEach(() => {
  db.integrations = [integration(INT_A, ORG_A), integration(INT_B, ORG_B)];
  db.agents = new Map([
    [AGENT_1, agentRow(AGENT_1, ORG_A, [INT_A])],
    [AGENT_2, agentRow(AGENT_2, ORG_A, [INT_A])],
    [AGENT_3, agentRow(AGENT_3, ORG_A, [INT_A])],
  ]);
  db.counters = new Map();
  db.ledger = [];
  db.order = [];
  db.failAgentRead = false;
  jest.spyOn(Date, "now").mockImplementation(() => now);
  process.env.INTEGRATIONS_TABLE = INTEGRATIONS_TABLE;
  process.env.AGENT_CONFIG_TABLE = AGENTS_TABLE;
  process.env.CAPABILITY_COUNTERS_TABLE = COUNTERS_TABLE;
  process.env.GOVERNANCE_LEDGER_TABLE = LEDGER_TABLE;
  installFakeDdb();
  jest.spyOn(console, "log").mockImplementation(() => undefined);
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
  jest.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  jest.restoreAllMocks();
});

function agentEvent(
  agentId: string,
  selector: string | undefined,
  body: unknown = {},
  headerName = "x-citadel-integration",
) {
  return {
    requestContext: {
      authorizer: {
        iam: {
          userArn: `arn:aws:sts::${ACCOUNT}:assumed-role/citadel-agent-${agentId}/run-1`,
          accountId: ACCOUNT,
        },
      },
    },
    headers: selector === undefined ? {} : { [headerName]: selector },
    body: JSON.stringify(body),
    isBase64Encoded: false,
  };
}
function integrationEvent(integrationId: string, body: unknown = {}) {
  return {
    requestContext: {
      authorizer: {
        iam: {
          userArn: `arn:aws:sts::${ACCOUNT}:assumed-role/citadel-int-${integrationId}/s1`,
          accountId: ACCOUNT,
        },
      },
    },
    body: JSON.stringify(body),
  };
}
const lambdaContext = () => ({ invokedFunctionArn: FUNCTION_ARN, awsRequestId: "req-1" });

function broker(limits = { perMinute: 100, perDay: 1000 }, handle?: CapabilityHandler) {
  const seen: { ctx: CapabilityContext; request: Record<string, unknown> }[] = [];
  const handler = createCapabilityBroker({
    capability: "test-echo",
    limits,
    handle:
      handle ??
      (async (ctx, request) => {
        seen.push({ ctx, request });
        return { ok: true };
      }),
  });
  return { handler, seen };
}
const call = (
  h: ReturnType<typeof broker>["handler"],
  event: unknown,
) => h(event as never, lambdaContext() as never);

describe("an agent whose own record declares the integration is served", () => {
  test("the organisation and the integration come from the record and the row, never from the request", async () => {
    const { handler, seen } = broker();
    const r = await call(
      handler,
      agentEvent(AGENT_1, INT_A, {
        value: 1,
        orgId: ORG_B,
        integrationId: INT_B,
        agentId: AGENT_2,
        organisationId: ORG_B,
      }),
    );
    expect(r.statusCode).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0].ctx).toMatchObject({
      integrationId: INT_A,
      orgId: ORG_A,
      agentId: AGENT_1,
    });
    expect(Object.keys(seen[0].request)).toEqual(["value"]);
  });

  test("the record is read first, with the signed agent's id only, then the integration row", async () => {
    const { handler } = broker();
    await call(handler, agentEvent(AGENT_1, INT_A));
    expect(db.order.slice(0, 2)).toEqual(["agent", "integration"]);
    const reads = ddbMock.commandCalls(GetCommand);
    expect(reads).toHaveLength(1);
    expect(reads[0].args[0].input.Key).toEqual({ agentId: AGENT_1 });
    expect(reads[0].args[0].input.ConsistentRead).toBe(true);
  });

  test("the selector header is found whatever its case", async () => {
    const { handler, seen } = broker();
    const r = await call(
      handler,
      agentEvent(AGENT_1, INT_A, {}, "X-Citadel-Integration"),
    );
    expect(r.statusCode).toBe(200);
    expect(seen).toHaveLength(1);
  });

  test("one permit row names the agent and the integration", async () => {
    const { handler } = broker();
    await call(handler, agentEvent(AGENT_1, INT_A));
    expect(db.ledger).toHaveLength(1);
    expect(db.ledger[0]).toMatchObject({
      decision: "permit",
      requesting_agent: `agent:${AGENT_1}`,
      orgId: ORG_A,
      decided_by: `role:citadel-agent-${AGENT_1}`,
    });
    expect(JSON.stringify(db.ledger[0])).toContain(INT_A);
    expect(JSON.stringify(db.ledger[0])).not.toContain("run-1");
  });

  test("an integration caller is still served as before, under the integration's full cap", async () => {
    const { handler, seen } = broker({ perMinute: 4, perDay: 1000 });
    for (let i = 0; i < 4; i++) {
      const r = await call(handler, integrationEvent(INT_A));
      expect(r.statusCode).toBe(200);
    }
    expect(seen).toHaveLength(4);
    expect(seen[0].ctx.agentId).toBeUndefined();
    expect((await call(handler, integrationEvent(INT_A))).statusCode).toBe(429);
    expect(db.order).not.toContain("agent");
  });
});

describe("an agent is refused before any counter, ledger row or capability", () => {
  function expectNothingRan(seen: unknown[]) {
    expect(seen).toHaveLength(0);
    expect(db.ledger).toHaveLength(0);
    expect(db.counters.size).toBe(0);
    expect(db.order).not.toContain("counter");
    expect(db.order).not.toContain("transaction");
  }

  test.each([
    ["no selector", undefined],
    ["a blank selector", " "],
    ["a selector that is not an integration uuid", "agent-1"],
    ["a selector with an uppercase uuid", INT_A.toUpperCase()],
    ["a selector with a trailing newline", `${INT_A}\n`],
  ])("%s: refused with no AWS call at all", async (_n, selector) => {
    const { handler, seen } = broker();
    const r = await call(handler, agentEvent(AGENT_1, selector));
    expect(r.statusCode).toBe(403);
    expect(ddbMock.calls()).toHaveLength(0);
    expectNothingRan(seen);
  });

  test("an integration the record does not declare is refused, even in the same organisation", async () => {
    db.integrations.push(integration(INT_C, ORG_A));
    const { handler, seen } = broker();
    const r = await call(handler, agentEvent(AGENT_1, INT_C));
    expect(r.statusCode).toBe(403);
    expect(db.order).toEqual(["agent"]);
    expectNothingRan(seen);
  });

  test("an integration of another organisation that the record declares is refused", async () => {
    db.agents.set(AGENT_1, agentRow(AGENT_1, ORG_A, [INT_B]));
    const { handler, seen } = broker();
    const r = await call(handler, agentEvent(AGENT_1, INT_B));
    expect(r.statusCode).toBe(403);
    expectNothingRan(seen);
  });

  test.each([
    ["missing", undefined],
    ["blank", ""],
    ["not a string", 5],
  ])("a record whose organisation is %s is refused before the integration is read", async (_n, org) => {
    db.agents.set(AGENT_1, agentRow(AGENT_1, org, [INT_A]));
    const { handler, seen } = broker();
    const r = await call(handler, agentEvent(AGENT_1, INT_A));
    expect(r.statusCode).toBe(403);
    expect(db.order).toEqual(["agent"]);
    expectNothingRan(seen);
  });

  test("an agent with no record is refused", async () => {
    const { handler, seen } = broker();
    const r = await call(handler, agentEvent("ghost-agent", INT_A));
    expect(r.statusCode).toBe(403);
    expect(db.order).toEqual(["agent"]);
    expectNothingRan(seen);
  });

  test("an integration registered for another broker, or not usable, is refused", async () => {
    const { handler, seen } = broker();
    db.integrations = [integration(INT_A, ORG_A, { config: { lambdaArn: OTHER_FUNCTION_ARN } })];
    expect((await call(handler, agentEvent(AGENT_1, INT_A))).statusCode).toBe(403);
    db.integrations = [integration(INT_A, ORG_A, { status: "DISCONNECTED" })];
    expect((await call(handler, agentEvent(AGENT_1, INT_A))).statusCode).toBe(403);
    db.integrations = [integration(INT_A, ORG_A, { integrationType: "SLACK" })];
    expect((await call(handler, agentEvent(AGENT_1, INT_A))).statusCode).toBe(403);
    expectNothingRan(seen);
  });

  test("every refusal gives the same opaque answer", async () => {
    const { handler } = broker();
    db.integrations.push(integration(INT_C, ORG_A));
    const bodies = new Set<string>();
    for (const event of [
      agentEvent(AGENT_1, undefined),
      agentEvent(AGENT_1, INT_C),
      agentEvent("ghost-agent", INT_A),
      integrationEvent("99999999-9999-4999-8999-999999999999"),
    ]) {
      const r = await call(handler, event);
      expect(r.statusCode).toBe(403);
      bodies.add(r.body);
    }
    expect(bodies.size).toBe(1);
  });

  test("a failed record read answers 503 and nothing runs", async () => {
    db.failAgentRead = true;
    const { handler, seen } = broker();
    const r = await call(handler, agentEvent(AGENT_1, INT_A));
    expect(r.statusCode).toBe(503);
    expectNothingRan(seen);
  });

  test("an unset agent table answers 503 and nothing runs", async () => {
    delete process.env.AGENT_CONFIG_TABLE;
    const { handler, seen } = broker();
    const r = await call(handler, agentEvent(AGENT_1, INT_A));
    expect(r.statusCode).toBe(503);
    expectNothingRan(seen);
  });
});

describe("a change of the agent record takes effect on the next call", () => {
  test("removing the integration from the record refuses the next call", async () => {
    const { handler, seen } = broker();
    expect((await call(handler, agentEvent(AGENT_1, INT_A))).statusCode).toBe(200);
    db.agents.set(AGENT_1, agentRow(AGENT_1, ORG_A, []));
    expect((await call(handler, agentEvent(AGENT_1, INT_A))).statusCode).toBe(403);
    expect(seen).toHaveLength(1);
    expect(ddbMock.commandCalls(GetCommand)).toHaveLength(2);
  });

  test("moving the agent to another organisation refuses the next call", async () => {
    const { handler } = broker();
    expect((await call(handler, agentEvent(AGENT_1, INT_A))).statusCode).toBe(200);
    db.agents.set(AGENT_1, agentRow(AGENT_1, ORG_B, [INT_A]));
    expect((await call(handler, agentEvent(AGENT_1, INT_A))).statusCode).toBe(403);
  });
});

describe("caps count per agent as well as per integration", () => {
  test("an agent may take half of the minute cap, and the others are still served", async () => {
    const { handler } = broker({ perMinute: 4, perDay: 1000 });
    expect((await call(handler, agentEvent(AGENT_1, INT_A))).statusCode).toBe(200);
    expect((await call(handler, agentEvent(AGENT_1, INT_A))).statusCode).toBe(200);
    const third = await call(handler, agentEvent(AGENT_1, INT_A));
    expect(third.statusCode).toBe(429);
    expect(JSON.parse(third.body)).toEqual({ error: "rate_limited" });
    expect((await call(handler, agentEvent(AGENT_2, INT_A))).statusCode).toBe(200);
  });

  test("an agent may take half of the daily cap", async () => {
    const { handler } = broker({ perMinute: 100, perDay: 4 });
    expect((await call(handler, agentEvent(AGENT_1, INT_A))).statusCode).toBe(200);
    expect((await call(handler, agentEvent(AGENT_1, INT_A))).statusCode).toBe(200);
    const third = await call(handler, agentEvent(AGENT_1, INT_A));
    expect(third.statusCode).toBe(429);
    expect(JSON.parse(third.body)).toEqual({ error: "daily_cap" });
    expect((await call(handler, agentEvent(AGENT_2, INT_A))).statusCode).toBe(200);
  });

  test("a cap of one still lets one agent call once", async () => {
    const { handler } = broker({ perMinute: 1, perDay: 1 });
    expect((await call(handler, agentEvent(AGENT_1, INT_A))).statusCode).toBe(200);
    expect((await call(handler, agentEvent(AGENT_1, INT_A))).statusCode).toBe(429);
  });

  test("the integration's own cap still holds across agents", async () => {
    const { handler } = broker({ perMinute: 4, perDay: 1000 });
    const codes: number[] = [];
    for (const agent of [AGENT_1, AGENT_1, AGENT_2, AGENT_2, AGENT_3]) {
      codes.push((await call(handler, agentEvent(agent, INT_A))).statusCode);
    }
    expect(codes).toEqual([200, 200, 200, 200, 429]);
  });

  test("a refused call writes one deny row that names the agent", async () => {
    const { handler } = broker({ perMinute: 2, perDay: 1000 });
    await call(handler, agentEvent(AGENT_1, INT_A));
    await call(handler, agentEvent(AGENT_1, INT_A));
    expect(db.ledger.map((r) => r.decision)).toEqual(["permit", "deny"]);
    expect(db.ledger[1]).toMatchObject({
      requesting_agent: `agent:${AGENT_1}`,
      reason: expect.stringContaining("agent"),
    });
  });

  test("the agent counter keys carry the capability and the signed agent id, never request data", async () => {
    const { handler } = broker();
    await call(handler, agentEvent(AGENT_1, INT_A, { agentId: AGENT_2 }));
    const keys = [...db.counters.keys()];
    expect(keys.filter((k) => k.includes("#AGT#")).sort()).toEqual([
      expect.stringMatching(new RegExp(`^CAP#test-echo#AGT#${AGENT_1}#DAY#\\d{8}$`)),
      expect.stringMatching(new RegExp(`^CAP#test-echo#AGT#${AGENT_1}#MIN#\\d+$`)),
    ]);
    expect(keys.some((k) => k.includes(AGENT_2))).toBe(false);
    expect(keys.some((k) => k.startsWith(`CAP#test-echo#INT#${INT_A}#`))).toBe(true);
  });
});
