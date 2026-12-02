/**
 * Ownership preflight for the adapters whose identifier is not a plain name
 * (CIT-456): OpenSearch Serverless (name or id, authorised by id), S3 Tables
 * (an ARN), and Lake Formation (the S3 location it registers).
 */
import { mockClient } from "aws-sdk-client-mock";
import {
  OpenSearchServerlessClient,
  BatchGetCollectionCommand,
  ListTagsForResourceCommand as AossListTags,
} from "@aws-sdk/client-opensearchserverless";
import {
  S3TablesClient,
  ListTagsForResourceCommand as S3TablesListTags,
} from "@aws-sdk/client-s3tables";
import { S3Client, GetBucketTaggingCommand } from "@aws-sdk/client-s3";
import { OpenSearchAdapter } from "../opensearch-adapter";
import { S3TablesAdapter } from "../s3-tables-adapter";
import { LakeFormationAdapter } from "../lake-formation-adapter";

const ACCOUNT = "123456789012";
const REGION = "us-east-1";
const connectCtx = {
  dataStoreId: "ds-1",
  orgId: "org-1",
  provisionMode: "CONNECT_EXISTING",
  accountId: ACCOUNT,
  region: REGION,
};
const createCtx = { ...connectCtx, provisionMode: "CREATE_NEW" };
const lkv = (m: Record<string, string>) =>
  Object.entries(m).map(([key, value]) => ({ key, value }));
const kv = (m: Record<string, string>) =>
  Object.entries(m).map(([Key, Value]) => ({ Key, Value }));

