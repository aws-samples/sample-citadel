/**
 * Organisation trust policy: the pure builder behind
 * Query.organizationTrustPolicy.
 */
import {
  CROSS_ACCOUNT_HOPS,
  crossAccountHopsParameterPath,
  type CrossAccountHop,
} from "../cross-account-hops";
import type { ExternalIdHop } from "../external-id";
import {
  buildOrganizationTrustPolicy,
  TrustPolicyError,
} from "../trust-policy";

const ACCOUNT = "123456789012";
const EXTERNAL_ID = "Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MGFi";

function roleArn(name: string): string {
  return `arn:aws:iam::${ACCOUNT}:role/${name}`;
}

/** One role per Lambda; the four import hops share the import resolver role. */
function allHops(): Record<string, string> {
  return {
    datastore: roleArn("DataStoreResolverRole"),
    "import-invoke": roleArn("AgentMessageHandlerRole"),
    "import-attest": roleArn("AgentConfigResolverRole"),
    "import-test": roleArn("AgentImportResolverRole"),
    "import-discover": roleArn("AgentImportResolverRole"),
    "import-describe": roleArn("AgentImportResolverRole"),
    "import-propose": roleArn("AgentImportResolverRole"),
  };
}

describe("cross-account hop catalogue", () => {
  test("lists every hop an organisation external id is presented on", () => {
    expect([...CROSS_ACCOUNT_HOPS].sort()).toEqual(
      [
        "datastore",
        "import-attest",
        "import-describe",
        "import-discover",
        "import-invoke",
        "import-propose",
        "import-test",
      ].sort(),
    );
  });

  test("is the same type as the external-id hop (compile-time)", () => {
    const a: ExternalIdHop = "datastore" as CrossAccountHop;
    const b: CrossAccountHop = "import-test" as ExternalIdHop;
    expect([a, b]).toEqual(["datastore", "import-test"]);
  });

  test("the SSM path is per environment and has no trailing slash", () => {
    expect(crossAccountHopsParameterPath("dev")).toBe(
      "/citadel/dev/cross-account-hops",
    );
  });
});

