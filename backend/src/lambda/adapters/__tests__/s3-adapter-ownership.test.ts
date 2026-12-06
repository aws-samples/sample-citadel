/**
 * CIT-298: Two-tenant negative test — S3 connect must refuse a bucket whose
 * ownership tags do not match the caller's dataStoreId + orgId.
 */
import { S3Adapter } from "../s3-adapter";
import { ProvisioningError } from "../errors";
import { MOCK_SCOPED_CREDENTIALS } from "./helpers/mock-credentials";

const mockSend = jest.fn();
jest.mock("@aws-sdk/client-s3", () => ({
  S3Client: jest.fn().mockImplementation(() => ({ send: mockSend })),
  HeadBucketCommand: jest
    .fn()
    .mockImplementation((input) => ({ _type: "HeadBucket", input })),
  GetBucketTaggingCommand: jest
    .fn()
    .mockImplementation((input) => ({ _type: "GetBucketTagging", input })),
  CreateBucketCommand: jest
    .fn()
    .mockImplementation((input) => ({ _type: "CreateBucket", input })),
  PutBucketVersioningCommand: jest
    .fn()
    .mockImplementation((input) => ({ _type: "PutBucketVersioning", input })),
  PutBucketTaggingCommand: jest
    .fn()
    .mockImplementation((input) => ({ _type: "PutBucketTagging", input })),
  ListObjectsV2Command: jest
    .fn()
    .mockImplementation((input) => ({ _type: "ListObjectsV2", input })),
  DeleteObjectsCommand: jest
    .fn()
    .mockImplementation((input) => ({ _type: "DeleteObjects", input })),
  DeleteBucketCommand: jest
    .fn()
    .mockImplementation((input) => ({ _type: "DeleteBucket", input })),
}));

