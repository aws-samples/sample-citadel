/**
 * CIT-487: validateImportDescriptor enforces the invoke identity rules for
 * LAMBDA_INVOKE and BEDROCK_AGENT (as CIT-477 does for AGENTCORE_RUNTIME) when
 * it is told who the caller is. Protocols that never use the platform identity
 * pass untouched.
 */
import {
  validateImportDescriptor,
  validateImportInvokeIdentity,
} from "../agent-config-resolver";

const PLATFORM = "111122223333";
const CUSTOMER = "999988887777";
const REGION = "ap-southeast-2";
const fnArn = (account: string, region = REGION) =>
  `arn:aws:lambda:${region}:${account}:function:agent-fn`;
const aliasArn = (account: string, region = REGION) =>
  `arn:aws:bedrock:${region}:${account}:agent-alias/AGENT12345/ALIAS12345`;
const roleArn = (account: string) =>
  `arn:aws:iam::${account}:role/CitadelInvoke`;
const HANDLE = "AGENT12345/ALIAS12345";

function descriptor(
  invocation: Record<string, unknown> = {},
  top: Record<string, unknown> = {},
  origin: Record<string, unknown> = {},
) {
  return {
    invocation: {
      protocol: "LAMBDA_INVOKE",
      target: fnArn(CUSTOMER),
      auth: { mode: "SIGV4" },
      mode: "sync",
      ...invocation,
    },
    origin: {
      substrate: "lambda",
      discoveredAt: "2026-12-02T00:00:00.000Z",
      ownership: "external",
      ...origin,
    },
    ...top,
  };
}

function bedrock(
  invocation: Record<string, unknown> = {},
  top: Record<string, unknown> = {},
  origin: Record<string, unknown> = {},
) {
  return descriptor(
    { protocol: "BEDROCK_AGENT", target: HANDLE, ...invocation },
    top,
    { substrate: "bedrock_agent", ...origin },
  );
}

const asArchitect = { isAdmin: false };
const asAdmin = { isAdmin: true };

beforeEach(() => {
  process.env.ACCOUNT_ID = PLATFORM;
  process.env.AWS_REGION = REGION;
});

describe("validateImportDescriptor: LAMBDA_INVOKE invoke identity", () => {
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

  it("refuses a non-admin import with no role", () => {
    const r = validateImportDescriptor(
      descriptor({ target: fnArn(PLATFORM) }),
      asArchitect,
    );
    expect(r.valid).toBe(false);
    expect(r.errors.join(" ")).toMatch(/invoke role/i);
    expect(r.platformTargetApproved).toBeFalsy();
  });

  it("refuses a role whose account differs from the function ARN's account", () => {
    const r = validateImportDescriptor(
      descriptor({ target: fnArn(PLATFORM), roleArn: roleArn(CUSTOMER) }),
      asArchitect,
    );
    expect(r.valid).toBe(false);
  });

  it("refuses a function in another region than the deployment's", () => {
    const r = validateImportDescriptor(
      descriptor({
        target: fnArn(CUSTOMER, "us-east-1"),
        roleArn: roleArn(CUSTOMER),
      }),
      asArchitect,
    );
    expect(r.valid).toBe(false);
    expect(r.errors.join(" ")).toMatch(/region/i);
  });

  it("refuses a bare function name, naming the field", () => {
    const r = validateImportDescriptor(
      descriptor({ target: "my-function", roleArn: roleArn(CUSTOMER) }),
      asArchitect,
    );
    expect(r.valid).toBe(false);
    expect(r.errors.some((e) => e.includes("invocation.target"))).toBe(true);
  });

  it("lets an admin import a platform-account function without a role and reports the approval", () => {
    const r = validateImportDescriptor(
      descriptor({ target: fnArn(PLATFORM) }),
      asAdmin,
    );
    expect(r.valid).toBe(true);
    expect(r.platformTargetApproved).toBe(true);
  });

  it("refuses an admin import of a customer-account function without a role", () => {
    const r = validateImportDescriptor(descriptor(), asAdmin);
    expect(r.valid).toBe(false);
    expect(r.platformTargetApproved).toBeFalsy();
  });

  it("does not apply the identity rules when no caller is given (manifest candidates)", () => {
    const r = validateImportDescriptor(descriptor());
    expect(r.valid).toBe(true);
    expect(r.platformTargetApproved).toBeFalsy();
  });
});

