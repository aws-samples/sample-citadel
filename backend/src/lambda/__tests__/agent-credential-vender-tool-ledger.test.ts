/**
 * CIT-834: the credential vender gives an agent's session the grant it needs
 * for the tool-execution ledger: on the ledger broker `lambda:InvokeFunctionUrl`
 * and `lambda:InvokeFunction` with the condition `lambda:InvokedViaFunctionUrl`
 * true (AWS requires both for an AWS_IAM function URL, so the direct Invoke API
 * stays refused).
 *
 * Covers:
 * - every vend (declared permissions or not) adds exactly those two statements
 *   to the role policy and the session policy when the broker is configured, so a
 *   concurrent vend that rewrites the role's one inline policy cannot drop it;
 * - a request with no declared permission and `ledgerBroker: true` (an agent
 *   with credentialMode none) gets a session of those two statements; without the
 *   flag, or without the configuration, it still gets none;
 * - the ledger-only session accepts a seeded system agent (all-organisations
 *   scope) and nothing else: an agent of another tenant is refused;
 * - an integration-only request for a non-broker still grants nothing (the broker
 *   statement does not turn it into a vend);
 * - the session never names the ledger table, the executions table or a
 *   wildcard, and a request cannot choose the broker ARN;
 * - the smoke fixture agent, and only it, also gets PutItem on the smoke table.
 */

const mockGetAccountContext = jest.fn();
const mockEnsureRole = jest.fn();
const mockAssumeScopedRole = jest.fn();
const mockDynamoSend = jest.fn();

jest.mock("../../utils/policy-manager", () => {
  const MockPolicyManager = jest.fn().mockImplementation(() => ({
    getAccountContext: mockGetAccountContext,
    ensureRole: mockEnsureRole,
    assumeScopedRole: mockAssumeScopedRole,
  }));
  (
    MockPolicyManager as unknown as {
      getRoleName: (id: string, scope: string) => string;
    }
  ).getRoleName = (id, scope) =>
    `citadel-${scope === "datastore" ? "ds" : scope}-${id}`;
  (
    MockPolicyManager as unknown as {
      buildPolicyDocument: (
        policies: Array<{
          actions: string[];
          resources: string[];
          condition?: Record<string, unknown>;
        }>,
      ) => unknown;
    }
  ).buildPolicyDocument = (policies) => ({
    Version: "2012-10-17",
    Statement: policies.map((p) => ({
      Effect: "Allow",
      Action: p.actions,
      Resource: p.resources,
      ...(p.condition ? { Condition: p.condition } : {}),
    })),
  });
  return { PolicyManager: MockPolicyManager };
});

jest.mock("@aws-sdk/lib-dynamodb", () => {
  const actual = jest.requireActual("@aws-sdk/lib-dynamodb");
  return {
    ...actual,
    DynamoDBDocumentClient: { from: jest.fn(() => ({ send: mockDynamoSend })) },
  };
});

jest.mock("@aws-sdk/client-lambda", () => ({
  LambdaClient: jest.fn(() => ({ send: jest.fn() })),
  GetFunctionUrlConfigCommand: jest.fn(),
}));

process.env.AGENT_CONFIG_TABLE = "agent-config-table";
process.env.DATASTORES_TABLE = "datastores-table";
process.env.INTEGRATIONS_TABLE = "integrations-table";
process.env.MODEL_CATALOG_TABLE = "model-catalog-table";
process.env.ENVIRONMENT = "dev";

import { handler } from "../agent-credential-vender";

const ACCOUNT = "123456789012";
const REGION = "us-west-2";
const LEDGER_FN = "citadel-tool-ledger-dev";
const LEDGER_ARN = `arn:aws:lambda:${REGION}:${ACCOUNT}:function:${LEDGER_FN}`;
const SMOKE_TABLE = "citadel-smoke-idempotency-dev";
const SMOKE_ARN = `arn:aws:dynamodb:${REGION}:${ACCOUNT}:table/${SMOKE_TABLE}`;
const SEED_ORG = "All Organizations";
const URL_RE = /citadel-tool-execution-ledger|citadel-executions|\*/;

let agentOrg = "org-a";

type Policy = {
  actions: string[];
  resources: string[];
  condition?: Record<string, unknown>;
};

beforeEach(() => {
  jest.clearAllMocks();
  process.env.LEDGER_BROKER_FUNCTION_NAME = LEDGER_FN;
  delete process.env.SMOKE_MARKER_TABLE_NAME;
  agentOrg = "org-a";
  mockGetAccountContext.mockResolvedValue({
    accountId: ACCOUNT,
    region: REGION,
  });
  mockEnsureRole.mockResolvedValue(undefined);
  mockAssumeScopedRole.mockResolvedValue({
    accessKeyId: "AKIA_SCOPED",
    secretAccessKey: "SECRET_SCOPED",
    sessionToken: "TOKEN_SCOPED",
  });
  mockDynamoSend.mockImplementation((command: unknown) => {
    const input = (command as { input?: Record<string, unknown> }).input || {};
    if (input.TableName === "agent-config-table") {
      return Promise.resolve({ Item: { agentId: "x", orgId: agentOrg } });
    }
    if (input.TableName === "datastores-table") {
      return Promise.resolve({ Item: { dataStoreId: "ds-a", orgId: "org-a" } });
    }
    return Promise.resolve({});
  });
});

