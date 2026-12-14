/**
 * CIT-813: cross-organisation guard on capability broker rows.
 *
 * integration-resolver-broker-kind.test.ts mocks `row-org-access`, so it cannot
 * show that the new broker branches of update, test and connect sit behind the
 * organisation check. These tests use the real assertRowOrg. A caller of another
 * organisation is refused for a broker row before the broker URL check, before
 * any write and before any event; a caller of the same organisation reaches the
 * broker branch.
 *
 * These are regression guards, not red-on-base tests. The three cross-organisation
 * refusal tests and the same-organisation update test also pass on origin/main
 * (the gate is older than CIT-813); the same-organisation test and connect
 * cases are red there, because the broker branches do not exist on origin/main.
 * They fail if a change moves a broker branch above assertRowOrg.
 */
const mockDynamoSend = jest.fn();
jest.mock("@aws-sdk/client-dynamodb", () => ({
  DynamoDBClient: jest.fn().mockImplementation(() => ({})),
}));
// assertRowOrg stages the platform-admin write confinement by the role-gate
// mode; the mode is stubbed so the tests name it.
jest.mock("../../utils/role-gate-mode", () => ({
  ...jest.requireActual("../../utils/role-gate-mode"),
  getRoleGateMode: jest.fn().mockResolvedValue("shadow"),
}));
jest.mock("@aws-sdk/lib-dynamodb", () => {
  const actual = jest.requireActual("@aws-sdk/lib-dynamodb");
  return {
    ...actual,
    DynamoDBDocumentClient: {
      from: jest.fn().mockReturnValue({ send: mockDynamoSend }),
    },
    PutCommand: jest
      .fn()
      .mockImplementation((input) => ({ _type: "Put", input })),
    UpdateCommand: jest
      .fn()
      .mockImplementation((input) => ({ _type: "Update", input })),
    QueryCommand: jest
      .fn()
      .mockImplementation((input) => ({ _type: "Query", input })),
  };
});

const mockSecretsSend = jest.fn();
jest.mock("@aws-sdk/client-secrets-manager", () => ({
  SecretsManagerClient: jest
    .fn()
    .mockImplementation(() => ({ send: mockSecretsSend })),
  CreateSecretCommand: jest.fn(),
  GetSecretValueCommand: jest.fn(),
  UpdateSecretCommand: jest.fn(),
  DeleteSecretCommand: jest.fn(),
}));

const mockSsmSend = jest.fn();
jest.mock("@aws-sdk/client-ssm", () => ({
  SSMClient: jest.fn().mockImplementation(() => ({ send: mockSsmSend })),
  PutParameterCommand: jest.fn(),
  GetParameterCommand: jest.fn(),
}));

const mockEventBridgeSend = jest.fn();
jest.mock("@aws-sdk/client-eventbridge", () => ({
  EventBridgeClient: jest
    .fn()
    .mockImplementation(() => ({ send: mockEventBridgeSend })),
  PutEventsCommand: jest
    .fn()
    .mockImplementation((input) => ({ _type: "PutEvents", input })),
}));

const mockBrokerTest = jest.fn();
jest.mock("../../utils/connection-tester", () => ({
  testConnection: jest.fn().mockResolvedValue({ success: true, message: "OK" }),
  testBrokerConnection: (...args: unknown[]) => mockBrokerTest(...args),
}));
jest.mock("../../utils/gateway-target-manager", () => ({
  provisionCredentialProvider: jest.fn(),
  deprovisionCredentialProvider: jest.fn(),
}));

process.env.INTEGRATIONS_TABLE = "TestIntegrationsTable";
process.env.ENVIRONMENT = "test";
process.env.AWS_REGION = "us-east-1";
process.env.ACCOUNT_ID = "123456789012";
process.env.EVENT_BUS_NAME = "test-event-bus";

import { handler } from "../integration-resolver";

type HandlerEvent = Parameters<typeof handler>[0];

/** The victim row: a broker integration of org-victim (AWS_LAMBDA, no secret,
 * lambdaArn naming a broker of this account, region and environment). */
const VICTIM_ROW = {
  PK: "ORG#org-victim",
  SK: "INTEGRATION#AWS_LAMBDA#int-victim",
  integrationId: "int-victim",
  integrationType: "AWS_LAMBDA",
  name: "Victim broker",
  status: "CONFIGURED",
  orgId: "org-victim",
  config: {
    lambdaArn:
      "arn:aws:lambda:us-east-1:123456789012:function:citadel-cap-mail-test",
    allowedRecipientDomains: ["victim.example"],
  },
  version: 1,
};

