/**
 * CIT-846: an integration carries its own description, and an edit of a
 * capability broker integration (name, description, the broker's keys) is
 * checked the way its create is, by the same role gate and organisation check.
 */
process.env.INTEGRATIONS_TABLE = "int-table-description";
process.env.ENVIRONMENT = "test";
process.env.AWS_REGION = "us-east-1";
process.env.ACCOUNT_ID = "123456789012";
process.env.EVENT_BUS_NAME = "citadel-agents-test";

jest.mock("../../utils/auth-event", () => ({
  ...jest.requireActual("../../utils/auth-event"),
  extractOrgFromEvent: jest.fn().mockResolvedValue("org-a"),
  isAdminFromEvent: jest.fn().mockReturnValue(false),
  deriveRoles: jest.fn().mockReturnValue(["architect"]),
}));
jest.mock("../../utils/connection-tester", () => ({
  testConnection: jest.fn().mockResolvedValue({ success: true, message: "OK" }),
  testBrokerConnection: jest
    .fn()
    .mockResolvedValue({ success: true, message: "broker ok", details: {} }),
}));
jest.mock("../../utils/gateway-target-manager", () => ({
  provisionCredentialProvider: jest.fn(),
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
import {
  deriveRoles,
  extractOrgFromEvent,
  isAdminFromEvent,
} from "../../utils/auth-event";

const ddbMock = mockClient(DynamoDBDocumentClient);
const secretsMock = mockClient(SecretsManagerClient);
const ssmMock = mockClient(SSMClient);
const ebMock = mockClient(EventBridgeClient);
const iamMock = mockClient(IAMClient);
const stsMock = mockClient(STSClient);

const ACCOUNT = "123456789012";
const REGION = "us-east-1";
const BROKER_DOC = `arn:aws:lambda:${REGION}:${ACCOUNT}:function:citadel-cap-docparse-test`;
const IDENTITY = {
  sub: "user-1",
  username: "user-1",
  "cognito:groups": ["architect"],
};

const callEvent = (fieldName: string, args: Record<string, unknown>) =>
  ({ identity: IDENTITY, info: { fieldName }, arguments: args }) as never;

const createEvent = (extra: Record<string, unknown> = {}) =>
  callEvent("createIntegration", {
    input: {
      integrationType: "AWS_LAMBDA",
      name: "Docs reader",
      orgId: "org-a",
      credentials: {},
      config: { lambdaArn: BROKER_DOC },
      ...extra,
    },
  });

const update = (input: Record<string, unknown>) =>
  callEvent("updateIntegration", {
    input: { integrationId: "int-1", ...input },
  });

function brokerRow(extra: Record<string, unknown> = {}) {
  return {
    PK: "ORG#org-a",
    SK: "INTEGRATION#AWS_LAMBDA#int-1",
    integrationId: "int-1",
    integrationType: "AWS_LAMBDA",
    name: "Docs reader",
    status: "TESTED",
    orgId: "org-a",
    config: { lambdaArn: BROKER_DOC },
    version: 1,
    ...extra,
  };
}

const seed = (row: Record<string, unknown>) =>
  ddbMock.on(QueryCommand).resolves({ Items: [row] });

const puts = () => ddbMock.commandCalls(PutCommand);
const savedRow = () => puts()[0].args[0].input.Item as Record<string, unknown>;

beforeEach(() => {
  for (const m of [ddbMock, secretsMock, ssmMock, ebMock, iamMock, stsMock]) {
    m.reset();
  }
  (extractOrgFromEvent as jest.Mock).mockResolvedValue("org-a");
  (isAdminFromEvent as jest.Mock).mockReturnValue(false);
  (deriveRoles as jest.Mock).mockReturnValue(["architect"]);
  jest.spyOn(console, "log").mockImplementation(() => undefined);
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
  jest.spyOn(console, "error").mockImplementation(() => undefined);
  jest.spyOn(console, "debug").mockImplementation(() => undefined);
  ddbMock.on(PutCommand).resolves({});
  ddbMock.on(UpdateCommand).resolves({});
  ddbMock.on(QueryCommand).resolves({ Items: [] });
  secretsMock.on(GetSecretValueCommand).resolves({
    SecretString: "{}",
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

describe("createIntegration stores the integration's description (CIT-846)", () => {
  test("a description is trimmed and kept on the row", async () => {
    await handler(createEvent({ description: "  Reads PDFs for agents  " }));
    expect(savedRow().description).toBe("Reads PDFs for agents");
  });

  test("no description leaves the row without the attribute", async () => {
    await handler(createEvent());
    expect(savedRow()).not.toHaveProperty("description");
  });

  test("a blank description leaves the row without the attribute", async () => {
    await handler(createEvent({ description: "   " }));
    expect(savedRow()).not.toHaveProperty("description");
  });

  test.each([
    ["longer than 500 characters", "x".repeat(501)],
    ["not a string", { text: "x" }],
  ])("a description that is %s is refused before any write", async (_n, d) => {
    await expect(handler(createEvent({ description: d }))).rejects.toThrow(
      /description/i,
    );
    expect(puts()).toHaveLength(0);
    expect(iamMock.calls()).toHaveLength(0);
    expect(secretsMock.calls()).toHaveLength(0);
  });
});

describe("updateIntegration on a broker row (CIT-846)", () => {
  test("name and description are written together and returned", async () => {
    seed(brokerRow());
    const out = (await handler(
      update({
        name: "Docs reader (cap-docparse)",
        description: " Reads PDFs ",
      }),
    )) as Record<string, unknown>;
    expect(savedRow().name).toBe("Docs reader (cap-docparse)");
    expect(savedRow().description).toBe("Reads PDFs");
    expect(out.description).toBe("Reads PDFs");
    expect(secretsMock.calls()).toHaveLength(0);
    expect(ssmMock.calls()).toHaveLength(0);
  });

  test("an empty description removes the stored one", async () => {
    seed(brokerRow({ description: "old text" }));
    await handler(update({ description: "" }));
    expect(savedRow()).not.toHaveProperty("description");
  });

  test("no description in the request keeps the stored one", async () => {
    seed(brokerRow({ description: "old text" }));
    await handler(update({ name: "Renamed" }));
    expect(savedRow().description).toBe("old text");
  });

  test("a description over 500 characters is refused before any write", async () => {
    seed(brokerRow());
    await expect(
      handler(update({ description: "x".repeat(501) })),
    ).rejects.toThrow(/description/i);
    expect(puts()).toHaveLength(0);
  });

  test("broker settings are merged and the broker ARN is kept", async () => {
    seed(brokerRow());
    await handler(
      update({
        config: { lambdaArn: BROKER_DOC, allowedRecipientDomains: ["a.org"] },
      }),
    );
    expect(savedRow().config).toEqual({
      lambdaArn: BROKER_DOC,
      allowedRecipientDomains: ["a.org"],
    });
  });

  test.each([
    ["an array", ["x"]],
    ["a string", "text"],
    ["a number", 42],
  ])(
    "a config that is %s is refused as on create, before any write",
    async (_n, config) => {
      seed(brokerRow());
      await expect(handler(update({ config }))).rejects.toThrow(
        /Invalid configuration/,
      );
      expect(puts()).toHaveLength(0);
      expect(iamMock.calls()).toHaveLength(0);
    },
  );

  test("credentials are still ignored for a broker", async () => {
    seed(brokerRow());
    await handler(
      update({ description: "d", credentials: { executionRoleArn: "x" } }),
    );
    expect(secretsMock.calls()).toHaveLength(0);
  });
});

describe("who may edit a broker integration (CIT-846)", () => {
  test.each([["developer"], ["project_manager"]])(
    "a %s is refused before the row is read or written",
    async (role) => {
      (deriveRoles as jest.Mock).mockReturnValue([role]);
      seed(brokerRow());
      await expect(
        handler(update({ name: "Mine", description: "mine" })),
      ).rejects.toThrow(/UnauthorizedError/);
      expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(0);
      expect(puts()).toHaveLength(0);
    },
  );

  test("an architect of another organisation cannot edit the row", async () => {
    (extractOrgFromEvent as jest.Mock).mockResolvedValue("org-b");
    seed(brokerRow());
    await expect(
      handler(update({ name: "Mine", description: "mine" })),
    ).rejects.toThrow();
    expect(puts()).toHaveLength(0);
    expect(iamMock.calls()).toHaveLength(0);
  });
});
