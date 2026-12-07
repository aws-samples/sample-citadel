/**
 * CIT-573 slice 1: the cross-account trust guard refuses (strict) a target
 * role whose trust policy lacks an sts:ExternalId condition equal to the id
 * presented, or trusts the platform account root, unless the exact role ARN is
 * on the organisation's allowlist (CIT-651: role ARNs, never whole accounts).
 */
jest.mock("../emf", () => ({ emitMetrics: jest.fn() }));

import { GetRoleCommand, type IAMClient } from "@aws-sdk/client-iam";
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import { emitMetrics } from "../emf";
import {
  CrossAccountTrustError,
  TRUST_GUARD_ALLOWLISTED_METRIC,
  TRUST_GUARD_REFUSED_METRIC,
  TRUST_GUARD_WOULD_BLOCK_METRIC,
  __resetTrustGuardForTests,
  assertCrossAccountTrust,
  assumeInspectedCredentials,
  evaluateTrustPolicy,
  normalizeAccountIds,
  type TrustGuardContext,
  type TrustGuardDeps,
} from "../cross-account-trust-guard";

const PLATFORM = "111111111111";
const CUSTOMER = "222222222222";
const HOP_ROLE = `arn:aws:iam::${PLATFORM}:role/citadel-datastore-resolver`;
const TARGET = `arn:aws:iam::${CUSTOMER}:role/citadel-access`;
const ANALYSIS = `arn:aws:iam::${CUSTOMER}:role/citadel-analysis`;
const EXT = "org-external-id-0123456789abcdef";

function policy(
  statements: Array<Record<string, unknown>> | Record<string, unknown>,
): string {
  return JSON.stringify({ Version: "2012-10-17", Statement: statements });
}

const GOOD = policy({
  Effect: "Allow",
  Principal: { AWS: [HOP_ROLE] },
  Action: "sts:AssumeRole",
  Condition: { StringEquals: { "sts:ExternalId": EXT } },
});

function evalPolicy(json: string | undefined) {
  return evaluateTrustPolicy(json, {
    platformAccountId: PLATFORM,
    externalId: EXT,
  });
}

