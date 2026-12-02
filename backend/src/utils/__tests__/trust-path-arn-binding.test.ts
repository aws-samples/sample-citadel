/**
 * The trust-path attestation must be bound to the invoke-role ARN recorded on
 * the import record. IAM resolves a role by NAME inside whichever account the
 * client runs in, so an operator who points the analysis at an account that
 * holds a decoy role with the same name could forge a passing attestation.
 *
 * With `bindRoleArn: true`, computeTrustPath compares the ARN IAM returns with
 * the recorded ARN, refuses on any difference, reads no policy of a role it
 * refused, and reports the pair it compared.
 *
 * The IAM client is a hand-rolled stub, so no test reaches live AWS.
 */
import {
  GetRoleCommand,
  GetRolePolicyCommand,
  IAMClient,
  ListAttachedRolePoliciesCommand,
  ListRolePoliciesCommand,
} from "@aws-sdk/client-iam";
import { computeTrustPath, fetchTrustPathHop } from "../trust-path";

const RECORDED_ARN = "arn:aws:iam::123456789012:role/imported-agent-role";
const DECOY_ARN = "arn:aws:iam::999999999999:role/imported-agent-role";

const TRUST = JSON.stringify({
  Statement: [
    {
      Effect: "Allow",
      Principal: { AWS: "arn:aws:iam::111111111111:root" },
      Action: "sts:AssumeRole",
    },
  ],
});

/** An IAM stub whose GetRole answers with `returnedArn` (undefined: no Arn). */
function iamReturning(returnedArn: string | undefined): {
  client: IAMClient;
  send: jest.Mock;
} {
  const send = jest.fn(async (command: unknown) => {
    if (command instanceof GetRoleCommand) {
      return {
        Role: {
          ...(returnedArn !== undefined ? { Arn: returnedArn } : {}),
          AssumeRolePolicyDocument: encodeURIComponent(TRUST),
        },
      };
    }
    if (command instanceof ListRolePoliciesCommand) {
      return { PolicyNames: [], IsTruncated: false };
    }
    if (command instanceof ListAttachedRolePoliciesCommand) {
      return { AttachedPolicies: [], IsTruncated: false };
    }
    if (command instanceof GetRolePolicyCommand) {
      throw Object.assign(new Error("NoSuchEntity"), { name: "NoSuchEntity" });
    }
    throw new Error(
      `unexpected command ${(command as object).constructor.name}`,
    );
  });
  return { client: { send } as unknown as IAMClient, send };
}

function commandsOf(send: jest.Mock): string[] {
  return send.mock.calls.map(
    (c) => (c[0] as { constructor: { name: string } }).constructor.name,
  );
}

