/**
 * CIT-487: the CIT-477 invoke-identity rule, applied to LAMBDA_INVOKE and
 * BEDROCK_AGENT imports (AGENTCORE_RUNTIME is covered by
 * agentcore-runtime-identity.test.ts and shares this module).
 *
 * Import rules (evaluateImportInvokeIdentity):
 *   - a non-admin must supply a CROSS-ACCOUNT invoke role whose account equals
 *     the target's account, and the target's region must equal the role's
 *     region (when the role ARN carries one) or the deployment's region;
 *   - an admin may import a platform-account target without a role, which
 *     earns the server-stamped approval marker;
 *   - nobody can import another account's target without a role.
 *
 * Invoke rules (authorizeImportInvoke): vended credentials, or a valid
 * server-stamped approval for exactly this target, or - for records that
 * predate the marker - the legacy window (env cutoff + metric).
 */
const mockEmitMetrics = jest.fn();
jest.mock("../emf", () => ({
  __esModule: true,
  emitMetrics: (...a: unknown[]) => mockEmitMetrics(...a),
}));

import {
  AGENTCORE_LEGACY_CUTOFF_ENV,
  IMPORT_INVOKE_LEGACY_CUTOFF_ENV,
  IMPORT_LEGACY_PLATFORM_INVOKE_METRIC,
  HTTP_SIGV4_LEGACY_PLATFORM_INVOKE_METRIC,
  ImportInvokeIdentityError,
  allowRolelessHttpSigvDuringGrace,
  authorizeHttpSigv4Invoke,
  authorizeImportInvoke,
  evaluateImportInvokeIdentity,
  hasValidPlatformTargetApproval,
  isHttpSigv4Invocation,
  isImportInvokeProtocol,
  parseBedrockAgentHandle,
  parseLambdaFunctionArn,
  stampPlatformTargetApproval,
} from "../import-invoke-identity";
import type { AgentInvocationBlock } from "../../services/registry-service";

const PLATFORM = "111122223333";
const CUSTOMER = "999988887777";
const REGION = "ap-southeast-2";

const fn = (account: string, region = REGION, name = "agent-fn") =>
  `arn:aws:lambda:${region}:${account}:function:${name}`;
const alias = (account: string, region = REGION) =>
  `arn:aws:bedrock:${region}:${account}:agent-alias/AGENT12345/ALIAS12345`;
const role = (account: string) => `arn:aws:iam::${account}:role/CitadelInvoke`;
const HANDLE = "AGENT12345/ALIAS12345";

function lambdaBlock(
  overrides: Partial<AgentInvocationBlock> = {},
): AgentInvocationBlock {
  return {
    protocol: "LAMBDA_INVOKE",
    target: fn(PLATFORM),
    auth: { mode: "SIGV4" },
    mode: "sync",
    ...overrides,
  };
}

function bedrockBlock(
  overrides: Partial<AgentInvocationBlock> = {},
): AgentInvocationBlock {
  return {
    protocol: "BEDROCK_AGENT",
    target: HANDLE,
    auth: { mode: "SIGV4" },
    mode: "sync",
    ...overrides,
  };
}

type Claims = {
  target: unknown;
  roleArn?: string;
  account?: string;
  region?: string;
};

function lambdaImport(
  invocation: Claims,
  isAdmin: boolean,
  platformAccountId: string | null = PLATFORM,
) {
  return evaluateImportInvokeIdentity({
    protocol: "LAMBDA_INVOKE",
    invocation,
    isAdmin,
    platformAccountId: platformAccountId ?? undefined,
    deploymentRegion: REGION,
  });
}

