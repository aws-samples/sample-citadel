/**
 * CIT-782: createIntegration and updateIntegration mint, move and remove the
 * citadel-int-<integrationId> role of an AWS_LAMBDA integration.
 *
 * Only an integration that names a capability broker of this account, region
 * and environment gets a role. A create that cannot get its role is refused
 * before any secret, parameter or row is written, and a create that fails
 * after the role was minted removes it again.
 */
process.env.INTEGRATIONS_TABLE = "int-table-lambda-role";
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
import { SSMClient, PutParameterCommand } from "@aws-sdk/client-ssm";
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
const BROKER_HTTP = broker("http");
const BROKER_MAIL = broker("mail");
const CUSTOMER_FN = `arn:aws:lambda:${REGION}:${ACCOUNT}:function:orders`;
const IDENTITY = {
  sub: "user-1",
  username: "user-1",
  "cognito:groups": ["architect"],
};

function createEvent(
  lambdaArn: string,
  extra: Record<string, unknown> = {},
  orgId = "org-a",
) {
  return {
    identity: IDENTITY,
    info: { fieldName: "createIntegration" },
    arguments: {
      input: {
        integrationType: "AWS_LAMBDA",
        name: "Broker",
        orgId,
        credentials: {
          executionRoleArn: `arn:aws:iam::${ACCOUNT}:role/LambdaExecutionRole`,
        },
        config: {
          lambdaArn,
          toolSchema: JSON.stringify({
            name: "t",
            description: "d",
            inputSchema: { type: "object", properties: {} },
          }),
          region: REGION,
        },
        ...extra,
      },
    },
  } as never;
}

function updateEvent(lambdaArn: string) {
  return {
    identity: IDENTITY,
    info: { fieldName: "updateIntegration" },
    arguments: { input: { integrationId: "int-1", config: { lambdaArn } } },
  } as never;
}

function lambdaRow(lambdaArn: string) {
  return {
    PK: "ORG#org-a",
    SK: "INTEGRATION#AWS_LAMBDA#int-1",
    integrationId: "int-1",
    integrationType: "AWS_LAMBDA",
    name: "Broker",
    status: "CONFIGURED",
    orgId: "org-a",
    config: { lambdaArn, toolSchema: "{}", region: REGION },
    secretArn: `arn:aws:secretsmanager:${REGION}:${ACCOUNT}:secret:lambda-int-1`,
    ssmParameterPrefix: "/citadel/integrations/org-a/aws_lambda-int-1",
    version: 1,
  };
}

const iamWrites = () =>
  iamMock.calls().filter((c) => {
    const n = c.args[0].constructor.name;
    return (
      n === "CreateRoleCommand" ||
      n === "PutRolePolicyCommand" ||
      n === "DeleteRoleCommand" ||
      n === "DeleteRolePolicyCommand"
    );
  });

