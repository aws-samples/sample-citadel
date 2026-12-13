/**
 * CIT-787 part 2: ensureRole can be told whose role is the platform's
 * "minting" principal in the trust policy. The resolver never needs it: it is
 * the caller. An operator script that creates the read-only twin of a store
 * runs as the operator, and the operator must not end up in the trust policy of
 * a role the platform's own functions assume.
 */
import {
  IAMClient,
  CreateRoleCommand,
  PutRolePolicyCommand,
} from "@aws-sdk/client-iam";
import { STSClient, GetCallerIdentityCommand } from "@aws-sdk/client-sts";
import { mockClient } from "aws-sdk-client-mock";

import { PolicyManager } from "../policy-manager";

const iamMock = mockClient(IAMClient);
const stsMock = mockClient(STSClient);

const OPERATOR = "arn:aws:sts::123456789012:assumed-role/OperatorRole/me";
const RESOLVER = "arn:aws:iam::123456789012:role/ResolverRole";
const BROKER = "arn:aws:iam::123456789012:role/BrokerRole";
const POLICY = [{ actions: ["s3:GetObject"], resources: ["*"] }];

function principalsOfFirstCreate(): string[] {
  const doc = JSON.parse(
    iamMock.commandCalls(CreateRoleCommand)[0].args[0].input
      .AssumeRolePolicyDocument as string,
  );
  return ([] as string[]).concat(doc.Statement[0].Principal.AWS);
}

describe("PolicyManager.ensureRole: trustedCallerRoleArn", () => {
  let manager: PolicyManager;

  beforeEach(() => {
    iamMock.reset();
    stsMock.reset();
    stsMock.on(GetCallerIdentityCommand).resolves({
      Account: "123456789012",
      Arn: OPERATOR,
    });
    iamMock.on(CreateRoleCommand).resolves({});
    iamMock.on(PutRolePolicyCommand).resolves({});
    manager = new PolicyManager();
  });

  test("without it the trust names the caller's role, as it always did", async () => {
    await manager.ensureRole("ro-1", POLICY, "123456789012", "datastore");
    expect(principalsOfFirstCreate()).toEqual([
      "arn:aws:iam::123456789012:role/OperatorRole",
    ]);
  });

  test("with it the trust names that role and the extra principals, and not the caller", async () => {
    await manager.ensureRole(
      "ro-1",
      POLICY,
      "123456789012",
      "datastore",
      undefined,
      [BROKER],
      undefined,
      undefined,
      { trustedCallerRoleArn: RESOLVER },
    );
    expect(principalsOfFirstCreate()).toEqual([RESOLVER, BROKER]);
  });

  test.each([
    ["a role of another account", "arn:aws:iam::999988887777:role/Other"],
    ["not an ARN", "ResolverRole"],
    ["a user, not a role", "arn:aws:iam::123456789012:user/me"],
    ["an agent role", "arn:aws:iam::123456789012:role/citadel-agent-x"],
  ])("%s is refused before any IAM call", async (_why, arn) => {
    await expect(
      manager.ensureRole(
        "ro-1",
        POLICY,
        "123456789012",
        "datastore",
        undefined,
        [BROKER],
        undefined,
        undefined,
        { trustedCallerRoleArn: arn },
      ),
    ).rejects.toThrow();
    expect(iamMock.commandCalls(CreateRoleCommand)).toHaveLength(0);
    expect(iamMock.commandCalls(PutRolePolicyCommand)).toHaveLength(0);
  });
});