afterAll(() => {
  delete process.env.LEDGER_BROKER_FUNCTION_NAME;
  delete process.env.SMOKE_MARKER_TABLE_NAME;
});

const vend = (
  requiredPermissions: Record<string, unknown> | undefined,
  extra: Record<string, unknown> = {},
  agentId = "agent-1",
) => handler({ agentId, org: "org-a", requiredPermissions, ...extra } as never);

const rolePolicies = () => mockEnsureRole.mock.calls[0][1] as Policy[];
type SessionStatement = {
  Effect: string;
  Action: string[];
  Resource: string[];
  Condition?: Record<string, unknown>;
};
const sessionStatements = () =>
  JSON.parse(mockAssumeScopedRole.mock.calls[0][6])
    .Statement as SessionStatement[];

const LEDGER_URL_STATEMENT: Policy = {
  actions: ["lambda:InvokeFunctionUrl"],
  resources: [LEDGER_ARN],
};
const LEDGER_VIA_URL_STATEMENT: Policy = {
  actions: ["lambda:InvokeFunction"],
  resources: [LEDGER_ARN],
  condition: { Bool: { "lambda:InvokedViaFunctionUrl": "true" } },
};
const LEDGER_STATEMENTS: Policy[] = [
  LEDGER_URL_STATEMENT,
  LEDGER_VIA_URL_STATEMENT,
];
const asSession = (p: Policy): SessionStatement => ({
  Effect: "Allow",
  Action: p.actions,
  Resource: p.resources,
  ...(p.condition ? { Condition: p.condition } : {}),
});

/** No vend names lambda:InvokeFunction without the via-URL condition. */
const expectNoUnconditionalInvoke = () => {
  for (const p of rolePolicies()) {
    if (p.actions.some((a) => /^lambda:(InvokeFunction|\*)$/.test(a))) {
      expect(p.condition).toEqual({
        Bool: { "lambda:InvokedViaFunctionUrl": "true" },
      });
    }
  }
  for (const s of sessionStatements()) {
    if (s.Action.some((a) => /^lambda:(InvokeFunction|\*)$/.test(a))) {
      expect(s.Condition).toEqual({
        Bool: { "lambda:InvokedViaFunctionUrl": "true" },
      });
    }
  }
};

describe("every vend carries the ledger broker statement", () => {
  test("a data-store agent gets its own statement and the broker statement in role and session policy", async () => {
    const result = await vend({ dataStores: ["ds-a"] });
    expect(result.error).toBeUndefined();
    expect(result.ledgerBroker).toBe(true);
    expect(rolePolicies().slice(-2)).toEqual(LEDGER_STATEMENTS);
    expect(sessionStatements().slice(-2)).toEqual(LEDGER_STATEMENTS.map(asSession));
    expectNoUnconditionalInvoke();
  });

  test("the broker ARN is built from the configured name, the account and the region", async () => {
    await vend({ dataStores: ["ds-a"] });
    expect(
      rolePolicies().filter((p) => p.actions[0].startsWith("lambda:")),
    ).toEqual(LEDGER_STATEMENTS);
  });

  test("without the configuration a vend is exactly what it was", async () => {
    delete process.env.LEDGER_BROKER_FUNCTION_NAME;
    const result = await vend({ dataStores: ["ds-a"] });
    expect(result.ledgerBroker).toBeUndefined();
    expect(rolePolicies().map((p) => p.actions[0])).toEqual(["sts:AssumeRole"]);
  });

  test("a request cannot choose the broker ARN", async () => {
    const result = await vend(
      {
        dataStores: ["ds-a"],
        ledgerBrokerArn: "arn:aws:lambda:*:*:function:*",
      } as never,
      { ledgerBrokerArn: "arn:aws:lambda:*:*:function:*" },
    );
    expect(result.ledgerBroker).toBe(true);
    expect(JSON.stringify(rolePolicies())).not.toContain("*:*");
    expect(rolePolicies().slice(-2)).toEqual(LEDGER_STATEMENTS);
  });

  test("the session never names the ledger or executions table, or a wildcard", async () => {
    await vend({ dataStores: ["ds-a"] });
    const text = JSON.stringify(sessionStatements().map((s) => s.Resource));
    expect(text).not.toMatch(URL_RE);
    for (const s of sessionStatements()) {
      expect(s.Action.join()).not.toMatch(/dynamodb/);
    }
  });
});

