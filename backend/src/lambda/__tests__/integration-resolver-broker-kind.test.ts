/**
 * CIT-813: a broker integration is an AWS_LAMBDA integration whose lambdaArn
 * names a platform capability broker. It skips the gateway path: no secret, no
 * parameters, no connect event, no targetStatus. It is tested with a read-only
 * check of the broker's function URL. Every other AWS_LAMBDA integration is
 * unchanged.
 */
process.env.INTEGRATIONS_TABLE = "int-table-broker-kind";
process.env.ENVIRONMENT = "test";
process.env.AWS_REGION = "us-east-1";
process.env.ACCOUNT_ID = "123456789012";
process.env.EVENT_BUS_NAME = "citadel-agents-test";

jest.mock("../../utils/auth-event", () => ({
  extractOrgFromEvent: jest.fn().mockResolvedValue("org-a"),
  isAdminFromEvent: jest.fn().mockReturnValue(false),
  deriveRoles: jest.fn().mockReturnValue(["architect"]),
}));
jest.mock("../../utils/row-org-access", () => ({
  assertRowOrg: jest.fn(),
}));
jest.mock("../../utils/connection-tester", () => ({
  testConnection: jest.fn().mockResolvedValue({ success: true, message: "OK" }),
  testBrokerConnection: jest
    .fn()
    .mockResolvedValue({ success: true, message: "broker ok", details: {} }),
}));
jest.mock("../../utils/gateway-target-manager", () => ({
  provisionCredentialProvider: jest.fn().mockResolvedValue({
    credentialProviderArn: "arn:aws:test:provider",
  }),
  deprovisionCredentialProvider: jest.fn(),
}));

import {
  DynamoDBDocumentClient,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  SecretsManagerClient,
  CreateSecretCommand,
  GetSecretValueCommand,
  UpdateSecretCommand,
} from "@aws-sdk/client-secrets-manager";
import {
  SSMClient,
  GetParameterCommand,
  PutParameterCommand,
} from "@aws-sdk/client-ssm";
import {
  EventBridgeClient,
  PutEventsCommand,
} from "@aws-sdk/client-eventbridge";
import {
  CreateRoleCommand,
  DeleteRoleCommand,
  DeleteRolePolicyCommand,
  IAMClient,
  PutRolePolicyCommand,
} from "@aws-sdk/client-iam";
import { GetCallerIdentityCommand, STSClient } from "@aws-sdk/client-sts";
import { mockClient } from "aws-sdk-client-mock";

import { handler } from "../integration-resolver";
import { extractOrgFromEvent, isAdminFromEvent } from "../../utils/auth-event";
import {
  testBrokerConnection,
  testConnection,
} from "../../utils/connection-tester";

const ddbMock = mockClient(DynamoDBDocumentClient);
const secretsMock = mockClient(SecretsManagerClient);
const ssmMock = mockClient(SSMClient);
const ebMock = mockClient(EventBridgeClient);
const iamMock = mockClient(IAMClient);
const stsMock = mockClient(STSClient);

const ACCOUNT = "123456789012";
const REGION = "us-east-1";
const broker = (name: string) =>
  `arn:aws:lambda:${REGION}:${ACCOUNT}:function:citadel-cap-${name}-test`;
const BROKER_MAIL = broker("mail");
const BROKER_HTTP = broker("http");
const CUSTOMER_FN = `arn:aws:lambda:${REGION}:${ACCOUNT}:function:orders`;
const IDENTITY = {
  sub: "user-1",
  username: "user-1",
  "cognito:groups": ["architect"],
};

function createEvent(
  config: Record<string, unknown>,
  credentials: Record<string, unknown> = {},
) {
  return {
    identity: IDENTITY,
    info: { fieldName: "createIntegration" },
    arguments: {
      input: {
        integrationType: "AWS_LAMBDA",
        name: "Broker",
        orgId: "org-a",
        credentials,
        config,
      },
    },
  } as never;
}

const callEvent = (fieldName: string, args: Record<string, unknown>) =>
  ({
    identity: IDENTITY,
    info: { fieldName },
    arguments: args,
  }) as never;

/** A row the way a broker create stores it: no secret, no parameters. */
function brokerRow(lambdaArn = BROKER_MAIL, status = "CONFIGURED") {
  return {
    PK: "ORG#org-a",
    SK: "INTEGRATION#AWS_LAMBDA#int-1",
    integrationId: "int-1",
    integrationType: "AWS_LAMBDA",
    name: "Broker",
    status,
    orgId: "org-a",
    config: { lambdaArn, allowedRecipientDomains: ["example.org"] },
    version: 1,
  };
}