describe("OpenSearchAdapter.preflight", () => {
  const aoss = mockClient(OpenSearchServerlessClient);
  const adapter = new OpenSearchAdapter();
  const arn = `arn:aws:aoss:${REGION}:${ACCOUNT}:collection/abc123def456`;

  beforeEach(() => aoss.reset());

  function collection(
    tags: Record<string, string>,
    overrides: Record<string, unknown> = {},
  ) {
    aoss.on(BatchGetCollectionCommand).resolves({
      collectionDetails: [
        { id: "abc123def456", name: "tenant-coll", arn, ...overrides },
      ],
    });
    aoss.on(AossListTags).resolves({ tags: lkv(tags) });
  }

  it("resolves a name to the collection id, checks the tag, and records the id", async () => {
    collection({ "citadel:orgId": "org-1" });
    const config: Record<string, unknown> = { collectionName: "tenant-coll" };
    await adapter.preflight!(config, connectCtx);
    expect(config.collectionId).toBe("abc123def456");
    expect(
      aoss.commandCalls(BatchGetCollectionCommand)[0].args[0].input,
    ).toEqual({ names: ["tenant-coll"] });
    expect(aoss.commandCalls(AossListTags)[0].args[0].input).toEqual({
      resourceArn: arn,
    });
  });

  it("accepts an id on its own", async () => {
    collection({ "citadel:orgId": "org-1" });
    const config: Record<string, unknown> = { collectionId: "abc123def456" };
    await adapter.preflight!(config, connectCtx);
    expect(
      aoss.commandCalls(BatchGetCollectionCommand)[0].args[0].input,
    ).toEqual({ ids: ["abc123def456"] });
  });

  it("the grant built after preflight names the resolved collection id", async () => {
    collection({ "citadel:orgId": "org-1" });
    const config: Record<string, unknown> = { collectionName: "tenant-coll" };
    await adapter.preflight!(config, connectCtx);
    expect(
      adapter.requiredPolicies(config, ACCOUNT, REGION).connect[0].resources,
    ).toEqual([arn]);
  });

  it("refuses a collection tagged for another organisation", async () => {
    collection({ "citadel:orgId": "org-2" });
    await expect(
      adapter.preflight!({ collectionName: "tenant-coll" }, connectCtx),
    ).rejects.toThrow(/ownership/i);
  });

  it("refuses an untagged collection", async () => {
    collection({});
    await expect(
      adapter.preflight!({ collectionName: "tenant-coll" }, connectCtx),
    ).rejects.toThrow(/ownership/i);
  });

  it("refuses a collection that does not exist", async () => {
    aoss.on(BatchGetCollectionCommand).resolves({ collectionDetails: [] });
    await expect(
      adapter.preflight!({ collectionName: "tenant-coll" }, connectCtx),
    ).rejects.toThrow(/ownership/i);
  });

  it("refuses when the name and the id name different collections", async () => {
    collection({ "citadel:orgId": "org-1" }, { id: "zzz999yyy888" });
    await expect(
      adapter.preflight!(
        { collectionName: "tenant-coll", collectionId: "abc123def456" },
        connectCtx,
      ),
    ).rejects.toThrow(/ownership/i);
  });

  it("refuses a collection whose ARN is not in this account and region", async () => {
    collection(
      { "citadel:orgId": "org-1" },
      { arn: "arn:aws:aoss:eu-west-1:999999999999:collection/abc123def456" },
    );
    await expect(
      adapter.preflight!({ collectionName: "tenant-coll" }, connectCtx),
    ).rejects.toThrow(/ownership/i);
  });

  it.each([
    [{}],
    [{ collectionName: "*" }],
    [{ collectionName: "UPPER" }],
    [{ collectionId: "abc*" }],
    [{ collectionId: "../x" }],
    [{ collectionName: 5 }],
    [{ collectionName: "tenant-coll", collectionId: "a/b" }],
  ])("refuses %j without calling AWS", async (config) => {
    await expect(
      adapter.preflight!(config as Record<string, unknown>, connectCtx),
    ).rejects.toThrow(/ownership/i);
    expect(aoss.calls()).toHaveLength(0);
  });

  it("CREATE_NEW refuses a caller-supplied collection id (AWS assigns it)", async () => {
    await expect(
      adapter.preflight!({ collectionId: "abc123def456" }, createCtx),
    ).rejects.toThrow(/ownership/i);
    expect(aoss.calls()).toHaveLength(0);
  });

  it("CREATE_NEW allows an omitted name and refuses a platform-namespace name", async () => {
    await expect(adapter.preflight!({}, createCtx)).resolves.toBeUndefined();
    await expect(
      adapter.preflight!({ collectionName: "citadel-core" }, createCtx),
    ).rejects.toThrow(/ownership/i);
    expect(aoss.calls()).toHaveLength(0);
  });
});

describe("S3TablesAdapter.preflight", () => {
  const s3t = mockClient(S3TablesClient);
  const adapter = new S3TablesAdapter();
  const arn = `arn:aws:s3tables:${REGION}:${ACCOUNT}:bucket/tenant-tables`;

  beforeEach(() => s3t.reset());

  it("allows a bucket in this account and region tagged for this organisation", async () => {
    s3t.on(S3TablesListTags).resolves({ tags: { "citadel:orgId": "org-1" } });
    await expect(
      adapter.preflight!({ tableBucketARN: arn }, connectCtx),
    ).resolves.toBeUndefined();
    expect(s3t.commandCalls(S3TablesListTags)[0].args[0].input).toEqual({
      resourceArn: arn,
    });
  });

  it.each([
    ["another organisation", { "citadel:orgId": "org-2" }],
    ["no tags", {}],
  ])("refuses a bucket with %s", async (_label, tags) => {
    s3t.on(S3TablesListTags).resolves({ tags });
    await expect(
      adapter.preflight!({ tableBucketARN: arn }, connectCtx),
    ).rejects.toThrow(/ownership/i);
  });

  it("refuses a bucket whose tags cannot be read", async () => {
    s3t.on(S3TablesListTags).rejects(new Error("NotFoundException"));
    await expect(
      adapter.preflight!({ tableBucketARN: arn }, connectCtx),
    ).rejects.toThrow(/ownership/i);
  });

  it.each([
    [undefined],
    ["*"],
    ["tenant-tables"],
    [`arn:aws:s3tables:${REGION}:${ACCOUNT}:bucket/*`],
    [`arn:aws:s3tables:${REGION}:999999999999:bucket/victim`],
    [`arn:aws:s3tables:eu-west-1:${ACCOUNT}:bucket/tenant-tables`],
    [`arn:aws:s3tables:${REGION}:${ACCOUNT}:bucket/tenant-tables/table/x`],
    [`arn:aws:s3:::tenant-tables`],
  ])("refuses tableBucketARN %j without calling AWS", async (value) => {
    await expect(
      adapter.preflight!({ tableBucketARN: value }, connectCtx),
    ).rejects.toThrow(/ownership/i);
    expect(s3t.calls()).toHaveLength(0);
  });

  it("CREATE_NEW needs no ARN and refuses a malformed bucket name", async () => {
    await expect(adapter.preflight!({}, createCtx)).resolves.toBeUndefined();
    await expect(
      adapter.preflight!({ tableBucketName: "x*" }, createCtx),
    ).rejects.toThrow(/ownership/i);
    expect(s3t.calls()).toHaveLength(0);
  });
});