describe("evaluateTrustPolicy", () => {
  it("accepts hop roles with an ExternalId condition equal to the presented id", () => {
    expect(evalPolicy(GOOD)).toEqual([]);
  });

  it("accepts a StringEquals list that includes the id (overlap period)", () => {
    expect(
      evalPolicy(
        policy({
          Effect: "Allow",
          Principal: { AWS: HOP_ROLE },
          Action: ["sts:AssumeRole"],
          Condition: { StringEquals: { "sts:ExternalId": ["old", EXT] } },
        }),
      ),
    ).toEqual([]);
  });

  it("matches the condition key and operator case-insensitively", () => {
    expect(
      evalPolicy(
        policy({
          Effect: "Allow",
          Principal: { AWS: HOP_ROLE },
          Action: "sts:AssumeRole",
          Condition: { stringequals: { "STS:EXTERNALID": EXT } },
        }),
      ),
    ).toEqual([]);
  });

  it("flags a statement for the platform with no ExternalId condition", () => {
    expect(
      evalPolicy(
        policy({
          Effect: "Allow",
          Principal: { AWS: HOP_ROLE },
          Action: "sts:AssumeRole",
        }),
      ),
    ).toEqual(["no-externalid-condition"]);
  });

  it("flags a condition on another key as no ExternalId condition", () => {
    expect(
      evalPolicy(
        policy({
          Effect: "Allow",
          Principal: { AWS: HOP_ROLE },
          Action: "sts:AssumeRole",
          Condition: { StringEquals: { "aws:PrincipalOrgID": "o-abc" } },
        }),
      ),
    ).toEqual(["no-externalid-condition"]);
  });

  it("flags an ExternalId condition that does not accept the presented id", () => {
    expect(
      evalPolicy(
        policy({
          Effect: "Allow",
          Principal: { AWS: HOP_ROLE },
          Action: "sts:AssumeRole",
          Condition: { StringEquals: { "sts:ExternalId": "someone-else" } },
        }),
      ),
    ).toEqual(["externalid-mismatch"]);
  });

  it("does not count a StringLike wildcard as the presented id", () => {
    expect(
      evalPolicy(
        policy({
          Effect: "Allow",
          Principal: { AWS: HOP_ROLE },
          Action: "sts:AssumeRole",
          Condition: { StringLike: { "sts:ExternalId": "*" } },
        }),
      ),
    ).toEqual(["externalid-mismatch"]);
  });

  it("accepts an exact StringLike value", () => {
    expect(
      evalPolicy(
        policy({
          Effect: "Allow",
          Principal: { AWS: HOP_ROLE },
          Action: "sts:AssumeRole",
          Condition: { StringLike: { "sts:ExternalId": EXT } },
        }),
      ),
    ).toEqual([]);
  });

  it("flags a trust in the platform account root, even with the condition", () => {
    expect(
      evalPolicy(
        policy({
          Effect: "Allow",
          Principal: { AWS: `arn:aws:iam::${PLATFORM}:root` },
          Action: "sts:AssumeRole",
          Condition: { StringEquals: { "sts:ExternalId": EXT } },
        }),
      ),
    ).toEqual(["trusts-account-root"]);
  });

  it("treats a bare account id as the account root", () => {
    expect(
      evalPolicy(
        policy({
          Effect: "Allow",
          Principal: { AWS: PLATFORM },
          Action: "sts:AssumeRole",
          Condition: { StringEquals: { "sts:ExternalId": EXT } },
        }),
      ),
    ).toEqual(["trusts-account-root"]);
  });

  it("treats a wildcard principal as trusting the platform root", () => {
    expect(
      evalPolicy(
        policy({
          Effect: "Allow",
          Principal: "*",
          Action: "sts:AssumeRole",
        }),
      ),
    ).toEqual(["trusts-account-root", "no-externalid-condition"]);
    expect(
      evalPolicy(
        policy({
          Effect: "Allow",
          Principal: { AWS: "*" },
          Action: "sts:AssumeRole",
          Condition: { StringEquals: { "sts:ExternalId": EXT } },
        }),
      ),
    ).toEqual(["trusts-account-root"]);
  });

  it("reports root and missing condition together, once each", () => {
    expect(
      evalPolicy(
        policy([
          {
            Effect: "Allow",
            Principal: { AWS: `arn:aws:iam::${PLATFORM}:root` },
            Action: "sts:AssumeRole",
          },
          {
            Effect: "Allow",
            Principal: { AWS: HOP_ROLE },
            Action: "sts:AssumeRole",
          },
        ]),
      ).sort(),
    ).toEqual(["no-externalid-condition", "trusts-account-root"]);
  });

  it("flags a second statement even when the first is compliant", () => {
    expect(
      evalPolicy(
        policy([
          JSON.parse(GOOD).Statement[0],
          {
            Effect: "Allow",
            Principal: { AWS: HOP_ROLE },
            Action: "sts:*",
          },
        ]),
      ),
    ).toEqual(["no-externalid-condition"]);
  });

  it("ignores statements for the customer's own principals", () => {
    expect(
      evalPolicy(
        policy([
          JSON.parse(GOOD).Statement[0],
          {
            Effect: "Allow",
            Principal: { AWS: `arn:aws:iam::${CUSTOMER}:root` },
            Action: "sts:AssumeRole",
          },
          {
            Effect: "Allow",
            Principal: { Service: "lambda.amazonaws.com" },
            Action: "sts:AssumeRole",
          },
        ]),
      ),
    ).toEqual([]);
  });

  it("ignores Deny statements and non-assume actions", () => {
    expect(
      evalPolicy(
        policy([
          JSON.parse(GOOD).Statement[0],
          {
            Effect: "Deny",
            Principal: { AWS: HOP_ROLE },
            Action: "sts:AssumeRole",
          },
          {
            Effect: "Allow",
            Principal: { AWS: HOP_ROLE },
            Action: "sts:TagSession",
          },
        ]),
      ),
    ).toEqual([]);
  });

  it.each([
    ["undefined", undefined],
    ["blank", "  "],
    ["not JSON", "{nope"],
    ["no statements", JSON.stringify({ Version: "2012-10-17" })],
  ])("reports an unreadable policy (%s)", (_label, json) => {
    expect(evalPolicy(json as string | undefined)).toEqual([
      "trust-policy-unreadable",
    ]);
  });
});

