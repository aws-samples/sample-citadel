/**
 * CIT-477: an AGENTCORE_RUNTIME import must not be able to make the platform
 * identity invoke an arbitrary runtime ARN.
 *
 * Import rules (evaluateAgentCoreRuntimeImport):
 *   - a non-admin must supply a CROSS-ACCOUNT invoke role whose account equals
 *     the runtime ARN's account, and the ARN region must equal the role's
 *     region (when the role ARN carries one) or the deployment's region;
 *   - an admin may import a platform-account runtime without a role, which
 *     earns the server-stamped approval marker;
 *   - nobody can import a runtime in another account without a role.
 *
 * Invoke rules (authorizeAgentCoreRuntimeInvoke): vended credentials, or a
 * valid server-stamped approval for exactly this target, or - for records that
 * predate the marker - the legacy window (env cutoff + metric).
 */
const mockEmitMetrics = jest.fn();
jest.mock("../emf", () => ({
  __esModule: true,
  emitMetrics: (...a: unknown[]) => mockEmitMetrics(...a),
}));

import {
  AGENTCORE_LEGACY_CUTOFF_ENV,
  AGENTCORE_LEGACY_PLATFORM_INVOKE_METRIC,
  AGENTCORE_IDENTITY_METRIC_NAMESPACE,
  AgentCoreRuntimeIdentityError,
  authorizeAgentCoreRuntimeInvoke,
  evaluateAgentCoreRuntimeImport,
  hasValidPlatformTargetApproval,
  parseAgentCoreRuntimeArn,
  stampPlatformTargetApproval,
} from "../agentcore-runtime-identity";
import type { AgentInvocationBlock } from "../../services/registry-service";

const PLATFORM = "111122223333";
const CUSTOMER = "999988887777";
const REGION = "ap-southeast-2";

const arn = (account: string, region = REGION, id = "rt-abc123") =>
  `arn:aws:bedrock-agentcore:${region}:${account}:runtime/${id}`;
const role = (account: string) => `arn:aws:iam::${account}:role/CitadelInvoke`;

function block(
  overrides: Partial<AgentInvocationBlock> = {},
): AgentInvocationBlock {
  return {
    protocol: "AGENTCORE_RUNTIME",
    target: arn(PLATFORM),
    auth: { mode: "SIGV4" },
    mode: "sync",
    ...overrides,
  };
}