describe("an agent that declares nothing", () => {
  test("gets a session of the two broker statements when the worker asks for it", async () => {
    const result = await vend({}, { ledgerBroker: true });
    expect(result.credentials).not.toBeNull();
    expect(result.ledgerBroker).toBe(true);
    expect(rolePolicies()).toEqual(LEDGER_STATEMENTS);
    expect(sessionStatements()).toEqual(LEDGER_STATEMENTS.map(asSession));
    expectNoUnconditionalInvoke();
  });

  test("also when the request carries no requiredPermissions at all", async () => {
    const result = await vend(undefined, { ledgerBroker: true });
    expect(result.credentials).not.toBeNull();
    expect(rolePolicies()).toEqual(LEDGER_STATEMENTS);
  });

  test.each([undefined, false, "true", 1])(
    "gets no credentials without the flag exactly true (%p)",
    async (flag) => {
      const result = await vend({}, { ledgerBroker: flag });
      expect(result.credentials).toBeNull();
      expect(mockEnsureRole).not.toHaveBeenCalled();
      expect(mockAssumeScopedRole).not.toHaveBeenCalled();
    },
  );

  test("gets no credentials when the broker is not configured, flag or not", async () => {
    delete process.env.LEDGER_BROKER_FUNCTION_NAME;
    const result = await vend({}, { ledgerBroker: true });
    expect(result.credentials).toBeNull();
    expect(mockEnsureRole).not.toHaveBeenCalled();
  });

  test("a seeded system agent of the all-organisations scope is accepted", async () => {
    agentOrg = SEED_ORG;
    const result = await vend({}, { ledgerBroker: true });
    expect(result.credentials).not.toBeNull();
  });

  test("an agent of another tenant is refused before any role call", async () => {
    agentOrg = "org-b";
    const result = await vend({}, { ledgerBroker: true });
    expect(result.credentials).toBeNull();
    expect(result.error).toMatch(/org/i);
    expect(mockEnsureRole).not.toHaveBeenCalled();
    expect(mockAssumeScopedRole).not.toHaveBeenCalled();
  });

  test("an agent with no record is refused", async () => {
    mockDynamoSend.mockResolvedValue({});
    const result = await vend({}, { ledgerBroker: true });
    expect(result.credentials).toBeNull();
    expect(mockEnsureRole).not.toHaveBeenCalled();
  });

  test("a request with no organisation is refused before anything", async () => {
    const result = await handler({
      agentId: "agent-1",
      requiredPermissions: {},
      ledgerBroker: true,
    } as never);
    expect(result.credentials).toBeNull();
    expect(mockGetAccountContext).not.toHaveBeenCalled();
  });
});

describe("the seed scope is accepted only for the ledger-only session", () => {
  test("a seeded agent that declares a data store is still refused", async () => {
    agentOrg = SEED_ORG;
    const result = await vend({ dataStores: ["ds-a"] }, { ledgerBroker: true });
    expect(result.credentials).toBeNull();
    expect(mockEnsureRole).not.toHaveBeenCalled();
  });
});

describe("an integration-only request still grants nothing the integration did not", () => {
  test("a non-broker integration alone is refused although the broker is configured", async () => {
    mockDynamoSend.mockImplementation((command: unknown) => {
      const input =
        (command as { input?: Record<string, unknown> }).input || {};
      if (input.TableName === "agent-config-table") {
        return Promise.resolve({ Item: { agentId: "x", orgId: "org-a" } });
      }
      if (input.TableName === "integrations-table") {
        return Promise.resolve({
          Items: [
            {
              integrationId: "i1",
              orgId: "org-a",
              integrationType: "JIRA",
              status: "TESTED",
            },
          ],
        });
      }
      return Promise.resolve({});
    });
    const result = await vend({ integrations: ["i1"] });
    expect(result.credentials).toBeNull();
    expect(result.error).toMatch(/grant nothing/);
    expect(mockEnsureRole).not.toHaveBeenCalled();
  });
});

describe("the smoke fixture agent", () => {
  beforeEach(() => {
    process.env.SMOKE_MARKER_TABLE_NAME = SMOKE_TABLE;
    agentOrg = SEED_ORG;
  });

  test("gets PutItem on the smoke table, beside the broker statement", async () => {
    const result = await vend(
      {},
      { ledgerBroker: true },
      "smoke-idempotency-agent",
    );
    expect(result.credentials).not.toBeNull();
    expect(rolePolicies()).toEqual([
      ...LEDGER_STATEMENTS,
      { actions: ["dynamodb:PutItem"], resources: [SMOKE_ARN] },
    ]);
    expectNoUnconditionalInvoke();
  });

  test("no other agent gets it", async () => {
    await vend({}, { ledgerBroker: true }, "some-other-agent");
    expect(rolePolicies()).toEqual(LEDGER_STATEMENTS);
  });

  test("an agent whose id only contains the fixture id gets nothing of it", async () => {
    await vend({}, { ledgerBroker: true }, "smoke-idempotency-agent-2");
    expect(rolePolicies()).toEqual(LEDGER_STATEMENTS);
  });

  test("nothing without the table configured (production)", async () => {
    delete process.env.SMOKE_MARKER_TABLE_NAME;
    await vend({}, { ledgerBroker: true }, "smoke-idempotency-agent");
    expect(rolePolicies()).toEqual(LEDGER_STATEMENTS);
  });
});