function bedrockImport(
  invocation: Claims,
  isAdmin: boolean,
  origin: { sourceArn?: string; account?: string; region?: string } = {},
  platformAccountId: string | null = PLATFORM,
) {
  return evaluateImportInvokeIdentity({
    protocol: "BEDROCK_AGENT",
    invocation,
    origin,
    isAdmin,
    platformAccountId: platformAccountId ?? undefined,
    deploymentRegion: REGION,
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env[IMPORT_INVOKE_LEGACY_CUTOFF_ENV];
  delete process.env[AGENTCORE_LEGACY_CUTOFF_ENV];
});

describe("isImportInvokeProtocol", () => {
  it.each(["AGENTCORE_RUNTIME", "LAMBDA_INVOKE", "BEDROCK_AGENT"])(
    "covers %s",
    (p) => expect(isImportInvokeProtocol(p)).toBe(true),
  );
  it.each(["HTTP_ENDPOINT", "MCP", "A2A", "", undefined, 3])(
    "does not cover %p",
    (p) => expect(isImportInvokeProtocol(p)).toBe(false),
  );
});

describe("parseLambdaFunctionArn", () => {
  it("parses a function ARN, with and without a qualifier", () => {
    expect(parseLambdaFunctionArn(fn(CUSTOMER, "us-east-1", "f"))).toEqual({
      partition: "aws",
      region: "us-east-1",
      account: CUSTOMER,
      functionName: "f",
    });
    expect(parseLambdaFunctionArn(`${fn(CUSTOMER)}:live`)?.functionName).toBe(
      "agent-fn",
    );
  });

  it.each([
    ["not a string", 42],
    ["empty", ""],
    ["a bare function name", "my-function"],
    ["a partial ARN", `${CUSTOMER}:function:my-function`],
    [
      "another service",
      `arn:aws:bedrock-agentcore:${REGION}:${PLATFORM}:runtime/r`,
    ],
    ["a layer ARN", `arn:aws:lambda:${REGION}:${PLATFORM}:layer:l:1`],
    [
      "an empty function name",
      `arn:aws:lambda:${REGION}:${PLATFORM}:function:`,
    ],
    ["an empty account", `arn:aws:lambda:${REGION}::function:f`],
    ["a non-numeric account", `arn:aws:lambda:${REGION}:acct:function:f`],
    ["an empty region", `arn:aws:lambda::${PLATFORM}:function:f`],
  ])("rejects %s", (_label, value) => {
    expect(parseLambdaFunctionArn(value)).toBeNull();
  });
});

describe("parseBedrockAgentHandle", () => {
  it("parses <agentId>/<aliasId> and a bare agent id", () => {
    expect(parseBedrockAgentHandle(HANDLE)).toEqual({
      agentId: "AGENT12345",
      aliasId: "ALIAS12345",
    });
    expect(parseBedrockAgentHandle("AGENT12345")).toEqual({
      agentId: "AGENT12345",
      aliasId: undefined,
    });
  });

  it.each([
    ["not a string", 42],
    ["empty", ""],
    ["an ARN", alias(PLATFORM)],
    ["three segments", "a/b/c"],
    ["an empty alias", "AGENT12345/"],
    ["an empty agent", "/ALIAS12345"],
    ["whitespace", "AGENT 12345/ALIAS12345"],
  ])("rejects %s", (_label, value) => {
    expect(parseBedrockAgentHandle(value)).toBeNull();
  });
});

describe("evaluateImportInvokeIdentity: LAMBDA_INVOKE as a non-admin", () => {
  it("accepts a cross-account role whose account matches the function ARN, in the deployment region", () => {
    expect(
      lambdaImport({ target: fn(CUSTOMER), roleArn: role(CUSTOMER) }, false),
    ).toEqual({ errors: [], platformApproved: false });
  });

  it("refuses a platform-account function with no role", () => {
    const r = lambdaImport({ target: fn(PLATFORM) }, false);
    expect(r.platformApproved).toBe(false);
    expect(r.errors.join(" ")).toMatch(/invoke role/i);
  });

  it("refuses a customer-account function with no role", () => {
    const r = lambdaImport({ target: fn(CUSTOMER) }, false);
    expect(r.errors.length).toBeGreaterThan(0);
    expect(r.platformApproved).toBe(false);
  });

  it("refuses when the role account differs from the function ARN account", () => {
    const r = lambdaImport(
      { target: fn(PLATFORM), roleArn: role(CUSTOMER) },
      false,
    );
    expect(r.errors.join(" ")).toMatch(/does not match/i);
    expect(r.platformApproved).toBe(false);
  });

  it("refuses a role that lives in the platform account (it is never vended)", () => {
    const r = lambdaImport(
      { target: fn(PLATFORM), roleArn: role(PLATFORM) },
      false,
    );
    expect(r.errors.length).toBeGreaterThan(0);
    expect(r.platformApproved).toBe(false);
  });

  it("refuses when the platform account is unknown (fail closed)", () => {
    const r = lambdaImport(
      { target: fn(PLATFORM), roleArn: role(PLATFORM) },
      false,
      null,
    );
    expect(r.errors.length).toBeGreaterThan(0);
  });

  it("refuses a function outside the deployment region when the role ARN carries no region", () => {
    const r = lambdaImport(
      { target: fn(CUSTOMER, "us-east-1"), roleArn: role(CUSTOMER) },
      false,
    );
    expect(r.errors.join(" ")).toMatch(/region/i);
  });

  it("accepts a function in the role's own region when the role ARN carries one", () => {
    const regional = `arn:aws:iam:us-east-1:${CUSTOMER}:role/CitadelInvoke`;
    expect(
      lambdaImport(
        { target: fn(CUSTOMER, "us-east-1"), roleArn: regional },
        false,
      ).errors,
    ).toEqual([]);
  });

  it("refuses a bare function name: only an ARN binds an account", () => {
    const r = lambdaImport(
      { target: "my-function", roleArn: role(CUSTOMER) },
      false,
    );
    expect(r.errors.join(" ")).toMatch(
      /invocation\.target must be a Lambda function ARN/,
    );
  });

  it("refuses a role value that is not an ARN", () => {
    const r = lambdaImport(
      { target: fn(CUSTOMER), roleArn: "not-an-arn" },
      false,
    );
    expect(r.errors.join(" ")).toMatch(/IAM role ARN/);
  });
});

describe("evaluateImportInvokeIdentity: LAMBDA_INVOKE as an admin", () => {
  it("approves a platform-account function with no role", () => {
    expect(lambdaImport({ target: fn(PLATFORM) }, true)).toEqual({
      errors: [],
      platformApproved: true,
    });
  });

  it("refuses a customer-account function with no role", () => {
    const r = lambdaImport({ target: fn(CUSTOMER) }, true);
    expect(r.errors.join(" ")).toMatch(/limited to the platform account/);
    expect(r.platformApproved).toBe(false);
  });

  it("refuses to approve anything when the platform account is unknown", () => {
    const r = lambdaImport({ target: fn(PLATFORM) }, true, null);
    expect(r.errors.join(" ")).toMatch(/platform account is not configured/);
  });

  it("applies the non-admin rules to a cross-account role and does not approve", () => {
    expect(
      lambdaImport({ target: fn(CUSTOMER), roleArn: role(CUSTOMER) }, true),
    ).toEqual({ errors: [], platformApproved: false });
    expect(
      lambdaImport({ target: fn(PLATFORM), roleArn: role(CUSTOMER) }, true)
        .errors.length,
    ).toBeGreaterThan(0);
  });
});

describe("evaluateImportInvokeIdentity: BEDROCK_AGENT", () => {
  it("accepts a non-admin cross-account role when no account is claimed (the role decides the account)", () => {
    expect(
      bedrockImport({ target: HANDLE, roleArn: role(CUSTOMER) }, false),
    ).toEqual({ errors: [], platformApproved: false });
  });

  it("accepts claims that match the role's account and region", () => {
    expect(
      bedrockImport(
        {
          target: HANDLE,
          roleArn: role(CUSTOMER),
          account: CUSTOMER,
          region: REGION,
        },
        false,
        { sourceArn: alias(CUSTOMER), account: CUSTOMER, region: REGION },
      ).errors,
    ).toEqual([]);
  });

  it("refuses a claimed invocation.account that differs from the role's", () => {
    const r = bedrockImport(
      { target: HANDLE, roleArn: role(CUSTOMER), account: PLATFORM },
      false,
    );
    expect(r.errors.join(" ")).toMatch(/does not match/i);
  });

  it("refuses an alias ARN (origin.sourceArn) in another account than the role's", () => {
    const r = bedrockImport(
      { target: HANDLE, roleArn: role(CUSTOMER) },
      false,
      { sourceArn: alias(PLATFORM) },
    );
    expect(r.errors.join(" ")).toMatch(/does not match/i);
  });

  it("refuses an agent claimed outside the deployment region", () => {
    const r = bedrockImport(
      { target: HANDLE, roleArn: role(CUSTOMER), region: "us-east-1" },
      false,
    );
    expect(r.errors.join(" ")).toMatch(/region/i);
    const viaArn = bedrockImport(
      { target: HANDLE, roleArn: role(CUSTOMER) },
      false,
      { sourceArn: alias(CUSTOMER, "us-east-1") },
    );
    expect(viaArn.errors.join(" ")).toMatch(/region/i);
  });

  it("refuses a non-admin import with no role", () => {
    const r = bedrockImport({ target: HANDLE }, false);
    expect(r.errors.join(" ")).toMatch(/invoke role/i);
    expect(r.platformApproved).toBe(false);
  });

  it("refuses a role in the platform account (it is never vended)", () => {
    const r = bedrockImport({ target: HANDLE, roleArn: role(PLATFORM) }, false);
    expect(r.errors.length).toBeGreaterThan(0);
  });

  it("refuses a target that is not an agent handle", () => {
    const r = bedrockImport(
      { target: alias(CUSTOMER), roleArn: role(CUSTOMER) },
      false,
    );
    expect(r.errors.join(" ")).toMatch(
      /invocation\.target must be a Bedrock agent/,
    );
  });

  it("lets an admin approve an agent with no role when nothing names another account", () => {
    expect(bedrockImport({ target: HANDLE }, true)).toEqual({
      errors: [],
      platformApproved: true,
    });
  });

  it("lets an admin approve an agent whose claims name the platform account", () => {
    expect(
      bedrockImport({ target: HANDLE, account: PLATFORM }, true, {
        sourceArn: alias(PLATFORM, "us-east-1"),
      }),
    ).toEqual({ errors: [], platformApproved: true });
  });

  it.each([
    ["invocation.account", { account: CUSTOMER }, {}],
    ["origin.account", {}, { account: CUSTOMER }],
    ["origin.sourceArn", {}, { sourceArn: alias(CUSTOMER) }],
  ])(
    "refuses an admin import without a role when %s names another account",
    (_label, inv, origin) => {
      const r = bedrockImport({ target: HANDLE, ...inv }, true, origin);
      expect(r.errors.join(" ")).toMatch(/limited to the platform account/);
      expect(r.platformApproved).toBe(false);
    },
  );

  it("refuses to approve anything when the platform account is unknown", () => {
    const r = bedrockImport({ target: HANDLE }, true, {}, null);
    expect(r.errors.join(" ")).toMatch(/platform account is not configured/);
  });
});

describe("platform target approval marker", () => {
  it("is shared with AgentCore and stamps approver, time and the exact target", () => {
    const inv = lambdaBlock();
    stampPlatformTargetApproval(
      inv,
      "admin-1",
      new Date("2026-12-02T00:00:00Z"),
    );
    expect(inv.platformTargetApproval).toEqual({
      target: inv.target,
      approvedBy: "admin-1",
      approvedAt: "2026-12-02T00:00:00.000Z",
    });
  });

  it("is valid for a Lambda function in the platform account", () => {
    const inv = lambdaBlock();
    stampPlatformTargetApproval(inv, "admin-1");
    expect(hasValidPlatformTargetApproval(inv, PLATFORM)).toBe(true);
  });

  it("is not valid for a Lambda function once the target changed or left the platform account", () => {
    const changed = lambdaBlock();
    stampPlatformTargetApproval(changed, "admin-1");
    changed.target = fn(PLATFORM, REGION, "swapped");
    expect(hasValidPlatformTargetApproval(changed, PLATFORM)).toBe(false);

    const foreign = lambdaBlock({ target: fn(CUSTOMER) });
    stampPlatformTargetApproval(foreign, "admin-1");
    expect(hasValidPlatformTargetApproval(foreign, PLATFORM)).toBe(false);
  });

  it("is valid for a Bedrock agent handle and not once the handle changed", () => {
    const inv = bedrockBlock();
    stampPlatformTargetApproval(inv, "admin-1");
    expect(hasValidPlatformTargetApproval(inv, PLATFORM)).toBe(true);
    inv.target = "AGENT99999/ALIAS99999";
    expect(hasValidPlatformTargetApproval(inv, PLATFORM)).toBe(false);
  });

  it("is not valid for a Bedrock record that claims another account", () => {
    const inv = bedrockBlock({ account: CUSTOMER });
    stampPlatformTargetApproval(inv, "admin-1");
    expect(hasValidPlatformTargetApproval(inv, PLATFORM)).toBe(false);
  });

  it("is not valid when the platform account is unknown", () => {
    const inv = lambdaBlock();
    stampPlatformTargetApproval(inv, "admin-1");
    expect(hasValidPlatformTargetApproval(inv, undefined)).toBe(false);
  });

  it.each([
    ["a string", "yes"],
    ["null", null],
    [
      "a blank approver",
      { target: fn(PLATFORM), approvedBy: " ", approvedAt: "x" },
    ],
    ["no timestamp", { target: fn(PLATFORM), approvedBy: "a" }],
  ])("is not valid when the marker is %s", (_label, marker) => {
    const inv = lambdaBlock();
    (inv as unknown as Record<string, unknown>).platformTargetApproval = marker;
    expect(hasValidPlatformTargetApproval(inv, PLATFORM)).toBe(false);
  });

  it("is not valid for a protocol the rule does not cover", () => {
    const inv = lambdaBlock({ protocol: "HTTP_ENDPOINT" });
    stampPlatformTargetApproval(inv, "admin-1");
    expect(hasValidPlatformTargetApproval(inv, PLATFORM)).toBe(false);
  });
});

describe.each([
  ["LAMBDA_INVOKE", () => lambdaBlock()],
  ["BEDROCK_AGENT", () => bedrockBlock()],
] as const)("authorizeImportInvoke: %s", (protocol, makeBlock) => {
  const authorize = (
    invocation: AgentInvocationBlock,
    hasVendedCredentials = false,
    now?: number,
  ) =>
    authorizeImportInvoke({
      protocol,
      invocation,
      hasVendedCredentials,
      platformAccountId: PLATFORM,
      now,
    });

  it("allows vended credentials without any marker and emits nothing", () => {
    expect(authorize(makeBlock(), true)).toBe("vended");
    expect(mockEmitMetrics).not.toHaveBeenCalled();
  });

  it("allows the platform identity for a valid approval marker and emits nothing", () => {
    const inv = makeBlock();
    stampPlatformTargetApproval(inv, "admin-1");
    expect(authorize(inv)).toBe("platform-approved");
    expect(mockEmitMetrics).not.toHaveBeenCalled();
  });

  it("refuses a no-credentials, no-marker invoke once the legacy cutoff has passed", () => {
    process.env[IMPORT_INVOKE_LEGACY_CUTOFF_ENV] = "2020-01-01T00:00:00Z";
    expect(() => authorize(makeBlock())).toThrow(ImportInvokeIdentityError);
  });

  it("tells the operator how to fix a refused record", () => {
    process.env[IMPORT_INVOKE_LEGACY_CUTOFF_ENV] = "2020-01-01T00:00:00Z";
    expect(() => authorize(makeBlock())).toThrow(
      new RegExp(`${protocol} invoke refused.*[Rr]e-import`),
    );
  });

  it("refuses when the marker belongs to a different target, even in the legacy window", () => {
    const inv = makeBlock();
    stampPlatformTargetApproval(inv, "admin-1");
    inv.target =
      protocol === "LAMBDA_INVOKE"
        ? fn(PLATFORM, REGION, "swapped")
        : "AGENT99999/ALIAS99999";
    expect(() => authorize(inv)).toThrow(/does not match its target/);
  });

  it.each([
    ["unset", undefined],
    ["empty", ""],
    ["blank", "  "],
  ])(
    "refuses a no-credentials, no-marker invoke when the cutoff is %s (refused by default) and counts nothing",
    (_label, value) => {
      if (value !== undefined) {
        process.env[IMPORT_INVOKE_LEGACY_CUTOFF_ENV] = value;
      }
      expect(() => authorize(makeBlock())).toThrow(
        new RegExp(`${protocol} invoke refused.*[Rr]e-import`),
      );
      expect(mockEmitMetrics).not.toHaveBeenCalled();
    },
  );

  it("allows a legacy record during a grace period (future cutoff) and counts it under its protocol", () => {
    process.env[IMPORT_INVOKE_LEGACY_CUTOFF_ENV] = "2099-01-01T00:00:00Z";
    expect(authorize(makeBlock())).toBe("legacy");
    expect(mockEmitMetrics).toHaveBeenCalledTimes(1);
    expect(mockEmitMetrics).toHaveBeenCalledWith(
      expect.objectContaining({
        namespace: "Citadel/Authz",
        dimensions: { Protocol: protocol },
        metrics: [
          expect.objectContaining({
            name: IMPORT_LEGACY_PLATFORM_INVOKE_METRIC,
            value: 1,
          }),
        ],
      }),
    );
  });
});

describe("legacy cutoff: one cutoff for every import protocol", () => {
  const authorizeLambda = (now?: number) =>
    authorizeImportInvoke({
      protocol: "LAMBDA_INVOKE",
      invocation: lambdaBlock(),
      hasVendedCredentials: false,
      platformAccountId: PLATFORM,
      now,
    });

  it("is named IMPORT_INVOKE_LEGACY_CUTOFF and the old AgentCore name still works", () => {
    expect(IMPORT_INVOKE_LEGACY_CUTOFF_ENV).toBe("IMPORT_INVOKE_LEGACY_CUTOFF");
    expect(AGENTCORE_LEGACY_CUTOFF_ENV).toBe("AGENTCORE_RUNTIME_LEGACY_CUTOFF");
    process.env[AGENTCORE_LEGACY_CUTOFF_ENV] = "2020-01-01T00:00:00Z";
    expect(() => authorizeLambda()).toThrow(ImportInvokeIdentityError);
  });

  it("lets the new name win over the old one", () => {
    process.env[AGENTCORE_LEGACY_CUTOFF_ENV] = "2020-01-01T00:00:00Z";
    process.env[IMPORT_INVOKE_LEGACY_CUTOFF_ENV] = "2099-01-01T00:00:00Z";
    expect(authorizeLambda()).toBe("legacy");
  });

  it("falls back to the old name when the new one is blank", () => {
    process.env[IMPORT_INVOKE_LEGACY_CUTOFF_ENV] = "  ";
    process.env[AGENTCORE_LEGACY_CUTOFF_ENV] = "2020-01-01T00:00:00Z";
    expect(() => authorizeLambda()).toThrow(ImportInvokeIdentityError);
  });

  it("refuses on an unparseable cutoff and warns once, naming the variable", () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    process.env[IMPORT_INVOKE_LEGACY_CUTOFF_ENV] = "soon";
    expect(() => authorizeLambda()).toThrow(ImportInvokeIdentityError);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(IMPORT_INVOKE_LEGACY_CUTOFF_ENV),
    );
    expect(mockEmitMetrics).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("an unparseable new name is not masked by a valid old name: it refuses (only a blank new name falls back)", () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    process.env[IMPORT_INVOKE_LEGACY_CUTOFF_ENV] = "soon";
    process.env[AGENTCORE_LEGACY_CUTOFF_ENV] = "2099-01-01T00:00:00Z";
    expect(() => authorizeLambda()).toThrow(ImportInvokeIdentityError);
    warn.mockRestore();
  });

  it("refuses by default when neither name is set", () => {
    expect(() => authorizeLambda()).toThrow(ImportInvokeIdentityError);
  });

  it("honours a future date set under the old name as a grace period", () => {
    process.env[AGENTCORE_LEGACY_CUTOFF_ENV] = "2099-01-01T00:00:00Z";
    expect(authorizeLambda()).toBe("legacy");
  });

  it("honours an injected clock at the boundary", () => {
    const at = Date.parse("2027-03-01T00:00:00Z");
    process.env[IMPORT_INVOKE_LEGACY_CUTOFF_ENV] = "2027-03-01T00:00:00Z";
    expect(authorizeLambda(at - 1)).toBe("legacy");
    expect(() => authorizeLambda(at)).toThrow(ImportInvokeIdentityError);
  });
});