describe("evaluateTrustPolicy action matching (CIT-609)", () => {
  // A trust statement for the platform hop role with NO ExternalId condition:
  // when the action grants sts:AssumeRole the guard must flag it.
  function noCondition(action: Record<string, unknown>) {
    return evalPolicy(
      policy({
        Effect: "Allow",
        Principal: { AWS: HOP_ROLE },
        ...action,
      }),
    );
  }

  it.each([
    "sts:AssumeRole",
    "sts:*",
    "*",
    "sts:Assume*",
    "sts:AssumeRole*",
    "sts:Assume*Role",
    "sts:AssumeR*",
    "sts:*Role",
    "sts:as*",
    "sts:?ssumeRole",
    "STS:ASSUMEROLE",
    "sts:AssumeRol?",
    "s*:AssumeRole",
  ])("treats Action %s as granting sts:AssumeRole", (action) => {
    expect(noCondition({ Action: action })).toEqual([
      "no-externalid-condition",
    ]);
  });

  it("accepts Action as an array and matches any element", () => {
    expect(
      noCondition({ Action: ["s3:GetObject", "sts:AssumeRole*"] }),
    ).toEqual(["no-externalid-condition"]);
  });

  it.each([
    "sts:AssumeRoleWithSAML",
    "sts:AssumeRoleWithWebIdentity",
    "iam:*",
    "s3:*",
    "sts:GetCallerIdentity",
    "sts:TagSession",
    "sts:?",
    "",
  ])("does not treat Action %j as granting sts:AssumeRole", (action) => {
    expect(noCondition({ Action: action })).toEqual([]);
  });

  it("does not treat Deny statements as grants", () => {
    expect(
      evalPolicy(
        policy({
          Effect: "Deny",
          Principal: { AWS: HOP_ROLE },
          Action: "sts:*",
        }),
      ),
    ).toEqual([]);
  });

  it("treats NotAction that does not name sts:AssumeRole as a grant", () => {
    expect(noCondition({ NotAction: "s3:*" })).toEqual([
      "no-externalid-condition",
    ]);
    expect(
      noCondition({ NotAction: ["iam:*", "sts:AssumeRoleWithSAML"] }),
    ).toEqual(["no-externalid-condition"]);
  });

  it.each([
    ["exact", ["sts:AssumeRole"]],
    ["wildcard", ["sts:Assume*"]],
    ["match-all", ["*"]],
    ["mixed case", ["STS:assumerole"]],
  ])(
    "does not treat NotAction (%s) naming sts:AssumeRole as a grant",
    (_n, na) => {
      expect(noCondition({ NotAction: na })).toEqual([]);
    },
  );

  it.each([
    ["a long star run", "*".repeat(2000) + "x"],
    ["alternating star and question mark", "*?".repeat(500) + "*x"],
    ["star-prefixed repeats", "*s".repeat(500) + "*z"],
  ])(
    "evaluates a hostile non-matching pattern (%s) quickly with no grant",
    (_n, action) => {
      const start = Date.now();
      const result = noCondition({ Action: action });
      expect(Date.now() - start).toBeLessThan(100);
      expect(result).toEqual([]);
    },
  );

  it("still passes a wildcard action that carries the ExternalId condition", () => {
    expect(
      evalPolicy(
        policy({
          Effect: "Allow",
          Principal: { AWS: HOP_ROLE },
          Action: "sts:AssumeRole*",
          Condition: { StringEquals: { "sts:ExternalId": EXT } },
        }),
      ),
    ).toEqual([]);
  });
});