describe("buildOrganizationTrustPolicy", () => {
  test("returns the org, id, one principal per hop in catalogue order", () => {
    const policy = buildOrganizationTrustPolicy({
      orgId: "Operations",
      externalId: EXTERNAL_ID,
      hopRoleArns: allHops(),
    });

    expect(policy.orgId).toBe("Operations");
    expect(policy.externalId).toBe(EXTERNAL_ID);
    expect(policy.principals.map((p) => p.hop)).toEqual([
      ...CROSS_ACCOUNT_HOPS,
    ]);
    expect(policy.principals.find((p) => p.hop === "datastore")?.roleArn).toBe(
      roleArn("DataStoreResolverRole"),
    );
  });

  test("document is a JSON trust policy with sorted, de-duplicated role ARNs", () => {
    const policy = buildOrganizationTrustPolicy({
      orgId: "Operations",
      externalId: EXTERNAL_ID,
      hopRoleArns: allHops(),
    });

    const doc = JSON.parse(policy.document);
    expect(doc).toEqual({
      Version: "2012-10-17",
      Statement: [
        {
          Effect: "Allow",
          Principal: {
            AWS: [
              roleArn("AgentConfigResolverRole"),
              roleArn("AgentImportResolverRole"),
              roleArn("AgentMessageHandlerRole"),
              roleArn("DataStoreResolverRole"),
            ],
          },
          Action: "sts:AssumeRole",
          Condition: { StringEquals: { "sts:ExternalId": EXTERNAL_ID } },
        },
      ],
    });
  });

  test("document is pretty-printed for pasting", () => {
    const { document } = buildOrganizationTrustPolicy({
      orgId: "Operations",
      externalId: EXTERNAL_ID,
      hopRoleArns: allHops(),
    });
    expect(document).toContain('\n  "Version": "2012-10-17"');
  });

  test("never trusts an account root", () => {
    const { document } = buildOrganizationTrustPolicy({
      orgId: "Operations",
      externalId: EXTERNAL_ID,
      hopRoleArns: allHops(),
    });
    expect(document).not.toMatch(/:root/);
  });

  test("is deterministic regardless of the order the ARNs arrive in", () => {
    const forward = allHops();
    const reversed = Object.fromEntries(Object.entries(forward).reverse());
    const a = buildOrganizationTrustPolicy({
      orgId: "o",
      externalId: EXTERNAL_ID,
      hopRoleArns: forward,
    });
    const b = buildOrganizationTrustPolicy({
      orgId: "o",
      externalId: EXTERNAL_ID,
      hopRoleArns: reversed,
    });
    expect(b).toEqual(a);
  });

  test("a missing hop is an explicit error that names the hop, not an empty list", () => {
    const hops = allHops();
    delete hops["import-attest"];
    expect(() =>
      buildOrganizationTrustPolicy({
        orgId: "o",
        externalId: EXTERNAL_ID,
        hopRoleArns: hops,
      }),
    ).toThrow(TrustPolicyError);
    expect(() =>
      buildOrganizationTrustPolicy({
        orgId: "o",
        externalId: EXTERNAL_ID,
        hopRoleArns: hops,
      }),
    ).toThrow(/import-attest/);
  });

  test("no hop parameters at all is an error", () => {
    expect(() =>
      buildOrganizationTrustPolicy({
        orgId: "o",
        externalId: EXTERNAL_ID,
        hopRoleArns: {},
      }),
    ).toThrow(TrustPolicyError);
  });

  test("a blank role ARN counts as missing", () => {
    const hops = { ...allHops(), datastore: "  " };
    expect(() =>
      buildOrganizationTrustPolicy({
        orgId: "o",
        externalId: EXTERNAL_ID,
        hopRoleArns: hops,
      }),
    ).toThrow(/datastore/);
  });

  test.each([
    ["an account root", `arn:aws:iam::${ACCOUNT}:root`],
    ["an assumed-role session ARN", `arn:aws:sts::${ACCOUNT}:assumed-role/R/s`],
    ["a plain string", "not-an-arn"],
    ["a role ARN with a wildcard", `arn:aws:iam::${ACCOUNT}:role/*`],
  ])("rejects %s as a principal", (_label, bad) => {
    expect(() =>
      buildOrganizationTrustPolicy({
        orgId: "o",
        externalId: EXTERNAL_ID,
        hopRoleArns: { ...allHops(), datastore: bad },
      }),
    ).toThrow(TrustPolicyError);
  });

  test("accepts a role ARN with a path and other partitions", () => {
    const hops = {
      ...allHops(),
      datastore:
        "arn:aws-us-gov:iam::123456789012:role/service/Path-Role_1+=,.@-",
    };
    const policy = buildOrganizationTrustPolicy({
      orgId: "o",
      externalId: EXTERNAL_ID,
      hopRoleArns: hops,
    });
    expect(policy.principals[0].roleArn).toContain("role/service/");
  });

  test("ignores a parameter that is not a known hop", () => {
    const policy = buildOrganizationTrustPolicy({
      orgId: "o",
      externalId: EXTERNAL_ID,
      hopRoleArns: { ...allHops(), "something-else": roleArn("Other") },
    });
    expect(policy.principals).toHaveLength(CROSS_ACCOUNT_HOPS.length);
    expect(policy.document).not.toContain("Other");
  });

  test("a blank external id is refused", () => {
    expect(() =>
      buildOrganizationTrustPolicy({
        orgId: "o",
        externalId: "",
        hopRoleArns: allHops(),
      }),
    ).toThrow(TrustPolicyError);
  });

  test("the error message never contains the external id", () => {
    try {
      buildOrganizationTrustPolicy({
        orgId: "o",
        externalId: EXTERNAL_ID,
        hopRoleArns: {},
      });
      throw new Error("expected a throw");
    } catch (error) {
      expect(String((error as Error).message)).not.toContain(EXTERNAL_ID);
    }
  });
});

