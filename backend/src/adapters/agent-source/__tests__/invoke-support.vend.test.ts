/**
 * TDD: vendImportCredentials — the shared cross-account credential-vend helper
 * the import resolver and the agent message handler call before they build an
 * adapter (Phase 2, agent-import). The PolicyManager is injected so these tests
 * never reach STS/IAM.
 */
import { vendImportCredentials } from "../invoke-support";
import type { PolicyManager } from "../../../utils/policy-manager";
import type { AgentInvocationBlock } from "../base";

const ROLE_ARN = "arn:aws:iam::222233334444:role/CustomerInvokeRole";
const EXTERNAL_ID = "citadel-ext-abc123";
const ACCOUNT = "222233334444";

function invocation(
  over: Partial<AgentInvocationBlock> = {},
): AgentInvocationBlock {
  return {
    protocol: "LAMBDA_INVOKE",
    target: "arn:aws:lambda:us-east-1:222233334444:function:agent",
    auth: { mode: "NONE" },
    mode: "sync",
    ...over,
  };
}

describe("vendImportCredentials", () => {
  it("assumes the cross-account role with the externalId + account and maps the creds", async () => {
    const assumeScopedRole = jest.fn().mockResolvedValue({
      accessKeyId: "AKIA",
      secretAccessKey: "SECRET",
      sessionToken: "TOKEN",
      expiresAt: "2030-01-01T00:00:00.000Z",
    });
    const policyManager = { assumeScopedRole } as unknown as PolicyManager;

    const creds = await vendImportCredentials(
      invocation({
        roleArn: ROLE_ARN,
        externalId: EXTERNAL_ID,
        account: ACCOUNT,
      }),
      { policyManager },
    );

    expect(assumeScopedRole).toHaveBeenCalledTimes(1);
    const args = assumeScopedRole.mock.calls[0];
    // The target account (2nd positional), the cross-account role, and the
    // externalId are all forwarded to assumeScopedRole.
    expect(args[1]).toBe(ACCOUNT);
    expect(args).toContain(ROLE_ARN);
    expect(args).toContain(EXTERNAL_ID);

    expect(creds).toEqual({
      roleArn: ROLE_ARN,
      expiresAt: "2030-01-01T00:00:00.000Z",
      accessKeyId: "AKIA",
      secretAccessKey: "SECRET",
      sessionToken: "TOKEN",
    });
  });

  it("forwards an absent externalId as undefined (still assumes the role)", async () => {
    const assumeScopedRole = jest.fn().mockResolvedValue({
      accessKeyId: "AKIA",
      secretAccessKey: "SECRET",
      sessionToken: "TOKEN",
    });
    const policyManager = { assumeScopedRole } as unknown as PolicyManager;

    await vendImportCredentials(
      invocation({ roleArn: ROLE_ARN, account: ACCOUNT }),
      { policyManager },
    );

    expect(assumeScopedRole).toHaveBeenCalledTimes(1);
    // externalId is the fifth positional argument and must be undefined here.
    const args = assumeScopedRole.mock.calls[0];
    expect(args[4]).toBeUndefined();
  });

  it("returns minimal credentials and does NOT assume when no roleArn is configured", async () => {
    const assumeScopedRole = jest.fn();
    const policyManager = { assumeScopedRole } as unknown as PolicyManager;

    const creds = await vendImportCredentials(invocation(), { policyManager });

    expect(assumeScopedRole).not.toHaveBeenCalled();
    expect(creds).toEqual({});
  });
});

describe("vendImportCredentials: cross-account trust-guard context (CIT-573)", () => {
  const ANALYSIS = "arn:aws:iam::222233334444:role/CitadelAnalysis";

  function pm() {
    const assumeScopedRole = jest.fn().mockResolvedValue({
      accessKeyId: "AKIA",
      secretAccessKey: "SECRET",
      sessionToken: "TOKEN",
    });
    return {
      assumeScopedRole,
      policyManager: { assumeScopedRole } as unknown as PolicyManager,
    };
  }

  it("passes the hop, the organisation and the invocation's analysis role", async () => {
    const { assumeScopedRole, policyManager } = pm();
    await vendImportCredentials(
      invocation({
        roleArn: ROLE_ARN,
        externalId: EXTERNAL_ID,
        analysisRoleArn: ANALYSIS,
      }),
      { policyManager, hop: "import-test", org: "Acme" },
    );
    expect(assumeScopedRole.mock.calls[0][5]).toEqual({
      hop: "import-test",
      org: "Acme",
      analysisRoleArn: ANALYSIS,
    });
  });

  it("defaults the hop to import-invoke and leaves org and analysis role unset", async () => {
    const { assumeScopedRole, policyManager } = pm();
    await vendImportCredentials(
      invocation({ roleArn: ROLE_ARN, externalId: EXTERNAL_ID }),
      { policyManager },
    );
    expect(assumeScopedRole.mock.calls[0][5]).toEqual({
      hop: "import-invoke",
      org: undefined,
      analysisRoleArn: undefined,
    });
  });
});
