/**
 * A cross-account AssumeRole hop MUST carry a non-blank ExternalId
 * (confused-deputy guard). In-account hops are unchanged: ExternalId is only
 * forwarded when supplied and never required.
 */
import {
  STSClient,
  GetCallerIdentityCommand,
  AssumeRoleCommand,
} from "@aws-sdk/client-sts";
import { IAMClient } from "@aws-sdk/client-iam";
import { mockClient } from "aws-sdk-client-mock";
import { PolicyManager } from "../policy-manager";

// These tests cover the external-id rules, not the trust guard (see
// policy-manager.trust-guard.test.ts).
const allowAllTrust = async (): Promise<void> => undefined;

const iamMock = mockClient(IAMClient);
const stsMock = mockClient(STSClient);

const ACCOUNT = "123456789012";
const OTHER_ACCOUNT = "222233334444";
const EXTERNAL_ID = "citadel-ext-abc123";
const CROSS_ARN = `arn:aws:iam::${OTHER_ACCOUNT}:role/CustomerInvokeRole`;
const SAME_ACCOUNT_ARN = `arn:aws:iam::${ACCOUNT}:role/HealthMonitorRole`;

const CROSS_ERROR = /Cross-account imports require an externalId/;

function assumeCalls() {
  return stsMock.commandCalls(AssumeRoleCommand);
}

describe("PolicyManager.assumeScopedRole: external id required on cross-account hops", () => {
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
  });

  it("rejects a cross-account hop 1 with no externalId, before any AssumeRole call", async () => {
    await expect(
      new PolicyManager(undefined, undefined, allowAllTrust).assumeScopedRole(
        "agent-1",
        ACCOUNT,
        "agent",
        CROSS_ARN,
      ),
    ).rejects.toThrow(CROSS_ERROR);
    expect(assumeCalls()).toHaveLength(0);
  });

  it.each([
    ["empty", ""],
    ["whitespace", "   "],
  ])(
    "rejects a cross-account hop 1 with a %s externalId",
    async (_label, blank) => {
      await expect(
        new PolicyManager(undefined, undefined, allowAllTrust).assumeScopedRole(
          "agent-1",
          ACCOUNT,
          "agent",
          CROSS_ARN,
          blank,
        ),
      ).rejects.toThrow(CROSS_ERROR);
      expect(assumeCalls()).toHaveLength(0);
    },
  );

  it("passes ExternalId on both hops of a cross-account assume", async () => {
    await new PolicyManager(
      undefined,
      undefined,
      allowAllTrust,
    ).assumeScopedRole("agent-1", ACCOUNT, "agent", CROSS_ARN, EXTERNAL_ID);

    const calls = assumeCalls();
    expect(calls).toHaveLength(2);
    expect(calls[0].args[0].input.RoleArn).toBe(CROSS_ARN);
    for (const call of calls) {
      expect(call.args[0].input.ExternalId).toBe(EXTERNAL_ID);
    }
  });

  it("rejects a hop 2 into a different account than the caller when no externalId is supplied", async () => {
    // Hop 1 target (customer account) is in-account relative to hop 2 only when
    // the scoped role lives there; here the scoped role is in the platform
    // account, so hop 2 crosses accounts and needs the external id too.
    await expect(
      new PolicyManager(undefined, undefined, allowAllTrust).assumeScopedRole(
        "agent-1",
        OTHER_ACCOUNT,
        "agent",
        SAME_ACCOUNT_ARN,
      ),
    ).rejects.toThrow(CROSS_ERROR);
    expect(assumeCalls()).toHaveLength(0);
  });

  it("leaves an in-account scoped assume unchanged: no externalId required, none sent", async () => {
    await new PolicyManager(
      undefined,
      undefined,
      allowAllTrust,
    ).assumeScopedRole("agent-2", ACCOUNT, "agent");

    const calls = assumeCalls();
    expect(calls).toHaveLength(1);
    expect("ExternalId" in (calls[0].args[0].input as object)).toBe(false);
  });

  it("leaves an in-account crossArn hop unchanged: no externalId required, none sent", async () => {
    await new PolicyManager(
      undefined,
      undefined,
      allowAllTrust,
    ).assumeScopedRole("agent-3", ACCOUNT, "agent", SAME_ACCOUNT_ARN);

    const calls = assumeCalls();
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect("ExternalId" in (call.args[0].input as object)).toBe(false);
    }
  });

  it("still forwards a supplied externalId on an in-account hop", async () => {
    await new PolicyManager(
      undefined,
      undefined,
      allowAllTrust,
    ).assumeScopedRole("agent-4", ACCOUNT, "agent", undefined, EXTERNAL_ID);

    expect(assumeCalls()[0].args[0].input.ExternalId).toBe(EXTERNAL_ID);
  });

  it("looks the caller account up once per PolicyManager instance", async () => {
    const pm = new PolicyManager(undefined, undefined, allowAllTrust);
    await pm.assumeScopedRole("a", ACCOUNT, "agent");
    await pm.assumeScopedRole("b", ACCOUNT, "agent");

    expect(stsMock.commandCalls(GetCallerIdentityCommand)).toHaveLength(1);
  });
});