describe("normalizeAccountIds", () => {
  it("keeps 12-digit ids, dedupes and sorts", () => {
    expect(
      normalizeAccountIds([CUSTOMER, "bad", PLATFORM, CUSTOMER, 5, "123"]),
    ).toEqual([PLATFORM, CUSTOMER]);
  });
  it("returns [] for a non-array", () => {
    expect(normalizeAccountIds("222222222222")).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// The guard
// ---------------------------------------------------------------------------

type RoleDoc = { Arn?: string; AssumeRolePolicyDocument?: string } | undefined;

function fakeIam(roles: Record<string, RoleDoc | Error>): {
  client: IAMClient;
  asked: string[];
} {
  const asked: string[] = [];
  const client = {
    send: jest.fn(async (cmd: unknown) => {
      if (!(cmd instanceof GetRoleCommand)) throw new Error("unexpected");
      const name = cmd.input.RoleName as string;
      asked.push(name);
      const entry = roles[name];
      if (entry instanceof Error) throw entry;
      return { Role: entry };
    }),
  } as unknown as IAMClient;
  return { client, asked };
}

function noSuchEntity(): Error {
  const err = new Error("no such role");
  err.name = "NoSuchEntityException";
  return err;
}

const CTX: TrustGuardContext = {
  hop: "datastore",
  org: "Acme",
  analysisRoleArn: ANALYSIS,
};

function deps(
  roles: Record<string, RoleDoc | Error>,
  extra: Partial<TrustGuardDeps> = {},
): TrustGuardDeps & { asked: string[]; assumed: string[] } {
  const iam = fakeIam(roles);
  const assumed: string[] = [];
  return {
    asked: iam.asked,
    assumed,
    getPlatformAccountId: async () => PLATFORM,
    getMode: async () => "strict",
    getTrustedRoles: async () => NO_ALLOWLIST,
    assumeAnalysisClient: async (arn) => {
      assumed.push(arn);
      return iam.client;
    },
    ...extra,
  };
}

const SAFE_ANALYSIS: RoleDoc = {
  Arn: ANALYSIS,
  AssumeRolePolicyDocument: GOOD,
};
const roleDoc = (json: string, arn = TARGET): RoleDoc => ({
  Arn: arn,
  AssumeRolePolicyDocument: json,
});
const NO_CONDITION = policy({
  Effect: "Allow",
  Principal: { AWS: HOP_ROLE },
  Action: "sts:AssumeRole",
});
const ROOT_TRUST = policy({
  Effect: "Allow",
  Principal: { AWS: `arn:aws:iam::${PLATFORM}:root` },
  Action: "sts:AssumeRole",
  Condition: { StringEquals: { "sts:ExternalId": EXT } },
});

const NO_ALLOWLIST = { roleArns: [] as string[], ignoredAccountEntries: 0 };
const allowing =
  (...roleArns: string[]) =>
  async () => ({
    roleArns,
    ignoredAccountEntries: 0,
  });

const metricNames = (): string[] =>
  (emitMetrics as jest.Mock).mock.calls.map(
    (c) => (c[0] as { metrics: Array<{ name: string }> }).metrics[0].name,
  );

beforeEach(() => {
  __resetTrustGuardForTests();
  (emitMetrics as jest.Mock).mockClear();
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe("assertCrossAccountTrust (strict)", () => {
  it("passes a target whose trust policy is hop-role + matching ExternalId", async () => {
    const d = deps({
      "citadel-analysis": SAFE_ANALYSIS,
      "citadel-access": roleDoc(GOOD),
    });
    await expect(
      assertCrossAccountTrust(CTX, TARGET, EXT, d),
    ).resolves.toBeUndefined();
    expect(d.assumed).toEqual([ANALYSIS]);
    expect(d.asked).toEqual(["citadel-analysis", "citadel-access"]);
    expect(metricNames()).toEqual([]);
  });

  it("refuses a target with no sts:ExternalId condition", async () => {
    const d = deps({
      "citadel-analysis": SAFE_ANALYSIS,
      "citadel-access": roleDoc(NO_CONDITION),
    });
    const err = await assertCrossAccountTrust(CTX, TARGET, EXT, d).catch(
      (e) => e,
    );
    expect(err).toBeInstanceOf(CrossAccountTrustError);
    expect(err.findings).toEqual([`no-externalid-condition: ${TARGET}`]);
    expect(err.message).toContain(TARGET);
    expect(err.message).toContain("sts:ExternalId");
    expect(err.message).toContain(`register the role ARN ${TARGET}`);
    expect(err.message).not.toContain("allowlist account");
    expect(err.message).not.toContain(EXT);
    expect(metricNames()).toEqual([TRUST_GUARD_REFUSED_METRIC]);
  });

  it("refuses a target that trusts the platform account root", async () => {
    const d = deps({
      "citadel-analysis": SAFE_ANALYSIS,
      "citadel-access": roleDoc(ROOT_TRUST),
    });
    await expect(assertCrossAccountTrust(CTX, TARGET, EXT, d)).rejects.toThrow(
      /trusts-account-root/,
    );
  });

  it("refuses a target whose ExternalId condition names another id", async () => {
    const other = policy({
      Effect: "Allow",
      Principal: { AWS: HOP_ROLE },
      Action: "sts:AssumeRole",
      Condition: { StringEquals: { "sts:ExternalId": "another-orgs-id" } },
    });
    const d = deps({
      "citadel-analysis": SAFE_ANALYSIS,
      "citadel-access": roleDoc(other),
    });
    await expect(assertCrossAccountTrust(CTX, TARGET, EXT, d)).rejects.toThrow(
      /externalid-mismatch/,
    );
  });

  it("refuses when no analysis role is available", async () => {
    const d = deps({});
    await expect(
      assertCrossAccountTrust(
        { ...CTX, analysisRoleArn: undefined },
        TARGET,
        EXT,
        d,
      ),
    ).rejects.toThrow(/analysis-role-missing/);
    expect(d.assumed).toEqual([]);
  });

  it("refuses an analysis role in another account than the target", async () => {
    const d = deps({});
    await expect(
      assertCrossAccountTrust(
        { ...CTX, analysisRoleArn: `arn:aws:iam::444455556666:role/a` },
        TARGET,
        EXT,
        d,
      ),
    ).rejects.toThrow(/analysis-role-account-mismatch/);
    expect(d.assumed).toEqual([]);
  });

  it("refuses when the analysis role cannot be assumed", async () => {
    const d = deps(
      {},
      {
        assumeAnalysisClient: async () => {
          const err = new Error("denied");
          err.name = "AccessDenied";
          throw err;
        },
      },
    );
    await expect(assertCrossAccountTrust(CTX, TARGET, EXT, d)).rejects.toThrow(
      /inspection-failed: .*citadel-analysis \(AccessDenied\)/,
    );
  });

  it("checks the analysis role's own trust first and stops there when it is unsafe", async () => {
    const d = deps({
      "citadel-analysis": roleDoc(NO_CONDITION, ANALYSIS),
      "citadel-access": roleDoc(GOOD),
    });
    const err = await assertCrossAccountTrust(CTX, TARGET, EXT, d).catch(
      (e) => e,
    );
    expect(err.findings).toEqual([`no-externalid-condition: ${ANALYSIS}`]);
    expect(d.asked).toEqual(["citadel-analysis"]);
  });

  it("refuses a missing target role", async () => {
    const d = deps({
      "citadel-analysis": SAFE_ANALYSIS,
      "citadel-access": noSuchEntity(),
    });
    await expect(assertCrossAccountTrust(CTX, TARGET, EXT, d)).rejects.toThrow(
      /role-not-found/,
    );
  });

  it("refuses a role IAM resolved to a different ARN (same-named decoy)", async () => {
    const d = deps({
      "citadel-analysis": SAFE_ANALYSIS,
      "citadel-access": roleDoc(
        GOOD,
        `arn:aws:iam::222222222222:role/other/citadel-access`,
      ),
    });
    await expect(assertCrossAccountTrust(CTX, TARGET, EXT, d)).rejects.toThrow(
      /role-arn-mismatch/,
    );
  });

  it("refuses a target whose trust document IAM did not return", async () => {
    const d = deps({
      "citadel-analysis": SAFE_ANALYSIS,
      "citadel-access": { Arn: TARGET },
    });
    await expect(assertCrossAccountTrust(CTX, TARGET, EXT, d)).rejects.toThrow(
      /trust-policy-unreadable/,
    );
  });

  it("decodes a URL-encoded trust document", async () => {
    const d = deps({
      "citadel-analysis": SAFE_ANALYSIS,
      "citadel-access": roleDoc(encodeURIComponent(GOOD)),
    });
    await expect(
      assertCrossAccountTrust(CTX, TARGET, EXT, d),
    ).resolves.toBeUndefined();
  });

  it("refuses a blank external id without calling AWS", async () => {
    const d = deps({});
    await expect(assertCrossAccountTrust(CTX, TARGET, " ", d)).rejects.toThrow(
      /no-externalid-condition/,
    );
    expect(d.assumed).toEqual([]);
  });

  it("does nothing for a same-account target", async () => {
    const d = deps({});
    await assertCrossAccountTrust(
      CTX,
      `arn:aws:iam::${PLATFORM}:role/citadel-ds-1`,
      EXT,
      d,
    );
    expect(d.assumed).toEqual([]);
    expect(metricNames()).toEqual([]);
  });

  it("treats the target as cross-account when the platform account is unknown", async () => {
    const d = deps(
      {},
      {
        getPlatformAccountId: async () => {
          throw new Error("sts down");
        },
      },
    );
    await expect(assertCrossAccountTrust(CTX, TARGET, EXT, d)).rejects.toThrow(
      /inspection-failed/,
    );
  });

  it("skips the inspection for a registered role ARN and counts it", async () => {
    const d = deps({}, { getTrustedRoles: allowing(TARGET) });
    await assertCrossAccountTrust(CTX, TARGET, EXT, d);
    expect(d.assumed).toEqual([]);
    expect(metricNames()).toEqual([TRUST_GUARD_ALLOWLISTED_METRIC]);
  });

  it("records the exempted role ARN, not only the account, on the metric", async () => {
    const d = deps({}, { getTrustedRoles: allowing(TARGET) });
    await assertCrossAccountTrust(CTX, TARGET, EXT, d);
    const call = (emitMetrics as jest.Mock).mock.calls[0][0] as {
      properties: Record<string, unknown>;
    };
    expect(call.properties).toMatchObject({
      org: "Acme",
      targetRoleArn: TARGET,
    });
  });

  it("still refuses an unsafe role in an account whose other role is registered", async () => {
    const OTHER = `arn:aws:iam::${CUSTOMER}:role/citadel-other`;
    const d = deps(
      {
        "citadel-analysis": SAFE_ANALYSIS,
        "citadel-access": roleDoc(NO_CONDITION),
      },
      { getTrustedRoles: allowing(OTHER) },
    );
    const err = await assertCrossAccountTrust(CTX, TARGET, EXT, d).catch(
      (e) => e,
    );
    expect(err).toBeInstanceOf(CrossAccountTrustError);
    expect(err.findings).toEqual([`no-externalid-condition: ${TARGET}`]);
    expect(metricNames()).toEqual([TRUST_GUARD_REFUSED_METRIC]);
  });

  it("exempts the registered role while its sibling in the same account is refused", async () => {
    const OTHER = `arn:aws:iam::${CUSTOMER}:role/citadel-other`;
    const roles = {
      "citadel-analysis": SAFE_ANALYSIS,
      "citadel-access": roleDoc(NO_CONDITION),
      "citadel-other": roleDoc(NO_CONDITION, OTHER),
    };
    const d = deps(roles, { getTrustedRoles: allowing(OTHER) });
    await expect(
      assertCrossAccountTrust(CTX, OTHER, EXT, d),
    ).resolves.toBeUndefined();
    expect(d.assumed).toEqual([]);
    await expect(assertCrossAccountTrust(CTX, TARGET, EXT, d)).rejects.toThrow(
      CrossAccountTrustError,
    );
  });

  it.each([
    ["a longer name with the same prefix", `${TARGET}-2`],
    [
      "the same name under a path",
      `arn:aws:iam::${CUSTOMER}:role/p/citadel-access`,
    ],
    [
      "the same name in another account",
      `arn:aws:iam::${PLATFORM}:role/citadel-access`,
    ],
    ["another case", `arn:aws:iam::${CUSTOMER}:role/Citadel-Access`],
  ])("does not exempt a role registered as %s", async (_label, registered) => {
    const d = deps(
      {
        "citadel-analysis": SAFE_ANALYSIS,
        "citadel-access": roleDoc(NO_CONDITION),
      },
      { getTrustedRoles: allowing(registered) },
    );
    await expect(assertCrossAccountTrust(CTX, TARGET, EXT, d)).rejects.toThrow(
      CrossAccountTrustError,
    );
  });

  it("does not treat a registered ARN as a wildcard or prefix", async () => {
    const d = deps(
      {
        "citadel-analysis": SAFE_ANALYSIS,
        "citadel-access": roleDoc(NO_CONDITION),
      },
      {
        getTrustedRoles: allowing(
          `arn:aws:iam::${CUSTOMER}:role/*`,
          `arn:aws:iam::${CUSTOMER}:role/citadel-*`,
          CUSTOMER,
        ),
      },
    );
    await expect(assertCrossAccountTrust(CTX, TARGET, EXT, d)).rejects.toThrow(
      CrossAccountTrustError,
    );
  });

  it("does not let another organisation's allowlist apply", async () => {
    const d = deps(
      {
        "citadel-analysis": SAFE_ANALYSIS,
        "citadel-access": roleDoc(NO_CONDITION),
      },
      {
        getTrustedRoles: async (org) =>
          org === "Other"
            ? { roleArns: [TARGET], ignoredAccountEntries: 0 }
            : NO_ALLOWLIST,
      },
    );
    await expect(assertCrossAccountTrust(CTX, TARGET, EXT, d)).rejects.toThrow(
      CrossAccountTrustError,
    );
  });

  it("grants no exemption when the allowlist cannot be read", async () => {
    const d = deps(
      {
        "citadel-analysis": SAFE_ANALYSIS,
        "citadel-access": roleDoc(NO_CONDITION),
      },
      {
        getTrustedRoles: async () => {
          throw new Error("ddb down");
        },
      },
    );
    await expect(assertCrossAccountTrust(CTX, TARGET, EXT, d)).rejects.toThrow(
      CrossAccountTrustError,
    );
  });

  it("applies no allowlist when the organisation is unknown", async () => {
    const getTrustedRoles = jest.fn(allowing(TARGET));
    const d = deps(
      {
        "citadel-analysis": SAFE_ANALYSIS,
        "citadel-access": roleDoc(NO_CONDITION),
      },
      { getTrustedRoles },
    );
    await expect(
      assertCrossAccountTrust({ ...CTX, org: undefined }, TARGET, EXT, d),
    ).rejects.toThrow(CrossAccountTrustError);
    expect(getTrustedRoles).not.toHaveBeenCalled();
  });

  it("treats an unreadable mode as strict", async () => {
    const d = deps(
      {
        "citadel-analysis": SAFE_ANALYSIS,
        "citadel-access": roleDoc(NO_CONDITION),
      },
      {
        getMode: async () => {
          throw new Error("ssm down");
        },
      },
    );
    await expect(assertCrossAccountTrust(CTX, TARGET, EXT, d)).rejects.toThrow(
      CrossAccountTrustError,
    );
  });

  it("reuses a verdict inside the cache window and re-inspects after it", async () => {
    let t = 1_000;
    const d = deps(
      { "citadel-analysis": SAFE_ANALYSIS, "citadel-access": roleDoc(GOOD) },
      { now: () => t },
    );
    await assertCrossAccountTrust(CTX, TARGET, EXT, d);
    await assertCrossAccountTrust(CTX, TARGET, EXT, d);
    expect(d.assumed).toHaveLength(1);
    t += 61_000;
    await assertCrossAccountTrust(CTX, TARGET, EXT, d);
    expect(d.assumed).toHaveLength(2);
  });

  it("still refuses on a cached unsafe verdict", async () => {
    const d = deps({
      "citadel-analysis": SAFE_ANALYSIS,
      "citadel-access": roleDoc(NO_CONDITION),
    });
    await expect(assertCrossAccountTrust(CTX, TARGET, EXT, d)).rejects.toThrow(
      CrossAccountTrustError,
    );
    await expect(assertCrossAccountTrust(CTX, TARGET, EXT, d)).rejects.toThrow(
      CrossAccountTrustError,
    );
    expect(d.assumed).toHaveLength(1);
  });
});

describe.each(["permissive", "shadow"] as const)(
  "assertCrossAccountTrust (%s)",
  (mode) => {
    it("lets an unsafe target through and counts the would-be refusal", async () => {
      const d = deps(
        {
          "citadel-analysis": SAFE_ANALYSIS,
          "citadel-access": roleDoc(NO_CONDITION),
        },
        { getMode: async () => mode },
      );
      await expect(
        assertCrossAccountTrust(CTX, TARGET, EXT, d),
      ).resolves.toBeUndefined();
      expect(metricNames()).toEqual([TRUST_GUARD_WOULD_BLOCK_METRIC]);
      const emitted = (emitMetrics as jest.Mock).mock.calls[0][0];
      expect(emitted.dimensions).toEqual({ Hop: "datastore" });
      expect(emitted.properties.mode).toBe(mode);
    });

    it("lets a target with no analysis role through", async () => {
      const d = deps({}, { getMode: async () => mode });
      await expect(
        assertCrossAccountTrust(
          { ...CTX, analysisRoleArn: undefined },
          TARGET,
          EXT,
          d,
        ),
      ).resolves.toBeUndefined();
      expect(metricNames()).toEqual([TRUST_GUARD_WOULD_BLOCK_METRIC]);
    });
  },
);

describe("the stored allowlist (CIT-651)", () => {
  const LEGACY_ACCOUNT = "444455556666";
  const ORG_UUID = "11111111-1111-4111-8111-111111111111";
  const ddb = mockClient(DynamoDBDocumentClient);
  const env = process.env.ORGANIZATIONS_TABLE;

  function storeRow(row: Record<string, unknown>) {
    ddb.reset();
    ddb.on(GetCommand, { Key: { orgId: "NAME#Acme" } }).resolves({
      Item: {
        orgId: "NAME#Acme",
        itemType: "name_reservation",
        reservedOrgId: ORG_UUID,
      },
    });
    ddb
      .on(GetCommand, { Key: { orgId: ORG_UUID } })
      .resolves({ Item: { orgId: ORG_UUID, name: "Acme", ...row } });
  }

  const unsafeRoles = {
    "citadel-analysis": SAFE_ANALYSIS,
    "citadel-access": roleDoc(NO_CONDITION),
  };
  // The default reader is under test: no getTrustedRoles override.
  const readerDeps = () => {
    const d = deps(unsafeRoles);
    delete d.getTrustedRoles;
    return d;
  };
  const ignoredWarnings = () =>
    (console.warn as jest.Mock).mock.calls.filter((c) =>
      String(c[0]).includes("stored account entries ignored"),
    );

  beforeEach(() => {
    process.env.ORGANIZATIONS_TABLE = "test-orgs";
  });
  afterEach(() => {
    if (env === undefined) delete process.env.ORGANIZATIONS_TABLE;
    else process.env.ORGANIZATIONS_TABLE = env;
  });

  it("exempts a role ARN stored under trustedCrossAccountRoleArns", async () => {
    storeRow({ trustedCrossAccountRoleArns: [TARGET] });
    const d = readerDeps();
    await assertCrossAccountTrust(CTX, TARGET, EXT, d);
    expect(d.assumed).toEqual([]);
    expect(metricNames()).toEqual([TRUST_GUARD_ALLOWLISTED_METRIC]);
    expect(ignoredWarnings()).toHaveLength(0);
  });

  it("exempts nothing for a stored account entry, and warns with the count only", async () => {
    storeRow({ trustedCrossAccountIds: [CUSTOMER, LEGACY_ACCOUNT] });
    const d = readerDeps();
    await expect(assertCrossAccountTrust(CTX, TARGET, EXT, d)).rejects.toThrow(
      CrossAccountTrustError,
    );
    expect(metricNames()).toEqual([TRUST_GUARD_REFUSED_METRIC]);
    const warnings = ignoredWarnings();
    expect(warnings).toHaveLength(1);
    expect(warnings[0][1]).toEqual({ org: "Acme", ignoredAccountEntries: 2 });
    const logged = JSON.stringify(warnings);
    expect(logged).not.toContain(CUSTOMER);
    expect(logged).not.toContain(LEGACY_ACCOUNT);
  });

  it("warns once per evaluation, also when the allowlist read is cached", async () => {
    storeRow({ trustedCrossAccountIds: [CUSTOMER] });
    const d = readerDeps();
    await assertCrossAccountTrust(CTX, TARGET, EXT, d).catch(() => undefined);
    await assertCrossAccountTrust(CTX, TARGET, EXT, d).catch(() => undefined);
    expect(ignoredWarnings()).toHaveLength(2);
  });

  it("warns, and still exempts the registered role, when both attributes are stored", async () => {
    storeRow({
      trustedCrossAccountIds: [CUSTOMER],
      trustedCrossAccountRoleArns: [TARGET],
    });
    const d = readerDeps();
    await assertCrossAccountTrust(CTX, TARGET, EXT, d);
    expect(metricNames()).toEqual([TRUST_GUARD_ALLOWLISTED_METRIC]);
    expect(ignoredWarnings()[0][1]).toEqual({
      org: "Acme",
      ignoredAccountEntries: 1,
    });
  });

  it("does not warn when no account entry is stored", async () => {
    storeRow({});
    const d = readerDeps();
    await assertCrossAccountTrust(CTX, TARGET, EXT, d).catch(() => undefined);
    expect(ignoredWarnings()).toHaveLength(0);
  });

  it("ignores a malformed stored role ARN (a wildcard grants nothing)", async () => {
    storeRow({
      trustedCrossAccountRoleArns: [
        `arn:aws:iam::${CUSTOMER}:role/*`,
        CUSTOMER,
      ],
    });
    const d = readerDeps();
    await expect(assertCrossAccountTrust(CTX, TARGET, EXT, d)).rejects.toThrow(
      CrossAccountTrustError,
    );
  });

  it("does not warn for a same-account target, which is never inspected", async () => {
    storeRow({ trustedCrossAccountIds: [CUSTOMER] });
    const d = readerDeps();
    await assertCrossAccountTrust(
      CTX,
      `arn:aws:iam::${PLATFORM}:role/x`,
      EXT,
      d,
    );
    expect(ignoredWarnings()).toHaveLength(0);
  });
});

describe("assumeInspectedCredentials", () => {
  const CREDS = {
    accessKeyId: "AKIA",
    secretAccessKey: "secret",
    sessionToken: "token",
  };
  const ctx: TrustGuardContext = { hop: "import-describe", org: "Acme" };

  function run(
    roles: Record<string, RoleDoc | Error>,
    extra: Partial<TrustGuardDeps> = {},
  ) {
    const iam = fakeIam(roles);
    const assume = jest.fn(async () => CREDS);
    const base: TrustGuardDeps = {
      getPlatformAccountId: async () => PLATFORM,
      getMode: async () => "strict",
      getTrustedRoles: async () => NO_ALLOWLIST,
      ...extra,
    };
    return {
      assume,
      asked: iam.asked,
      call: () =>
        assumeInspectedCredentials(ctx, ANALYSIS, EXT, {
          ...base,
          assume,
          iamFromCredentials: () => iam.client,
        }),
    };
  }

  it("returns the credentials when the role's own trust policy is safe", async () => {
    const r = run({ "citadel-analysis": SAFE_ANALYSIS });
    await expect(r.call()).resolves.toEqual(CREDS);
    expect(r.assume).toHaveBeenCalledTimes(1);
    expect(r.asked).toEqual(["citadel-analysis"]);
  });

  it("refuses (strict) a role whose own trust has no ExternalId condition, returning no credentials", async () => {
    const r = run({ "citadel-analysis": roleDoc(NO_CONDITION, ANALYSIS) });
    await expect(r.call()).rejects.toThrow(/no-externalid-condition/);
  });

  it("refuses (strict) a role that cannot read itself", async () => {
    const denied = new Error("not authorized");
    denied.name = "AccessDenied";
    const r = run({ "citadel-analysis": denied });
    await expect(r.call()).rejects.toThrow(/inspection-failed/);
  });

  it("returns the credentials without inspecting a registered role ARN", async () => {
    const r = run({}, { getTrustedRoles: allowing(ANALYSIS) });
    await expect(r.call()).resolves.toEqual(CREDS);
    expect(r.assume).toHaveBeenCalledTimes(1);
    expect(r.asked).toEqual([]);
  });

  it("returns the credentials under shadow and counts the would-be refusal", async () => {
    const r = run(
      { "citadel-analysis": roleDoc(NO_CONDITION, ANALYSIS) },
      { getMode: async () => "shadow" },
    );
    await expect(r.call()).resolves.toEqual(CREDS);
    expect(r.assume).toHaveBeenCalledTimes(1);
    expect(metricNames()).toEqual([TRUST_GUARD_WOULD_BLOCK_METRIC]);
  });

  it("assumes once more after a cached pass instead of reusing credentials", async () => {
    const r = run({ "citadel-analysis": SAFE_ANALYSIS });
    await r.call();
    await r.call();
    expect(r.assume).toHaveBeenCalledTimes(2);
    expect(r.asked).toEqual(["citadel-analysis"]);
  });

  it("does nothing extra for a same-account role", async () => {
    const same = `arn:aws:iam::${PLATFORM}:role/x`;
    const iam = fakeIam({});
    const assume = jest.fn(async () => CREDS);
    await assumeInspectedCredentials(ctx, same, EXT, {
      getPlatformAccountId: async () => PLATFORM,
      assume,
      iamFromCredentials: () => iam.client,
    });
    expect(assume).toHaveBeenCalledTimes(1);
    expect(iam.asked).toEqual([]);
  });
});
