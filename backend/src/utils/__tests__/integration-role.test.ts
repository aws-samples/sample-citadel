/**
 * CIT-782: the citadel-int-<integrationId> role of an AWS_LAMBDA integration.
 *
 * Only an integration that names one capability broker (a function called
 * citadel-cap-<name>-<environment> in this account and region) gets a role, and
 * the role may invoke that one function URL and nothing else. Every other
 * AWS_LAMBDA integration (a customer Lambda behind the gateway) gets no role.
 */
import {
  CreateRoleCommand,
  DeleteRoleCommand,
  DeleteRolePolicyCommand,
  IAMClient,
  PutRolePolicyCommand,
} from "@aws-sdk/client-iam";
import { GetCallerIdentityCommand, STSClient } from "@aws-sdk/client-sts";
import { mockClient } from "aws-sdk-client-mock";
import {
  boundaryPermits,
  buildBoundaryDocument,
} from "../permissions-boundary";
import { PolicyManager } from "../policy-manager";
import {
  capabilityBrokerArn,
  computeBrokerRolePolicies,
  mintIntegrationRole,
  removeIntegrationRole,
  syncIntegrationRole,
} from "../integration-role";

const ACCOUNT = "123456789012";
const REGION = "us-east-1";
const ENVIRONMENT = "test";
const ctx = { accountId: ACCOUNT, region: REGION, environment: ENVIRONMENT };
const BROKER = `arn:aws:lambda:${REGION}:${ACCOUNT}:function:citadel-cap-http-${ENVIRONMENT}`;
const INTEGRATION_ID = "0b1f2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";

const iamMock = mockClient(IAMClient);
const stsMock = mockClient(STSClient);

function manager(): PolicyManager {
  return new PolicyManager(new IAMClient({}), new STSClient({}));
}

beforeEach(() => {
  iamMock.reset();
  stsMock.reset();
  iamMock.on(CreateRoleCommand).resolves({});
  iamMock.on(PutRolePolicyCommand).resolves({});
  iamMock.on(DeleteRolePolicyCommand).resolves({});
  iamMock.on(DeleteRoleCommand).resolves({});
  stsMock.on(GetCallerIdentityCommand).resolves({
    Account: ACCOUNT,
    Arn: `arn:aws:sts::${ACCOUNT}:assumed-role/IntegrationResolverRole/fn`,
  });
});

describe("capabilityBrokerArn", () => {
  test("accepts a citadel-cap function of this account, region and environment", () => {
    expect(capabilityBrokerArn(BROKER, ctx)).toBe(BROKER);
  });

  test.each([
    [
      "another account",
      `arn:aws:lambda:${REGION}:999999999999:function:citadel-cap-http-${ENVIRONMENT}`,
    ],
    [
      "another region",
      `arn:aws:lambda:eu-west-1:${ACCOUNT}:function:citadel-cap-http-${ENVIRONMENT}`,
    ],
    [
      "another environment",
      `arn:aws:lambda:${REGION}:${ACCOUNT}:function:citadel-cap-http-prod`,
    ],
    [
      "a customer function",
      `arn:aws:lambda:${REGION}:${ACCOUNT}:function:orders-${ENVIRONMENT}`,
    ],
    [
      "a name that only contains the prefix",
      `arn:aws:lambda:${REGION}:${ACCOUNT}:function:x-citadel-cap-http-${ENVIRONMENT}`,
    ],
    ["a version qualifier", `${BROKER}:1`],
    ["an alias qualifier", `${BROKER}:live`],
    [
      "a wildcard",
      `arn:aws:lambda:${REGION}:${ACCOUNT}:function:citadel-cap-*`,
    ],
    [
      "a wildcard in the name",
      `arn:aws:lambda:${REGION}:${ACCOUNT}:function:citadel-cap-h*-${ENVIRONMENT}`,
    ],
    [
      "a layer ARN",
      `arn:aws:lambda:${REGION}:${ACCOUNT}:layer:citadel-cap-http-${ENVIRONMENT}`,
    ],
    [
      "a different partition",
      `arn:aws-cn:lambda:${REGION}:${ACCOUNT}:function:citadel-cap-http-${ENVIRONMENT}`,
    ],
    [
      "no name between prefix and environment",
      `arn:aws:lambda:${REGION}:${ACCOUNT}:function:citadel-cap--${ENVIRONMENT}`,
    ],
    ["a bare function name", `citadel-cap-http-${ENVIRONMENT}`],
    ["trailing whitespace", `${BROKER} `],
    ["a newline", `${BROKER}\n`],
    ["an empty string", ""],
  ])("refuses %s", (_label, arn) => {
    expect(capabilityBrokerArn(arn, ctx)).toBeUndefined();
  });

  test.each([undefined, null, 5, {}, ["x"]])("refuses a non-string %p", (v) => {
    expect(capabilityBrokerArn(v, ctx)).toBeUndefined();
  });

  test("refuses everything when the account is not configured", () => {
    expect(
      capabilityBrokerArn(BROKER, { ...ctx, accountId: "" }),
    ).toBeUndefined();
  });

  test("an environment name is matched literally, not as a pattern", () => {
    const dotCtx = { ...ctx, environment: "a.b" };
    expect(
      capabilityBrokerArn(
        `arn:aws:lambda:${REGION}:${ACCOUNT}:function:citadel-cap-http-a.b`,
        dotCtx,
      ),
    ).toBeDefined();
    expect(
      capabilityBrokerArn(
        `arn:aws:lambda:${REGION}:${ACCOUNT}:function:citadel-cap-http-aXb`,
        dotCtx,
      ),
    ).toBeUndefined();
  });
});