describe("S3Adapter — CIT-298 bucket ownership on connect", () => {
  let adapter: S3Adapter;

  beforeEach(() => {
    adapter = new S3Adapter();
    mockSend.mockReset();
  });

  it("connect succeeds when bucket tags match caller org and datastore", async () => {
    // GetBucketTagging returns matching tags
    mockSend.mockImplementation((cmd: { _type: string }) => {
      if (cmd._type === "GetBucketTagging") {
        return {
          TagSet: [
            { Key: "citadel:dataStoreId", Value: "ds-001" },
            { Key: "citadel:orgId", Value: "org-001" },
          ],
        };
      }
      // HeadBucket succeeds
      return {};
    });

    await expect(
      adapter.connect(
        {
          bucketName: "citadel-my-bucket",
          dataStoreId: "ds-001",
          orgId: "org-001",
        },
        MOCK_SCOPED_CREDENTIALS,
      ),
    ).resolves.toBeUndefined();
  });

  it("connect refuses a bucket tagged for a different org (two-tenant negative)", async () => {
    mockSend.mockImplementation((cmd: { _type: string }) => {
      if (cmd._type === "GetBucketTagging") {
        return {
          TagSet: [
            { Key: "citadel:dataStoreId", Value: "ds-001" },
            { Key: "citadel:orgId", Value: "org-ATTACKER" },
          ],
        };
      }
      return {};
    });

    await expect(
      adapter.connect(
        {
          bucketName: "citadel-shared-bucket",
          dataStoreId: "ds-001",
          orgId: "org-001",
        },
        MOCK_SCOPED_CREDENTIALS,
      ),
    ).rejects.toThrow(ProvisioningError);

    // Error message must be opaque — no bucket name, org, or datastore ID leaked
    await expect(
      adapter.connect(
        {
          bucketName: "citadel-shared-bucket",
          dataStoreId: "ds-001",
          orgId: "org-001",
        },
        MOCK_SCOPED_CREDENTIALS,
      ),
    ).rejects.toThrow("Bucket ownership verification failed");
  });

  it("connect refuses a bucket tagged for a different datastore", async () => {
    mockSend.mockImplementation((cmd: { _type: string }) => {
      if (cmd._type === "GetBucketTagging") {
        return {
          TagSet: [
            { Key: "citadel:dataStoreId", Value: "ds-OTHER" },
            { Key: "citadel:orgId", Value: "org-001" },
          ],
        };
      }
      return {};
    });

    await expect(
      adapter.connect(
        {
          bucketName: "citadel-stolen",
          dataStoreId: "ds-001",
          orgId: "org-001",
        },
        MOCK_SCOPED_CREDENTIALS,
      ),
    ).rejects.toThrow(ProvisioningError);
  });

  it("connect refuses a bucket with no tags", async () => {
    mockSend.mockImplementation((cmd: { _type: string }) => {
      if (cmd._type === "GetBucketTagging") {
        const err = new Error("NoSuchTagSet") as Error & {
          name: string;
        };
        err.name = "NoSuchTagSet";
        throw err;
      }
      return {};
    });

    await expect(
      adapter.connect(
        {
          bucketName: "citadel-untagged",
          dataStoreId: "ds-001",
          orgId: "org-001",
        },
        MOCK_SCOPED_CREDENTIALS,
      ),
    ).rejects.toThrow(ProvisioningError);
  });

  it("connect skips ownership check if dataStoreId/orgId absent in config", async () => {
    // HeadBucket succeeds — no ownership check without IDs
    mockSend.mockResolvedValue({});

    await expect(
      adapter.connect(
        { bucketName: "citadel-legacy" },
        MOCK_SCOPED_CREDENTIALS,
      ),
    ).resolves.toBeUndefined();
  });

  it("emitBucketOwnershipRefused metric is logged on tag mismatch", async () => {
    const consoleSpy = jest.spyOn(console, "log").mockImplementation();
    mockSend.mockImplementation((cmd: { _type: string }) => {
      if (cmd._type === "GetBucketTagging") {
        return {
          TagSet: [
            { Key: "citadel:dataStoreId", Value: "ds-OTHER" },
            { Key: "citadel:orgId", Value: "org-OTHER" },
          ],
        };
      }
      return {};
    });

    await expect(
      adapter.connect(
        {
          bucketName: "citadel-bad",
          dataStoreId: "ds-001",
          orgId: "org-001",
        },
        MOCK_SCOPED_CREDENTIALS,
      ),
    ).rejects.toThrow(ProvisioningError);

    const metricLog = consoleSpy.mock.calls.find((args) => {
      try {
        const parsed = JSON.parse(args[0]);
        return parsed.BucketOwnershipRefused === 1;
      } catch {
        return false;
      }
    });
    expect(metricLog).toBeDefined();

    consoleSpy.mockRestore();
  });
});

