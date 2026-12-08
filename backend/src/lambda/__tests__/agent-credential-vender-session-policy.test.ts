/**
 * CIT-723: each vended agent session is bound to the permissions computed for
 * that vend.
 *
 * The vender writes every vend's permissions into the one inline policy of
 * `citadel-agent-<agentId>`, so two live sessions of one agent share whatever
 * the last vend wrote. Passing the computed document as the AssumeRole session
 * policy makes a session `role ∩ session`: it can never exceed its own request,
 * whatever the role policy holds at that moment. A request whose document is
 * too large for STS is refused; the role is never assumed without a session
 * policy.
 *
 * These run the real handler and the real PolicyManager over mocked AWS clients.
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
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";

// The real PolicyManager reads the STS client's region. CI has no AWS profile
// to supply one, so without this the vend fails with "Region is missing".
process.env.AWS_REGION = "us-east-1";
process.env.AGENT_CONFIG_TABLE = "agent-config-table";
process.env.DATASTORES_TABLE = "datastores-table";
process.env.INTEGRATIONS_TABLE = "integrations-table";
process.env.MODEL_CATALOG_TABLE = "model-catalog-table";

import { handler } from "../agent-credential-vender";
import { PolicyManager } from "../../utils/policy-manager";

const iam = mockClient(IAMClient);
const sts = mockClient(STSClient);
const ddb = mockClient(DynamoDBDocumentClient);

const ACCOUNT = "123456789012";
const ORG = "org-1";
const AGENT = "agent-X";
const ROLE_ARN = `arn:aws:iam::${ACCOUNT}:role/citadel-agent-${AGENT}`;

function assumeInputs() {
  return sts.commandCalls(AssumeRoleCommand).map((c) => c.args[0].input);
}

function putInputs() {
  return iam.commandCalls(PutRolePolicyCommand).map((c) => c.args[0].input);
}

describe("agent-credential-vender: session policy (CIT-723)", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  beforeEach(() => {
    iam.reset();
    sts.reset();
    ddb.reset();
    sts.on(GetCallerIdentityCommand).resolves({
      Account: ACCOUNT,
      Arn: `arn:aws:sts::${ACCOUNT}:assumed-role/Vender/s`,
    });
    sts.on(AssumeRoleCommand).resolves({
      Credentials: {
        AccessKeyId: "AK",
        SecretAccessKey: "SK",
        SessionToken: "ST",
        Expiration: new Date(Date.now() + 3600e3),
      },
    });
    iam.on(CreateRoleCommand).resolves({});
    iam.on(PutRolePolicyCommand).resolves({});
    ddb.on(GetCommand).callsFake((input: Record<string, unknown>) => {
      if (input.TableName === "agent-config-table") {
        return { Item: { agentId: AGENT, orgId: ORG } };
      }
      if (input.TableName === "datastores-table") {
        const key = input.Key as { dataStoreId: string };
        return { Item: { dataStoreId: key.dataStoreId, orgId: ORG } };
      }
      return {};
    });
  });

  it("assumes the agent role with a session policy equal to the document written to the role", async () => {
    const result = await handler({
      agentId: AGENT,
      org: ORG,
      requiredPermissions: { dataStores: ["ds-1"] },
    });

    expect(result.credentials).not.toBeNull();
    const assumes = assumeInputs();
    expect(assumes).toHaveLength(1);
    expect(assumes[0].RoleArn).toBe(ROLE_ARN);
    expect(typeof assumes[0].Policy).toBe("string");
    expect(assumes[0].Policy).toBe(putInputs()[0].PolicyDocument);
  });

  it("binds each of two vends of one agent to its own datastore only", async () => {
    await handler({
      agentId: AGENT,
      org: ORG,
      requiredPermissions: { dataStores: ["ds-1"] },
    });
    await handler({
      agentId: AGENT,
      org: ORG,
      requiredPermissions: { dataStores: ["ds-2"] },
    });

    const [first, second] = assumeInputs();
    expect(first.Policy).toContain("citadel-ds-ds-1");
    expect(first.Policy).not.toContain("citadel-ds-ds-2");
    expect(second.Policy).toContain("citadel-ds-ds-2");
    expect(second.Policy).not.toContain("citadel-ds-ds-1");
  });

  it("binds two concurrent vends of one agent to their own datastore while the role holds only the last write", async () => {
    // Model the race: both vends write the shared role policy, and only then
    // does either one assume. At assume time the role policy is whatever the
    // last writer left, so only the session policy can keep a session to its
    // own datastore.
    let lastRolePolicy: string | undefined;
    iam
      .on(PutRolePolicyCommand)
      .callsFake((input: { PolicyDocument: string }) => {
        lastRolePolicy = input.PolicyDocument;
        return {};
      });
    const rolePolicyAtAssume: Array<string | undefined> = [];
    sts.on(AssumeRoleCommand).callsFake(async () => {
      // Hold every assume until both vends have written, so neither session
      // is created before the second write lands.
      for (let i = 0; i < 200 && putInputs().length < 2; i++) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      rolePolicyAtAssume.push(lastRolePolicy);
      return {
        Credentials: {
          AccessKeyId: "AK",
          SecretAccessKey: "SK",
          SessionToken: "ST",
          Expiration: new Date(Date.now() + 3600e3),
        },
      };
    });

    const [vend1, vend2] = await Promise.all([
      handler({
        agentId: AGENT,
        org: ORG,
        requiredPermissions: { dataStores: ["ds-1"] },
      }),
      handler({
        agentId: AGENT,
        org: ORG,
        requiredPermissions: { dataStores: ["ds-2"] },
      }),
    ]);

    expect(vend1.credentials).not.toBeNull();
    expect(vend2.credentials).not.toBeNull();

    // Find each AssumeRole by its own datastore, not by call order.
    const assumes = assumeInputs();
    expect(assumes).toHaveLength(2);
    const session1 = assumes.find((a) => a.Policy?.includes("citadel-ds-ds-1"));
    const session2 = assumes.find((a) => a.Policy?.includes("citadel-ds-ds-2"));
    expect(session1).toBeDefined();
    expect(session2).toBeDefined();
    expect(session1!.Policy).not.toContain("citadel-ds-ds-2");
    expect(session2!.Policy).not.toContain("citadel-ds-ds-1");

    // Both vends wrote the one inline policy of the one role.
    const puts = putInputs();
    expect(puts).toHaveLength(2);
    expect(puts[0].RoleName).toBe(puts[1].RoleName);
    expect(puts[0].PolicyName).toBe(puts[1].PolicyName);

    // The role now holds one document only. Both sessions assumed against it,
    // so one session is strictly narrower than the role's current policy.
    expect(lastRolePolicy).toBeDefined();
    expect(rolePolicyAtAssume).toEqual([lastRolePolicy, lastRolePolicy]);
    const sessionPolicies = [session1!.Policy, session2!.Policy];
    expect(sessionPolicies.filter((p) => p === lastRolePolicy)).toHaveLength(1);
    expect(sessionPolicies.filter((p) => p !== lastRolePolicy)).toHaveLength(1);
  });

  it("refuses a request whose session policy is over 2,048 characters, with no role write and no AssumeRole", async () => {
    const dataStores = Array.from({ length: 40 }, (_, i) => `ds-${i}`);

    const result = await handler({
      agentId: AGENT,
      org: ORG,
      requiredPermissions: { dataStores },
    });

    expect(result.credentials).toBeNull();
    expect(result.error).toMatch(/session policy/i);
    expect(result.error).toMatch(/2,?048/);
    expect(assumeInputs()).toHaveLength(0);
    expect(putInputs()).toHaveLength(0);
  });

  it("never falls back to an unbound assume when STS rejects the session policy", async () => {
    // Skip the retry delays (2 s, 4 s, 8 s); every attempt still reaches STS.
    jest
      .spyOn(PolicyManager.prototype, "retryWithBackoff")
      .mockImplementation(async (fn: () => Promise<unknown>) => {
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            return await fn();
          } catch (error) {
            if (attempt === 2) throw error;
          }
        }
      });
    sts.on(AssumeRoleCommand).rejects(
      Object.assign(new Error("packed policy too large"), {
        name: "PackedPolicyTooLargeException",
      }),
    );

    const result = await handler({
      agentId: AGENT,
      org: ORG,
      requiredPermissions: { dataStores: ["ds-1"] },
    });

    expect(result.credentials).toBeNull();
    expect(result.error).toBeDefined();
    const assumes = assumeInputs();
    expect(assumes.length).toBeGreaterThan(0);
    for (const input of assumes) {
      expect(typeof input.Policy).toBe("string");
    }
  });
});
