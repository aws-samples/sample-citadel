/**
 * CIT-826 (D20 option C): the credential vender adds the function URLs of the
 * capability brokers that the agent declares to the agent's scoped session.
 *
 * Covers:
 * - a declared broker integration of the request's organisation gets one
 *   lambda:InvokeFunctionUrl statement (role policy and session policy) and
 *   its URL comes back with the vend
 * - the organisation checks run before any Lambda call
 * - an unusable broker integration, a broker without an IAM-authenticated URL
 *   and a failed URL read refuse the whole vend
 * - an integration that is not a broker adds nothing
 * - nothing the request carries names a broker ARN
 */

const mockGetAccountContext = jest.fn();
const mockEnsureRole = jest.fn();
const mockAssumeScopedRole = jest.fn();
const mockDynamoSend = jest.fn();
const mockLambdaSend = jest.fn();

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
  ).getRoleName = (id, scope) => `citadel-${scope === "datastore" ? "ds" : scope}-${id}`;
  (
    MockPolicyManager as unknown as {
      buildPolicyDocument: (
        policies: Array<{ actions: string[]; resources: string[] }>,
      ) => unknown;
    }
  ).buildPolicyDocument = (policies) => ({
    Version: "2012-10-17",
    Statement: policies.map((p) => ({
      Effect: "Allow",
      Action: p.actions,
      Resource: p.resources,
    })),
  });
  return { PolicyManager: MockPolicyManager };
});

jest.mock("@aws-sdk/lib-dynamodb", () => {
  const actual = jest.requireActual("@aws-sdk/lib-dynamodb");
  return {
    ...actual,
    DynamoDBDocumentClient: {
      from: jest.fn(() => ({ send: mockDynamoSend })),
    },
  };
});

jest.mock("@aws-sdk/client-lambda", () => ({
  LambdaClient: jest.fn(() => ({ send: mockLambdaSend })),
  GetFunctionUrlConfigCommand: jest.fn((input: unknown) => ({
    __cmd: "GetFunctionUrlConfig",
    input,
  })),
}));

process.env.AGENT_CONFIG_TABLE = "agent-config-table";
process.env.DATASTORES_TABLE = "datastores-table";
process.env.INTEGRATIONS_TABLE = "integrations-table";
process.env.MODEL_CATALOG_TABLE = "model-catalog-table";
process.env.ENVIRONMENT = "dev";

import { handler } from "../agent-credential-vender";

const ACCOUNT = "123456789012";
const REGION = "us-west-2";
const DOCPARSE_FN = "citadel-cap-docparse-dev";
const DOCPARSE_ARN = `arn:aws:lambda:${REGION}:${ACCOUNT}:function:${DOCPARSE_FN}`;
const MAIL_ARN = `arn:aws:lambda:${REGION}:${ACCOUNT}:function:citadel-cap-mail-dev`;
const URL_DOCPARSE = "https://abcdefghijklmnopqrstuvwxyz012345.lambda-url.us-west-2.on.aws/";
const URL_MAIL = "https://zyxwvutsrqponmlkjihgfedcba543210.lambda-url.us-west-2.on.aws/";
const INT_DOC = "0b6f3c1e-8f0e-4a39-9d52-3c1f6a7b9d10";
const INT_MAIL = "7c2d9a44-1e5b-4f08-b6a3-52d8e0c4f711";
const INT_OTHER_ORG = "5a1f0c22-77d3-4c5e-8a0b-91d2c3e4f5a6";

function row(
  integrationId: string,
  orgId: string,
  lambdaArn: string,
  overrides: Record<string, unknown> = {},
) {
  return {
    integrationId,
    orgId,
    integrationType: "AWS_LAMBDA",
    status: "TESTED",
    config: { lambdaArn },
    ...overrides,
  };
}

let integrations: Record<string, Record<string, unknown>> = {};

beforeEach(() => {
  jest.clearAllMocks();
  mockGetAccountContext.mockResolvedValue({ accountId: ACCOUNT, region: REGION });
  mockEnsureRole.mockResolvedValue(undefined);
  mockAssumeScopedRole.mockResolvedValue({
    accessKeyId: "AKIA_SCOPED",
    secretAccessKey: "SECRET_SCOPED",
    sessionToken: "TOKEN_SCOPED",
  });
  integrations = {
    [INT_DOC]: row(INT_DOC, "org-a", DOCPARSE_ARN),
    [INT_MAIL]: row(INT_MAIL, "org-a", MAIL_ARN),
    [INT_OTHER_ORG]: row(INT_OTHER_ORG, "org-b", DOCPARSE_ARN),
  };
  mockDynamoSend.mockImplementation((command: unknown) => {
    const input = (command as { input?: Record<string, unknown> }).input || {};
    if (input.TableName === "agent-config-table") {
      return Promise.resolve({ Item: { agentId: "agent-1", orgId: "org-a" } });
    }
    if (input.TableName === "integrations-table") {
      const values = input.ExpressionAttributeValues as Record<string, string>;
      const r = integrations[values[":id"]];
      return Promise.resolve({ Items: r ? [r] : [] });
    }
    return Promise.resolve({});
  });
  mockLambdaSend.mockImplementation((cmd: { input: { FunctionName: string } }) => {
    const urls: Record<string, string> = {
      [DOCPARSE_FN]: URL_DOCPARSE,
      "citadel-cap-mail-dev": URL_MAIL,
    };
    const url = urls[cmd.input.FunctionName];
    if (!url) {
      return Promise.reject(
        Object.assign(new Error("not found"), { name: "ResourceNotFoundException" }),
      );
    }
    return Promise.resolve({ FunctionUrl: url, AuthType: "AWS_IAM" });
  });
});

