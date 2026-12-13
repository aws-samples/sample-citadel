/**
 * source.test.ts — CIT-787: the s3:// name an agent passes is checked as
 * written, before anything is looked up. Only a plain bucket name and a plain
 * object key get through; every other shape is refused with 400
 * `invalid_source`.
 */
import { CapabilityError } from "../../broker";
import { parseS3Source } from "../source";

function refusal(raw: unknown): { status: number; code: string } {
  try {
    parseS3Source(raw);
  } catch (err) {
    if (err instanceof CapabilityError) {
      return { status: err.status, code: err.code };
    }
    throw err;
  }
  throw new Error("expected a CapabilityError");
}

describe("a plain s3 name", () => {
  test.each([
    ["s3://citadel-acme-docs/report.pdf", "citadel-acme-docs", "report.pdf"],
    [
      "s3://a.b-c.d/in/2026/q1 report (final).xlsx",
      "a.b-c.d",
      "in/2026/q1 report (final).xlsx",
    ],
    ["s3://abc/x", "abc", "x"],
    ["s3://abc/dir/.hidden", "abc", "dir/.hidden"],
    ["s3://abc/a..b/c", "abc", "a..b/c"],
  ])("%s gives bucket and key", (raw, bucket, key) => {
    expect(parseS3Source(raw)).toEqual({ bucket, key });
  });
});

describe("everything else is refused", () => {
  const BAD: [string, unknown][] = [
    ["not a string", 5],
    ["undefined", undefined],
    ["empty", ""],
    ["https url", "https://bucket-name/key.pdf"],
    ["s3a scheme", "s3a://bucket-name/key.pdf"],
    ["upper-case scheme", "S3://bucket-name/key.pdf"],
    ["no key", "s3://bucket-name"],
    ["empty key", "s3://bucket-name/"],
    ["credentials in the name", "s3://user:pw@bucket-name/key"],
    ["a port", "s3://bucket-name:443/key"],
    ["query", "s3://bucket-name/key?versionId=1"],
    ["fragment", "s3://bucket-name/key#x"],
    ["backslash", "s3://bucket-name/a\\b"],
    ["dot segment", "s3://bucket-name/a/./b"],
    ["dot-dot segment", "s3://bucket-name/a/../b"],
    ["leading dot-dot", "s3://bucket-name/../other"],
    ["empty segment", "s3://bucket-name/a//b"],
    ["trailing slash", "s3://bucket-name/dir/"],
    ["percent escape", "s3://bucket-name/%2e%2e/x"],
    ["newline", "s3://bucket-name/a\nb"],
    ["nul", "s3://bucket-name/a\u0000b"],
    ["tab", "s3://bucket-name/a\tb"],
    ["non-ascii key", "s3://bucket-name/caf\u00e9.pdf"],
    ["upper-case bucket", "s3://Bucket-Name/key"],
    ["bucket too short", "s3://ab/key"],
    ["bucket too long", `s3://${"a".repeat(64)}/key`],
    ["bucket with underscore", "s3://bucket_name/key"],
    ["bucket starting with a hyphen", "s3://-bucket/key"],
    ["bucket ending with a period", "s3://bucket./key"],
    ["bucket with two periods", "s3://bu..cket/key"],
    ["bucket that is an ip address", "s3://192.168.0.1/key"],
    [
      "access point arn",
      "s3://arn:aws:s3:us-east-1:123456789012:accesspoint/ap/key",
    ],
    ["key over 1024 bytes", `s3://bucket-name/${"k".repeat(1025)}`],
    ["surrounding space", " s3://bucket-name/key"],
    ["trailing space", "s3://bucket-name/key "],
  ];

  test.each(BAD)("%s", (_name, raw) => {
    expect(refusal(raw)).toEqual({ status: 400, code: "invalid_source" });
  });

  test("a 1024-character key is the longest accepted", () => {
    expect(
      parseS3Source(`s3://bucket-name/${"k".repeat(1024)}`).key,
    ).toHaveLength(1024);
  });
});
