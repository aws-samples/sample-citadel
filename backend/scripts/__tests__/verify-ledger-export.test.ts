/**
 * Unit tests for the pure helpers behind verify-ledger-export.mjs (CIT-615).
 * No AWS, no network: fixtures only. Account ids are the allow-listed
 * synthetic ones.
 */

import * as zlib from "node:zlib";

/* eslint-disable @typescript-eslint/no-require-imports */
const {
  REQUIRED_OUTPUTS,
  UsageError,
  arbiterStackName,
  buildReport,
  checkItemCount,
  checkRetention,
  checkSse,
  classifyListing,
  exitCodeFor,
  exportIdFromArn,
  exportObjectPrefix,
  firstExportLine,
  incrementalTooYoung,
  kindFromType,
  parseArgs,
  parseLockConfiguration,
  parseManifestSummary,
  parseState,
  resolveOutputs,
  retentionReference,
} = require("../verify-ledger-export-helpers.js");
/* eslint-enable @typescript-eslint/no-require-imports */

const KEY_ID = "1234abcd-12ab-34cd-56ef-1234567890ab";
const KEY_ARN = `arn:aws:kms:us-west-2:111111111111:key/${KEY_ID}`;
const EXPORT_ARN =
  "arn:aws:dynamodb:us-west-2:111111111111:table/citadel-governance-ledger-dev/export/01764000000000-abcd1234";

describe("parseArgs", () => {
  it("requires --environment", () => {
    expect(() => parseArgs([])).toThrow(UsageError);
    expect(() => parseArgs([])).toThrow(/--environment is required/);
  });

  it("applies the defaults", () => {
    expect(parseArgs(["--environment", "dev"])).toMatchObject({
      environment: "dev",
      timeoutMinutes: 25,
      invoke: true,
      incremental: false,
      region: undefined,
      profile: undefined,
    });
  });

  it("reads every option", () => {
    expect(
      parseArgs([
        "--environment",
        "prod",
        "--region",
        "us-west-2",
        "--profile",
        "ops",
        "--timeout-minutes",
        "40",
        "--no-invoke",
        "--incremental",
      ]),
    ).toMatchObject({
      environment: "prod",
      region: "us-west-2",
      profile: "ops",
      timeoutMinutes: 40,
      invoke: false,
      incremental: true,
    });
  });

  it("returns help without requiring an environment", () => {
    expect(parseArgs(["--help"]).help).toBe(true);
  });

  it.each([
    [["--environment"], /needs a value/],
    [["--environment", "--region", "x"], /needs a value/],
    [["--environment", "dev", "--timeout-minutes", "0"], /positive number/],
    [["--environment", "dev", "--timeout-minutes", "abc"], /positive number/],
    [["--environment", "dev", "--timeout-minutes", "-3"], /positive number/],
    [["--environment", "dev", "--bogus"], /unknown argument/],
    [["--environment", "Dev_1"], /lower-case letters/],
    [["--environment", "dev;rm"], /lower-case letters/],
  ])("rejects %j", (argv, message) => {
    expect(() => parseArgs(argv)).toThrow(UsageError);
    expect(() => parseArgs(argv)).toThrow(message);
  });
});

describe("stack outputs", () => {
  const output = (OutputKey: string, OutputValue: string) => ({
    OutputKey,
    OutputValue,
  });
  const all = [
    output("LedgerExportBucketName", "bucket-1"),
    output("LedgerExportKeyArn", KEY_ARN),
    output(
      "LedgerExportStateParameterName",
      "/citadel/dev/ledger-export/state",
    ),
    output("LedgerExportFunctionName", "fn-1"),
    output("LedgerTableName", "table-1"),
    output("Unrelated", "x"),
  ];

  it("names the arbiter stack after the environment", () => {
    expect(arbiterStackName("dev")).toBe("citadel-arbiter-dev");
  });

  it("resolves all five required outputs", () => {
    const { outputs, missing } = resolveOutputs(all);
    expect(missing).toEqual([]);
    expect(Object.keys(outputs).sort()).toEqual([...REQUIRED_OUTPUTS].sort());
    expect(outputs.LedgerExportBucketName).toBe("bucket-1");
  });

  it("lists every missing output, including empty values", () => {
    const { missing } = resolveOutputs([
      output("LedgerExportBucketName", ""),
      output("LedgerTableName", "table-1"),
    ]);
    expect(missing).toEqual([
      "LedgerExportBucketName",
      "LedgerExportKeyArn",
      "LedgerExportStateParameterName",
      "LedgerExportFunctionName",
    ]);
  });

  it("treats a stack without outputs as missing them all", () => {
    expect(resolveOutputs(undefined).missing).toHaveLength(5);
  });
});