/** A row that took the gateway path: a secret and parameters. */
function gatewayRow(lambdaArn: string) {
  return {
    ...brokerRow(lambdaArn),
    config: { lambdaArn, toolSchema: "{}", region: REGION },
    secretArn: `arn:aws:secretsmanager:${REGION}:${ACCOUNT}:secret:lambda-int-1`,
    ssmParameterPrefix: "/citadel/integrations/org-a/aws_lambda-int-1",
  };
}

const seed = (row: Record<string, unknown>) =>
  ddbMock.on(QueryCommand).resolves({ Items: [row] });

const savedRow = () =>
  ddbMock.commandCalls(PutCommand)[0].args[0].input.Item as Record<
    string,
    unknown
  >;

beforeEach(() => {
  for (const m of [ddbMock, secretsMock, ssmMock, ebMock, iamMock, stsMock]) {
    m.reset();
  }
  (testBrokerConnection as jest.Mock).mockClear();
  (testConnection as jest.Mock).mockClear();
  (testBrokerConnection as jest.Mock).mockResolvedValue({
    success: true,
    message: "broker ok",
    details: {},
  });
  (extractOrgFromEvent as jest.Mock).mockResolvedValue("org-a");
  (isAdminFromEvent as jest.Mock).mockReturnValue(false);
  jest.spyOn(console, "log").mockImplementation(() => undefined);
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
  jest.spyOn(console, "error").mockImplementation(() => undefined);
  jest.spyOn(console, "debug").mockImplementation(() => undefined);
  ddbMock.on(PutCommand).resolves({});
  ddbMock.on(UpdateCommand).resolves({});
  ddbMock.on(QueryCommand).resolves({ Items: [] });
  secretsMock.on(CreateSecretCommand).resolves({
    ARN: `arn:aws:secretsmanager:${REGION}:${ACCOUNT}:secret:lambda-1`,
  });
  secretsMock.on(GetSecretValueCommand).resolves({
    SecretString: JSON.stringify({ executionRoleArn: "x" }),
    VersionId: "v1",
  });
  secretsMock.on(UpdateSecretCommand).resolves({ VersionId: "v2" });
  ssmMock.on(PutParameterCommand).resolves({});
  ssmMock.on(GetParameterCommand).resolves({ Parameter: { Value: "x" } });
  ebMock.on(PutEventsCommand).resolves({});
  iamMock.on(CreateRoleCommand).resolves({});
  iamMock.on(PutRolePolicyCommand).resolves({});
  iamMock.on(DeleteRolePolicyCommand).resolves({});
  iamMock.on(DeleteRoleCommand).resolves({});
  stsMock.on(GetCallerIdentityCommand).resolves({
    Account: ACCOUNT,
    Arn: `arn:aws:sts::${ACCOUNT}:assumed-role/IntegrationResolverRole/fn`,
  });
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("createIntegration for a broker (CIT-813)", () => {
  test("lambdaArn alone is enough: no executionRoleArn, toolSchema or region", async () => {
    await handler(createEvent({ lambdaArn: BROKER_MAIL }));
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(1);
  });

  test("the row holds no secret, parameter prefix or targetStatus, and starts CONFIGURED", async () => {
    await handler(createEvent({ lambdaArn: BROKER_MAIL }));
    const row = savedRow();
    expect(row).not.toHaveProperty("secretArn");
    expect(row).not.toHaveProperty("ssmParameterPrefix");
    expect(row).not.toHaveProperty("targetStatus");
    expect(row.status).toBe("CONFIGURED");
  });

  test("no secret, parameter or connect event is written", async () => {
    await handler(createEvent({ lambdaArn: BROKER_MAIL }));
    expect(secretsMock.commandCalls(CreateSecretCommand)).toHaveLength(0);
    expect(ssmMock.commandCalls(PutParameterCommand)).toHaveLength(0);
    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(0);
  });

  test("the citadel-int role is still minted for the row's id", async () => {
    await handler(createEvent({ lambdaArn: BROKER_MAIL }));
    const created = iamMock.commandCalls(CreateRoleCommand);
    expect(created).toHaveLength(1);
    expect(created[0].args[0].input.RoleName).toBe(
      `citadel-int-${savedRow().integrationId}`,
    );
  });

  test("the broker's own keys are kept in the row config", async () => {
    await handler(
      createEvent({
        lambdaArn: BROKER_MAIL,
        allowedRecipientDomains: ["example.org"],
      }),
    );
    expect(savedRow().config).toEqual({
      lambdaArn: BROKER_MAIL,
      allowedRecipientDomains: ["example.org"],
    });
  });

  test("credentials supplied the old way are not stored", async () => {
    await handler(
      createEvent(
        { lambdaArn: BROKER_HTTP, toolSchema: "{}", region: REGION },
        {
          executionRoleArn: `arn:aws:iam::${ACCOUNT}:role/LambdaExecutionRole`,
        },
      ),
    );
    expect(secretsMock.commandCalls(CreateSecretCommand)).toHaveLength(0);
    expect(JSON.stringify(savedRow())).not.toContain("LambdaExecutionRole");
  });

  test("a config with no lambdaArn is not a broker and is refused before any write", async () => {
    await expect(handler(createEvent({}))).rejects.toThrow(/Invalid/);
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
    expect(iamMock.calls()).toHaveLength(0);
  });

  test("when IAM refuses the role nothing is written", async () => {
    iamMock.on(CreateRoleCommand).rejects(new Error("AccessDenied"));
    await expect(
      handler(createEvent({ lambdaArn: BROKER_MAIL })),
    ).rejects.toThrow(/AccessDenied/);
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
  });

  test("a row write that fails removes the role again", async () => {
    ddbMock.on(PutCommand).rejects(new Error("ddb down"));
    await expect(
      handler(createEvent({ lambdaArn: BROKER_MAIL })),
    ).rejects.toThrow(/ddb down/);
    expect(iamMock.commandCalls(DeleteRoleCommand)).toHaveLength(1);
  });
});

describe("every other AWS_LAMBDA create is unchanged (CIT-813)", () => {
  test("a customer function with only lambdaArn is still refused", async () => {
    await expect(
      handler(createEvent({ lambdaArn: CUSTOMER_FN })),
    ).rejects.toThrow(/Invalid credentials|Invalid configuration/);
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
  });

  test("a broker of another environment with only lambdaArn is still refused", async () => {
    await expect(
      handler(
        createEvent({
          lambdaArn: `arn:aws:lambda:${REGION}:${ACCOUNT}:function:citadel-cap-http-prod`,
        }),
      ),
    ).rejects.toThrow(/Invalid credentials|Invalid configuration/);
  });

  test("a customer function with the full fields still takes the gateway path", async () => {
    await handler(
      createEvent(
        { lambdaArn: CUSTOMER_FN, toolSchema: "{}", region: REGION },
        {
          executionRoleArn: `arn:aws:iam::${ACCOUNT}:role/LambdaExecutionRole`,
        },
      ),
    );
    const row = savedRow();
    expect(secretsMock.commandCalls(CreateSecretCommand)).toHaveLength(1);
    expect(row.targetStatus).toBe("PENDING");
    expect(typeof row.secretArn).toBe("string");
    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(1);
    expect(iamMock.calls()).toHaveLength(0);
  });
});

describe("testIntegration for a broker (CIT-813)", () => {
  const testEvent = callEvent("testIntegration", { integrationId: "int-1" });

  test("reaches TESTED through the read-only broker check, with no secret read and no gateway", async () => {
    seed(brokerRow());
    await handler(testEvent);
    expect(testBrokerConnection).toHaveBeenCalledTimes(1);
    expect((testBrokerConnection as jest.Mock).mock.calls[0][0]).toBe(
      BROKER_MAIL,
    );
    expect(testConnection).not.toHaveBeenCalled();
    expect(secretsMock.commandCalls(GetSecretValueCommand)).toHaveLength(0);
    expect(ssmMock.commandCalls(GetParameterCommand)).toHaveLength(0);
    expect(savedRow().status).toBe("TESTED");
  });

  test("a failed check leaves the status as it was and stores the message", async () => {
    seed(brokerRow());
    (testBrokerConnection as jest.Mock).mockResolvedValue({
      success: false,
      message: "not found",
      details: {},
    });
    const result = await handler(testEvent);
    expect((result as { success: boolean }).success).toBe(false);
    expect(savedRow().status).toBe("CONFIGURED");
    expect(savedRow().errorMessage).toBe("not found");
  });

  test("a row that took the gateway path is still tested the old way", async () => {
    seed(gatewayRow(BROKER_MAIL));
    await handler(testEvent);
    expect(testBrokerConnection).not.toHaveBeenCalled();
    expect(testConnection).toHaveBeenCalledTimes(1);
    expect(secretsMock.commandCalls(GetSecretValueCommand)).toHaveLength(1);
  });

  test("a customer function row is still tested the old way", async () => {
    seed(gatewayRow(CUSTOMER_FN));
    await handler(testEvent);
    expect(testBrokerConnection).not.toHaveBeenCalled();
    expect(testConnection).toHaveBeenCalledTimes(1);
  });
});

describe("the other operations on a broker row (CIT-813)", () => {
  test("connectIntegration is refused and emits no event", async () => {
    seed(brokerRow());
    await expect(
      handler(callEvent("connectIntegration", { integrationId: "int-1" })),
    ).rejects.toThrow(/capability broker/i);
    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
  });

  test("a gateway-path row still connects", async () => {
    seed(gatewayRow(CUSTOMER_FN));
    await handler(callEvent("connectIntegration", { integrationId: "int-1" }));
    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(1);
  });

  test("reconcileIntegration repairs the role and reads no secret", async () => {
    seed(brokerRow(BROKER_MAIL));
    await handler(
      callEvent("reconcileIntegration", { integrationId: "int-1" }),
    );
    expect(iamMock.commandCalls(PutRolePolicyCommand)).toHaveLength(1);
    expect(secretsMock.commandCalls(GetSecretValueCommand)).toHaveLength(0);
  });

  test("deleteIntegration emits the teardown event with no secret or parameter prefix", async () => {
    seed(brokerRow());
    await handler(callEvent("deleteIntegration", { integrationId: "int-1" }));
    const events = ebMock.commandCalls(PutEventsCommand);
    expect(events).toHaveLength(1);
    const detail = JSON.parse(
      events[0].args[0].input.Entries![0].Detail as string,
    );
    expect(detail).not.toHaveProperty("secretArn");
    expect(detail).not.toHaveProperty("ssmParameterPrefix");
    expect(detail.integrationId).toBe("int-1");
  });
});

describe("updateIntegration on a broker row (CIT-813)", () => {
  const update = (input: Record<string, unknown>) =>
    callEvent("updateIntegration", {
      input: { integrationId: "int-1", ...input },
    });

  test("a config change writes the row and touches no secret, parameter or role", async () => {
    seed(brokerRow(BROKER_MAIL));
    await handler(
      update({
        config: { lambdaArn: BROKER_MAIL, allowedRecipientDomains: ["a.org"] },
      }),
    );
    expect(savedRow().config).toEqual({
      lambdaArn: BROKER_MAIL,
      allowedRecipientDomains: ["a.org"],
    });
    expect(secretsMock.calls()).toHaveLength(0);
    expect(ssmMock.calls()).toHaveLength(0);
    expect(iamMock.calls()).toHaveLength(0);
  });

  test("credentials in the request are ignored: no secret is read or written", async () => {
    seed(brokerRow(BROKER_MAIL));
    await handler(
      update({
        name: "Renamed",
        credentials: { executionRoleArn: "arn:aws:iam::123456789012:role/x" },
      }),
    );
    expect(secretsMock.calls()).toHaveLength(0);
    expect(savedRow().name).toBe("Renamed");
  });

  test("pointing at another broker moves the role and still writes no parameter", async () => {
    seed(brokerRow(BROKER_MAIL));
    await handler(update({ config: { lambdaArn: BROKER_HTTP } }));
    expect(iamMock.commandCalls(PutRolePolicyCommand)).toHaveLength(1);
    expect(ssmMock.calls()).toHaveLength(0);
    expect(savedRow().config).toMatchObject({ lambdaArn: BROKER_HTTP });
  });

  test("pointing at a function that is not a broker is refused before any write", async () => {
    seed(brokerRow(BROKER_MAIL));
    await expect(
      handler(update({ config: { lambdaArn: CUSTOMER_FN } })),
    ).rejects.toThrow(/capability broker/i);
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
    expect(iamMock.calls()).toHaveLength(0);
  });

  test("a gateway-path row can still be updated with parameters", async () => {
    seed(gatewayRow(CUSTOMER_FN));
    await handler(
      update({ config: { lambdaArn: CUSTOMER_FN, region: REGION } }),
    );
    expect(ssmMock.commandCalls(PutParameterCommand).length).toBeGreaterThan(0);
  });
});