describe("fetchTrustPathHop — requireArnMatch", () => {
  let warnSpy: jest.SpyInstance;
  beforeEach(() => {
    warnSpy = jest.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => warnSpy.mockRestore());

  it("accepts a role whose returned ARN equals the recorded ARN", async () => {
    const { client } = iamReturning(RECORDED_ARN);
    const out = await fetchTrustPathHop(
      client,
      RECORDED_ARN,
      "role",
      undefined,
      { requireArnMatch: true },
    );
    expect(out.roleFound).toBe(true);
    expect(out.arnMismatch).toBe(false);
    expect(out.resolvedRoleArn).toBe(RECORDED_ARN);
    expect(out.hop.trustPolicyPrincipals).toEqual([
      "arn:aws:iam::111111111111:root",
    ]);
  });

  it("refuses a same-named role that lives in another account and projects none of its data", async () => {
    const { client, send } = iamReturning(DECOY_ARN);
    const out = await fetchTrustPathHop(
      client,
      RECORDED_ARN,
      "role",
      undefined,
      { requireArnMatch: true },
    );
    expect(out.roleFound).toBe(false);
    expect(out.arnMismatch).toBe(true);
    expect(out.resolvedRoleArn).toBe(DECOY_ARN);
    expect(out.hop.trustPolicyPrincipals).toEqual([]);
    expect(out.hop.arn).toBe(RECORDED_ARN);
    expect(commandsOf(send)).toEqual(["GetRoleCommand"]);
  });

  it("refuses when IAM returns no ARN at all (fail closed)", async () => {
    const { client } = iamReturning(undefined);
    const out = await fetchTrustPathHop(
      client,
      RECORDED_ARN,
      "role",
      undefined,
      { requireArnMatch: true },
    );
    expect(out.arnMismatch).toBe(true);
    expect(out.resolvedRoleArn).toBeNull();
  });

  it("refuses a same-account role whose path differs from the recorded ARN", async () => {
    const { client } = iamReturning(
      "arn:aws:iam::123456789012:role/other/imported-agent-role",
    );
    const out = await fetchTrustPathHop(
      client,
      RECORDED_ARN,
      "role",
      undefined,
      { requireArnMatch: true },
    );
    expect(out.arnMismatch).toBe(true);
  });

  it("does not compare ARNs unless asked (datastore and UI callers are unchanged)", async () => {
    const { client } = iamReturning(DECOY_ARN);
    const out = await fetchTrustPathHop(client, RECORDED_ARN, "role");
    expect(out.roleFound).toBe(true);
    expect(out.arnMismatch).toBe(false);
  });
});

describe("computeTrustPath — bindRoleArn", () => {
  let warnSpy: jest.SpyInstance;
  beforeEach(() => {
    warnSpy = jest.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => warnSpy.mockRestore());

  const claims = { declared: false, actions: [], resources: [] };

  it("passes when the resolved role ARN equals the recorded ARN and reports the ARNs compared", async () => {
    const { client } = iamReturning(RECORDED_ARN);
    const tp = await computeTrustPath(RECORDED_ARN, {
      iamClient: client,
      bindRoleArn: true,
      attestFromIam: { claims },
    });
    expect(tp.findings).toEqual([]);
    expect(tp.clean).toBe(true);
    expect(tp.iam?.status).toBe("ok");
    expect(tp.roleArnBinding).toEqual({
      recordedRoleArn: RECORDED_ARN,
      resolvedRoleArn: RECORDED_ARN,
      matched: true,
    });
  });

  it("refuses a decoy role in another account: finding, not clean, no policy read", async () => {
    const { client, send } = iamReturning(DECOY_ARN);
    const tp = await computeTrustPath(RECORDED_ARN, {
      iamClient: client,
      bindRoleArn: true,
      attestFromIam: { claims },
    });
    expect(tp.clean).toBe(false);
    expect(tp.findings).toEqual([
      `role-arn-mismatch: recorded ${RECORDED_ARN}, resolved ${DECOY_ARN}`,
    ]);
    expect(tp.iam?.status).toBe("error");
    expect(tp.iam?.effective).toBeUndefined();
    expect(tp.roleArnBinding).toEqual({
      recordedRoleArn: RECORDED_ARN,
      resolvedRoleArn: DECOY_ARN,
      matched: false,
    });
    // Only GetRole ran: no policy of the refused role was read.
    expect(commandsOf(send)).toEqual(["GetRoleCommand"]);
  });

  it("refuses when the ARN comes back absent and says so in the finding", async () => {
    const { client } = iamReturning(undefined);
    const tp = await computeTrustPath(RECORDED_ARN, {
      iamClient: client,
      bindRoleArn: true,
      attestFromIam: { claims },
    });
    expect(tp.clean).toBe(false);
    expect(tp.findings).toEqual([
      `role-arn-mismatch: recorded ${RECORDED_ARN}, resolved <none>`,
    ]);
    expect(tp.roleArnBinding?.resolvedRoleArn).toBeNull();
  });

  it("leaves the result without a binding when bindRoleArn is not requested", async () => {
    const { client } = iamReturning(DECOY_ARN);
    const tp = await computeTrustPath(RECORDED_ARN, {
      iamClient: client,
      attestFromIam: { claims },
    });
    expect(tp.roleArnBinding).toBeUndefined();
    expect(tp.findings.some((f) => f.startsWith("role-arn-mismatch"))).toBe(
      false,
    );
  });
});