describe("state parameter", () => {
  it("reads the watermark and the pending export", () => {
    expect(
      parseState(
        JSON.stringify({
          watermark: 1764000000,
          pending: { arn: EXPORT_ARN, type: "FULL_EXPORT", toTime: 1764000100 },
        }),
      ),
    ).toEqual({
      watermark: 1764000000,
      pending: { arn: EXPORT_ARN, type: "FULL_EXPORT", toTime: 1764000100 },
    });
  });

  it("accepts a state with no watermark and no pending export", () => {
    expect(parseState('{"watermark":null,"pending":null}')).toEqual({
      watermark: null,
      pending: null,
    });
  });

  it("ignores a pending entry without an arn", () => {
    expect(parseState('{"pending":{"type":"FULL_EXPORT"}}').pending).toBeNull();
  });

  it.each(["not json", "null", "42"])("rejects %s", (raw) => {
    expect(parseState(raw).error).toBeDefined();
  });
});

describe("incrementalTooYoung", () => {
  const now = 1_764_000_000;
  it("is true for a watermark under 15 minutes old", () => {
    expect(incrementalTooYoung(now - 14 * 60, now)).toBe(true);
  });
  it("is false at exactly 15 minutes", () => {
    expect(incrementalTooYoung(now - 15 * 60, now)).toBe(false);
  });
  it("is false with no watermark", () => {
    expect(incrementalTooYoung(null, now)).toBe(false);
  });
});

describe("export ids and listings", () => {
  it("reads the export id from the export arn", () => {
    expect(exportIdFromArn(EXPORT_ARN)).toBe("01764000000000-abcd1234");
    expect(
      exportIdFromArn("arn:aws:dynamodb:us-west-2:111111111111:table/t"),
    ).toBeNull();
    expect(exportIdFromArn(undefined)).toBeNull();
  });

  it("maps export types to the prefix kind", () => {
    expect(kindFromType("FULL_EXPORT")).toBe("full");
    expect(kindFromType("INCREMENTAL_EXPORT")).toBe("incremental");
    expect(kindFromType("OTHER")).toBeNull();
  });

  it("builds the object prefix with or without a trailing slash", () => {
    expect(exportObjectPrefix("ledger/dev/full/", "id1")).toBe(
      "ledger/dev/full/AWSDynamoDB/id1/",
    );
    expect(exportObjectPrefix("ledger/dev/full", "id1")).toBe(
      "ledger/dev/full/AWSDynamoDB/id1/",
    );
  });

  const prefix = "ledger/dev/full/AWSDynamoDB/id1/";
  it("finds both manifests and the data objects", () => {
    expect(
      classifyListing(
        [
          `${prefix}manifest-summary.json`,
          `${prefix}manifest-files.json`,
          `${prefix}manifest-summary.md5`,
          `${prefix}data/a.json.gz`,
          `${prefix}data/b.json.gz`,
          `${prefix}data/`,
          "ledger/dev/full/AWSDynamoDB/id2/data/other.json.gz",
        ],
        prefix,
      ),
    ).toEqual({
      summaryKey: `${prefix}manifest-summary.json`,
      filesKey: `${prefix}manifest-files.json`,
      dataKeys: [`${prefix}data/a.json.gz`, `${prefix}data/b.json.gz`],
    });
  });

  it("reports what is missing", () => {
    expect(classifyListing([`${prefix}manifest-summary.json`], prefix)).toEqual(
      {
        summaryKey: `${prefix}manifest-summary.json`,
        filesKey: null,
        dataKeys: [],
      },
    );
  });
});

describe("parseManifestSummary", () => {
  it("accepts a summary without exportStatus (DynamoDB does not write one)", () => {
    expect(
      parseManifestSummary(
        JSON.stringify({ itemCount: 12, exportType: "FULL_EXPORT" }),
      ),
    ).toEqual({
      ok: true,
      itemCount: 12,
      exportStatus: null,
      exportType: "FULL_EXPORT",
    });
  });

  it("accepts exportStatus COMPLETED", () => {
    expect(
      parseManifestSummary('{"itemCount":0,"exportStatus":"COMPLETED"}'),
    ).toMatchObject({ ok: true, itemCount: 0, exportStatus: "COMPLETED" });
  });

  it.each([
    ['{"itemCount":3,"exportStatus":"FAILED"}', /FAILED/],
    ['{"exportStatus":"COMPLETED"}', /itemCount/],
    ['{"itemCount":"many"}', /itemCount/],
    ['{"itemCount":-1}', /itemCount/],
    ["not json", /not valid JSON/],
    ["[]", /itemCount/],
    ["null", /not a JSON object/],
  ])("rejects %s", (text, reason) => {
    const result = parseManifestSummary(text);
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(reason);
  });
});

