/**
 * broker.test.ts — CIT-783: the capability broker framework.
 *
 * DynamoDB is an in-memory fake that honours the conditions the framework
 * relies on (a counter below its limit, an item that does not exist yet), so
 * the caps are checked against real semantics. No test makes an AWS call.
 */
import {
  DynamoDBDocumentClient,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import {
  CapabilityError,
  createCapabilityBroker,
  type CapabilityContext,
  type CapabilityHandler,
} from "../broker";

const ACCOUNT = "123456789012";
const OTHER_ACCOUNT = "222222222222";
const FUNCTION_NAME = "citadel-cap-test-dev";
const FUNCTION_ARN = `arn:aws:lambda:us-east-1:${ACCOUNT}:function:${FUNCTION_NAME}`;
const OTHER_FUNCTION_ARN = `arn:aws:lambda:us-east-1:${ACCOUNT}:function:citadel-cap-other-dev`;
const INT_A = "0b6f3c1e-8f0e-4a39-9d52-3c1f6a7b9d10";
const INT_B = "7c2d9a44-1e5b-4f08-b6a3-52d8e0c4f711";
const ORG_A = "org-a";
const ORG_B = "org-b";
const INTEGRATIONS_TABLE = "citadel-integrations-test";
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
    status: "CONFIGURED",
    orgId: org,
    config: { lambdaArn: FUNCTION_ARN, region: "us-east-1", toolSchema: "{}" },
    ...overrides,
  };
}

const db = {
  integrations: [] as IntegrationRow[],
  counters: new Map<string, number>(),
  counterTtls: new Map<string, number>(),
  ledger: [] as Record<string, unknown>[],
  failIntegrationQuery: false,
  failCounterUpdate: false,
  failTransaction: false,
};

function conditionFailed(): Error {
  return Object.assign(new Error("The conditional request failed"), {
    name: "ConditionalCheckFailedException",
  });
}

const ddbMock = mockClient(DynamoDBDocumentClient);

interface CounterUpdate {
  TableName: string;
  Key: Record<string, string>;
  UpdateExpression: string;
  ConditionExpression: string;
  ExpressionAttributeNames: Record<string, string>;
  ExpressionAttributeValues: Record<string, number>;
}

/**
 * Applies a counter UpdateItem the way DynamoDB would, for the two forms the
 * framework sends: the condition `attribute_not_exists(#c) OR #c < :limit`
 * (any OR of attribute_not_exists and < / <= comparisons) and the update
 * `ADD #c :one SET #t :ttl`. Anything else throws, so a changed expression
 * cannot pass unnoticed. Returns false when the condition fails.
 */