describe("validateImportDescriptor: BEDROCK_AGENT invoke identity", () => {
  it("accepts a non-admin descriptor with a role in the agent's claimed account", () => {
    const r = validateImportDescriptor(
      bedrock(
        { roleArn: roleArn(CUSTOMER), account: CUSTOMER },
        {},
        { sourceArn: aliasArn(CUSTOMER) },
      ),
      asArchitect,
    );
    expect(r.valid).toBe(true);
  });

  it("refuses a non-admin import with no role", () => {
    const r = validateImportDescriptor(bedrock(), asArchitect);
    expect(r.valid).toBe(false);
    expect(r.errors.join(" ")).toMatch(/invoke role/i);
  });

  it("refuses a role that does not match the alias ARN's account (origin.sourceArn)", () => {
    const r = validateImportDescriptor(
      bedrock(
        { roleArn: roleArn(CUSTOMER) },
        {},
        { sourceArn: aliasArn(PLATFORM) },
      ),
      asArchitect,
    );
    expect(r.valid).toBe(false);
    expect(r.errors.join(" ")).toMatch(/does not match/);
  });

  it("refuses an agent claimed in another region than the deployment's", () => {
    const r = validateImportDescriptor(
      bedrock({ roleArn: roleArn(CUSTOMER), region: "us-east-1" }),
      asArchitect,
    );
    expect(r.valid).toBe(false);
    expect(r.errors.join(" ")).toMatch(/region/i);
  });

  it("refuses a target that is not an agent handle, naming the field", () => {
    const r = validateImportDescriptor(
      bedrock({ target: aliasArn(CUSTOMER), roleArn: roleArn(CUSTOMER) }),
      asArchitect,
    );
    expect(r.valid).toBe(false);
    expect(r.errors.some((e) => e.includes("invocation.target"))).toBe(true);
  });

  it("lets an admin import an agent with no role and reports the approval", () => {
    const r = validateImportDescriptor(bedrock(), asAdmin);
    expect(r.valid).toBe(true);
    expect(r.platformTargetApproved).toBe(true);
  });

  it("refuses an admin import without a role when the agent is claimed in another account", () => {
    const r = validateImportDescriptor(
      bedrock({}, {}, { sourceArn: aliasArn(CUSTOMER) }),
      asAdmin,
    );
    expect(r.valid).toBe(false);
    expect(r.platformTargetApproved).toBeFalsy();
  });

  it("does not apply the identity rules when no caller is given", () => {
    expect(validateImportDescriptor(bedrock()).valid).toBe(true);
  });
});

describe("validateImportDescriptor: protocols outside the rule", () => {
  it.each(["HTTP_ENDPOINT", "MCP"])("does not apply the rules to %s", (p) => {
    const r = validateImportDescriptor(
      descriptor({
        protocol: p,
        target: "https://agent.example.com/invoke",
        auth: { mode: "NONE" },
      }),
      asArchitect,
    );
    expect(r.valid).toBe(true);
    expect(r.platformTargetApproved).toBeFalsy();
  });
});

describe("validateImportDescriptor: HTTP_ENDPOINT SIGV4 needs an invoke role (CIT-608)", () => {
  const http = (invocation: Record<string, unknown> = {}, top = {}) =>
    descriptor(
      {
        protocol: "HTTP_ENDPOINT",
        target: "https://agent.example.com/invoke",
        auth: { mode: "SIGV4" },
        ...invocation,
      },
      top,
    );

  it.each([
    ["an architect", asArchitect],
    ["an admin", asAdmin],
  ])("refuses a roleless SIGV4 target for %s", (_label, caller) => {
    const r = validateImportDescriptor(http(), caller);
    expect(r.valid).toBe(false);
    expect(r.errors.join(" ")).toMatch(/SIGV4.*invoke role/);
  });

  it("refuses a roleless SIGV4 target whatever the caller's identity rules say", () => {
    const r = validateImportDescriptor(http({ roleArn: "  " }), asAdmin);
    expect(r.valid).toBe(false);
  });

  it("accepts SIGV4 with a role on the invocation block", () => {
    const r = validateImportDescriptor(
      http({ roleArn: roleArn(CUSTOMER) }),
      asArchitect,
    );
    expect(r.valid).toBe(true);
  });

  it("accepts SIGV4 with the flat invocationRoleArn", () => {
    const r = validateImportDescriptor(
      http({}, { invocationRoleArn: roleArn(PLATFORM) }),
      asArchitect,
    );
    expect(r.valid).toBe(true);
  });

  it.each(["NONE", "API_KEY", "BEARER"])(
    "leaves %s auth without a role unaffected",
    (mode) => {
      const r = validateImportDescriptor(http({ auth: { mode } }), asArchitect);
      expect(r.valid).toBe(true);
    },
  );
});