describe("checkItemCount", () => {
  it("fails a full export of zero items when the table has items", () => {
    expect(
      checkItemCount({ summaryItemCount: 0, tableItemCount: 5, kind: "full" })
        .status,
    ).toBe("fail");
  });

  it("passes and reports both counts when they differ", () => {
    const result = checkItemCount({
      summaryItemCount: 7,
      tableItemCount: 5,
      kind: "full",
    });
    expect(result.status).toBe("pass");
    expect(result.detail).toContain("itemCount=7");
    expect(result.detail).toContain("ItemCount=5");
  });

  it("passes an empty export of an empty table", () => {
    expect(
      checkItemCount({ summaryItemCount: 0, tableItemCount: 0, kind: "full" })
        .status,
    ).toBe("pass");
  });

  it("never fails an incremental export that holds no changes", () => {
    expect(
      checkItemCount({
        summaryItemCount: 0,
        tableItemCount: 5,
        kind: "incremental",
      }).status,
    ).toBe("pass");
  });
});

describe("checkSse", () => {
  it("passes aws:kms with the export key arn", () => {
    expect(
      checkSse(
        { ServerSideEncryption: "aws:kms", SSEKMSKeyId: KEY_ARN },
        KEY_ARN,
      ).status,
    ).toBe("pass");
  });

  it("passes the same key id spelled differently, and says so", () => {
    const result = checkSse(
      { ServerSideEncryption: "aws:kms", SSEKMSKeyId: KEY_ID },
      KEY_ARN,
    );
    expect(result.status).toBe("pass");
    expect(result.detail).toContain("reported as");
  });

  it("fails AES256", () => {
    expect(checkSse({ ServerSideEncryption: "AES256" }, KEY_ARN).status).toBe(
      "fail",
    );
  });

  it("fails a different key", () => {
    const other = `arn:aws:kms:us-west-2:111111111111:key/ffffffff-0000-0000-0000-000000000000`;
    const result = checkSse(
      { ServerSideEncryption: "aws:kms", SSEKMSKeyId: other },
      KEY_ARN,
    );
    expect(result.status).toBe("fail");
    expect(result.detail).toContain(other);
  });

  it("fails when the key id is absent or the object is unencrypted", () => {
    expect(checkSse({ ServerSideEncryption: "aws:kms" }, KEY_ARN).status).toBe(
      "fail",
    );
    expect(checkSse({}, KEY_ARN).status).toBe("fail");
    expect(checkSse(undefined, KEY_ARN).status).toBe("fail");
  });
});

describe("object lock", () => {
  it("reads a default retention in days", () => {
    expect(
      parseLockConfiguration({
        ObjectLockConfiguration: {
          ObjectLockEnabled: "Enabled",
          Rule: { DefaultRetention: { Mode: "GOVERNANCE", Days: 2555 } },
        },
      }),
    ).toEqual({ ok: true, mode: "GOVERNANCE", days: 2555 });
  });

  it("converts years to days", () => {
    expect(
      parseLockConfiguration({
        ObjectLockConfiguration: {
          ObjectLockEnabled: "Enabled",
          Rule: { DefaultRetention: { Mode: "COMPLIANCE", Years: 7 } },
        },
      }),
    ).toEqual({ ok: true, mode: "COMPLIANCE", days: 2555 });
  });

  it.each([
    [{}, /not enabled/],
    [
      { ObjectLockConfiguration: { ObjectLockEnabled: "Enabled" } },
      /no default retention/,
    ],
    [
      {
        ObjectLockConfiguration: {
          ObjectLockEnabled: "Enabled",
          Rule: { DefaultRetention: { Mode: "GOVERNANCE" } },
        },
      },
      /no Days or Years/,
    ],
  ])("rejects an incomplete configuration %#", (config, reason) => {
    const result = parseLockConfiguration(config);
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(reason);
  });

  describe("checkRetention", () => {
    const written = new Date("2026-12-05T00:00:00Z");
    const days = 2555;
    const until = (n: number) =>
      new Date(written.getTime() + n * 86_400_000).toISOString();

    it("passes a retention of the full period", () => {
      expect(
        checkRetention(
          { Mode: "GOVERNANCE", RetainUntilDate: until(days) },
          days,
          written,
        ).status,
      ).toBe("pass");
    });

    it("passes at the one-day tolerance and fails just under it", () => {
      expect(
        checkRetention(
          { Mode: "GOVERNANCE", RetainUntilDate: until(days - 1) },
          days,
          written,
        ).status,
      ).toBe("pass");
      expect(
        checkRetention(
          {
            Mode: "GOVERNANCE",
            RetainUntilDate: new Date(
              written.getTime() + (days - 1) * 86_400_000 - 1000,
            ),
          },
          days,
          written,
        ).status,
      ).toBe("fail");
    });

    it("fails a retention that is too short and names both dates", () => {
      const result = checkRetention(
        { Mode: "COMPLIANCE", RetainUntilDate: until(30) },
        days,
        written,
      );
      expect(result.status).toBe("fail");
      expect(result.detail).toContain("COMPLIANCE");
    });

    it.each([
      [undefined, /no retention Mode/],
      [{}, /no retention Mode/],
      [{ Mode: "GOVERNANCE" }, /no RetainUntilDate/],
      [
        { Mode: "GOVERNANCE", RetainUntilDate: "garbage" },
        /no RetainUntilDate/,
      ],
    ])("fails %j", (retention, reason) => {
      const result = checkRetention(retention, days, written);
      expect(result.status).toBe("fail");
      expect(result.detail).toMatch(reason);
    });

    it("measures from the object's write time, not from now", () => {
      const now = new Date("2026-12-10T00:00:00Z");
      expect(retentionReference("2026-12-05T00:00:00Z", now)).toEqual(written);
      expect(retentionReference(undefined, now)).toBe(now);
      expect(retentionReference("2027-01-01T00:00:00Z", now)).toBe(now);
    });
  });
});

