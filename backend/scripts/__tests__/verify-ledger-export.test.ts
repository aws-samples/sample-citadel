/**
 * Unit tests for the pure helpers behind verify-ledger-export.mjs (CIT-615).
 * No AWS, no network: fixtures only. Account ids are the allow-listed
 * synthetic ones.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as zlib from "node:zlib";

/* eslint-disable @typescript-eslint/no-require-imports */
const {
  REQUIRED_OUTPUTS,
  UsageError,
  arbiterStackName,
  buildReport,
  checkItemCount,
  checkRetention,
  checkDecryptProbe,
  checkSse,
  checkExportState,
  checkSseAll,
  classifyListing,
  exitCodeFor,
  exportIdFromArn,
  exportObjectPrefix,
  firstExportLine,
  incrementalTooYoung,
  inspectExportObjects,
  kindFromType,
  MIN_INCREMENTAL_WINDOW_SECONDS,
  parseArgs,
  parseLockConfiguration,
  parseManifestFiles,
  parseManifestSummary,
  parseState,
  pickProbeFile,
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
  it("finds both manifests and ignores every other key", () => {
    expect(
      classifyListing(
        [
          `${prefix}_started`,
          `${prefix}manifest-summary.json`,
          `${prefix}manifest-files.json`,
          `${prefix}manifest-summary.md5`,
          `${prefix}data/a.json.gz`,
          "ledger/dev/full/AWSDynamoDB/id2/manifest-summary.json",
        ],
        prefix,
      ),
    ).toEqual({
      summaryKey: `${prefix}manifest-summary.json`,
      filesKey: `${prefix}manifest-files.json`,
    });
  });

  it("reports what is missing", () => {
    expect(classifyListing([`${prefix}manifest-summary.json`], prefix)).toEqual(
      { summaryKey: `${prefix}manifest-summary.json`, filesKey: null },
    );
  });
});

describe("parseManifestFiles", () => {
  const entry = (key: string, itemCount: number) =>
    JSON.stringify({
      itemCount,
      md5Checksum: "AAAAAAAAAAAAAAAAAAAAAA==",
      etag: "00000000000000000000000000000000-1",
      dataFileS3Key: key,
    });

  it("reads one data file per JSON line, keeping its key and item count", () => {
    expect(
      parseManifestFiles(
        `${entry("p/data/a.json.gz", 7)}\n${entry("p/data/b.json.gz", 0)}\n`,
      ),
    ).toEqual({
      ok: true,
      files: [
        { key: "p/data/a.json.gz", itemCount: 7 },
        { key: "p/data/b.json.gz", itemCount: 0 },
      ],
    });
  });

  it("accepts a manifest that lists no data file", () => {
    expect(parseManifestFiles("")).toEqual({ ok: true, files: [] });
    expect(parseManifestFiles("\n\n")).toEqual({ ok: true, files: [] });
  });

  it("fails on a line that is not JSON, naming the line", () => {
    const result = parseManifestFiles(
      `${entry("p/data/a.json.gz", 1)}\nnope\n`,
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/line 2/);
  });

  it("fails on a line without a dataFileS3Key", () => {
    const result = parseManifestFiles('{"itemCount":1}\n');
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/dataFileS3Key/);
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

  it("accepts an empty gzip stream, which DynamoDB writes for a zero-item file", () => {
    expect(zlib.gzipSync("").length).toBe(20);
    expect(firstExportLine(zlib.gzipSync(""))).toEqual({
      ok: true,
      empty: true,
      line: null,
    });
  });

  it("fails on a zero-byte object, which is not a gzip stream", () => {
    const result = firstExportLine(Buffer.alloc(0));
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/no bytes/);
  });

  it("fails on non-JSON lines and on lines without an item", () => {
    expect(firstExportLine(zlib.gzipSync("nope\n")).reason).toMatch(
      /not valid JSON/,
    );
    expect(firstExportLine(zlib.gzipSync('{"x":1}\n')).reason).toMatch(/Item/);
  });
});

