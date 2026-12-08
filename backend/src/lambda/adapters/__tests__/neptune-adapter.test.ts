import { NeptuneAdapter } from "../neptune-adapter";
import {
  ProvisioningError,
  ConnectionError,
  PermissionError,
  ResourceNotFoundError,
  DataStoreError,
} from "../errors";
import { NeptuneClient, CreateDBClusterCommand } from "@aws-sdk/client-neptune";
import { MOCK_SCOPED_CREDENTIALS } from "./helpers/mock-credentials";

import { markScopedCredentials } from "../credential-guard";
const mockSend = jest.fn();
jest.mock("@aws-sdk/client-neptune", () => {
  return {
    NeptuneClient: jest.fn().mockImplementation(() => ({ send: mockSend })),
    CreateDBClusterCommand: jest
      .fn()
      .mockImplementation((input) => ({ _type: "CreateDBCluster", input })),
    DescribeDBClustersCommand: jest
      .fn()
      .mockImplementation((input) => ({ _type: "DescribeDBClusters", input })),
  };
});

describe("NeptuneAdapter", () => {
  let adapter: NeptuneAdapter;
  const config = { dbClusterIdentifier: "my-neptune-cluster" };

  beforeEach(() => {
    adapter = new NeptuneAdapter();
    mockSend.mockReset();
  });

  describe("requiredPolicies", () => {
    it("returns provision policies with rds actions only (no neptune-db:*)", () => {
      const policies = adapter.requiredPolicies(
        config,
        "123456789012",
        "us-east-1",
      );
      expect(policies.provision).toHaveLength(1);
      expect(policies.provision[0].actions).toEqual([
        "rds:CreateDBCluster",
        "rds:DeleteDBCluster",
        "rds:DescribeDBClusters",
      ]);
      expect(policies.provision[0].resources).toEqual(["*"]);
    });

    it("returns a connect policy for rds:DescribeDBClusters on the named cluster only", () => {
      const policies = adapter.requiredPolicies(
        config,
        "123456789012",
        "us-east-1",
      );
      expect(policies.connect).toHaveLength(1);
      expect(policies.connect[0].actions).toEqual(["rds:DescribeDBClusters"]);
      expect(policies.connect[0].resources).toEqual([
        "arn:aws:rds:us-east-1:123456789012:cluster:my-neptune-cluster",
      ]);
    });

    it("grants nothing when dbClusterIdentifier is not in config (never widens to *)", () => {
      const policies = adapter.requiredPolicies(
        {},
        "123456789012",
        "us-west-2",
      );
      expect(policies.connect).toEqual([]);
    });
  });

  describe("provision", () => {
    it("creates a cluster with neptune engine and returns the ARN", async () => {
      mockSend.mockResolvedValueOnce({
        DBCluster: {
          DBClusterArn: "arn:aws:rds:us-east-1:123:cluster:my-neptune-cluster",
        },
      });
      const result = await adapter.provision(config, MOCK_SCOPED_CREDENTIALS);
      expect(result.resourceArn).toBe(
        "arn:aws:rds:us-east-1:123:cluster:my-neptune-cluster",
      );
    });

    it("uses neptune engine in CreateDBClusterCommand", async () => {
      mockSend.mockResolvedValueOnce({ DBCluster: {} });
      await adapter.provision(config, MOCK_SCOPED_CREDENTIALS);
      expect(CreateDBClusterCommand).toHaveBeenCalledWith(
        expect.objectContaining({ Engine: "neptune" }),
      );
    });

    it("creates the cluster with storage encryption and the managed key", async () => {
      mockSend.mockResolvedValueOnce({ DBCluster: {} });
      await adapter.provision(config, MOCK_SCOPED_CREDENTIALS);
      const input = (CreateDBClusterCommand as unknown as jest.Mock).mock
        .calls[0][0];
      expect(input.StorageEncrypted).toBe(true);
      expect(input.KmsKeyId).toBeUndefined();
    });

    it("handles DBClusterAlreadyExistsFault as idempotent success", async () => {
      const sdkError = new Error("Already exists");
      sdkError.name = "DBClusterAlreadyExistsFault";
      mockSend.mockRejectedValueOnce(sdkError);
      const result = await adapter.provision(config, MOCK_SCOPED_CREDENTIALS);
      expect(result.resourceArn).toContain("my-neptune-cluster");
    });

    it("wraps AccessDeniedException in PermissionError", async () => {
      const sdkError = new Error("Access Denied");
      sdkError.name = "AccessDeniedException";
      mockSend.mockRejectedValueOnce(sdkError);
      await expect(
        adapter.provision(config, MOCK_SCOPED_CREDENTIALS),
      ).rejects.toThrow(PermissionError);
    });

    it("wraps unknown SDK errors in ProvisioningError with cause", async () => {
      const sdkError = new Error("Something broke");
      sdkError.name = "InternalError";
      mockSend.mockRejectedValueOnce(sdkError);
      try {
        await adapter.provision(config, MOCK_SCOPED_CREDENTIALS);
        fail("Expected ProvisioningError");
      } catch (err) {
        expect(err).toBeInstanceOf(ProvisioningError);
        expect((err as DataStoreError).cause).toBe(sdkError);
      }
    });
  });

  describe("connect", () => {
    it("succeeds when cluster status is available", async () => {
      mockSend.mockResolvedValueOnce({
        DBClusters: [{ Status: "available" }],
      });
      await expect(
        adapter.connect(config, MOCK_SCOPED_CREDENTIALS),
      ).resolves.toBeUndefined();
    });

    it("throws ConnectionError when cluster is not available", async () => {
      mockSend.mockResolvedValueOnce({
        DBClusters: [{ Status: "creating" }],
      });
      await expect(
        adapter.connect(config, MOCK_SCOPED_CREDENTIALS),
      ).rejects.toThrow(ConnectionError);
    });

    it("throws ResourceNotFoundError when cluster does not exist", async () => {
      const sdkError = new Error("Not found");
      sdkError.name = "DBClusterNotFoundFault";
      mockSend.mockRejectedValueOnce(sdkError);
      await expect(
        adapter.connect(config, MOCK_SCOPED_CREDENTIALS),
      ).rejects.toThrow(ResourceNotFoundError);
    });

    it("throws PermissionError on AccessDeniedException", async () => {
      const sdkError = new Error("Forbidden");
      sdkError.name = "AccessDeniedException";
      mockSend.mockRejectedValueOnce(sdkError);
      await expect(
        adapter.connect(config, MOCK_SCOPED_CREDENTIALS),
      ).rejects.toThrow(PermissionError);
    });

    it("wraps other errors in ConnectionError with cause", async () => {
      const sdkError = new Error("Network issue");
      sdkError.name = "NetworkingError";
      mockSend.mockRejectedValueOnce(sdkError);
      try {
        await adapter.connect(config, MOCK_SCOPED_CREDENTIALS);
        fail("Expected ConnectionError");
      } catch (err) {
        expect(err).toBeInstanceOf(ConnectionError);
        expect((err as DataStoreError).cause).toBe(sdkError);
      }
    });
  });

  describe("disconnect", () => {
    it("is a no-op", async () => {
      await expect(
        adapter.disconnect(config, MOCK_SCOPED_CREDENTIALS),
      ).resolves.toBeUndefined();
    });
  });

  describe("testConnection", () => {
    it("returns success with cluster details", async () => {
      mockSend.mockResolvedValueOnce({
        DBClusters: [
          {
            Status: "available",
            Endpoint:
              "my-neptune-cluster.cluster-abc.us-east-1.neptune.amazonaws.com",
            Port: 8182,
          },
        ],
      });
      const result = await adapter.testConnection(
        config,
        MOCK_SCOPED_CREDENTIALS,
      );
      expect(result.success).toBe(true);
      expect(result.details?.endpoint).toBe(
        "my-neptune-cluster.cluster-abc.us-east-1.neptune.amazonaws.com",
      );
      expect(result.details?.port).toBe(8182);
      expect(result.details?.status).toBe("available");
    });

    it("returns failure when DescribeDBClusters fails", async () => {
      mockSend.mockRejectedValueOnce(new Error("Not Found"));
      const result = await adapter.testConnection(
        config,
        MOCK_SCOPED_CREDENTIALS,
      );
      expect(result.success).toBe(false);
    });
  });

  describe("getMetrics", () => {
    it("returns allocated storage and zero records", async () => {
      mockSend.mockResolvedValueOnce({
        DBClusters: [{ AllocatedStorage: 50 }],
      });
      const result = await adapter.getMetrics(
        config,
        undefined,
        MOCK_SCOPED_CREDENTIALS,
      );
      expect(result.size).toBe("50 GB");
      expect(result.records).toBe(0);
    });

    it("wraps AccessDeniedException in PermissionError", async () => {
      const sdkError = new Error("Access Denied");
      sdkError.name = "AccessDeniedException";
      mockSend.mockRejectedValueOnce(sdkError);
      await expect(
        adapter.getMetrics(config, undefined, MOCK_SCOPED_CREDENTIALS),
      ).rejects.toThrow(PermissionError);
    });

    it("wraps other errors in ConnectionError", async () => {
      const sdkError = new Error("Timeout");
      sdkError.name = "RequestTimeout";
      mockSend.mockRejectedValueOnce(sdkError);
      await expect(
        adapter.getMetrics(config, undefined, MOCK_SCOPED_CREDENTIALS),
      ).rejects.toThrow(ConnectionError);
    });
  });

  describe("scoped credentials", () => {
    it("constructs client with provided credentials", async () => {
      mockSend.mockResolvedValueOnce({
        DBClusters: [{ Status: "available" }],
      });
      await adapter.connect(
        config,
        markScopedCredentials({
          accessKeyId: "AKIA...",
          secretAccessKey: "secret",
          sessionToken: "token",
        }),
      );
      expect(NeptuneClient).toHaveBeenCalledWith({
        credentials: {
          accessKeyId: "AKIA...",
          secretAccessKey: "secret",
          sessionToken: "token",
        },
      });
    });
  });
});