describe("firstExportLine", () => {
  const line1 = JSON.stringify({ Item: { id: { S: "a" } } });
  const line2 = JSON.stringify({ Item: { id: { S: "b" } } });

  it("reads the first line of a gzip stream", () => {
    const gz = zlib.gzipSync(`${line1}\n${line2}\n`);
    expect(firstExportLine(gz)).toEqual({
      ok: true,
      line: { Item: { id: { S: "a" } } },
    });
  });

  it("reads the first line of a truncated stream (ranged GET)", () => {
    const body = Array.from({ length: 5000 }, () => line1).join("\n");
    const gz = zlib.gzipSync(body);
    const truncated = gz.subarray(0, Math.floor(gz.length / 2));
    expect(firstExportLine(truncated).ok).toBe(true);
  });

  it("accepts incremental export lines", () => {
    const gz = zlib.gzipSync(`${JSON.stringify({ Keys: {}, NewImage: {} })}\n`);
    expect(firstExportLine(gz).ok).toBe(true);
  });

  it("fails on bytes that are not gzip", () => {
    const result = firstExportLine(Buffer.from("plain text"));
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/gzip/);
  });

  it("fails on an empty object and on non-JSON lines", () => {
    expect(firstExportLine(zlib.gzipSync("")).reason).toMatch(/empty/);
    expect(firstExportLine(zlib.gzipSync("nope\n")).reason).toMatch(
      /not valid JSON/,
    );
    expect(firstExportLine(zlib.gzipSync('{"x":1}\n')).reason).toMatch(/Item/);
  });
});

describe("report classification", () => {
  const pass = { name: "a", status: "pass", detail: "ok" };
  const fail = { name: "b", status: "fail", detail: "bad" };
  const skip = { name: "c", status: "skip", detail: "later" };
  const report = (checks: unknown[]) =>
    buildReport({
      environment: "dev",
      exportArn: EXPORT_ARN,
      kind: "full",
      checks,
    });

  it("passes only when every check passed", () => {
    expect(report([pass, pass]).passed).toBe(true);
    expect(exitCodeFor(report([pass, pass]))).toBe(0);
  });

  it("fails on any failed check", () => {
    expect(report([pass, fail]).passed).toBe(false);
    expect(exitCodeFor(report([pass, fail]))).toBe(1);
    expect(exitCodeFor(report([fail, skip]))).toBe(1);
  });

  it("is not passed, and exits 3, when a check was skipped", () => {
    expect(report([skip]).passed).toBe(false);
    expect(exitCodeFor(report([pass, skip]))).toBe(3);
  });

  it("is not passed with no checks", () => {
    expect(report([]).passed).toBe(false);
  });

  it("carries the environment, export arn, kind and checks", () => {
    expect(report([pass])).toEqual({
      environment: "dev",
      exportArn: EXPORT_ARN,
      kind: "full",
      checks: [pass],
      passed: true,
    });
    expect(buildReport({ environment: "dev", checks: [fail] })).toMatchObject({
      exportArn: null,
      kind: null,
    });
  });
});