function evalImport(
  invocation: { target: unknown; roleArn?: string },
  isAdmin: boolean,
  platformAccountId: string | null = PLATFORM,
) {
  return evaluateAgentCoreRuntimeImport({
    invocation,
    isAdmin,
    platformAccountId: platformAccountId ?? undefined,
    deploymentRegion: REGION,
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env[AGENTCORE_LEGACY_CUTOFF_ENV];
});

describe("parseAgentCoreRuntimeArn", () => {
  it("parses a well-formed runtime ARN", () => {
    expect(parseAgentCoreRuntimeArn(arn(CUSTOMER, "us-east-1"))).toEqual({
      partition: "aws",
      region: "us-east-1",
      account: CUSTOMER,
      runtimeId: "rt-abc123",
    });
  });

  it.each([
    ["not a string", 42],
    ["empty", ""],
    ["a URL", "https://example.com/runtime"],
    ["another service", `arn:aws:lambda:${REGION}:${PLATFORM}:function:f`],
    [
      "a non-runtime agentcore resource",
      `arn:aws:bedrock-agentcore:${REGION}:${PLATFORM}:gateway/gw`,
    ],
    [
      "empty runtime id",
      `arn:aws:bedrock-agentcore:${REGION}:${PLATFORM}:runtime/`,
    ],
    ["empty account", `arn:aws:bedrock-agentcore:${REGION}::runtime/rt`],
    [
      "non-numeric account",
      `arn:aws:bedrock-agentcore:${REGION}:acct:runtime/rt`,
    ],
    ["empty region", `arn:aws:bedrock-agentcore::${PLATFORM}:runtime/rt`],
  ])("rejects %s", (_label, value) => {
    expect(parseAgentCoreRuntimeArn(value)).toBeNull();
  });
});

describe("evaluateAgentCoreRuntimeImport: non-admin", () => {
  it("accepts a cross-account role whose account matches the runtime ARN, in the deployment region", () => {
    const r = evalImport(
      { target: arn(CUSTOMER), roleArn: role(CUSTOMER) },
      false,
    );
    expect(r).toEqual({ errors: [], platformApproved: false });
  });

  it("refuses a platform-account runtime with no role", () => {
    const r = evalImport({ target: arn(PLATFORM) }, false);
    expect(r.platformApproved).toBe(false);
    expect(r.errors.join(" ")).toMatch(/invoke role/i);
  });

  it("refuses a customer-account runtime with no role", () => {
    const r = evalImport({ target: arn(CUSTOMER) }, false);
    expect(r.errors.length).toBeGreaterThan(0);
    expect(r.platformApproved).toBe(false);
  });

  it("refuses when the role account differs from the runtime ARN account", () => {
    const r = evalImport(
      { target: arn(PLATFORM), roleArn: role(CUSTOMER) },
      false,
    );
    expect(r.errors.join(" ")).toMatch(/does not match/i);
    expect(r.platformApproved).toBe(false);
  });

  it("refuses a role that lives in the platform account (it is never vended)", () => {
    const r = evalImport(
      { target: arn(PLATFORM), roleArn: role(PLATFORM) },
      false,
    );
    expect(r.errors.length).toBeGreaterThan(0);
    expect(r.platformApproved).toBe(false);
  });

  it("refuses when the platform account is unknown (fail closed)", () => {
    const r = evalImport(
      { target: arn(CUSTOMER), roleArn: role(CUSTOMER) },
      false,
      null,
    );
    expect(r.errors.length).toBeGreaterThan(0);
    expect(r.platformApproved).toBe(false);
  });

  it("refuses a runtime ARN outside the deployment region when the role ARN carries no region", () => {
    const r = evalImport(
      { target: arn(CUSTOMER, "us-east-1"), roleArn: role(CUSTOMER) },
      false,
    );
    expect(r.errors.join(" ")).toMatch(/region/i);
  });

  it("accepts a runtime in the role's own region when the role ARN carries one", () => {
    const r = evalImport(
      {
        target: arn(CUSTOMER, "us-east-1"),
        roleArn: `arn:aws:iam:us-east-1:${CUSTOMER}:role/CitadelInvoke`,
      },
      false,
    );
    expect(r.errors).toEqual([]);
  });

  it("refuses a runtime outside the role's region when the role ARN carries one", () => {
    const r = evalImport(
      {
        target: arn(CUSTOMER, REGION),
        roleArn: `arn:aws:iam:us-east-1:${CUSTOMER}:role/CitadelInvoke`,
      },
      false,
    );
    expect(r.errors.join(" ")).toMatch(/region/i);
  });

  it("refuses a target that is not an AgentCore runtime ARN", () => {
    const r = evalImport(
      {
        target: `arn:aws:lambda:${REGION}:${CUSTOMER}:function:f`,
        roleArn: role(CUSTOMER),
      },
      false,
    );
    expect(r.errors.join(" ")).toMatch(/runtime ARN/i);
  });

  it("refuses a role value that is not an ARN", () => {
    const r = evalImport(
      { target: arn(CUSTOMER), roleArn: "not-an-arn" },
      false,
    );
    expect(r.errors.length).toBeGreaterThan(0);
  });
});

describe("evaluateAgentCoreRuntimeImport: admin", () => {
  it("approves a platform-account runtime with no role", () => {
    const r = evalImport({ target: arn(PLATFORM) }, true);
    expect(r).toEqual({ errors: [], platformApproved: true });
  });

  it("approves a platform-account runtime even outside the deployment region", () => {
    const r = evalImport({ target: arn(PLATFORM, "us-east-1") }, true);
    expect(r).toEqual({ errors: [], platformApproved: true });
  });

  it("refuses a customer-account runtime with no role", () => {
    const r = evalImport({ target: arn(CUSTOMER) }, true);
    expect(r.errors.join(" ")).toMatch(/invoke role/i);
    expect(r.platformApproved).toBe(false);
  });

  it("refuses to approve anything when the platform account is unknown", () => {
    const r = evalImport({ target: arn(PLATFORM) }, true, null);
    expect(r.errors.length).toBeGreaterThan(0);
    expect(r.platformApproved).toBe(false);
  });

  it("applies the non-admin rules to a cross-account role and does not approve", () => {
    const ok = evalImport(
      { target: arn(CUSTOMER), roleArn: role(CUSTOMER) },
      true,
    );
    expect(ok).toEqual({ errors: [], platformApproved: false });
    const bad = evalImport(
      { target: arn(PLATFORM), roleArn: role(CUSTOMER) },
      true,
    );
    expect(bad.errors.length).toBeGreaterThan(0);
  });

  it("approves a platform-account runtime when the admin also names a same-account role", () => {
    const r = evalImport(
      { target: arn(PLATFORM), roleArn: role(PLATFORM) },
      true,
    );
    expect(r).toEqual({ errors: [], platformApproved: true });
  });
});

describe("platform target approval marker", () => {
  it("stamps approver, time and the exact target", () => {
    const inv = block();
    stampPlatformTargetApproval(
      inv,
      "admin-1",
      new Date("2026-12-02T00:00:00Z"),
    );
    expect(inv.platformTargetApproval).toEqual({
      target: arn(PLATFORM),
      approvedBy: "admin-1",
      approvedAt: "2026-12-02T00:00:00.000Z",
    });
  });

  it("is valid for the stamped target in the platform account", () => {
    const inv = block();
    stampPlatformTargetApproval(inv, "admin-1");
    expect(hasValidPlatformTargetApproval(inv, PLATFORM)).toBe(true);
  });

  it("is not valid when the target was changed after stamping", () => {
    const inv = block();
    stampPlatformTargetApproval(inv, "admin-1");
    inv.target = arn(PLATFORM, REGION, "someone-elses-runtime");
    expect(hasValidPlatformTargetApproval(inv, PLATFORM)).toBe(false);
  });

  it("is not valid when the target is outside the platform account", () => {
    const inv = block({ target: arn(CUSTOMER) });
    stampPlatformTargetApproval(inv, "admin-1");
    expect(hasValidPlatformTargetApproval(inv, PLATFORM)).toBe(false);
  });

  it("is not valid when the platform account is unknown", () => {
    const inv = block();
    stampPlatformTargetApproval(inv, "admin-1");
    expect(hasValidPlatformTargetApproval(inv, undefined)).toBe(false);
    expect(hasValidPlatformTargetApproval(inv, "")).toBe(false);
  });

  it.each([
    ["absent", undefined],
    ["a boolean", true],
    ["a string", "approved"],
    [
      "missing approvedBy",
      { target: arn(PLATFORM), approvedAt: "2026-12-02T00:00:00Z" },
    ],
    ["missing approvedAt", { target: arn(PLATFORM), approvedBy: "admin-1" }],
    [
      "empty approvedBy",
      {
        target: arn(PLATFORM),
        approvedBy: " ",
        approvedAt: "2026-12-02T00:00:00Z",
      },
    ],
  ])("is not valid when the marker is %s", (_label, marker) => {
    const inv = block();
    (inv as unknown as Record<string, unknown>).platformTargetApproval = marker;
    expect(hasValidPlatformTargetApproval(inv, PLATFORM)).toBe(false);
  });
});

describe("authorizeAgentCoreRuntimeInvoke", () => {
  const authorize = (
    invocation: AgentInvocationBlock,
    hasVendedCredentials: boolean,
    now?: number,
  ) =>
    authorizeAgentCoreRuntimeInvoke({
      invocation,
      hasVendedCredentials,
      platformAccountId: PLATFORM,
      now,
    });

  it("allows vended credentials without any marker and emits nothing", () => {
    expect(authorize(block({ target: arn(CUSTOMER) }), true)).toBe("vended");
    expect(mockEmitMetrics).not.toHaveBeenCalled();
  });

  it("allows the platform identity for a valid approval marker and emits nothing", () => {
    const inv = block();
    stampPlatformTargetApproval(inv, "admin-1");
    expect(authorize(inv, false)).toBe("platform-approved");
    expect(mockEmitMetrics).not.toHaveBeenCalled();
  });

  it("refuses a no-credentials, no-marker invoke once the legacy cutoff has passed", () => {
    process.env[AGENTCORE_LEGACY_CUTOFF_ENV] = "2020-01-01T00:00:00Z";
    expect(() => authorize(block({ target: arn(CUSTOMER) }), false)).toThrow(
      AgentCoreRuntimeIdentityError,
    );
    expect(mockEmitMetrics).not.toHaveBeenCalled();
  });

  it("tells the operator how to fix a refused record", () => {
    process.env[AGENTCORE_LEGACY_CUTOFF_ENV] = "2020-01-01T00:00:00Z";
    expect(() => authorize(block(), false)).toThrow(/re-import/i);
  });

  it("refuses when the marker belongs to a different target, even in the legacy window", () => {
    // A present-but-invalid marker is tampering, not a legacy record.
    const inv = block({ target: arn(PLATFORM, REGION, "other") });
    stampPlatformTargetApproval(inv, "admin-1");
    inv.target = arn(PLATFORM, REGION, "swapped");
    expect(() => authorize(inv, false)).toThrow(AgentCoreRuntimeIdentityError);
  });

  it("refuses a legacy record with the cutoff unset (refused by default) and counts nothing", () => {
    expect(() => authorize(block({ target: arn(CUSTOMER) }), false)).toThrow(
      AgentCoreRuntimeIdentityError,
    );
    expect(mockEmitMetrics).not.toHaveBeenCalled();
  });

  it("refuses a legacy record with a blank cutoff", () => {
    process.env[AGENTCORE_LEGACY_CUTOFF_ENV] = "  ";
    expect(() => authorize(block({ target: arn(CUSTOMER) }), false)).toThrow(
      AgentCoreRuntimeIdentityError,
    );
  });

  it("allows a legacy record during a grace period (future cutoff) and counts it", () => {
    process.env[AGENTCORE_LEGACY_CUTOFF_ENV] = "2099-01-01T00:00:00Z";
    expect(authorize(block({ target: arn(CUSTOMER) }), false)).toBe("legacy");
    expect(mockEmitMetrics).toHaveBeenCalledTimes(1);
    expect(mockEmitMetrics).toHaveBeenCalledWith(
      expect.objectContaining({
        namespace: AGENTCORE_IDENTITY_METRIC_NAMESPACE,
        metrics: [
          expect.objectContaining({
            name: AGENTCORE_LEGACY_PLATFORM_INVOKE_METRIC,
            value: 1,
          }),
        ],
      }),
    );
  });

  it("refuses a legacy record once the cutoff is in the past", () => {
    process.env[AGENTCORE_LEGACY_CUTOFF_ENV] = "2020-01-01T00:00:00Z";
    expect(() => authorize(block(), false)).toThrow(
      AgentCoreRuntimeIdentityError,
    );
  });

  it("refuses on an unparseable cutoff and warns once", () => {
    const warn = jest
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);
    process.env[AGENTCORE_LEGACY_CUTOFF_ENV] = "next tuesday";
    expect(() => authorize(block(), false)).toThrow(
      AgentCoreRuntimeIdentityError,
    );
    expect(warn).toHaveBeenCalledTimes(1);
    expect(mockEmitMetrics).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("honours an injected clock for the cutoff boundary", () => {
    process.env[AGENTCORE_LEGACY_CUTOFF_ENV] = "2027-03-01T00:00:00Z";
    const before = Date.parse("2027-02-28T23:59:59Z");
    const after = Date.parse("2027-03-01T00:00:00Z");
    expect(authorize(block(), false, before)).toBe("legacy");
    expect(() => authorize(block(), false, after)).toThrow(
      AgentCoreRuntimeIdentityError,
    );
  });
});