function applyCounterUpdate(update: CounterUpdate): boolean {
  expect(update.TableName).toBe(COUNTERS_TABLE);
  const names = update.ExpressionAttributeNames;
  const values = update.ExpressionAttributeValues;
  const pk = update.Key.pk;
  const current = db.counters.get(pk); // undefined when the item is new
  const term = (t: string): boolean => {
    let m = /^attribute_not_exists\((#\w+)\)$/.exec(t.trim());
    if (m) return names[m[1]] === "count" ? current === undefined : false;
    m = /^(#\w+) (<=|<) (:\w+)$/.exec(t.trim());
    if (m) {
      expect(names[m[1]]).toBe("count");
      // A missing attribute never satisfies a comparison.
      if (current === undefined) return false;
      return m[2] === "<" ? current < values[m[3]] : current <= values[m[3]];
    }
    throw new Error(`unsupported condition term: ${t}`);
  };
  const ok = update.ConditionExpression.split(" OR ").some(term);
  if (!ok) return false;
  const add = /^ADD (#\w+) (:\w+) SET (#\w+) = (:\w+)$/.exec(
    update.UpdateExpression,
  );
  if (!add) throw new Error(`unsupported update: ${update.UpdateExpression}`);
  expect(names[add[1]]).toBe("count");
  expect(names[add[3]]).toBe("ttl");
  db.counters.set(pk, (current ?? 0) + values[add[2]]);
  db.counterTtls.set(pk, values[add[4]]);
  return true;
}

function installFakeDdb(): void {
  ddbMock.reset();
  ddbMock.on(QueryCommand).callsFake((input) => {
    if (db.failIntegrationQuery) throw new Error("throttled");
    expect(input.TableName).toBe(INTEGRATIONS_TABLE);
    expect(input.IndexName).toBe("IntegrationIdIndex");
    const id = input.ExpressionAttributeValues[":id"];
    return { Items: db.integrations.filter((i) => i.integrationId === id) };
  });
  ddbMock.on(UpdateCommand).callsFake((input) => {
    if (db.failCounterUpdate) throw new Error("throttled");
    if (!applyCounterUpdate(input)) throw conditionFailed();
    return {};
  });
  ddbMock.on(TransactWriteCommand).callsFake((input) => {
    if (db.failTransaction) throw new Error("ledger unavailable");
    const [mutation, ledger] = input.TransactItems;
    expect(ledger.Put.TableName).toBe(LEDGER_TABLE);
    if (!applyCounterUpdate(mutation.Update)) {
      throw Object.assign(new Error("Transaction cancelled"), {
        name: "TransactionCanceledException",
        CancellationReasons: [
          { Code: "ConditionalCheckFailed" },
          { Code: "None" },
        ],
      });
    }
    db.ledger.push(ledger.Put.Item);
    return {};
  });
  // writeAuditRow (refusal rows) is a plain PutCommand.
  ddbMock.on(PutCommand).callsFake((input) => {
    if (db.failTransaction) throw new Error("ledger unavailable");
    expect(input.TableName).toBe(LEDGER_TABLE);
    db.ledger.push(input.Item);
    return {};
  });
}

let now = Date.parse("2026-12-12T10:00:30.000Z");

beforeEach(() => {
  db.integrations = [integration(INT_A, ORG_A), integration(INT_B, ORG_B)];
  db.counters = new Map();
  db.counterTtls = new Map();
  db.ledger = [];
  db.failIntegrationQuery = false;
  db.failCounterUpdate = false;
  db.failTransaction = false;
  now = Date.parse("2026-12-12T10:00:30.000Z");
  jest.spyOn(Date, "now").mockImplementation(() => now);
  process.env.INTEGRATIONS_TABLE = INTEGRATIONS_TABLE;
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

function signedEvent(
  integrationId: string | undefined,
  body: unknown = {},
  extra: Record<string, unknown> = {},
) {
  const userArn =
    integrationId === undefined
      ? undefined
      : `arn:aws:sts::${ACCOUNT}:assumed-role/citadel-int-${integrationId}/agent-s1`;
  return {
    requestContext: {
      requestId: "url-req-1",
      authorizer: userArn
        ? {
            iam: {
              userArn,
              accountId: ACCOUNT,
              userId: "AROAEXAMPLE:agent-s1",
            },
          }
        : undefined,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
    isBase64Encoded: false,
    ...extra,
  };
}

function lambdaContext(arn: string = FUNCTION_ARN) {
  return { invokedFunctionArn: arn, awsRequestId: "req-1" };
}

interface Seen {
  ctx: CapabilityContext;
  request: Record<string, unknown>;
}

function broker(
  options: {
    perMinute?: number;
    perDay?: number;
    maxRequestBytes?: number;
    handle?: CapabilityHandler;
  } = {},
) {
  const seen: Seen[] = [];
  const handler = createCapabilityBroker({
    capability: "test-echo",
    limits: {
      perMinute: options.perMinute ?? 100,
      perDay: options.perDay ?? 1000,
    },
    maxRequestBytes: options.maxRequestBytes,
    handle:
      options.handle ??
      (async (ctx, request) => {
        seen.push({ ctx, request });
        return { echoed: request.value ?? null };
      }),
  });
  return { handler, seen };
}

function parsed(result: { statusCode: number; body: string }) {
  return { status: result.statusCode, body: JSON.parse(result.body) };
}

describe("an unsigned or foreign caller is refused", () => {
  test("an unsigned call is refused, runs nothing and writes nothing", async () => {
    const { handler, seen } = broker();
    const result = await handler(
      signedEvent(undefined, { value: 1 }) as never,
      lambdaContext() as never,
    );
    expect(result.statusCode).toBe(403);
    expect(seen).toHaveLength(0);
    expect(db.ledger).toHaveLength(0);
    expect(db.counters.size).toBe(0);
  });

  test("an event with no request context at all is refused", async () => {
    const { handler, seen } = broker();
    const result = await handler(
      { body: "{}" } as never,
      lambdaContext() as never,
    );
    expect(result.statusCode).toBe(403);
    expect(seen).toHaveLength(0);
  });

  test.each([
    [
      "an agent role",
      `arn:aws:sts::${ACCOUNT}:assumed-role/citadel-agent-${INT_A}/s1`,
    ],
    [
      "a datastore role",
      `arn:aws:sts::${ACCOUNT}:assumed-role/citadel-ds-${INT_A}/s1`,
    ],
    ["an IAM user", `arn:aws:iam::${ACCOUNT}:user/citadel-int-${INT_A}`],
    [
      "an integration role of another account",
      `arn:aws:sts::${OTHER_ACCOUNT}:assumed-role/citadel-int-${INT_A}/s1`,
    ],
  ])("%s is refused", async (_name, userArn) => {
    const { handler, seen } = broker();
    const event = {
      requestContext: {
        authorizer: { iam: { userArn, accountId: userArn.split(":")[4] } },
      },
      body: "{}",
    };
    const result = await handler(event as never, lambdaContext() as never);
    expect(result.statusCode).toBe(403);
    expect(seen).toHaveLength(0);
    expect(db.ledger).toHaveLength(0);
  });

  test("every identity failure gets the same opaque answer", async () => {
    const { handler } = broker();
    db.integrations.push(
      integration("11111111-1111-4111-8111-111111111111", ORG_A, {
        integrationType: "SLACK",
      }),
    );
    const bodies = new Set<string>();
    for (const id of [
      undefined,
      "99999999-9999-4999-8999-999999999999", // no such integration
      "11111111-1111-4111-8111-111111111111", // wrong type
    ]) {
      const r = await handler(
        signedEvent(id) as never,
        lambdaContext() as never,
      );
      expect(r.statusCode).toBe(403);
      bodies.add(r.body);
    }
    expect(bodies.size).toBe(1);
    expect([...bodies][0]).not.toMatch(/org|integration|arn/i);
  });

  test("a misconfigured broker (unparsable own ARN) refuses everything", async () => {
    const { handler, seen } = broker();
    const result = await handler(
      signedEvent(INT_A) as never,
      lambdaContext("not-an-arn") as never,
    );
    expect(result.statusCode).toBe(503);
    expect(seen).toHaveLength(0);
    expect(db.ledger).toHaveLength(0);
  });
});

describe("the integration of the signed caller is the only one served", () => {
  test("a payload that names another integration and organisation is served under the caller's own", async () => {
    const { handler, seen } = broker();
    const result = await handler(
      signedEvent(INT_A, {
        value: "hello",
        integrationId: INT_B,
        orgId: ORG_B,
        organizationId: ORG_B,
        organisationId: ORG_B,
      }) as never,
      lambdaContext() as never,
    );
    expect(parsed(result)).toEqual({ status: 200, body: { echoed: "hello" } });
    expect(seen).toHaveLength(1);
    expect(seen[0].ctx.integrationId).toBe(INT_A);
    expect(seen[0].ctx.orgId).toBe(ORG_A);
    // The handler cannot read an identity from the request either.
    expect(Object.keys(seen[0].request)).toEqual(["value"]);
    // Counters and ledger belong to A; B is untouched.
    expect([...db.counters.keys()].every((k) => k.includes(INT_A))).toBe(true);
    expect([...db.counters.keys()].some((k) => k.includes(INT_B))).toBe(false);
    expect(db.ledger).toHaveLength(1);
    expect(db.ledger[0]).toMatchObject({
      orgId: ORG_A,
      requesting_agent: `integration:${INT_A}`,
    });
  });

  test("a header or query value naming another integration changes nothing", async () => {
    const { handler, seen } = broker();
    await handler(
      signedEvent(
        INT_B,
        { value: 1 },
        {
          headers: { "x-integration-id": INT_A, "x-org-id": ORG_A },
          queryStringParameters: { integrationId: INT_A, orgId: ORG_A },
        },
      ) as never,
      lambdaContext() as never,
    );
    expect(seen[0].ctx).toMatchObject({ integrationId: INT_B, orgId: ORG_B });
  });

  test("two organisations calling in turn are each served under their own", async () => {
    const { handler, seen } = broker();
    await handler(
      signedEvent(INT_A, { value: "a" }) as never,
      lambdaContext() as never,
    );
    await handler(
      signedEvent(INT_B, { value: "b" }) as never,
      lambdaContext() as never,
    );
    expect(seen.map((s) => [s.ctx.integrationId, s.ctx.orgId])).toEqual([
      [INT_A, ORG_A],
      [INT_B, ORG_B],
    ]);
    expect(db.ledger.map((r) => r.orgId)).toEqual([ORG_A, ORG_B]);
  });

  test("the handler context is read-only evidence: capability, ids and request id", async () => {
    const { handler, seen } = broker();
    await handler(signedEvent(INT_A) as never, lambdaContext() as never);
    expect(seen[0].ctx).toMatchObject({
      capability: "test-echo",
      integrationId: INT_A,
      orgId: ORG_A,
      requestId: "req-1",
    });
    expect(seen[0].ctx.config).toMatchObject({ lambdaArn: FUNCTION_ARN });
    expect(Object.isFrozen(seen[0].ctx)).toBe(true);
  });
});

describe("a stored integration that does not qualify is refused", () => {
  test("an integration of another type is refused", async () => {
    db.integrations = [integration(INT_A, ORG_A, { integrationType: "JIRA" })];
    const { handler, seen } = broker();
    const r = await handler(
      signedEvent(INT_A) as never,
      lambdaContext() as never,
    );
    expect(r.statusCode).toBe(403);
    expect(seen).toHaveLength(0);
  });

  test("an integration registered for another broker is refused", async () => {
    db.integrations = [
      integration(INT_A, ORG_A, {
        config: { lambdaArn: OTHER_FUNCTION_ARN, region: "us-east-1" },
      }),
    ];
    const { handler, seen } = broker();
    const r = await handler(
      signedEvent(INT_A) as never,
      lambdaContext() as never,
    );
    expect(r.statusCode).toBe(403);
    expect(seen).toHaveLength(0);
    expect(db.ledger).toHaveLength(0);
  });

  test("an integration that names this function in another account is refused", async () => {
    db.integrations = [
      integration(INT_A, ORG_A, {
        config: {
          lambdaArn: `arn:aws:lambda:us-east-1:${OTHER_ACCOUNT}:function:${FUNCTION_NAME}`,
        },
      }),
    ];
    const { handler, seen } = broker();
    const r = await handler(
      signedEvent(INT_A) as never,
      lambdaContext() as never,
    );
    expect(r.statusCode).toBe(403);
    expect(seen).toHaveLength(0);
  });

  test("an integration whose config has no lambdaArn is refused", async () => {
    db.integrations = [integration(INT_A, ORG_A, { config: {} })];
    const { handler, seen } = broker();
    const r = await handler(
      signedEvent(INT_A) as never,
      lambdaContext() as never,
    );
    expect(r.statusCode).toBe(403);
    expect(seen).toHaveLength(0);
  });

  test("a lambdaArn that is the broker's name followed by a qualifier is the same broker", async () => {
    db.integrations = [
      integration(INT_A, ORG_A, {
        config: { lambdaArn: `${FUNCTION_ARN}:live` },
      }),
    ];
    const { handler, seen } = broker();
    const r = await handler(
      signedEvent(INT_A) as never,
      lambdaContext() as never,
    );
    expect(r.statusCode).toBe(200);
    expect(seen).toHaveLength(1);
  });

  test.each(["CONFIGURED", "TESTED", "CONNECTED"])(
    "status %s is served",
    async (status) => {
      db.integrations = [integration(INT_A, ORG_A, { status })];
      const { handler, seen } = broker();
      const r = await handler(
        signedEvent(INT_A) as never,
        lambdaContext() as never,
      );
      expect(r.statusCode).toBe(200);
      expect(seen).toHaveLength(1);
    },
  );

  test.each([
    "CREATED",
    "CONFIGURING",
    "CONNECTING",
    "DISCONNECTED",
    "CONNECTION_FAILED",
    "SOMETHING_NEW",
  ])("status %s is refused", async (status) => {
    db.integrations = [integration(INT_A, ORG_A, { status })];
    const { handler, seen } = broker();
    const r = await handler(
      signedEvent(INT_A) as never,
      lambdaContext() as never,
    );
    expect(r.statusCode).toBe(403);
    expect(seen).toHaveLength(0);
    expect(db.ledger).toHaveLength(0);
  });

  test("a row without an organisation is refused", async () => {
    db.integrations = [integration(INT_A, ORG_A, { orgId: "" })];
    const { handler, seen } = broker();
    const r = await handler(
      signedEvent(INT_A) as never,
      lambdaContext() as never,
    );
    expect(r.statusCode).toBe(403);
    expect(seen).toHaveLength(0);
  });

  test("a row whose key and organisation disagree is refused", async () => {
    db.integrations = [integration(INT_A, ORG_A, { PK: `ORG#${ORG_B}` })];
    const { handler, seen } = broker();
    const r = await handler(
      signedEvent(INT_A) as never,
      lambdaContext() as never,
    );
    expect(r.statusCode).toBe(403);
    expect(seen).toHaveLength(0);
  });

  test("a row whose sort key names another integration is refused", async () => {
    db.integrations = [
      integration(INT_A, ORG_A, { SK: `INTEGRATION#AWS_LAMBDA#${INT_B}` }),
    ];
    const { handler, seen } = broker();
    const r = await handler(
      signedEvent(INT_A) as never,
      lambdaContext() as never,
    );
    expect(r.statusCode).toBe(403);
    expect(seen).toHaveLength(0);
  });

  test("two rows for one integration id are refused", async () => {
    db.integrations = [integration(INT_A, ORG_A), integration(INT_A, ORG_B)];
    const { handler, seen } = broker();
    const r = await handler(
      signedEvent(INT_A) as never,
      lambdaContext() as never,
    );
    expect(r.statusCode).toBe(403);
    expect(seen).toHaveLength(0);
  });

  test("a deleted integration is refused even though its role may still exist", async () => {
    db.integrations = [];
    const { handler, seen } = broker();
    const r = await handler(
      signedEvent(INT_A) as never,
      lambdaContext() as never,
    );
    expect(r.statusCode).toBe(403);
    expect(seen).toHaveLength(0);
  });
});

describe("one ledger row per call", () => {
  test("an admitted call writes one permit row before the capability runs", async () => {
    const order: string[] = [];
    const { handler } = broker({
      handle: async () => {
        order.push(`handler after ${db.ledger.length} row(s)`);
        return {};
      },
    });
    await handler(signedEvent(INT_A) as never, lambdaContext() as never);
    expect(order).toEqual(["handler after 1 row(s)"]);
    expect(db.ledger).toHaveLength(1);
    expect(db.ledger[0]).toMatchObject({
      scope_evaluated: "capability-call",
      decision: "permit",
      requesting_agent: `integration:${INT_A}`,
      target_agent: "capability:test-echo",
      reason: "admitted",
      orgId: ORG_A,
      decided_by: `role:citadel-int-${INT_A}`,
    });
    expect(JSON.parse(db.ledger[0].details as string)).toMatchObject({
      capability: "test-echo",
      integrationId: INT_A,
      requestId: "req-1",
    });
  });

  test("the session name chosen by the caller is not written to the row", async () => {
    const { handler } = broker();
    await handler(signedEvent(INT_A) as never, lambdaContext() as never);
    expect(JSON.stringify(db.ledger)).not.toContain("agent-s1");
  });

  test("a call refused for its cap writes one deny row and runs nothing", async () => {
    const { handler, seen } = broker({ perMinute: 1 });
    await handler(signedEvent(INT_A) as never, lambdaContext() as never);
    const r = await handler(
      signedEvent(INT_A) as never,
      lambdaContext() as never,
    );
    expect(r.statusCode).toBe(429);
    expect(seen).toHaveLength(1);
    expect(db.ledger).toHaveLength(2);
    expect(db.ledger[1]).toMatchObject({
      decision: "deny",
      reason: "rate_limited",
      orgId: ORG_A,
    });
  });

  test("the call count equals the row count over a mixed run", async () => {
    const { handler } = broker({ perMinute: 3 });
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) {
      statuses.push(
        (await handler(signedEvent(INT_A) as never, lambdaContext() as never))
          .statusCode,
      );
    }
    expect(statuses).toEqual([200, 200, 200, 429, 429]);
    expect(db.ledger).toHaveLength(5);
  });

  test("an invalid body still gets its row", async () => {
    const { handler } = broker();
    const r = await handler(
      signedEvent(INT_A, "{not json") as never,
      lambdaContext() as never,
    );
    expect(r.statusCode).toBe(400);
    expect(db.ledger).toHaveLength(1);
  });
});

describe("DynamoDB counters", () => {
  test("a minute window refuses the call over its limit and the next minute is open again", async () => {
    const { handler, seen } = broker({ perMinute: 2 });
    const call = () =>
      handler(signedEvent(INT_A) as never, lambdaContext() as never);
    expect((await call()).statusCode).toBe(200);
    expect((await call()).statusCode).toBe(200);
    const refused = await call();
    expect(parsed(refused)).toEqual({
      status: 429,
      body: { error: "rate_limited" },
    });
    expect(seen).toHaveLength(2);
    now += 60_000;
    expect((await call()).statusCode).toBe(200);
    expect(seen).toHaveLength(3);
  });

  test("the daily cap holds and the next UTC day is open again", async () => {
    const { handler, seen } = broker({ perMinute: 100, perDay: 3 });
    const call = () =>
      handler(signedEvent(INT_A) as never, lambdaContext() as never);
    for (let i = 0; i < 3; i++) expect((await call()).statusCode).toBe(200);
    const refused = await call();
    expect(parsed(refused)).toEqual({
      status: 429,
      body: { error: "daily_cap" },
    });
    expect(seen).toHaveLength(3);
    expect(db.ledger[3]).toMatchObject({
      decision: "deny",
      reason: "daily_cap",
    });
    now = Date.parse("2026-12-13T00:00:05.000Z");
    expect((await call()).statusCode).toBe(200);
  });

  test("the cap holds under parallel calls", async () => {
    const { handler, seen } = broker({ perMinute: 100, perDay: 5 });
    const results = await Promise.all(
      Array.from({ length: 12 }, () =>
        handler(signedEvent(INT_A) as never, lambdaContext() as never),
      ),
    );
    expect(results.filter((r) => r.statusCode === 200)).toHaveLength(5);
    expect(results.filter((r) => r.statusCode === 429)).toHaveLength(7);
    expect(seen).toHaveLength(5);
  });

  test("each integration has its own counters", async () => {
    const { handler } = broker({ perMinute: 1 });
    expect(
      (await handler(signedEvent(INT_A) as never, lambdaContext() as never))
        .statusCode,
    ).toBe(200);
    expect(
      (await handler(signedEvent(INT_A) as never, lambdaContext() as never))
        .statusCode,
    ).toBe(429);
    expect(
      (await handler(signedEvent(INT_B) as never, lambdaContext() as never))
        .statusCode,
    ).toBe(200);
  });

  test("counter items expire on their own (ttl is after the window ends)", async () => {
    const { handler } = broker();
    await handler(signedEvent(INT_A) as never, lambdaContext() as never);
    const nowSec = Math.floor(now / 1000);
    const byKind = [...db.counterTtls.entries()].map(([k, ttl]) => ({
      kind: k.includes("#MIN#") ? "minute" : "day",
      ttl,
    }));
    expect(byKind.map((e) => e.kind).sort()).toEqual(["day", "minute"]);
    for (const e of byKind) {
      expect(e.ttl).toBeGreaterThan(nowSec);
    }
    const dayTtl = byKind.find((e) => e.kind === "day")!.ttl;
    expect(dayTtl).toBeGreaterThanOrEqual(
      Math.floor(Date.parse("2026-12-13T00:00:00Z") / 1000),
    );
  });

  test("the counter key carries the capability and the caller's integration, never request data", async () => {
    const { handler } = broker();
    await handler(
      signedEvent(INT_A, { integrationId: INT_B }) as never,
      lambdaContext() as never,
    );
    for (const key of db.counters.keys()) {
      expect(key).toContain("test-echo");
      expect(key).toContain(INT_A);
      expect(key).not.toContain(INT_B);
    }
  });
});

describe("failures refuse", () => {
  test("a failed integration lookup refuses and runs nothing", async () => {
    db.failIntegrationQuery = true;
    const { handler, seen } = broker();
    const r = await handler(
      signedEvent(INT_A) as never,
      lambdaContext() as never,
    );
    expect(r.statusCode).toBe(503);
    expect(seen).toHaveLength(0);
  });

  test("a failed counter update refuses and runs nothing", async () => {
    db.failCounterUpdate = true;
    const { handler, seen } = broker();
    const r = await handler(
      signedEvent(INT_A) as never,
      lambdaContext() as never,
    );
    expect(r.statusCode).toBe(503);
    expect(seen).toHaveLength(0);
  });

  test("a failed ledger write refuses, runs nothing and does not count the call against the day", async () => {
    db.failTransaction = true;
    const { handler, seen } = broker();
    const r = await handler(
      signedEvent(INT_A) as never,
      lambdaContext() as never,
    );
    expect(r.statusCode).toBe(503);
    expect(seen).toHaveLength(0);
    expect(db.ledger).toHaveLength(0);
    expect([...db.counters.keys()].some((k) => k.includes("#DAY#"))).toBe(
      false,
    );
  });

  test("a failed ledger write on a refusal still answers with a refusal, not a success", async () => {
    const { handler } = broker({ perMinute: 1 });
    await handler(signedEvent(INT_A) as never, lambdaContext() as never);
    db.failTransaction = true;
    const r = await handler(
      signedEvent(INT_A) as never,
      lambdaContext() as never,
    );
    expect(r.statusCode).toBe(503);
  });

  test.each([
    "INTEGRATIONS_TABLE",
    "CAPABILITY_COUNTERS_TABLE",
    "GOVERNANCE_LEDGER_TABLE",
  ])("a missing %s setting refuses and runs nothing", async (name) => {
    delete process.env[name];
    const { handler, seen } = broker();
    const r = await handler(
      signedEvent(INT_A) as never,
      lambdaContext() as never,
    );
    expect(r.statusCode).toBe(503);
    expect(seen).toHaveLength(0);
  });

  test("a capability that throws answers 502 without its message", async () => {
    const { handler } = broker({
      handle: async () => {
        throw new Error("secret-ish internal detail");
      },
    });
    const r = await handler(
      signedEvent(INT_A) as never,
      lambdaContext() as never,
    );
    expect(parsed(r)).toEqual({
      status: 502,
      body: { error: "capability_failed" },
    });
    expect(r.body).not.toContain("secret-ish");
  });

  test("a CapabilityError carries its own status and code", async () => {
    const { handler } = broker({
      handle: async () => {
        throw new CapabilityError(409, "not_configured");
      },
    });
    const r = await handler(
      signedEvent(INT_A) as never,
      lambdaContext() as never,
    );
    expect(parsed(r)).toEqual({
      status: 409,
      body: { error: "not_configured" },
    });
  });
});

describe("request body", () => {
  test("a base64 body is decoded", async () => {
    const { handler, seen } = broker();
    const body = Buffer.from(JSON.stringify({ value: "b64" })).toString(
      "base64",
    );
    await handler(
      signedEvent(INT_A, body, { isBase64Encoded: true }) as never,
      lambdaContext() as never,
    );
    expect(seen[0].request).toEqual({ value: "b64" });
  });

  test("an empty body is an empty request", async () => {
    const { handler, seen } = broker();
    await handler(
      { ...signedEvent(INT_A), body: undefined } as never,
      lambdaContext() as never,
    );
    expect(seen[0].request).toEqual({});
  });

  test.each([
    ["an array", "[1,2]"],
    ["null", "null"],
    ["a string", '"x"'],
    ["a number", "7"],
    ["invalid JSON", "{x"],
  ])("%s is refused with 400", async (_name, body) => {
    const { handler, seen } = broker();
    const r = await handler(
      signedEvent(INT_A, body) as never,
      lambdaContext() as never,
    );
    expect(r.statusCode).toBe(400);
    expect(seen).toHaveLength(0);
  });

  test("a body over the cap is refused with 413", async () => {
    const { handler, seen } = broker({ maxRequestBytes: 64 });
    const r = await handler(
      signedEvent(INT_A, { value: "x".repeat(200) }) as never,
      lambdaContext() as never,
    );
    expect(r.statusCode).toBe(413);
    expect(seen).toHaveLength(0);
  });

  test("an own property named __proto__ in the body does not reach the handler as an identity", async () => {
    const { handler, seen } = broker();
    await handler(
      signedEvent(INT_A, '{"__proto__":{"orgId":"org-b"},"value":1}') as never,
      lambdaContext() as never,
    );
    expect(seen[0].ctx.orgId).toBe(ORG_A);
    expect((seen[0].request as { orgId?: string }).orgId).toBeUndefined();
  });
});

describe("createCapabilityBroker validates its definition", () => {
  const ok = {
    capability: "test-echo",
    limits: { perMinute: 1, perDay: 1 },
    handle: async () => ({}),
  };

  test.each([
    ["an upper-case name", { capability: "Test" }],
    ["a name with a slash", { capability: "a/b" }],
    ["an empty name", { capability: "" }],
    ["a zero minute limit", { limits: { perMinute: 0, perDay: 1 } }],
    ["a fractional day limit", { limits: { perMinute: 1, perDay: 1.5 } }],
    ["a negative limit", { limits: { perMinute: -1, perDay: 1 } }],
    ["a zero body cap", { maxRequestBytes: 0 }],
  ])("refuses %s", (_name, override) => {
    expect(() =>
      createCapabilityBroker({ ...ok, ...override } as never),
    ).toThrow();
  });

  test("accepts a valid definition", () => {
    expect(typeof createCapabilityBroker(ok)).toBe("function");
  });
});
