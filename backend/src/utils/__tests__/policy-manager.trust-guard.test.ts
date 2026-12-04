/**
 * CIT-573 slice 1: PolicyManager.assumeScopedRole runs the cross-account trust
 * guard BEFORE the first AssumeRole of a cross-account hop, and a refusal stops
 * the assume.
 */
import {
  STSClient,
  GetCallerIdentityCommand,
  AssumeRoleCommand,
} from "@aws-sdk/client-sts";
import { IAMClient } from "@aws-sdk/client-iam";
import { mockClient } from "aws-sdk-client-mock";
import { PolicyManager } from "../policy-manager";
import { CrossAccountTrustError } from "../cross-account-trust-guard";

const iamMock = mockClient(IAMClient);
const stsMock = mockClient(STSClient);

const ACCOUNT = "123456789012";
const OTHER_ACCOUNT = "222233334444";
const EXTERNAL_ID = "citadel-ext-abc123";
const CROSS_ARN = `arn:aws:iam::${OTHER_ACCOUNT}:role/CustomerRole`;
const ANALYSIS_ARN = `arn:aws:iam::${OTHER_ACCOUNT}:role/CitadelAnalysis`;

const assumeCalls = () => stsMock.commandCalls(AssumeRoleCommand);

describe("PolicyManager.assumeScopedRole: cross-account trust guard", () => {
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

  it("runs the guard before the first AssumeRole, with the hop context, target and id", async () => {
    const order: string[] = [];
    const guard = jest.fn(async () => {
      order.push(`guard (assumes so far: ${assumeCalls().length})`);
    });
    await new PolicyManager(undefined, undefined, guard).assumeScopedRole(
      "ds-1",
      ACCOUNT,
      "datastore",
      CROSS_ARN,
      EXTERNAL_ID,
      { hop: "datastore", org: "Acme", analysisRoleArn: ANALYSIS_ARN },
    );
    expect(guard).toHaveBeenCalledTimes(1);
    expect(guard).toHaveBeenCalledWith(
      { hop: "datastore", org: "Acme", analysisRoleArn: ANALYSIS_ARN },
      CROSS_ARN,
      EXTERNAL_ID,
    );
    expect(order).toEqual(["guard (assumes so far: 0)"]);
    expect(assumeCalls()).toHaveLength(2);
  });

  it("makes no AssumeRole call when the guard refuses", async () => {
    const guard = jest.fn(async () => {
      throw new CrossAccountTrustError(CROSS_ARN, [
        `no-externalid-condition: ${CROSS_ARN}`,
      ]);
    });
    await expect(
      new PolicyManager(undefined, undefined, guard).assumeScopedRole(
        "ds-1",
        ACCOUNT,
        "datastore",
        CROSS_ARN,
        EXTERNAL_ID,
        { hop: "datastore", org: "Acme" },
      ),
    ).rejects.toThrow(CrossAccountTrustError);
    expect(assumeCalls()).toHaveLength(0);
  });

  it("does not run the guard when there is no cross-account role to assume", async () => {
    const guard = jest.fn(async () => undefined);
    await new PolicyManager(undefined, undefined, guard).assumeScopedRole(
      "ds-1",
      ACCOUNT,
      "datastore",
    );
    expect(guard).not.toHaveBeenCalled();
  });

  it("still rejects a missing external id before the guard runs", async () => {
    const guard = jest.fn(async () => undefined);
    await expect(
      new PolicyManager(undefined, undefined, guard).assumeScopedRole(
        "ds-1",
        ACCOUNT,
        "datastore",
        CROSS_ARN,
        undefined,
        { hop: "datastore", org: "Acme" },
      ),
    ).rejects.toThrow(/require an externalId/);
    expect(guard).not.toHaveBeenCalled();
  });

  it.each([
    ["datastore", "datastore"],
    ["agent", "import-invoke"],
  ] as const)(
    "defaults the hop for scope %s to %s when the caller names none",
    async (scope, hop) => {
      const guard = jest.fn(async () => undefined);
      await new PolicyManager(undefined, undefined, guard).assumeScopedRole(
        "x-1",
        ACCOUNT,
        scope,
        CROSS_ARN,
        EXTERNAL_ID,
      );
      expect(guard).toHaveBeenCalledWith(
        { hop, org: undefined, analysisRoleArn: undefined },
        CROSS_ARN,
        EXTERNAL_ID,
      );
    },
  );
});