const vend = (requiredPermissions: Record<string, unknown>) =>
  handler({ agentId: "agent-1", org: "org-a", requiredPermissions } as never);

const policiesOf = () =>
  mockEnsureRole.mock.calls[0][1] as Array<{ actions: string[]; resources: string[] }>;

describe("a declared capability broker is added to the agent's session", () => {
  test("an integration-only request for a broker vends credentials and the URL", async () => {
    const result = await vend({ integrations: [INT_DOC] });
    expect(result.error).toBeUndefined();
    expect(result.credentials).toEqual({
      accessKeyId: "AKIA_SCOPED",
      secretAccessKey: "SECRET_SCOPED",
      sessionToken: "TOKEN_SCOPED",
    });
    expect(result.capabilityBrokers).toEqual([
      { integrationId: INT_DOC, capability: "docparse", url: URL_DOCPARSE },
    ]);
  });

  test("the role policy and the session policy hold exactly one InvokeFunctionUrl statement on the broker", async () => {
    await vend({ integrations: [INT_DOC] });
    expect(policiesOf()).toEqual([
      { actions: ["lambda:InvokeFunctionUrl"], resources: [DOCPARSE_ARN] },
    ]);
    const sessionPolicy = JSON.parse(mockAssumeScopedRole.mock.calls[0][6]);
    expect(sessionPolicy.Statement).toEqual([
      {
        Effect: "Allow",
        Action: ["lambda:InvokeFunctionUrl"],
        Resource: [DOCPARSE_ARN],
      },
    ]);
  });

  test("the URL is read for the function the row names, nothing the request says", async () => {
    await vend({ integrations: [INT_DOC] });
    expect(mockLambdaSend).toHaveBeenCalledTimes(1);
    expect(mockLambdaSend.mock.calls[0][0].input).toEqual({
      FunctionName: DOCPARSE_FN,
    });
  });

  test("two broker integrations give two statement resources and two URLs", async () => {
    const result = await vend({ integrations: [INT_DOC, INT_MAIL] });
    expect(policiesOf()[0].resources).toEqual([DOCPARSE_ARN, MAIL_ARN]);
    expect(result.capabilityBrokers?.map((b) => b.capability)).toEqual([
      "docparse",
      "mail",
    ]);
  });

  test("broker statements sit beside the model and datastore statements", async () => {
    mockDynamoSend.mockImplementation((command: unknown) => {
      const input = (command as { input?: Record<string, unknown> }).input || {};
      if (input.TableName === "agent-config-table") {
        return Promise.resolve({ Item: { agentId: "agent-1", orgId: "org-a" } });
      }
      if (input.TableName === "datastores-table") {
        return Promise.resolve({ Item: { dataStoreId: "ds-a", orgId: "org-a" } });
      }
      if (input.TableName === "integrations-table") {
        const values = input.ExpressionAttributeValues as Record<string, string>;
        return Promise.resolve({ Items: [integrations[values[":id"]]] });
      }
      return Promise.resolve({});
    });
    await vend({ dataStores: ["ds-a"], integrations: [INT_DOC] });
    expect(policiesOf().map((p) => p.actions[0])).toEqual([
      "sts:AssumeRole",
      "lambda:InvokeFunctionUrl",
    ]);
  });

  test("a request that carries its own capabilityBrokerArns gets no grant from it", async () => {
    const result = await vend({
      integrations: [INT_DOC],
      capabilityBrokerArns: [MAIL_ARN, "*"],
    });
    expect(policiesOf()[0].resources).toEqual([DOCPARSE_ARN]);
    expect(result.capabilityBrokers).toHaveLength(1);
  });

  test("a request with only its own capabilityBrokerArns still grants nothing", async () => {
    const result = await vend({
      integrations: ["ghost"],
      capabilityBrokerArns: [MAIL_ARN],
    });
    expect(result.credentials).toBeNull();
    expect(mockEnsureRole).not.toHaveBeenCalled();
  });
});

