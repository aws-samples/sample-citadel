/**
 * CIT-787 part 2: the read-only twin of an S3 data store's role
 * (`citadel-ds-ro-<dataStoreId>`). The names, the one-action policy and the
 * rule for which stores get a twin are pure data, shared by the resolver (which
 * keeps the twin with the store), the backfill script and the cap-docparse
 * reader, so the three cannot drift.
 */
import {
  READ_TWIN_ROLE_PREFIX,
  READ_TWIN_TAG_KEY,
  readTwinBucket,
  readTwinPolicies,
  readTwinResourceId,
  readTwinRoleArn,
  readTwinRoleName,
  readTwinTags,
  readTwinTarget,
} from "../ds-read-twin";
import { PROVISIONER_ROLE_PREFIX } from "../provisioner-role";
import { PolicyManager } from "../policy-manager";

const ID = "0b6f3c1e-8f0e-4a39-9d52-3c1f6a7b9d10";

describe("names", () => {
  test("the role is inside the citadel-ds- family, so the datastore boundary and the resolver's grants apply", () => {
    expect(readTwinRoleName(ID)).toBe(`citadel-ds-ro-${ID}`);
    expect(READ_TWIN_ROLE_PREFIX).toBe("citadel-ds-ro-");
    expect(readTwinRoleName(ID).startsWith("citadel-ds-")).toBe(true);
  });

  test("PolicyManager builds the same name from the resource id", () => {
    expect(readTwinResourceId(ID)).toBe(`ro-${ID}`);
    expect(PolicyManager.getRoleName(readTwinResourceId(ID), "datastore")).toBe(
      readTwinRoleName(ID),
    );
  });

  test("the name is not the store's own role and is outside the provisioner sweeper's prefix", () => {
    expect(readTwinRoleName(ID)).not.toBe(PolicyManager.getRoleName(ID));
    expect(readTwinRoleName(ID).startsWith(PROVISIONER_ROLE_PREFIX)).toBe(
      false,
    );
  });

  test("the ARN is built from the account and the role name", () => {
    expect(readTwinRoleArn("123456789012", ID)).toBe(
      `arn:aws:iam::123456789012:role/citadel-ds-ro-${ID}`,
    );
  });

  test.each(["", "../x", "a/b", "a b", "a*", "x".repeat(41), "-abc", "a:b"])(
    "refuses a data store id that is not safe in a role name: %p",
    (bad) => {
      expect(() => readTwinRoleName(bad)).toThrow();
      expect(() => readTwinResourceId(bad)).toThrow();
      expect(() => readTwinRoleArn("123456789012", bad)).toThrow();
    },
  );
});

describe("the bucket", () => {
  test("is trimmed and lower-cased, like the S3 adapter does", () => {
    expect(readTwinBucket({ bucketName: "  Citadel-Docs " })).toBe(
      "citadel-docs",
    );
  });

  test.each([
    ["no bucket", {}],
    ["not a string", { bucketName: 7 }],
    ["a wildcard", { bucketName: "docs-*" }],
    ["a question mark", { bucketName: "docs-?" }],
    ["a slash", { bucketName: "docs/x" }],
    ["a variable", { bucketName: "docs-${aws:username}" }],
    ["too short", { bucketName: "ab" }],
    ["two dots", { bucketName: "a..b" }],
    ["an IP address", { bucketName: "10.0.0.1" }],
    ["an underscore", { bucketName: "a_b-docs" }],
  ])("a name with %s is refused", (_why, config) => {
    expect(readTwinBucket(config)).toBeUndefined();
  });

  test("a config that is not an object has no bucket", () => {
    expect(readTwinBucket(undefined)).toBeUndefined();
    expect(readTwinBucket(null)).toBeUndefined();
    expect(readTwinBucket("citadel-docs")).toBeUndefined();
    expect(readTwinBucket(["citadel-docs"])).toBeUndefined();
  });
});

describe("the policy", () => {
  test("is one statement: s3:GetObject on the objects of that bucket, and nothing else", () => {
    expect(readTwinPolicies("citadel-docs")).toEqual([
      {
        actions: ["s3:GetObject"],
        resources: ["arn:aws:s3:::citadel-docs/*"],
      },
    ]);
  });

  test("has no list, put, delete, tagging or bucket-level action", () => {
    const actions = readTwinPolicies("citadel-docs").flatMap((s) => s.actions);
    for (const a of actions) {
      expect(a).toBe("s3:GetObject");
    }
  });

  test("refuses a bucket name that is not a plain bucket name", () => {
    expect(() => readTwinPolicies("docs-*")).toThrow();
    expect(() => readTwinPolicies("")).toThrow();
    expect(() => readTwinPolicies("Citadel-Docs")).toThrow();
  });
});

describe("which stores get a twin", () => {
  test("a connected-style S3 store in the platform account does", () => {
    expect(
      readTwinTarget("S3", { bucketName: "Citadel-Docs", versioning: true }),
    ).toEqual({ bucket: "citadel-docs" });
  });

  test("a store of another type does not", () => {
    expect(readTwinTarget("DynamoDB", { bucketName: "citadel-docs" })).toBe(
      undefined,
    );
    expect(readTwinTarget("S3_TABLES", { bucketName: "citadel-docs" })).toBe(
      undefined,
    );
    expect(readTwinTarget(undefined, { bucketName: "citadel-docs" })).toBe(
      undefined,
    );
  });

  test("a store with a customer-account role does not, whatever the value is", () => {
    for (const crossAccountRoleArn of [
      "arn:aws:iam::999988887777:role/customer",
      "x",
      " ",
    ]) {
      expect(
        readTwinTarget("S3", {
          bucketName: "citadel-docs",
          crossAccountRoleArn,
        }),
      ).toBeUndefined();
    }
  });

  test("an empty or null customer role means there is none", () => {
    for (const crossAccountRoleArn of ["", null, undefined]) {
      expect(
        readTwinTarget("S3", {
          bucketName: "citadel-docs",
          crossAccountRoleArn,
        }),
      ).toEqual({ bucket: "citadel-docs" });
    }
  });

  test("a store without a usable bucket does not", () => {
    expect(readTwinTarget("S3", {})).toBeUndefined();
    expect(readTwinTarget("S3", { bucketName: "a*b" })).toBeUndefined();
  });
});

describe("tags", () => {
  test("carry the marker, and a tenant tag cannot override it", () => {
    expect(readTwinTags({ team: "x", [READ_TWIN_TAG_KEY]: "false" })).toEqual({
      team: "x",
      [READ_TWIN_TAG_KEY]: "true",
    });
    expect(readTwinTags(undefined)).toEqual({ [READ_TWIN_TAG_KEY]: "true" });
  });
});