const ATTACKER_IDENTITY = {
  sub: "attacker-1",
  "custom:organization": "org-attacker",
  "cognito:groups": ["architect"],
};
const SAME_ORG_IDENTITY = {
  sub: "victim-user",
  "custom:organization": "org-victim",
  "cognito:groups": ["architect"],
};

function makeEvent(
  fieldName: string,
  args: Record<string, unknown>,
  identity: Record<string, unknown>,
): HandlerEvent {
  return {
    info: { fieldName },
    arguments: args,
    identity,
  } as unknown as HandlerEvent;
}

function dynamoCalls(type: string): unknown[] {
  return mockDynamoSend.mock.calls.filter(
    ([cmd]: [{ _type?: string }]) => cmd._type === type,
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  mockDynamoSend.mockImplementation((cmd: { _type?: string }) => {
    if (cmd._type === "Query")
      return Promise.resolve({ Items: [{ ...VICTIM_ROW }] });
    if (cmd._type === "Update")
      return Promise.resolve({ Attributes: { ...VICTIM_ROW } });
    return Promise.resolve({});
  });
  mockBrokerTest.mockResolvedValue({
    success: true,
    message: "broker ok",
    details: {},
  });
  mockEventBridgeSend.mockResolvedValue({ FailedEntryCount: 0, Entries: [] });
});

describe("broker row: a caller of another organisation is refused", () => {
  test("updateIntegration: refused; no broker check, no write, no secret or parameter call", async () => {
    await expect(
      handler(
        makeEvent(
          "updateIntegration",
          {
            input: {
              integrationId: "int-victim",
              config: { allowedRecipientDomains: ["evil.example"] },
            },
          },
          ATTACKER_IDENTITY,
        ),
      ),
    ).rejects.toThrow(/access denied/i);

    expect(mockBrokerTest).not.toHaveBeenCalled();
    expect(dynamoCalls("Put")).toHaveLength(0);
    expect(dynamoCalls("Update")).toHaveLength(0);
    expect(mockSecretsSend).not.toHaveBeenCalled();
    expect(mockSsmSend).not.toHaveBeenCalled();
  });

  test("testIntegration: refused; the broker URL check is never called and nothing is written", async () => {
    await expect(
      handler(
        makeEvent(
          "testIntegration",
          { integrationId: "int-victim" },
          ATTACKER_IDENTITY,
        ),
      ),
    ).rejects.toThrow(/access denied/i);

    expect(mockBrokerTest).not.toHaveBeenCalled();
    expect(dynamoCalls("Put")).toHaveLength(0);
    expect(mockSecretsSend).not.toHaveBeenCalled();
    expect(mockSsmSend).not.toHaveBeenCalled();
  });

  test("connectIntegration: refused as access denied (not as a broker row); no event, no write", async () => {
    await expect(
      handler(
        makeEvent(
          "connectIntegration",
          { integrationId: "int-victim" },
          ATTACKER_IDENTITY,
        ),
      ),
    ).rejects.toThrow(/access denied/i);

    expect(mockBrokerTest).not.toHaveBeenCalled();
    expect(mockEventBridgeSend).not.toHaveBeenCalled();
    expect(dynamoCalls("Put")).toHaveLength(0);
  });
});

describe("broker row: a caller of the same organisation reaches the broker branch", () => {
  test("testIntegration: the broker URL check runs once", async () => {
    await handler(
      makeEvent(
        "testIntegration",
        { integrationId: "int-victim" },
        SAME_ORG_IDENTITY,
      ),
    );

    expect(mockBrokerTest).toHaveBeenCalledTimes(1);
  });

  test("updateIntegration: the row is written", async () => {
    await handler(
      makeEvent(
        "updateIntegration",
        {
          input: {
            integrationId: "int-victim",
            config: { allowedRecipientDomains: ["victim.example"] },
          },
        },
        SAME_ORG_IDENTITY,
      ),
    );

    expect(dynamoCalls("Put").length).toBeGreaterThan(0);
  });

  test("connectIntegration: refused because a broker row has nothing to connect, not as access denied", async () => {
    await expect(
      handler(
        makeEvent(
          "connectIntegration",
          { integrationId: "int-victim" },
          SAME_ORG_IDENTITY,
        ),
      ),
    ).rejects.toThrow(/broker/i);

    expect(mockEventBridgeSend).not.toHaveBeenCalled();
  });
});