beforeEach(() => {
  for (const m of [ddbMock, secretsMock, ssmMock, ebMock, iamMock, stsMock]) {
    m.reset();
  }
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

describe("createIntegration mints the role of a broker integration (CIT-782)", () => {
  test("a broker ARN creates citadel-int-<row id> with InvokeFunctionUrl on that broker only", async () => {
    await handler(createEvent(BROKER_HTTP));

    const row = ddbMock.commandCalls(PutCommand)[0].args[0].input.Item as {
      integrationId: string;
    };
    const create = iamMock.commandCalls(CreateRoleCommand);
    expect(create).toHaveLength(1);
    expect(create[0].args[0].input.RoleName).toBe(
      `citadel-int-${row.integrationId}`,
    );
    const put = iamMock.commandCalls(PutRolePolicyCommand);
    expect(JSON.parse(put[0].args[0].input.PolicyDocument!).Statement).toEqual([
      {
        Effect: "Allow",
        Action: ["lambda:InvokeFunctionUrl"],
        Resource: [BROKER_HTTP],
      },
    ]);
  });

  test("the role is tagged with the caller's organisation", async () => {
    await handler(createEvent(BROKER_HTTP));
    const tags = Object.fromEntries(
      (iamMock.commandCalls(CreateRoleCommand)[0].args[0].input.Tags ?? []).map(
        (t) => [t.Key, t.Value],
      ),
    );
    expect(tags["citadel:org"]).toBe("org-a");
  });

  test("a client-supplied integrationId does not choose the role name", async () => {
    await handler(
      createEvent(BROKER_HTTP, { integrationId: "victim-integration" }),
    );
    const names = iamWrites().map(
      (c) => (c.args[0].input as { RoleName: string }).RoleName,
    );
    expect(names.length).toBeGreaterThan(0);
    expect(names.every((n) => n !== "citadel-int-victim-integration")).toBe(
      true,
    );
  });

  test("a caller of another organisation is refused before any IAM call", async () => {
    await expect(
      handler(createEvent(BROKER_HTTP, {}, "org-b")),
    ).rejects.toThrow(/does not match caller's organization/);
    expect(iamMock.calls()).toHaveLength(0);
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
  });

  test.each([
    ["a customer function", CUSTOMER_FN],
    [
      "a broker of another environment",
      `arn:aws:lambda:${REGION}:${ACCOUNT}:function:citadel-cap-http-prod`,
    ],
    [
      "a broker of another account",
      `arn:aws:lambda:${REGION}:999999999999:function:citadel-cap-http-test`,
    ],
    ["a broker version", `${BROKER_HTTP}:3`],
  ])("%s gets no role and no IAM call", async (_label, arn) => {
    await handler(createEvent(arn));
    expect(iamMock.calls()).toHaveLength(0);
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(1);
  });

  test("when IAM refuses the role the create is refused with no secret, parameter, row or event", async () => {
    iamMock.on(CreateRoleCommand).rejects(new Error("AccessDenied"));
    await expect(handler(createEvent(BROKER_HTTP))).rejects.toThrow(
      /AccessDenied/,
    );
    expect(secretsMock.commandCalls(CreateSecretCommand)).toHaveLength(0);
    expect(ssmMock.commandCalls(PutParameterCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(0);
  });

  test("a create whose PutRolePolicy fails removes the role CreateRole made", async () => {
    iamMock.on(PutRolePolicyCommand).rejects(new Error("AccessDenied"));
    await expect(handler(createEvent(BROKER_HTTP))).rejects.toThrow(
      /AccessDenied/,
    );
    const created =
      iamMock.commandCalls(CreateRoleCommand)[0].args[0].input.RoleName;
    expect(
      iamMock
        .commandCalls(DeleteRoleCommand)
        .map((c) => c.args[0].input.RoleName),
    ).toEqual([created]);
    expect(secretsMock.commandCalls(CreateSecretCommand)).toHaveLength(0);
    expect(ssmMock.commandCalls(PutParameterCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(0);
  });

  test("a create that fails after the role was minted removes the role", async () => {
    ddbMock.on(PutCommand).rejects(new Error("ddb down"));
    await expect(handler(createEvent(BROKER_HTTP))).rejects.toThrow(/ddb down/);
    const created =
      iamMock.commandCalls(CreateRoleCommand)[0].args[0].input.RoleName;
    expect(
      iamMock
        .commandCalls(DeleteRoleCommand)
        .map((c) => c.args[0].input.RoleName),
    ).toEqual([created]);
  });

  test("a failed rollback does not hide the original error", async () => {
    ddbMock.on(PutCommand).rejects(new Error("ddb down"));
    iamMock.on(DeleteRoleCommand).rejects(new Error("iam down"));
    await expect(handler(createEvent(BROKER_HTTP))).rejects.toThrow(/ddb down/);
  });

  test("a create that never minted a role makes no delete call when it fails", async () => {
    ddbMock.on(PutCommand).rejects(new Error("ddb down"));
    await expect(handler(createEvent(CUSTOMER_FN))).rejects.toThrow(/ddb down/);
    expect(iamMock.calls()).toHaveLength(0);
  });
});

describe("updateIntegration keeps the role on the broker the row names (CIT-782)", () => {
  function seed(lambdaArn: string) {
    ddbMock.on(QueryCommand).resolves({ Items: [lambdaRow(lambdaArn)] });
  }

  test("pointing at another broker rewrites the role policy to that broker", async () => {
    seed(BROKER_HTTP);
    await handler(updateEvent(BROKER_MAIL));
    const put = iamMock.commandCalls(PutRolePolicyCommand);
    expect(put).toHaveLength(1);
    expect(put[0].args[0].input.RoleName).toBe("citadel-int-int-1");
    expect(JSON.parse(put[0].args[0].input.PolicyDocument!).Statement).toEqual([
      {
        Effect: "Allow",
        Action: ["lambda:InvokeFunctionUrl"],
        Resource: [BROKER_MAIL],
      },
    ]);
  });

  test("pointing away from a broker removes the role", async () => {
    seed(BROKER_HTTP);
    await handler(updateEvent(CUSTOMER_FN));
    expect(
      iamMock
        .commandCalls(DeleteRoleCommand)
        .map((c) => c.args[0].input.RoleName),
    ).toEqual(["citadel-int-int-1"]);
    expect(iamMock.commandCalls(CreateRoleCommand)).toHaveLength(0);
  });

  test("pointing at a broker mints the role for a row that had none", async () => {
    seed(CUSTOMER_FN);
    await handler(updateEvent(BROKER_HTTP));
    expect(iamMock.commandCalls(CreateRoleCommand)).toHaveLength(1);
    expect(iamMock.commandCalls(PutRolePolicyCommand)).toHaveLength(1);
  });

  test("an update that leaves lambdaArn as it was makes no IAM call", async () => {
    seed(BROKER_HTTP);
    await handler(updateEvent(BROKER_HTTP));
    expect(iamMock.calls()).toHaveLength(0);
  });

  test("an update with no config makes no IAM call", async () => {
    seed(BROKER_HTTP);
    await handler({
      identity: IDENTITY,
      info: { fieldName: "updateIntegration" },
      arguments: { input: { integrationId: "int-1", name: "Renamed" } },
    } as never);
    expect(iamMock.calls()).toHaveLength(0);
  });

  test("a failed row write puts the previous broker back on the role", async () => {
    seed(BROKER_HTTP);
    ddbMock.on(PutCommand).rejects(new Error("ddb down"));
    await expect(handler(updateEvent(BROKER_MAIL))).rejects.toThrow(/ddb down/);
    const policies = iamMock
      .commandCalls(PutRolePolicyCommand)
      .map(
        (c) =>
          JSON.parse(c.args[0].input.PolicyDocument!).Statement[0].Resource[0],
      );
    expect(policies).toEqual([BROKER_MAIL, BROKER_HTTP]);
  });

  test("a failed row write after pointing away re-mints the previous role", async () => {
    seed(BROKER_HTTP);
    ddbMock.on(PutCommand).rejects(new Error("ddb down"));
    await expect(handler(updateEvent(CUSTOMER_FN))).rejects.toThrow(/ddb down/);
    expect(iamMock.commandCalls(DeleteRoleCommand)).toHaveLength(1);
    const last = iamMock.commandCalls(PutRolePolicyCommand).pop();
    expect(
      JSON.parse(last!.args[0].input.PolicyDocument!).Statement[0].Resource[0],
    ).toBe(BROKER_HTTP);
  });

  test("when IAM refuses the new policy the update is refused and the row is not written", async () => {
    seed(BROKER_HTTP);
    iamMock.on(PutRolePolicyCommand).rejects(new Error("AccessDenied"));
    await expect(handler(updateEvent(BROKER_MAIL))).rejects.toThrow(
      /AccessDenied/,
    );
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
  });

  test("a non-lambda integration makes no IAM call on update", async () => {
    ddbMock.on(QueryCommand).resolves({
      Items: [
        {
          ...lambdaRow(BROKER_HTTP),
          integrationType: "PAGERDUTY",
          config: { lambdaArn: BROKER_HTTP },
        },
      ],
    });
    await handler(updateEvent(BROKER_MAIL)).catch(() => undefined);
    expect(iamMock.calls()).toHaveLength(0);
  });
});

describe("reconcileIntegration repairs the role (CIT-782)", () => {
  const reconcileEvent = {
    identity: IDENTITY,
    info: { fieldName: "reconcileIntegration" },
    arguments: { integrationId: "int-1" },
  } as never;

  test("a broker row gets its role rewritten to the broker it names", async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [lambdaRow(BROKER_MAIL)] });
    await handler(reconcileEvent);
    const put = iamMock.commandCalls(PutRolePolicyCommand);
    expect(put).toHaveLength(1);
    expect(put[0].args[0].input.RoleName).toBe("citadel-int-int-1");
    expect(
      JSON.parse(put[0].args[0].input.PolicyDocument!).Statement[0].Resource,
    ).toEqual([BROKER_MAIL]);
  });

  test("a row that names no broker has any leftover role removed", async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [lambdaRow(CUSTOMER_FN)] });
    await handler(reconcileEvent);
    expect(
      iamMock
        .commandCalls(DeleteRoleCommand)
        .map((c) => c.args[0].input.RoleName),
    ).toEqual(["citadel-int-int-1"]);
    expect(iamMock.commandCalls(CreateRoleCommand)).toHaveLength(0);
  });

  test("a failed role repair is reported and not hidden", async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [lambdaRow(BROKER_MAIL)] });
    iamMock.on(PutRolePolicyCommand).rejects(new Error("AccessDenied"));
    await expect(handler(reconcileEvent)).rejects.toThrow(/AccessDenied/);
  });
});