describe("validateImportDescriptor: client-supplied approval marker", () => {
  const marker = {
    target: fnArn(PLATFORM),
    approvedBy: "admin-1",
    approvedAt: "2026-12-02T00:00:00.000Z",
  };

  it.each([
    ["no caller", undefined],
    ["an architect", asArchitect],
    ["an admin", asAdmin],
  ])("is rejected on LAMBDA_INVOKE for %s", (_label, caller) => {
    const r = validateImportDescriptor(
      descriptor({
        target: fnArn(PLATFORM),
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

  it("is rejected on BEDROCK_AGENT for an admin", () => {
    const r = validateImportDescriptor(
      bedrock({ platformTargetApproval: { ...marker, target: HANDLE } }),
      asAdmin,
    );
    expect(r.valid).toBe(false);
    expect(r.platformTargetApproved).toBeFalsy();
  });
});

describe("validateImportInvokeIdentity: padded references are compared trimmed", () => {
  const WRAPS: ReadonlyArray<readonly [string, (s: string) => string]> = [
    ["a leading space", (s) => ` ${s}`],
    ["a trailing space", (s) => `${s} `],
    ["a leading tab", (s) => `\t${s}`],
    ["a trailing tab", (s) => `${s}\t`],
    ["spaces and tabs on both sides", (s) => ` \t ${s} \t `],
  ];

  describe.each(WRAPS)("with %s", (_label, wrap) => {
    it("treats a padded LAMBDA_INVOKE target like the trimmed one", () => {
      const r = validateImportInvokeIdentity(
        descriptor(
          { target: wrap(fnArn(CUSTOMER)) },
          { invocationRoleArn: roleArn(CUSTOMER) },
        ),
        asArchitect,
      );
      expect(r).toEqual({
        valid: true,
        errors: [],
        platformTargetApproved: false,
      });
    });

    it("treats a padded BEDROCK_AGENT handle like the trimmed one", () => {
      const r = validateImportInvokeIdentity(
        bedrock(
          { target: wrap(HANDLE), account: CUSTOMER, region: REGION },
          { invocationRoleArn: roleArn(CUSTOMER) },
        ),
        asArchitect,
      );
      expect(r.valid).toBe(true);
    });

    it("treats a padded protocol like the trimmed one", () => {
      const r = validateImportInvokeIdentity(
        descriptor({ protocol: wrap("LAMBDA_INVOKE") }),
        asArchitect,
      );
      expect(r.valid).toBe(false);
      expect(r.errors.join(";")).toMatch(/invoke role/i);
    });

    it("still approves a padded platform target for an admin, bound to the trimmed target", () => {
      const r = validateImportInvokeIdentity(
        descriptor({ target: wrap(fnArn(PLATFORM)) }),
        asAdmin,
      );
      expect(r.valid).toBe(true);
      expect(r.platformTargetApproved).toBe(true);
    });

    it("compares a padded nested invoke role by its account", () => {
      const r = validateImportInvokeIdentity(
        descriptor({
          target: fnArn(PLATFORM),
          roleArn: wrap(roleArn(CUSTOMER)),
        }),
        asArchitect,
      );
      expect(r.valid).toBe(false);
      expect(r.errors.join(";")).toMatch(/does not match/i);
    });

    it("compares a padded flat invoke role by its account", () => {
      const r = validateImportInvokeIdentity(
        descriptor(
          { target: fnArn(PLATFORM) },
          { invocationRoleArn: wrap(roleArn(CUSTOMER)) },
        ),
        asArchitect,
      );
      expect(r.valid).toBe(false);
      expect(r.errors.join(";")).toMatch(/does not match/i);
    });

    it("compares a padded origin.sourceArn alias ARN against the role's account", () => {
      const r = validateImportInvokeIdentity(
        bedrock(
          {},
          { invocationRoleArn: roleArn(CUSTOMER) },
          { sourceArn: wrap(aliasArn(PLATFORM)) },
        ),
        asArchitect,
      );
      expect(r.valid).toBe(false);
      expect(r.errors.join(";")).toMatch(/does not match/i);
    });

    it("compares a padded origin.account and origin.region claim", () => {
      const wrongAccount = validateImportInvokeIdentity(
        bedrock(
          {},
          { invocationRoleArn: roleArn(CUSTOMER) },
          { account: wrap(PLATFORM) },
        ),
        asArchitect,
      );
      expect(wrongAccount.valid).toBe(false);
      const wrongRegion = validateImportInvokeIdentity(
        bedrock(
          {},
          { invocationRoleArn: roleArn(CUSTOMER) },
          { region: wrap("us-east-1") },
        ),
        asArchitect,
      );
      expect(wrongRegion.valid).toBe(false);
      expect(wrongRegion.errors.join(";")).toMatch(/region/i);
    });
  });

  it("the unpadded alias ARN control is refused the same way", () => {
    const r = validateImportInvokeIdentity(
      bedrock(
        {},
        { invocationRoleArn: roleArn(CUSTOMER) },
        { sourceArn: aliasArn(PLATFORM) },
      ),
      asArchitect,
    );
    expect(r.valid).toBe(false);
  });
});
