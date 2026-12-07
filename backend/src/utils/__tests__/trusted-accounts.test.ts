/**
 * CIT-651: the cross-account allowlist holds exact role ARNs. These tests pin
 * the ARN validation that setOrganizationTrustedRoleArns and the guard share.
 */
import {
  MAX_TRUSTED_ROLE_ARNS,
  TRUSTED_ROLE_ARNS_ATTRIBUTE,
  isRegistrableRoleArn,
  normalizeRoleArns,
} from "../trusted-accounts";

const ACCOUNT = "222222222222";
const ok = (suffix: string, partition = "aws") =>
  `arn:${partition}:iam::${ACCOUNT}:role/${suffix}`;

describe("isRegistrableRoleArn", () => {
  it.each([
    ["a plain role", ok("citadel-access")],
    ["a role with a one-level path", ok("citadel/citadel-access")],
    ["a role with a deep path", ok("org/team/env/citadel-access")],
    ["a name with the IAM punctuation set", ok("a+b=c,d.e@f_g-h")],
    ["the aws-cn partition", ok("citadel-access", "aws-cn")],
    ["the aws-us-gov partition", ok("citadel-access", "aws-us-gov")],
    ["a 64-character role name", ok("r".repeat(64))],
  ])("accepts %s", (_label, arn) => {
    expect(isRegistrableRoleArn(arn)).toBe(true);
  });

  it.each([
    ["a wildcard role name", ok("*")],
    ["a trailing wildcard", ok("citadel-*")],
    ["a wildcard in the path", ok("citadel/*/x")],
    ["a wildcard account", "arn:aws:iam::*:role/citadel-access"],
    ["a question mark", ok("citadel-?")],
    ["an empty role name", `arn:aws:iam::${ACCOUNT}:role/`],
    ["a trailing slash", ok("citadel/")],
    ["an empty path segment", ok("citadel//x")],
    ["a dot-dot path segment", ok("citadel/../x")],
    ["a dot path segment", ok("./x")],
    ["a 65-character role name", ok("r".repeat(65))],
    ["an 11-digit account", "arn:aws:iam::22222222222:role/x"],
    ["a 13-digit account", "arn:aws:iam::2222222222222:role/x"],
    ["a non-digit account", "arn:aws:iam::22222222222a:role/x"],
    ["no account", "arn:aws:iam:::role/x"],
    ["a region in the ARN", `arn:aws:iam:us-east-1:${ACCOUNT}:role/x`],
    ["the s3 service", `arn:aws:s3::${ACCOUNT}:role/x`],
    ["the sts service", `arn:aws:sts::${ACCOUNT}:role/x`],
    ["an assumed-role ARN", `arn:aws:sts::${ACCOUNT}:assumed-role/x/session`],
    ["a user ARN", `arn:aws:iam::${ACCOUNT}:user/x`],
    ["an instance profile ARN", `arn:aws:iam::${ACCOUNT}:instance-profile/x`],
    ["the account root", `arn:aws:iam::${ACCOUNT}:root`],
    ["a bare account id", ACCOUNT],
    ["no arn prefix", `aws:iam::${ACCOUNT}:role/x`],
    ["an unknown partition", `arn:gcp:iam::${ACCOUNT}:role/x`],
    ["a leading space", ` ${ok("x")}`],
    ["a trailing space", `${ok("x")} `],
    ["a trailing newline", `${ok("x")}\n`],
    ["an embedded space", ok("a b")],
    ["a non-ASCII name", ok("caf\u00e9")],
    ["an empty string", ""],
  ])("rejects %s", (_label, arn) => {
    expect(isRegistrableRoleArn(arn)).toBe(false);
  });

  it.each([[undefined], [null], [42], [{}], [["x"]]])(
    "rejects the non-string %p",
    (value) => {
      expect(isRegistrableRoleArn(value)).toBe(false);
    },
  );

  it("rejects a path longer than 512 characters", () => {
    const longPath = `${"p".repeat(255)}/${"q".repeat(254)}/`;
    expect(longPath.length).toBe(511);
    expect(isRegistrableRoleArn(ok(`${longPath}name`))).toBe(true);
    expect(isRegistrableRoleArn(ok(`${longPath}${"q".repeat(10)}/name`))).toBe(
      false,
    );
  });
});

describe("normalizeRoleArns", () => {
  it("keeps valid ARNs, drops the rest, dedupes and sorts", () => {
    expect(
      normalizeRoleArns([
        ok("b"),
        ok("a"),
        ok("b"),
        ok("*"),
        ACCOUNT,
        42,
        null,
      ]),
    ).toEqual([ok("a"), ok("b")]);
  });

  it("returns [] for a non-array", () => {
    expect(normalizeRoleArns(ok("a"))).toEqual([]);
    expect(normalizeRoleArns(undefined)).toEqual([]);
  });
});

describe("constants", () => {
  it("names the stored attribute and caps the list at 50", () => {
    expect(TRUSTED_ROLE_ARNS_ATTRIBUTE).toBe("trustedCrossAccountRoleArns");
    expect(MAX_TRUSTED_ROLE_ARNS).toBe(50);
  });
});
