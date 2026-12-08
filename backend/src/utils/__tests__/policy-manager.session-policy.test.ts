/**
 * CIT-723: PolicyManager.assumeScopedRole accepts an optional session policy.
 *
 * The session policy goes on the FINAL AssumeRole only. The cross-account first
 * hop never carries it, and callers that pass none (datastore and integration
 * scopes) keep today's call exactly.
 */
import {
  IAMClient,
  CreateRoleCommand,
  PutRolePolicyCommand,
} from "@aws-sdk/client-iam";
import {
  STSClient,
  GetCallerIdentityCommand,
  AssumeRoleCommand,
} from "@aws-sdk/client-sts";
import { mockClient } from "aws-sdk-client-mock";
import { PolicyManager } from "../policy-manager";

const allowAllTrust = async (): Promise<void> => undefined;

const iamMock = mockClient(IAMClient);
const stsMock = mockClient(STSClient);

const ACCOUNT = "123456789012";
const EXTERNAL_ID = "citadel-ext-abc123";
const CROSS_ARN = "arn:aws:iam::222233334444:role/CustomerInvokeRole";
const SESSION_POLICY = JSON.stringify({
  Version: "2012-10-17",
  Statement: [
    {
      Effect: "Allow",
      Action: ["sts:AssumeRole"],
      Resource: [`arn:aws:iam::${ACCOUNT}:role/citadel-ds-ds-1`],
    },
  ],
});

function manager(): PolicyManager {
  return new PolicyManager(undefined, undefined, allowAllTrust);
}

function assumeInputs() {
  return stsMock.commandCalls(AssumeRoleCommand).map((c) => c.args[0].input);
}

/** A JSON document of exactly `length` characters. */
function documentOfLength(length: number): string {
  const base = JSON.stringify({
    Version: "2012-10-17",
    Statement: [],
    Pad: "",
  });
  return base.replace(
    '"Pad":""',
    `"Pad":"${"x".repeat(length - base.length)}"`,
  );
}

describe("PolicyManager.assumeScopedRole session policy (CIT-723)", () => {
  beforeEach(() => {
    iamMock.reset();
    stsMock.reset();
    stsMock.on(GetCallerIdentityCommand).resolves({
      Account: ACCOUNT,
      Arn: `arn:aws:sts::${ACCOUNT}:assumed-role/LambdaRole/session`,
    });
    stsMock.on(AssumeRoleCommand).resolves({
      Credentials: {
        AccessKeyId: "AKIAEXAMPLE",
        SecretAccessKey: "secret",
        SessionToken: "token",
        Expiration: new Date("2030-01-01T00:00:00.000Z"),
      },
    });
    iamMock.on(CreateRoleCommand).resolves({});
    iamMock.on(PutRolePolicyCommand).resolves({});
  });

  it("passes the session policy as Policy on the agent-scope AssumeRole", async () => {
    await manager().assumeScopedRole(
      "agent-1",
      ACCOUNT,
      "agent",
      undefined,
      undefined,
      undefined,
      SESSION_POLICY,
    );

    const assumes = assumeInputs();
    expect(assumes).toHaveLength(1);
    expect(assumes[0].Policy).toBe(SESSION_POLICY);
    expect(assumes[0].PolicyArns).toBeUndefined();
  });

  it("puts the session policy on the final hop only, not the cross-account first hop", async () => {
    await manager().assumeScopedRole(
      "agent-1",
      ACCOUNT,
      "agent",
      CROSS_ARN,
      EXTERNAL_ID,
      undefined,
      SESSION_POLICY,
    );

    const assumes = assumeInputs();
    expect(assumes).toHaveLength(2);
    expect(assumes[0].RoleArn).toBe(CROSS_ARN);
    expect(assumes[0].Policy).toBeUndefined();
    expect(assumes[1].Policy).toBe(SESSION_POLICY);
  });

  it.each(["datastore", "integration", "agent"] as const)(
    "sends no Policy for the %s scope when no session policy is given",
    async (scope) => {
      await manager().assumeScopedRole("res-1", ACCOUNT, scope);

      const assumes = assumeInputs();
      expect(assumes).toHaveLength(1);
      expect(assumes[0].Policy).toBeUndefined();
    },
  );

  it("accepts a session policy of exactly 2,048 characters", async () => {
    const doc = documentOfLength(2048);
    expect(doc).toHaveLength(2048);

    await manager().assumeScopedRole(
      "agent-1",
      ACCOUNT,
      "agent",
      undefined,
      undefined,
      undefined,
      doc,
    );

    expect(assumeInputs()[0].Policy).toBe(doc);
  });

  it("refuses a session policy of 2,049 characters before any STS call", async () => {
    const doc = documentOfLength(2049);
    expect(doc).toHaveLength(2049);

    await expect(
      manager().assumeScopedRole(
        "agent-1",
        ACCOUNT,
        "agent",
        undefined,
        undefined,
        undefined,
        doc,
      ),
    ).rejects.toThrow(/session policy.*2,048/i);

    expect(assumeInputs()).toHaveLength(0);
    expect(stsMock.commandCalls(GetCallerIdentityCommand)).toHaveLength(0);
  });
});
