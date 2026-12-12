/**
 * CIT-782: deleting an AWS_LAMBDA integration removes its citadel-int-<id> role.
 *
 * deleteIntegration emits integration.disconnect.requested with
 * keepResources=false; gateway-registration-handler then removes the target,
 * the credential provider, the secret, the parameters and the row. The role is
 * removed before the row, so the row (the only record that the integration
 * existed) is never deleted while its role is still alive, and a failed role
 * delete leaves the row and the event is retried.
 */
process.env.IDEMPOTENCY_TABLE = "test-idempotency-table";
process.env.INTEGRATIONS_TABLE = "test-integrations-table";
process.env.GATEWAY_ID_PARAM = "/test/gateway-id";
process.env.AWS_REGION = "us-east-1";
process.env.ACCOUNT_ID = "123456789012";
process.env.ENVIRONMENT = "test";

const mockWithIdempotency = jest.fn();
jest.mock("../../utils/idempotency", () => ({
  IdempotencyGuard: jest.fn().mockImplementation(() => ({
    withIdempotency: mockWithIdempotency,
  })),
}));
jest.mock("../../utils/gateway-target-manager", () => {
  const actual = jest.requireActual("../../utils/gateway-target-manager");
  return { ...actual, deprovisionCredentialProvider: jest.fn() };
});