describe("HTTP_ENDPOINT SIGV4 identity (CIT-608)", () => {
  const ROLE = `arn:aws:iam::${PLATFORM}:role/citadel-http`;

  it("identifies SIGV4 HTTP invocations only", () => {
    expect(
      isHttpSigv4Invocation({
        protocol: "HTTP_ENDPOINT",
        auth: { mode: "SIGV4" },
      }),
    ).toBe(true);
    for (const mode of ["NONE", "API_KEY", "BEARER"]) {
      expect(
        isHttpSigv4Invocation({ protocol: "HTTP_ENDPOINT", auth: { mode } }),
      ).toBe(false);
    }
    expect(
      isHttpSigv4Invocation({ protocol: "MCP", auth: { mode: "SIGV4" } }),
    ).toBe(false);
  });

  it("uses vended credentials when the record names a role", () => {
    expect(
      authorizeHttpSigv4Invoke({
        invocation: { roleArn: ROLE },
        hasVendedCredentials: true,
      }),
    ).toBe("vended");
  });

  it("refuses a role with no vended credentials, inside the grace period too", () => {
    process.env[IMPORT_INVOKE_LEGACY_CUTOFF_ENV] = "2099-01-01T00:00:00Z";
    expect(() =>
      authorizeHttpSigv4Invoke({
        invocation: { roleArn: ROLE },
        hasVendedCredentials: false,
      }),
    ).toThrow(/not signing with the platform identity/);
    expect(mockEmitMetrics).not.toHaveBeenCalled();
  });

  it("refuses a roleless record by default and after the cutoff", () => {
    const call = (now?: number) =>
      authorizeHttpSigv4Invoke({
        invocation: {},
        hasVendedCredentials: false,
        now,
      });
    expect(() => call()).toThrow(ImportInvokeIdentityError);
    process.env[IMPORT_INVOKE_LEGACY_CUTOFF_ENV] = "2027-03-01T00:00:00Z";
    const at = Date.parse("2027-03-01T00:00:00Z");
    expect(call(at - 1)).toBe("legacy");
    expect(() => call(at)).toThrow(ImportInvokeIdentityError);
  });

  it("warns and counts a roleless record inside the grace period", () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    process.env[IMPORT_INVOKE_LEGACY_CUTOFF_ENV] = "2099-01-01T00:00:00Z";
    expect(
      authorizeHttpSigv4Invoke({ invocation: {}, hasVendedCredentials: false }),
    ).toBe("legacy");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(mockEmitMetrics).toHaveBeenCalledWith(
      expect.objectContaining({
        metrics: [
          expect.objectContaining({
            name: HTTP_SIGV4_LEGACY_PLATFORM_INVOKE_METRIC,
            value: 1,
          }),
        ],
        dimensions: { Protocol: "HTTP_ENDPOINT" },
      }),
    );
    warn.mockRestore();
  });

  it("names the action in the refusal for the attestation path", () => {
    expect(() => allowRolelessHttpSigvDuringGrace("attestation")).toThrow(
      /SIGV4 attestation refused/,
    );
  });
});