describe("buildOrganizationTrustPolicy: optional aws:PrincipalOrgID", () => {
  const AWS_ORG = "o-a1b2c3d4e5";

  function build(principalOrgId?: unknown) {
    return buildOrganizationTrustPolicy({
      orgId: "Operations",
      externalId: EXTERNAL_ID,
      hopRoleArns: allHops(),
      ...(principalOrgId === undefined
        ? {}
        : { principalOrgId: principalOrgId as string }),
    });
  }

  function condition(document: string): Record<string, unknown> {
    return JSON.parse(document).Statement[0].Condition;
  }

  test("adds aws:PrincipalOrgID next to sts:ExternalId when an id is supplied", () => {
    expect(condition(build(AWS_ORG).document)).toEqual({
      StringEquals: {
        "sts:ExternalId": EXTERNAL_ID,
        "aws:PrincipalOrgID": AWS_ORG,
      },
    });
  });

  test("keeps the external id condition when an id is supplied (never instead of it)", () => {
    const doc = condition(build(AWS_ORG).document) as {
      StringEquals: Record<string, string>;
    };
    expect(doc.StringEquals["sts:ExternalId"]).toBe(EXTERNAL_ID);
  });

  test("keeps principals, action and effect unchanged when an id is supplied", () => {
    const withId = JSON.parse(build(AWS_ORG).document).Statement[0];
    const without = JSON.parse(build().document).Statement[0];
    expect(withId.Principal).toEqual(without.Principal);
    expect(withId.Action).toBe(without.Action);
    expect(withId.Effect).toBe(without.Effect);
  });

  test("the document is the same as today's when no id is supplied", () => {
    const expected = JSON.stringify(
      {
        Version: "2012-10-17",
        Statement: [
          {
            Effect: "Allow",
            Principal: {
              AWS: [
                roleArn("AgentConfigResolverRole"),
                roleArn("AgentImportResolverRole"),
                roleArn("AgentMessageHandlerRole"),
                roleArn("DataStoreResolverRole"),
              ],
            },
            Action: "sts:AssumeRole",
            Condition: { StringEquals: { "sts:ExternalId": EXTERNAL_ID } },
          },
        ],
      },
      null,
      2,
    );
    expect(build().document).toBe(expected);
    expect(build().document).not.toContain("PrincipalOrgID");
  });

  test("the result keeps the same keys with and without an id", () => {
    expect(Object.keys(build(AWS_ORG)).sort()).toEqual(
      Object.keys(build()).sort(),
    );
  });

  test.each([
    ["the shortest valid id (10 characters)", "o-abcdefghij"],
    ["the longest valid id (32 characters)", `o-${"a1".repeat(16)}`],
    ["digits only", "o-0123456789"],
  ])("accepts %s", (_label, id) => {
    expect(
      (
        condition(build(id).document) as {
          StringEquals: Record<string, string>;
        }
      ).StringEquals["aws:PrincipalOrgID"],
    ).toBe(id);
  });

  test.each([
    ["upper case", "o-A1B2C3D4E5"],
    ["mixed case after the prefix", "o-a1b2C3d4e5"],
    ["an upper-case prefix", "O-a1b2c3d4e5"],
    ["the wrong prefix", "r-a1b2c3d4e5"],
    ["an organisational-unit id", "ou-ab12-cd34ef56"],
    ["no prefix", "a1b2c3d4e5"],
    ["too short (9 characters)", "o-a1b2c3d4e"],
    ["too long (33 characters)", `o-${"a".repeat(33)}`],
    ["a wildcard", "o-*"],
    ["a wildcard inside an id", "o-a1b2c3d4*5"],
    ["a question mark", "o-a1b2c3d4e?"],
    ["only a wildcard", "*"],
    ["an ARN", "arn:aws:organizations::123456789012:organization/o-a1b2c3d4e5"],
    ["an empty string", ""],
    ["surrounding whitespace", " o-a1b2c3d4e5 "],
    ["a trailing newline", "o-a1b2c3d4e5\n"],
    ["an id with a path separator", "o-a1b2c3d4/5"],
    ["null", null],
    ["a number", 12345678901],
  ])("refuses %s instead of dropping it", (_label, id) => {
    expect(() =>
      buildOrganizationTrustPolicy({
        orgId: "o",
        externalId: EXTERNAL_ID,
        hopRoleArns: allHops(),
        principalOrgId: id as string,
      }),
    ).toThrow(TrustPolicyError);
  });

  test("the refusal names the expected format and never repeats the id", () => {
    const bad = "O-SECRETLOOKING";
    try {
      build(bad);
      throw new Error("expected a throw");
    } catch (error) {
      const message = String((error as Error).message);
      expect(message).toMatch(/aws:PrincipalOrgID/);
      expect(message).toMatch(/o-/);
      expect(message).not.toContain(bad);
    }
  });

  test("the external id condition is present with and without an id", () => {
    for (const id of [undefined, AWS_ORG]) {
      const c = condition(build(id).document) as {
        StringEquals: Record<string, string>;
      };
      expect(c.StringEquals["sts:ExternalId"]).toBe(EXTERNAL_ID);
    }
  });

  test("a blank external id is still refused when an id is supplied", () => {
    expect(() =>
      buildOrganizationTrustPolicy({
        orgId: "o",
        externalId: "",
        hopRoleArns: allHops(),
        principalOrgId: AWS_ORG,
      }),
    ).toThrow(TrustPolicyError);
  });

  test("the generated document still passes the cross-account trust inspection", () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { evaluateTrustPolicy } = require("../cross-account-trust-guard");
    expect(
      evaluateTrustPolicy(build(AWS_ORG).document, {
        platformAccountId: ACCOUNT,
        externalId: EXTERNAL_ID,
      }),
    ).toEqual([]);
  });
});
