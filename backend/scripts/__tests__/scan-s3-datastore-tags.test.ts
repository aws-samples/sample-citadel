/**
 * Read-only scan for S3 buckets whose ownership tags disagree with the
 * datastore records (CIT-624). The script never writes: these tests cover the
 * classifier, the CLI contract (no --apply) and that the runner prints bucket
 * names and datastore ids only.
 */
import * as fs from "fs";
import * as path from "path";
import {
  bucketNameOfRow,
  classifyBuckets,
  isPlatformBucket,
  parseArgs,
  runScanS3DatastoreTags,
  type BucketTags,
  type DataStoreRow,
} from "../scan-s3-datastore-tags";

const owned = (name: string, id: string, org: string): BucketTags => ({
  name,
  tags: {
    ManagedBy: "citadel",
    "citadel:dataStoreId": id,
    "citadel:orgId": org,
  },
});
const row = (id: string, org: string, bucketName?: string): DataStoreRow => ({
  dataStoreId: id,
  orgId: org,
  bucketName,
});
const platform = (name: string, extra: Record<string, string> = {}) => ({
  name,
  tags: { Project: "Citadel", ManagedBy: "cdk", Environment: "prod", ...extra },
});

describe("classifyBuckets", () => {
  it("reports nothing for a bucket whose tags match its datastore row", () => {
    const r = classifyBuckets(
      [owned("citadel-a", "ds-1", "org-1")],
      [row("ds-1", "org-1", "citadel-a")],
    );
    expect(r.findings).toEqual([]);
    expect(r.bucketsScanned).toBe(1);
    expect(r.datastoresScanned).toBe(1);
  });

  it("ignores platform buckets that carry no datastore tag", () => {
    const r = classifyBuckets([platform("citadel-code-prod")], []);
    expect(r.findings).toEqual([]);
  });

  it("flags a platform bucket that carries citadel:dataStoreId (the takeover signature)", () => {
    const r = classifyBuckets(
      [
        platform("citadel-code-prod", {
          "citadel:dataStoreId": "ds-9",
          "citadel:orgId": "org-evil",
        }),
      ],
      [row("ds-9", "org-evil", "citadel-code-prod")],
    );
    expect(r.findings).toEqual([
      {
        reason: "platform-bucket-tagged",
        bucketName: "citadel-code-prod",
        dataStoreId: "ds-9",
      },
    ]);
  });

  it("flags a datastore tag that names no datastore row", () => {
    const r = classifyBuckets([owned("citadel-a", "ds-gone", "org-1")], []);
    expect(r.counts["tag-unknown-datastore"]).toBe(1);
  });

  it("flags a tagged org that differs from the row's org", () => {
    const r = classifyBuckets(
      [owned("citadel-a", "ds-1", "org-OTHER")],
      [row("ds-1", "org-1", "citadel-a")],
    );
    expect(r.counts["tag-org-mismatch"]).toBe(1);
  });

  it("flags a row that records a different bucket than the one carrying its id", () => {
    const r = classifyBuckets(
      [owned("citadel-b", "ds-1", "org-1")],
      [row("ds-1", "org-1", "citadel-a")],
    );
    expect(r.counts["tag-bucket-mismatch"]).toBe(1);
  });

  it("flags a row whose bucket is untagged, tagged for another datastore, or absent", () => {
    const r = classifyBuckets(
      [
        { name: "citadel-untagged", tags: {} },
        owned("citadel-taken", "ds-victim", "org-victim"),
      ],
      [
        row("ds-1", "org-1", "citadel-untagged"),
        row("ds-2", "org-2", "citadel-taken"),
        row("ds-3", "org-3", "citadel-missing"),
        row("ds-victim", "org-victim", "citadel-elsewhere"),
      ],
    );
    expect(r.counts["row-bucket-untagged"]).toBe(1);
    expect(r.counts["row-tag-points-elsewhere"]).toBe(1);
    expect(r.counts["row-bucket-missing"]).toBe(2);
  });

  it("does not flag rows for buckets outside the scanned prefix", () => {
    const r = classifyBuckets([], [row("ds-1", "org-1", "customer-bucket")]);
    expect(r.findings).toEqual([]);
  });

  it("counts an unreadable bucket as a finding and an error, not as clean", () => {
    const r = classifyBuckets([{ name: "citadel-x", tags: null }], []);
    expect(r.counts["tags-unreadable"]).toBe(1);
    expect(r.errors).toBe(1);
  });
});