describe("computeBrokerRolePolicies", () => {
  test("grants InvokeFunctionUrl on the one broker and nothing else", () => {
    expect(computeBrokerRolePolicies(BROKER)).toEqual([
      { actions: ["lambda:InvokeFunctionUrl"], resources: [BROKER] },
    ]);
  });

  test("the statement is inside the integration boundary", () => {
    const doc = buildBoundaryDocument("integration", {
      accountId: ACCOUNT,
      region: REGION,
    });
    for (const p of computeBrokerRolePolicies(BROKER)) {
      for (const action of p.actions) {
        for (const resource of p.resources) {
          expect(boundaryPermits(doc, action, resource)).toBe(true);
        }
      }
    }
  });
});

describe("mintIntegrationRole", () => {
  test("creates citadel-int-<id> with the integration boundary, tagged with the organisation", async () => {
    const minted = await mintIntegrationRole(
      manager(),
      { integrationId: INTEGRATION_ID, orgId: "org-a", lambdaArn: BROKER },
      ctx,
    );
    expect(minted).toBe(true);
    const create = iamMock.commandCalls(CreateRoleCommand);
    expect(create).toHaveLength(1);
    expect(create[0].args[0].input.RoleName).toBe(
      `citadel-int-${INTEGRATION_ID}`,
    );
    expect(create[0].args[0].input.PermissionsBoundary).toBe(
      process.env.PERMISSIONS_BOUNDARY_ARN_INTEGRATION,
    );
    const tags = Object.fromEntries(
      (create[0].args[0].input.Tags ?? []).map((t) => [t.Key, t.Value]),
    );
    expect(tags).toMatchObject({
      Scope: "integration",
      ResourceId: INTEGRATION_ID,
      "citadel:org": "org-a",
      "citadel:integration": INTEGRATION_ID,
    });
  });

  test("the role policy is InvokeFunctionUrl on the broker and trusts no agent role", async () => {
    await mintIntegrationRole(
      manager(),
      { integrationId: INTEGRATION_ID, orgId: "org-a", lambdaArn: BROKER },
      ctx,
    );
    const put = iamMock.commandCalls(PutRolePolicyCommand);
    expect(put).toHaveLength(1);
    expect(JSON.parse(put[0].args[0].input.PolicyDocument!)).toEqual({
      Version: "2012-10-17",
      Statement: [
        {
          Effect: "Allow",
          Action: ["lambda:InvokeFunctionUrl"],
          Resource: [BROKER],
        },
      ],
    });
    const create = iamMock.commandCalls(CreateRoleCommand)[0].args[0].input;
    expect(create.AssumeRolePolicyDocument).not.toMatch(/citadel-agent-/);
  });

  test("a function that is not a broker mints nothing and makes no IAM call", async () => {
    const minted = await mintIntegrationRole(
      manager(),
      {
        integrationId: INTEGRATION_ID,
        orgId: "org-a",
        lambdaArn: `arn:aws:lambda:${REGION}:${ACCOUNT}:function:orders`,
      },
      ctx,
    );
    expect(minted).toBe(false);
    expect(iamMock.calls()).toHaveLength(0);
  });

  test.each(["", "../x", "a*", "a b", "x".repeat(60), "citadel-int-x/y"])(
    "refuses the integration id %p before any IAM call",
    async (integrationId) => {
      await expect(
        mintIntegrationRole(
          manager(),
          { integrationId, orgId: "org-a", lambdaArn: BROKER },
          ctx,
        ),
      ).rejects.toThrow(/integration id/i);
      expect(iamMock.calls()).toHaveLength(0);
    },
  );

  test("an IAM failure refuses (throws) instead of reporting success", async () => {
    iamMock.on(CreateRoleCommand).rejects(new Error("AccessDenied"));
    await expect(
      mintIntegrationRole(
        manager(),
        { integrationId: INTEGRATION_ID, orgId: "org-a", lambdaArn: BROKER },
        ctx,
      ),
    ).rejects.toThrow(/AccessDenied/);
  });

  test("an organisation id is required for the tag", async () => {
    await expect(
      mintIntegrationRole(
        manager(),
        { integrationId: INTEGRATION_ID, orgId: "", lambdaArn: BROKER },
        ctx,
      ),
    ).rejects.toThrow(/organisation/i);
    expect(iamMock.calls()).toHaveLength(0);
  });
});

