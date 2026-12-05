/**
 * CIT-477: validateImportDescriptor enforces the AGENTCORE_RUNTIME invoke
 * identity rules when it is told who the caller is, and rejects a client-
 * supplied platform-target approval marker unconditionally.
 */
import { validateImportDescriptor } from "../agent-config-resolver";

const PLATFORM = "111122223333";
const CUSTOMER = "999988887777";
const REGION = "ap-southeast-2";
const runtimeArn = (account: string, region = REGION) =>
  `arn:aws:bedrock-agentcore:${region}:${account}:runtime/rt-1`;
const roleArn = (account: string) =>
  `arn:aws:iam::${account}:role/CitadelInvoke`;

function descriptor(
  invocation: Record<string, unknown> = {},
  top: Record<string, unknown> = {},
) {
  return {
    invocation: {
      protocol: "AGENTCORE_RUNTIME",
      target: runtimeArn(CUSTOMER),
      auth: { mode: "SIGV4" },
      mode: "sync",
      ...invocation,
    },
    origin: {
      substrate: "agentcore_runtime",
      discoveredAt: "2026-12-02T00:00:00.000Z",
      ownership: "external",
    },
    ...top,
  };
}

const asArchitect = { isAdmin: false };
const asAdmin = { isAdmin: true };

beforeEach(() => {
  process.env.ACCOUNT_ID = PLATFORM;
  process.env.AWS_REGION = REGION;
});

describe("validateImportDescriptor: AGENTCORE_RUNTIME invoke identity", () => {
  it("accepts a non-admin descriptor with a matching cross-account role (nested roleArn)", () => {
    const r = validateImportDescriptor(
      descriptor({ roleArn: roleArn(CUSTOMER) }),
      asArchitect,
    );
    expect(r.valid).toBe(true);
    expect(r.platformTargetApproved).toBeFalsy();
  });

  it("accepts a non-admin descriptor with a matching cross-account role (flat invocationRoleArn)", () => {
    const r = validateImportDescriptor(
      descriptor({}, { invocationRoleArn: roleArn(CUSTOMER) }),
      asArchitect,
    );
    expect(r.valid).toBe(true);
  });

  it("prefers the flat invocationRoleArn over a nested one, as the import stamps it", () => {
    const r = validateImportDescriptor(
      descriptor(
        { roleArn: roleArn(CUSTOMER) },
        { invocationRoleArn: roleArn("222222222222") },
      ),
      asArchitect,
    );
    expect(r.valid).toBe(false);
    expect(r.errors.join(" ")).toMatch(/does not match/);
  });

  it("refuses a non-admin runtime import with no role", () => {
    const r = validateImportDescriptor(
      descriptor({ target: runtimeArn(PLATFORM) }),
      asArchitect,
    );
    expect(r.valid).toBe(false);
    expect(r.errors.join(" ")).toMatch(/invoke role/i);
    expect(r.platformTargetApproved).toBeFalsy();
  });

  it("refuses a role whose account differs from the runtime ARN's account", () => {
    const r = validateImportDescriptor(
      descriptor({
        target: runtimeArn(PLATFORM),
        roleArn: roleArn(CUSTOMER),
      }),
      asArchitect,
    );
    expect(r.valid).toBe(false);
  });

  it("refuses a runtime in another region than the deployment's", () => {
    const r = validateImportDescriptor(
      descriptor({
        target: runtimeArn(CUSTOMER, "us-east-1"),
        roleArn: roleArn(CUSTOMER),
      }),
      asArchitect,
    );
    expect(r.valid).toBe(false);
    expect(r.errors.join(" ")).toMatch(/region/i);
  });

  it("refuses a target that is not a runtime ARN, naming the field", () => {
    const r = validateImportDescriptor(
      descriptor({ target: "some-runtime", roleArn: roleArn(CUSTOMER) }),
      asArchitect,
    );
    expect(r.valid).toBe(false);
    expect(r.errors.some((e) => e.includes("invocation.target"))).toBe(true);
  });

  it("lets an admin import a platform-account runtime without a role and reports the approval", () => {
    const r = validateImportDescriptor(
      descriptor({ target: runtimeArn(PLATFORM) }),
      asAdmin,
    );
    expect(r.valid).toBe(true);
    expect(r.platformTargetApproved).toBe(true);
  });

  it("refuses an admin import of a customer-account runtime without a role", () => {
    const r = validateImportDescriptor(descriptor(), asAdmin);
    expect(r.valid).toBe(false);
    expect(r.platformTargetApproved).toBeFalsy();
  });

  it("does not apply the identity rules when no caller is given (manifest candidates)", () => {
    const r = validateImportDescriptor(descriptor());
    expect(r.valid).toBe(true);
    expect(r.platformTargetApproved).toBeFalsy();
  });

  it("does not apply the runtime rules to protocols that never use the platform identity", () => {
    // LAMBDA_INVOKE and BEDROCK_AGENT have their own identity rules (CIT-487):
    // agent-config-resolver-import-descriptor-invoke-identity.test.ts.
    const r = validateImportDescriptor(
      descriptor({
        protocol: "HTTP_ENDPOINT",
        target: "https://agent.example.com/invoke",
        auth: { mode: "NONE" },
      }),
      asArchitect,
    );
    expect(r.valid).toBe(true);
  });
});

describe("validateImportDescriptor: client-supplied approval marker", () => {
  const marker = {
    target: runtimeArn(PLATFORM),
    approvedBy: "admin-1",
    approvedAt: "2026-12-02T00:00:00.000Z",
  };

  it.each([
    ["no caller", undefined],
    ["an architect", asArchitect],
    ["an admin", asAdmin],
  ])("is rejected for %s", (_label, caller) => {
    const r = validateImportDescriptor(
      descriptor({
        target: runtimeArn(PLATFORM),
        roleArn: roleArn(CUSTOMER),
        platformTargetApproval: marker,
      }),
      caller,
    );
    expect(r.valid).toBe(false);
    expect(
      r.errors.some((e) => e.includes("invocation.platformTargetApproval")),
    ).toBe(true);
  });

  it("is rejected on any protocol, not only AGENTCORE_RUNTIME", () => {
    const r = validateImportDescriptor(
      descriptor({
        protocol: "LAMBDA_INVOKE",
        target: `arn:aws:lambda:${REGION}:${PLATFORM}:function:f`,
        platformTargetApproval: true,
      }),
      asAdmin,
    );
    expect(r.valid).toBe(false);
  });
});