describe("isPlatformBucket", () => {
  it("needs both CDK app tags", () => {
    expect(isPlatformBucket({ Project: "Citadel", ManagedBy: "cdk" })).toBe(
      true,
    );
    expect(isPlatformBucket({ Project: "Citadel", ManagedBy: "citadel" })).toBe(
      false,
    );
    expect(isPlatformBucket({ ManagedBy: "cdk" })).toBe(false);
  });
});

describe("bucketNameOfRow", () => {
  it("reads config.bucketName lowercased, from a string or an object", () => {
    expect(bucketNameOfRow({ config: '{"bucketName":"Citadel-A"}' })).toBe(
      "citadel-a",
    );
    expect(bucketNameOfRow({ config: { bucketName: "citadel-b" } })).toBe(
      "citadel-b",
    );
  });

  it("falls back to the resource ARN, then to undefined", () => {
    expect(
      bucketNameOfRow({
        config: "not json",
        resourceArn: "arn:aws:s3:::citadel-c",
      }),
    ).toBe("citadel-c");
    expect(bucketNameOfRow({ config: "{}" })).toBeUndefined();
  });
});

describe("parseArgs", () => {
  let exit: jest.SpyInstance;
  let err: jest.SpyInstance;
  beforeEach(() => {
    exit = jest.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("exit");
    }) as never);
    err = jest.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    exit.mockRestore();
    err.mockRestore();
  });

  it("takes --table, or derives the fixed table name from --env", () => {
    expect(parseArgs(["--table", "t1"]).table).toBe("t1");
    expect(parseArgs(["--env", "prod"]).table).toBe("citadel-datastores-prod");
    expect(parseArgs(["--table", "t1"]).bucketPrefix).toBe("citadel-");
  });

  it("refuses --apply and unknown flags", () => {
    expect(() => parseArgs(["--table", "t", "--apply"])).toThrow("exit");
    expect(() => parseArgs(["--table", "t", "--delete"])).toThrow("exit");
  });

  it("requires a table", () => {
    expect(() => parseArgs([])).toThrow("exit");
  });
});

describe("runScanS3DatastoreTags", () => {
  it("prints bucket names and datastore ids, never org values", async () => {
    const lines: string[] = [];
    const log = jest
      .spyOn(console, "log")
      .mockImplementation((m: unknown) => void lines.push(String(m)));
    const result = await runScanS3DatastoreTags(
      { table: "t", bucketPrefix: "citadel-" },
      {
        loadBuckets: async () => [owned("citadel-a", "ds-1", "SECRET-ORG")],
        loadRows: async () => [row("ds-1", "OTHER-ORG", "citadel-a")],
      },
    );
    log.mockRestore();

    expect(result.counts["tag-org-mismatch"]).toBe(1);
    const out = lines.join("\n");
    expect(out).toContain(
      "[FINDING] tag-org-mismatch bucket=citadel-a dataStoreId=ds-1",
    );
    expect(out).not.toContain("SECRET-ORG");
    expect(out).not.toContain("OTHER-ORG");
  });
});

describe("read-only guarantee", () => {
  it("imports no write command", () => {
    const src = fs.readFileSync(
      path.join(__dirname, "..", "scan-s3-datastore-tags.ts"),
      "utf8",
    );
    const write = "(Put|Delete|Create|Update|Tag|Untag)\\w*Command";
    expect(src).not.toMatch(new RegExp(`new\\s+${write}\\b`));
    expect(src).not.toMatch(new RegExp(`import[^;]*\\b${write}\\b`));
  });
});