describe("removeIntegrationRole", () => {
  test("deletes the inline policy then the role", async () => {
    await removeIntegrationRole(manager(), INTEGRATION_ID);
    expect(
      iamMock.commandCalls(DeleteRolePolicyCommand)[0].args[0].input.RoleName,
    ).toBe(`citadel-int-${INTEGRATION_ID}`);
    expect(
      iamMock.commandCalls(DeleteRoleCommand)[0].args[0].input.RoleName,
    ).toBe(`citadel-int-${INTEGRATION_ID}`);
  });

  test("a role that is already gone is success", async () => {
    const gone = Object.assign(new Error("gone"), {
      name: "NoSuchEntityException",
    });
    iamMock.on(DeleteRolePolicyCommand).rejects(gone);
    iamMock.on(DeleteRoleCommand).rejects(gone);
    await expect(
      removeIntegrationRole(manager(), INTEGRATION_ID),
    ).resolves.toBeUndefined();
  });

  test("any other IAM failure is thrown so the caller can retry", async () => {
    iamMock.on(DeleteRoleCommand).rejects(new Error("Throttling"));
    await expect(
      removeIntegrationRole(manager(), INTEGRATION_ID),
    ).rejects.toThrow(/Throttling/);
  });

  test("a malformed integration id makes no IAM call", async () => {
    await expect(removeIntegrationRole(manager(), "a*")).rejects.toThrow(
      /integration id/i,
    );
    expect(iamMock.calls()).toHaveLength(0);
  });
});

describe("syncIntegrationRole", () => {
  test("a broker ARN mints the role", async () => {
    await syncIntegrationRole(
      manager(),
      { integrationId: INTEGRATION_ID, orgId: "org-a", lambdaArn: BROKER },
      ctx,
    );
    expect(iamMock.commandCalls(PutRolePolicyCommand)).toHaveLength(1);
    expect(iamMock.commandCalls(DeleteRoleCommand)).toHaveLength(0);
  });

  test("a function that is not a broker removes a role left from an earlier broker ARN", async () => {
    await syncIntegrationRole(
      manager(),
      {
        integrationId: INTEGRATION_ID,
        orgId: "org-a",
        lambdaArn: `arn:aws:lambda:${REGION}:${ACCOUNT}:function:orders`,
      },
      ctx,
    );
    expect(iamMock.commandCalls(DeleteRoleCommand)).toHaveLength(1);
    expect(iamMock.commandCalls(CreateRoleCommand)).toHaveLength(0);
  });
});