describe("LakeFormationAdapter.preflight", () => {
  const s3 = mockClient(S3Client);
  const adapter = new LakeFormationAdapter();

  beforeEach(() => s3.reset());

  it("allows an S3 location whose bucket is tagged for this organisation", async () => {
    s3.on(GetBucketTaggingCommand).resolves({
      TagSet: kv({ "citadel:orgId": "org-1" }),
    });
    await expect(
      adapter.preflight!(
        { resourceArn: "arn:aws:s3:::citadel-lake/prefix/path" },
        connectCtx,
      ),
    ).resolves.toBeUndefined();
    expect(s3.commandCalls(GetBucketTaggingCommand)[0].args[0].input).toEqual({
      Bucket: "citadel-lake",
    });
  });

  it("checks the bucket in CREATE_NEW too (the location always already exists)", async () => {
    s3.on(GetBucketTaggingCommand).resolves({ TagSet: kv({}) });
    await expect(
      adapter.preflight!(
        { resourceArn: "arn:aws:s3:::citadel-lake" },
        createCtx,
      ),
    ).rejects.toThrow(/ownership/i);
    expect(s3.commandCalls(GetBucketTaggingCommand)).toHaveLength(1);
  });

  it.each([
    ["another organisation", kv({ "citadel:orgId": "org-2" })],
    ["no org tag", kv({ other: "x" })],
  ])("refuses a bucket with %s", async (_label, TagSet) => {
    s3.on(GetBucketTaggingCommand).resolves({ TagSet });
    await expect(
      adapter.preflight!(
        { resourceArn: "arn:aws:s3:::citadel-lake" },
        connectCtx,
      ),
    ).rejects.toThrow(/ownership/i);
  });

  it("refuses an untagged bucket (NoSuchTagSet)", async () => {
    s3.on(GetBucketTaggingCommand).rejects(new Error("NoSuchTagSet"));
    await expect(
      adapter.preflight!(
        { resourceArn: "arn:aws:s3:::citadel-lake" },
        connectCtx,
      ),
    ).rejects.toThrow(/ownership/i);
  });

  it.each([
    [undefined],
    [""],
    ["*"],
    ["arn:aws:s3:::*"],
    ["arn:aws:s3:::bucket*"],
    ["arn:aws:s3:::"],
    ["arn:aws:dynamodb:us-east-1:123456789012:table/x"],
    ["s3://bucket"],
    [42],
  ])("refuses resourceArn %j without calling AWS", async (value) => {
    await expect(
      adapter.preflight!({ resourceArn: value }, connectCtx),
    ).rejects.toThrow(/ownership/i);
    expect(s3.calls()).toHaveLength(0);
  });
});