const BUCKET = "citadel-ledger-export-dev-111111111111-us-west-2";
const KMS_HEAD = { ServerSideEncryption: "aws:kms", SSEKMSKeyId: KEY_ARN };
const manifestLine = (key: string, itemCount: number) =>
  JSON.stringify({
    itemCount,
    md5Checksum: "AAAAAAAAAAAAAAAAAAAAAA==",
    etag: "00000000000000000000000000000000-1",
    dataFileS3Key: key,
  });

/** An in-memory bucket behind the I/O the object check takes. */
function fakeIo(objects: Record<string, string>) {
  return {
    listKeys: async (prefix: string) =>
      Object.keys(objects).filter((k) => k.startsWith(prefix)),
    getText: async (key: string) => {
      if (!(key in objects)) throw new Error(`NoSuchKey: ${key}`);
      return objects[key];
    },
    head: async (key: string) => (key in objects ? KMS_HEAD : null),
  };
}

describe("inspectExportObjects", () => {
  // FULL layout: data sits under <exportId>/data/.
  const fullPrefix = "ledger/dev/full/AWSDynamoDB/id1/";
  const fullA = `${fullPrefix}data/a.json.gz`;
  const fullB = `${fullPrefix}data/b.json.gz`;
  const fullBucket = {
    [`${fullPrefix}manifest-summary.json`]: "{}",
    [`${fullPrefix}manifest-files.json`]: `${manifestLine(fullA, 7)}\n${manifestLine(fullB, 4)}\n`,
    [fullA]: "gz",
    [fullB]: "gz",
  };

  // INCREMENTAL layout: only manifests under <exportId>/, data in the shared
  // AWSDynamoDB/data/ folder (AWS DynamoDB "table export output format").
  const incPrefix = "ledger/dev/incremental/AWSDynamoDB/id2/";
  const incA = "ledger/dev/incremental/AWSDynamoDB/data/x.json.gz";
  const incB = "ledger/dev/incremental/AWSDynamoDB/data/y.json.gz";
  const incBucket = (counts: [number, number]) => ({
    [`${incPrefix}_started`]: "",
    [`${incPrefix}manifest-summary.json`]: "{}",
    [`${incPrefix}manifest-files.json`]: `${manifestLine(incA, counts[0])}\n${manifestLine(incB, counts[1])}\n`,
    [incA]: "gz",
    [incB]: "gz",
  });

  const run = (
    objects: Record<string, string>,
    prefix: string,
    exportType: string,
    itemCount: number | null,
  ) =>
    inspectExportObjects({
      io: fakeIo(objects),
      bucket: BUCKET,
      prefix,
      exportType,
      itemCount,
    });

  it("passes a full export whose data is under <exportId>/data/", async () => {
    const result = await run(fullBucket, fullPrefix, "FULL_EXPORT", 11);
    expect(result.status).toBe("pass");
    expect(result.value.files.map((f: { key: string }) => f.key)).toEqual([
      fullA,
      fullB,
    ]);
  });

  it("passes an incremental export with items, taking its keys from the manifest", async () => {
    const result = await run(
      incBucket([3, 2]),
      incPrefix,
      "INCREMENTAL_EXPORT",
      5,
    );
    expect(result.status).toBe("pass");
    expect(result.value.files.map((f: { key: string }) => f.key)).toEqual([
      incA,
      incB,
    ]);
  });

  it("passes an incremental export of zero items whose data files are empty gzips", async () => {
    const result = await run(
      incBucket([0, 0]),
      incPrefix,
      "INCREMENTAL_EXPORT",
      0,
    );
    expect(result.status).toBe("pass");
  });

  it("names the export type, the number of data files and the item count", async () => {
    const result = await run(
      incBucket([0, 0]),
      incPrefix,
      "INCREMENTAL_EXPORT",
      0,
    );
    expect(result.detail).toContain("INCREMENTAL_EXPORT");
    expect(result.detail).toContain("2 data file(s)");
    expect(result.detail).toContain("0 items");
    const full = await run(fullBucket, fullPrefix, "FULL_EXPORT", 11);
    expect(full.detail).toContain("FULL_EXPORT");
    expect(full.detail).toContain("2 data file(s)");
    expect(full.detail).toContain("11 items");
  });

  it("places only the manifests under the export prefix, in both layouts", async () => {
    const inc = await run(
      incBucket([0, 0]),
      incPrefix,
      "INCREMENTAL_EXPORT",
      0,
    );
    const full = await run(fullBucket, fullPrefix, "FULL_EXPORT", 11);
    expect(inc.detail).toContain(
      `manifest-summary.json and manifest-files.json under s3://${BUCKET}/${incPrefix}`,
    );
    expect(full.detail).toContain(
      `manifest-summary.json and manifest-files.json under s3://${BUCKET}/${fullPrefix}`,
    );
    expect(inc.detail).not.toMatch(/data file\(s\)[^,]*, [^,]*, under /);
  });

  it("fails when a data key named in the manifest is not in the bucket, naming that key", async () => {
    const objects: Record<string, string> = incBucket([3, 2]);
    delete objects[incB];
    const result = await run(objects, incPrefix, "INCREMENTAL_EXPORT", 5);
    expect(result.status).toBe("fail");
    expect(result.detail).toContain(incB);
    expect(result.detail).not.toContain(incA);
    expect(result.detail).not.toMatch(/lacks a data object under data\//);
  });

  it("does not count an object under <exportId>/data/ that the manifest does not list", async () => {
    const objects = {
      [`${fullPrefix}manifest-summary.json`]: "{}",
      [`${fullPrefix}manifest-files.json`]: "",
      [`${fullPrefix}data/unlisted.json.gz`]: "gz",
    };
    const result = await run(objects, fullPrefix, "FULL_EXPORT", 3);
    expect(result.status).toBe("fail");
  });

  it("fails when the item count is above 0 and the manifest lists no data file", async () => {
    const objects = {
      [`${incPrefix}manifest-summary.json`]: "{}",
      [`${incPrefix}manifest-files.json`]: "",
    };
    const result = await run(objects, incPrefix, "INCREMENTAL_EXPORT", 3);
    expect(result.status).toBe("fail");
    expect(result.detail).toMatch(/lists no data file/);
    expect(result.detail).toContain("3 items");
  });

  it("fails when the item count is unknown and the manifest lists no data file", async () => {
    const objects = {
      [`${incPrefix}manifest-summary.json`]: "{}",
      [`${incPrefix}manifest-files.json`]: "",
    };
    const result = await run(objects, incPrefix, "INCREMENTAL_EXPORT", null);
    expect(result.status).toBe("fail");
  });

  it("passes an export of 0 items whose manifest lists no data file", async () => {
    const objects = {
      [`${incPrefix}manifest-summary.json`]: "{}",
      [`${incPrefix}manifest-files.json`]: "",
    };
    const result = await run(objects, incPrefix, "INCREMENTAL_EXPORT", 0);
    expect(result.status).toBe("pass");
    expect(result.detail).toContain("0 data file(s)");
    expect(result.value.files).toEqual([]);
  });

  it("fails when a manifest is missing, naming it and the location", async () => {
    const objects: Record<string, string> = incBucket([0, 0]);
    delete objects[`${incPrefix}manifest-files.json`];
    const result = await run(objects, incPrefix, "INCREMENTAL_EXPORT", 0);
    expect(result.status).toBe("fail");
    expect(result.detail).toContain("manifest-files.json");
    expect(result.detail).toContain(`s3://${BUCKET}/${incPrefix}`);
  });

  it("fails on a manifest-files.json that cannot be parsed", async () => {
    const objects = {
      ...incBucket([0, 0]),
      [`${incPrefix}manifest-files.json`]: "nope",
    };
    const result = await run(objects, incPrefix, "INCREMENTAL_EXPORT", 0);
    expect(result.status).toBe("fail");
    expect(result.detail).toMatch(/manifest-files\.json/);
  });
});

describe("data object checks", () => {
  const file = (key: string, itemCount: number) => ({
    key,
    itemCount,
    head: KMS_HEAD,
  });

  it("passes the encryption check on every listed object", () => {
    const result = checkSseAll([file("k1", 1), file("k2", 0)], KEY_ARN);
    expect(result.status).toBe("pass");
    expect(result.detail).toContain("2 data object(s)");
  });

  it("fails when any object is not encrypted with the export key, naming its key", () => {
    const bad = { ...file("k2", 0), head: { ServerSideEncryption: "AES256" } };
    const result = checkSseAll([file("k1", 1), bad], KEY_ARN);
    expect(result.status).toBe("fail");
    expect(result.detail).toContain("k2");
  });

  it("passes the encryption check when there are no data objects", () => {
    expect(checkSseAll([], KEY_ARN).status).toBe("pass");
  });

  it("probes a file that holds items before an empty one", () => {
    expect(pickProbeFile([file("k1", 0), file("k2", 4)]).key).toBe("k2");
    expect(pickProbeFile([file("k1", 0), file("k2", 0)]).key).toBe("k1");
    expect(pickProbeFile([])).toBeNull();
  });

  const line = `${JSON.stringify({ Item: { id: { S: "a" } } })}\n`;

  it("passes a data object whose first line reads", () => {
    const result = checkDecryptProbe(file("k1", 1), zlib.gzipSync(line));
    expect(result.status).toBe("pass");
    expect(result.detail).toContain("k1");
  });

  it("passes an empty gzip for a file the manifest says holds 0 items", () => {
    const result = checkDecryptProbe(file("k1", 0), zlib.gzipSync(""));
    expect(result.status).toBe("pass");
    expect(result.detail).toMatch(/empty gzip/);
  });

  it("fails an empty gzip for a file the manifest says holds items", () => {
    const result = checkDecryptProbe(file("k1", 3), zlib.gzipSync(""));
    expect(result.status).toBe("fail");
    expect(result.detail).toContain("k1");
  });

  it("fails bytes that are not gzip and a zero-byte object, naming the key", () => {
    const notGzip = checkDecryptProbe(file("k1", 0), Buffer.from("plain"));
    expect(notGzip.status).toBe("fail");
    expect(notGzip.detail).toContain("k1");
    expect(checkDecryptProbe(file("k1", 0), Buffer.alloc(0)).status).toBe(
      "fail",
    );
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

// The state check after the invocation (CIT-727). The state parameter is read
// through a stubbed reader: no AWS client, no network.
describe("checkExportState", () => {
  const NOW = 1_764_000_000;
  const WINDOW = MIN_INCREMENTAL_WINDOW_SECONDS;
  const PENDING_ARN = EXPORT_ARN;
  const stateJson = (state: object) => JSON.stringify(state);
  const reader = (...raws: string[]) => {
    const calls: string[] = [];
    const readState = jest.fn(async () => {
      const raw = raws[Math.min(calls.length, raws.length - 1)];
      calls.push(raw);
      return parseState(raw);
    });
    return readState;
  };
  // State before the invocation: an INCREMENTAL export is pending.
  const toTime = NOW - 5 * 60;
  const beforeWithPending = parseState(
    stateJson({
      watermark: toTime - 6 * 3600,
      pending: { arn: PENDING_ARN, type: "INCREMENTAL_EXPORT", toTime },
    }),
  );

  it("reports nothing new to export when the invoke finished the pending export and the new watermark is inside the window", async () => {
    const readState = reader(stateJson({ watermark: toTime, pending: null }));
    const result = await checkExportState({
      readState,
      before: beforeWithPending,
      invoked: true,
      nowEpoch: NOW,
    });
    expect(result.status).toBe("pass");
    expect(result.detail).toContain("nothing new to export");
    expect(result.value.nothingNew).toBe(true);
  });

  it("names the window it read in the detail", async () => {
    const readState = reader(stateJson({ watermark: toTime, pending: null }));
    const result = await checkExportState({
      readState,
      before: beforeWithPending,
      invoked: true,
      nowEpoch: NOW,
    });
    expect(result.detail).toContain(`${WINDOW}s`);
  });

  it("still fails when the window has passed and the exporter started no export", async () => {
    const readState = reader(stateJson({ watermark: toTime, pending: null }));
    const result = await checkExportState({
      readState,
      before: beforeWithPending,
      invoked: true,
      nowEpoch: toTime + WINDOW,
    });
    expect(result.status).toBe("fail");
    expect(result.detail).toContain("no pending export");
    expect(result.detail).not.toContain("nothing new to export");
  });

  it("still fails when the pending export did not complete (watermark unchanged) even inside the window", async () => {
    const unchanged = beforeWithPending.watermark;
    const readState = reader(
      stateJson({ watermark: unchanged, pending: null }),
    );
    const result = await checkExportState({
      readState,
      before: beforeWithPending,
      invoked: true,
      nowEpoch: unchanged + 60,
    });
    expect(result.status).toBe("fail");
    expect(result.detail).not.toContain("nothing new to export");
  });

  it("still fails when nothing was pending before the invocation", async () => {
    const before = parseState(stateJson({ watermark: toTime, pending: null }));
    const readState = reader(stateJson({ watermark: toTime, pending: null }));
    const result = await checkExportState({
      readState,
      before,
      invoked: true,
      nowEpoch: NOW,
    });
    expect(result.status).toBe("fail");
    expect(result.detail).not.toContain("nothing new to export");
  });

  it("still fails when the state before could not be read", async () => {
    const readState = reader(stateJson({ watermark: toTime, pending: null }));
    const result = await checkExportState({
      readState,
      before: null,
      invoked: true,
      nowEpoch: NOW,
    });
    expect(result.status).toBe("fail");
  });

  it("keeps the --no-invoke message when there is no pending export", async () => {
    const readState = reader(stateJson({ watermark: toTime, pending: null }));
    const result = await checkExportState({
      readState,
      before: beforeWithPending,
      invoked: false,
      nowEpoch: NOW,
    });
    expect(result.status).toBe("fail");
    expect(result.detail).toContain("run without --no-invoke");
  });

  it("passes with the pending export when the exporter started one", async () => {
    const readState = reader(
      stateJson({
        watermark: toTime,
        pending: { arn: PENDING_ARN, type: "INCREMENTAL_EXPORT", toTime: NOW },
      }),
    );
    const result = await checkExportState({
      readState,
      before: beforeWithPending,
      invoked: true,
      nowEpoch: NOW,
    });
    expect(result.status).toBe("pass");
    expect(result.detail).toContain(PENDING_ARN);
    expect(result.value.nothingNew).toBeUndefined();
    expect(result.value.pending.arn).toBe(PENDING_ARN);
  });

  it("fails when the state parameter is unusable", async () => {
    const readState = reader("not json");
    const result = await checkExportState({
      readState,
      before: beforeWithPending,
      invoked: true,
      nowEpoch: NOW,
    });
    expect(result.status).toBe("fail");
  });

  it("a nothing-new report passes and exits 0, a real failure exits 1", async () => {
    const ok = await checkExportState({
      readState: reader(stateJson({ watermark: toTime, pending: null })),
      before: beforeWithPending,
      invoked: true,
      nowEpoch: NOW,
    });
    const bad = await checkExportState({
      readState: reader(stateJson({ watermark: toTime, pending: null })),
      before: beforeWithPending,
      invoked: true,
      nowEpoch: toTime + WINDOW,
    });
    const report = (c: { status: string; detail: string }) =>
      buildReport({
        environment: "dev",
        exportArn: null,
        kind: null,
        checks: [{ name: "state", status: c.status, detail: c.detail }],
      });
    expect(exitCodeFor(report(ok))).toBe(0);
    expect(exitCodeFor(report(bad))).toBe(1);
  });
});

describe("the minimum incremental window", () => {
  it("equals MIN_INCREMENTAL_WINDOW in the export function", () => {
    const source = fs.readFileSync(
      path.join(__dirname, "../../../arbiter/ledgerExport/index.py"),
      "utf8",
    );
    const match =
      /^MIN_INCREMENTAL_WINDOW\s*=\s*timedelta\(minutes=(\d+)\)/m.exec(source);
    expect(match).not.toBeNull();
    expect(MIN_INCREMENTAL_WINDOW_SECONDS).toBe(Number(match![1]) * 60);
  });
});