import { mockClient } from "aws-sdk-client-mock";
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  QueryCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  DeleteParameterCommand,
  GetParameterCommand,
  SSMClient,
} from "@aws-sdk/client-ssm";
import {
  DeleteSecretCommand,
  SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";
import {
  DeleteRoleCommand,
  DeleteRolePolicyCommand,
  IAMClient,
} from "@aws-sdk/client-iam";
import { BedrockAgentCoreControlClient } from "@aws-sdk/client-bedrock-agentcore-control";
import type { EventBridgeEvent } from "aws-lambda";

import { handler } from "../gateway-registration-handler";
import { deprovisionCredentialProvider } from "../../utils/gateway-target-manager";

const ddbMock = mockClient(DynamoDBDocumentClient);
const ssmMock = mockClient(SSMClient);
const secretsMock = mockClient(SecretsManagerClient);
const iamMock = mockClient(IAMClient);
const bedrockMock = mockClient(BedrockAgentCoreControlClient);

const INTEGRATION_ID = "0b1f2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const ROLE_NAME = `citadel-int-${INTEGRATION_ID}`;
const SECRET_ARN =
  "arn:aws:secretsmanager:us-east-1:123456789012:secret:/citadel/integrations/org-1/aws_lambda-x";

interface Detail {
  integrationId: string;
  integrationType: string;
  orgId: string;
  secretArn?: string;
  ssmParameterPrefix?: string;
  keepResources?: boolean;
}

function disconnect(detail: Detail): EventBridgeEvent<string, Detail> {
  return {
    version: "0",
    id: `evt-${detail.integrationId}-${detail.keepResources ? "k" : "d"}`,
    "detail-type": "integration.disconnect.requested",
    source: "citadel.backend",
    account: "123456789012",
    time: "2026-12-12T00:00:00Z",
    region: "us-east-1",
    resources: [],
    detail,
  };
}

function lambdaRow(overrides: Record<string, unknown> = {}) {
  return {
    PK: "ORG#org-1",
    SK: `INTEGRATION#AWS_LAMBDA#${INTEGRATION_ID}`,
    integrationId: INTEGRATION_ID,
    integrationType: "AWS_LAMBDA",
    orgId: "org-1",
    status: "CONFIGURED",
    config: {},
    secretArn: SECRET_ARN,
    ssmParameterPrefix: "/citadel/integrations/org-1/aws_lambda-x",
    ...overrides,
  };
}

const DETAIL: Detail = {
  integrationId: INTEGRATION_ID,
  integrationType: "AWS_LAMBDA",
  orgId: "org-1",
  secretArn: SECRET_ARN,
  ssmParameterPrefix: "/citadel/integrations/org-1/aws_lambda-x",
};

function awsError(name: string): Error {
  return Object.assign(new Error(name), { name });
}

beforeEach(() => {
  for (const m of [ddbMock, ssmMock, secretsMock, iamMock, bedrockMock]) {
    m.reset();
  }
  mockWithIdempotency.mockReset();
  mockWithIdempotency.mockImplementation(
    async (_key: string, fn: () => Promise<unknown>) => {
      await fn();
      return { executed: true };
    },
  );
  (deprovisionCredentialProvider as jest.Mock).mockReset();
  ssmMock.on(GetParameterCommand).resolves({ Parameter: { Value: "gw-1" } });
  ssmMock.on(DeleteParameterCommand).resolves({});
  secretsMock.on(DeleteSecretCommand).resolves({});
  ddbMock.on(QueryCommand).resolves({ Items: [lambdaRow()] });
  ddbMock.on(DeleteCommand).resolves({});
  iamMock.on(DeleteRolePolicyCommand).resolves({});
  iamMock.on(DeleteRoleCommand).resolves({});
  jest.spyOn(console, "log").mockImplementation(() => undefined);
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
  jest.spyOn(console, "error").mockImplementation(() => undefined);
  jest.spyOn(console, "info").mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("deleting an AWS_LAMBDA integration removes its role (CIT-782)", () => {
  test("the inline policy and the role citadel-int-<id> are deleted before the row", async () => {
    const order: string[] = [];
    iamMock.on(DeleteRolePolicyCommand).callsFake(async () => {
      order.push("iam:policy");
    });
    iamMock.on(DeleteRoleCommand).callsFake(async () => {
      order.push("iam:role");
    });
    ddbMock.on(DeleteCommand).callsFake(async () => {
      order.push("row");
    });

    await handler(disconnect(DETAIL));

    expect(
      iamMock
        .commandCalls(DeleteRoleCommand)
        .map((c) => c.args[0].input.RoleName),
    ).toEqual([ROLE_NAME]);
    expect(order).toEqual(["iam:policy", "iam:role", "row"]);
  });

  test("a role that is already gone is success and the row is still deleted", async () => {
    iamMock
      .on(DeleteRolePolicyCommand)
      .rejects(awsError("NoSuchEntityException"));
    iamMock.on(DeleteRoleCommand).rejects(awsError("NoSuchEntityException"));

    await handler(disconnect(DETAIL));

    expect(ddbMock.commandCalls(DeleteCommand)).toHaveLength(1);
  });

  test("a failed role delete keeps the row and throws so the event is retried", async () => {
    iamMock.on(DeleteRoleCommand).rejects(awsError("AccessDenied"));

    await expect(handler(disconnect(DETAIL))).rejects.toThrow(/AccessDenied/);

    expect(ddbMock.commandCalls(DeleteCommand)).toHaveLength(0);
  });

  test("a failed role delete does not skip the secret or the parameters", async () => {
    iamMock.on(DeleteRoleCommand).rejects(awsError("AccessDenied"));

    await expect(handler(disconnect(DETAIL))).rejects.toThrow();

    expect(secretsMock.commandCalls(DeleteSecretCommand)).toHaveLength(1);
    expect(ssmMock.commandCalls(DeleteParameterCommand).length).toBeGreaterThan(
      0,
    );
  });

  test("the role is deleted even when the row is already gone", async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [] });

    await handler(disconnect(DETAIL));

    expect(
      iamMock
        .commandCalls(DeleteRoleCommand)
        .map((c) => c.args[0].input.RoleName),
    ).toEqual([ROLE_NAME]);
  });

  test("keepResources=true (disconnect only) leaves the role", async () => {
    await handler(disconnect({ ...DETAIL, keepResources: true }));

    expect(iamMock.calls()).toHaveLength(0);
  });

  test.each(["CONFLUENCE", "MCP_SERVER", "AWS_SMITHY", "JIRA"])(
    "a %s integration makes no IAM call",
    async (integrationType) => {
      ddbMock.on(QueryCommand).resolves({
        Items: [lambdaRow({ integrationType })],
      });

      await handler(disconnect({ ...DETAIL, integrationType }));

      expect(iamMock.calls()).toHaveLength(0);
    },
  );

  test("the stored type decides, not the type named in the event", async () => {
    ddbMock.on(QueryCommand).resolves({
      Items: [lambdaRow({ integrationType: "CONFLUENCE" })],
    });

    await handler(disconnect(DETAIL));

    expect(iamMock.calls()).toHaveLength(0);
  });

  test("an integration id that is not a plain identifier makes no IAM call and fails the event", async () => {
    const bad = "x/../citadel-int-other*";
    ddbMock.on(QueryCommand).resolves({
      Items: [lambdaRow({ integrationId: bad })],
    });

    await expect(
      handler(disconnect({ ...DETAIL, integrationId: bad })),
    ).rejects.toThrow(/integration id/i);

    expect(iamMock.calls()).toHaveLength(0);
    expect(ddbMock.commandCalls(DeleteCommand)).toHaveLength(0);
  });

  test("a provider failure still attempts the role delete before the error surfaces", async () => {
    (deprovisionCredentialProvider as jest.Mock).mockRejectedValue(
      new Error("provider down"),
    );
    ddbMock.on(QueryCommand).resolves({
      Items: [
        lambdaRow({
          credentialProviderArn:
            "arn:aws:bedrock-agentcore:us-east-1:123456789012:cp/x",
          credentialProviderType: "API_KEY",
        }),
      ],
    });

    await expect(handler(disconnect(DETAIL))).rejects.toThrow(/provider down/);

    expect(iamMock.commandCalls(DeleteRoleCommand)).toHaveLength(1);
    expect(ddbMock.commandCalls(DeleteCommand)).toHaveLength(0);
  });
});