describe("S3Adapter.provision — CreateBucket 200 is not proof of a new bucket (CIT-624)", () => {
  let adapter: S3Adapter;
  const config = () => ({
    bucketName: "citadel-documents-prod",
    dataStoreId: "ds-001",
    orgId: "org-001",
  });
  const sent = (type: string) =>
    mockSend.mock.calls.map((c) => c[0]).filter((c) => c._type === type);

  beforeEach(() => {
    adapter = new S3Adapter();
    mockSend.mockReset();
  });

  it("refuses a foreign TagSet after CreateBucket 200 and never writes tags", async () => {
    mockSend.mockImplementation((cmd: { _type: string }) => {
      if (cmd._type === "GetBucketTagging") {
        return {
          TagSet: [
            { Key: "citadel:dataStoreId", Value: "ds-VICTIM" },
            { Key: "citadel:orgId", Value: "org-VICTIM" },
          ],
        };
      }
      return {}; // CreateBucket 200 (us-east-1 answer for an owned bucket)
    });

    await expect(
      adapter.provision(config(), MOCK_SCOPED_CREDENTIALS),
    ).rejects.toThrow(ProvisioningError);
    expect(sent("PutBucketTagging")).toHaveLength(0);
    expect(sent("PutBucketVersioning")).toHaveLength(0);
  });

  it("refuses a platform bucket carrying only CDK app tags", async () => {
    mockSend.mockImplementation((cmd: { _type: string }) =>
      cmd._type === "GetBucketTagging"
        ? { TagSet: [{ Key: "Project", Value: "citadel" }] }
        : {},
    );

    await expect(
      adapter.provision(config(), MOCK_SCOPED_CREDENTIALS),
    ).rejects.toThrow("Bucket ownership verification failed");
    expect(sent("PutBucketTagging")).toHaveLength(0);
  });

  it("writes the ownership tags when GetBucketTagging says NoSuchTagSet (new bucket)", async () => {
    mockSend.mockImplementation((cmd: { _type: string }) => {
      if (cmd._type === "GetBucketTagging") {
        const err = new Error("no tags") as Error & { name: string };
        err.name = "NoSuchTagSet";
        throw err;
      }
      return {};
    });

    await adapter.provision(config(), MOCK_SCOPED_CREDENTIALS);

    const put = sent("PutBucketTagging");
    expect(put).toHaveLength(1);
    expect(put[0].input.Tagging.TagSet).toEqual(
      expect.arrayContaining([
        { Key: "citadel:dataStoreId", Value: "ds-001" },
        { Key: "citadel:orgId", Value: "org-001" },
      ]),
    );
  });

  it("accepts a TagSet that names this datastore and org without re-tagging (idempotent)", async () => {
    mockSend.mockImplementation((cmd: { _type: string }) =>
      cmd._type === "GetBucketTagging"
        ? {
            TagSet: [
              { Key: "citadel:dataStoreId", Value: "ds-001" },
              { Key: "citadel:orgId", Value: "org-001" },
            ],
          }
        : {},
    );

    await expect(
      adapter.provision(config(), MOCK_SCOPED_CREDENTIALS),
    ).resolves.toEqual({ resourceArn: "arn:aws:s3:::citadel-documents-prod" });
    expect(sent("PutBucketTagging")).toHaveLength(0);
  });

  it("refuses when GetBucketTagging fails with an unexpected error", async () => {
    mockSend.mockImplementation((cmd: { _type: string }) => {
      if (cmd._type === "GetBucketTagging") {
        const err = new Error("denied") as Error & { name: string };
        err.name = "AccessDenied";
        throw err;
      }
      return {};
    });

    await expect(
      adapter.provision(config(), MOCK_SCOPED_CREDENTIALS),
    ).rejects.toThrow(ProvisioningError);
    expect(sent("PutBucketTagging")).toHaveLength(0);
  });

  it("normalises a mixed-case name once and creates the lowercase bucket", async () => {
    mockSend.mockImplementation((cmd: { _type: string }) => {
      if (cmd._type === "GetBucketTagging") {
        const err = new Error("no tags") as Error & { name: string };
        err.name = "NoSuchTagSet";
        throw err;
      }
      return {};
    });
    const cfg = { ...config(), bucketName: " Citadel-Documents-PROD " };

    await adapter.provision(cfg, MOCK_SCOPED_CREDENTIALS);

    expect(sent("CreateBucket")[0].input.Bucket).toBe("citadel-documents-prod");
    expect(cfg.bucketName).toBe("citadel-documents-prod");
  });

  it("requires s3:GetBucketTagging on the bucket for the provisioner credentials", () => {
    const provision = adapter.requiredPolicies(
      { bucketName: "Citadel-Documents-PROD" },
      "123456789012",
      "us-east-1",
    ).provision;
    const stmt = provision.find((p) =>
      p.actions.includes("s3:GetBucketTagging"),
    );
    expect(stmt?.resources).toEqual(["arn:aws:s3:::citadel-documents-prod"]);
    expect(stmt?.actions).toContain("s3:PutBucketTagging");
  });
});
