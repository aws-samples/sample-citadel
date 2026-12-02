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