describe("the vend is refused before any grant", () => {
  test("a broker integration of another organisation refuses the whole vend with no Lambda call", async () => {
    const result = await vend({ integrations: [INT_DOC, INT_OTHER_ORG] });
    expect(result.credentials).toBeNull();
    expect(result.error).toBeDefined();
    expect(mockLambdaSend).not.toHaveBeenCalled();
    expect(mockEnsureRole).not.toHaveBeenCalled();
    expect(mockAssumeScopedRole).not.toHaveBeenCalled();
  });

  test.each(["CREATED", "DISCONNECTED", "FAILED", "", undefined])(
    "a broker integration in status %p refuses the whole vend",
    async (status) => {
      integrations[INT_DOC] = row(INT_DOC, "org-a", DOCPARSE_ARN, { status });
      const result = await vend({ integrations: [INT_DOC] });
      expect(result.credentials).toBeNull();
      expect(result.error).toMatch(/not usable|status/i);
      expect(mockEnsureRole).not.toHaveBeenCalled();
      expect(mockAssumeScopedRole).not.toHaveBeenCalled();
    },
  );

  test.each(["CONFIGURED", "TESTED", "CONNECTED"])(
    "a broker integration in status %s is usable",
    async (status) => {
      integrations[INT_DOC] = row(INT_DOC, "org-a", DOCPARSE_ARN, { status });
      const result = await vend({ integrations: [INT_DOC] });
      expect(result.credentials).not.toBeNull();
    },
  );

  test("one unusable broker among several refuses all of them", async () => {
    integrations[INT_MAIL] = row(INT_MAIL, "org-a", MAIL_ARN, {
      status: "DISCONNECTED",
    });
    const result = await vend({ integrations: [INT_DOC, INT_MAIL] });
    expect(result.credentials).toBeNull();
    expect(mockEnsureRole).not.toHaveBeenCalled();
  });

  test("a broker with no function URL refuses the vend", async () => {
    mockLambdaSend.mockRejectedValue(
      Object.assign(new Error("no url"), { name: "ResourceNotFoundException" }),
    );
    const result = await vend({ integrations: [INT_DOC] });
    expect(result.credentials).toBeNull();
    expect(result.error).toBeDefined();
    expect(mockEnsureRole).not.toHaveBeenCalled();
  });

  test.each([
    ["an unauthenticated URL", { FunctionUrl: URL_DOCPARSE, AuthType: "NONE" }],
    ["no URL in the answer", { AuthType: "AWS_IAM" }],
    ["a URL that is not a Lambda function URL", { FunctionUrl: "https://example.com/", AuthType: "AWS_IAM" }],
    ["a URL with a path", { FunctionUrl: `${URL_DOCPARSE}x`, AuthType: "AWS_IAM" }],
  ])("%s refuses the vend", async (_name, answer) => {
    mockLambdaSend.mockResolvedValue(answer);
    const result = await vend({ integrations: [INT_DOC] });
    expect(result.credentials).toBeNull();
    expect(mockEnsureRole).not.toHaveBeenCalled();
  });

  test("the answer never carries a URL when the vend is refused", async () => {
    integrations[INT_DOC] = row(INT_DOC, "org-a", DOCPARSE_ARN, { status: "FAILED" });
    const result = await vend({ integrations: [INT_DOC] });
    expect(result.capabilityBrokers).toBeUndefined();
  });
});

describe("an integration that is not a broker adds nothing", () => {
  test.each([
    ["another type", { integrationType: "SLACK" }],
    ["a customer function", { config: { lambdaArn: `arn:aws:lambda:${REGION}:${ACCOUNT}:function:my-function` } }],
    ["a broker of another environment", { config: { lambdaArn: `arn:aws:lambda:${REGION}:${ACCOUNT}:function:citadel-cap-docparse-prod` } }],
    ["a broker of another account", { config: { lambdaArn: `arn:aws:lambda:${REGION}:999999999999:function:${DOCPARSE_FN}` } }],
    ["a broker row that holds a secret", { secretArn: "arn:aws:secretsmanager:x" }],
    ["a row with no config", { config: undefined }],
  ])("%s: no statement, no Lambda call", async (_name, overrides) => {
    integrations[INT_DOC] = row(INT_DOC, "org-a", DOCPARSE_ARN, overrides);
    const result = await vend({ integrations: [INT_DOC] });
    expect(mockLambdaSend).not.toHaveBeenCalled();
    // As before CIT-826: an integration-only request grants nothing.
    expect(result.credentials).toBeNull();
    expect(result.error).toMatch(/grant nothing/i);
    expect(result.capabilityBrokers).toBeUndefined();
  });

  test("without an ENVIRONMENT no function is a broker", async () => {
    const saved = process.env.ENVIRONMENT;
    delete process.env.ENVIRONMENT;
    try {
      const result = await vend({ integrations: [INT_DOC] });
      expect(result.credentials).toBeNull();
      expect(mockLambdaSend).not.toHaveBeenCalled();
    } finally {
      process.env.ENVIRONMENT = saved;
    }
  });
});
