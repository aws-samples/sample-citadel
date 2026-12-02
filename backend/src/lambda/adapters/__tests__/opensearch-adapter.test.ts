import { OpenSearchAdapter } from "../opensearch-adapter";
import {
  ProvisioningError,
  ConnectionError,
  PermissionError,
  ResourceNotFoundError,
  DataStoreError,
} from "../errors";
import {
  OpenSearchServerlessClient,
  CreateCollectionCommand,
  BatchGetCollectionCommand,
} from "@aws-sdk/client-opensearchserverless";
import { MOCK_SCOPED_CREDENTIALS } from "./helpers/mock-credentials";

import { markScopedCredentials } from "../credential-guard";
const mockSend = jest.fn();
jest.mock("@aws-sdk/client-opensearchserverless", () => {
  return {
    OpenSearchServerlessClient: jest
      .fn()
      .mockImplementation(() => ({ send: mockSend })),
    CreateCollectionCommand: jest
      .fn()
      .mockImplementation((input) => ({ _type: "CreateCollection", input })),
    CreateSecurityPolicyCommand: jest.fn().mockImplementation((input) => ({
      _type: "CreateSecurityPolicy",
      input,
    })),
    BatchGetCollectionCommand: jest
      .fn()
      .mockImplementation((input) => ({ _type: "BatchGetCollection", input })),
  };
});

describe("OpenSearchAdapter", () => {
  let adapter: OpenSearchAdapter;
  const config = { collectionName: "my-test-collection" };

  beforeEach(() => {
    adapter = new OpenSearchAdapter();
    mockSend.mockReset();
    // Default: security policy calls succeed, other calls need explicit mocking
    mockSend.mockImplementation((cmd: { _type: string }) => {
      if (cmd._type === "CreateSecurityPolicy")
        return Promise.resolve({ securityPolicyDetail: {} });
      return Promise.resolve({});
    });
  });

  describe("requiredPolicies", () => {
    it("returns provision policies for CreateCollection and BatchGetCollection", () => {
      const policies = adapter.requiredPolicies(
        config,
        "123456789012",
        "us-east-1",
      );
      expect(policies.provision).toHaveLength(2);
      expect(policies.provision[0].actions).toEqual([
        "aoss:CreateCollection",
        "aoss:DeleteCollection",
        "aoss:BatchGetCollection",
      ]);
      expect(policies.provision[0].resources).toEqual([
        "arn:aws:aoss:us-east-1:123456789012:collection/*",
      ]);
      expect(policies.provision[1].actions).toContain(
        "aoss:CreateSecurityPolicy",
      );
      expect(policies.provision[1].resources).toEqual(["*"]);
      expect(policies.provision[0].resources).toEqual([
        "arn:aws:aoss:us-east-1:123456789012:collection/*",
      ]);
    });

    it("returns a connect policy for BatchGetCollection on the resolved collection id only (no APIAccessAll)", () => {
      const policies = adapter.requiredPolicies(
        { ...config, collectionId: "abc123def456" },
        "123456789012",
        "us-east-1",
      );
      expect(policies.connect).toHaveLength(1);
      expect(policies.connect[0].actions).toEqual(["aoss:BatchGetCollection"]);
      expect(policies.connect[0].resources).toEqual([
        "arn:aws:aoss:us-east-1:123456789012:collection/abc123def456",
      ]);
    });

    it("grants nothing until preflight has resolved the collection id", () => {
      const policies = adapter.requiredPolicies(
        config,
        "123456789012",
        "us-east-1",
      );
      expect(policies.connect).toEqual([]);
    });
  });

  describe("provision", () => {
    beforeEach(() => {
      // Default: security policies succeed, collection creation succeeds
      mockSend.mockImplementation((cmd: { _type: string }) => {
        if (cmd._type === "CreateSecurityPolicy")
          return Promise.resolve({ securityPolicyDetail: {} });
        if (cmd._type === "CreateCollection")
          return Promise.resolve({
            createCollectionDetail: {
              arn: "arn:aws:aoss:us-east-1:123:collection/my-test-collection",
            },
          });
        return Promise.resolve({});
      });
    });

    it("creates a collection and returns the ARN", async () => {
      const result = await adapter.provision(config, MOCK_SCOPED_CREDENTIALS);
      expect(result.resourceArn).toBe(
        "arn:aws:aoss:us-east-1:123:collection/my-test-collection",
      );
    });

    it("uses SEARCH type by default", async () => {
      await adapter.provision(config, MOCK_SCOPED_CREDENTIALS);
      expect(CreateCollectionCommand).toHaveBeenCalledWith(
        expect.objectContaining({ type: "SEARCH" }),
      );
    });

    it("uses VECTORSEARCH type when specified in config", async () => {
      await adapter.provision(
        { ...config, collectionType: "VECTORSEARCH" },
        MOCK_SCOPED_CREDENTIALS,
      );
      expect(CreateCollectionCommand).toHaveBeenCalledWith(
        expect.objectContaining({ type: "VECTORSEARCH" }),
      );
    });

    it("handles ConflictException as idempotent success", async () => {
      const sdkError = new Error("Already exists");
      sdkError.name = "ConflictException";
      mockSend.mockImplementation((cmd: { _type: string }) => {
        if (cmd._type === "CreateSecurityPolicy")
          return Promise.resolve({ securityPolicyDetail: {} });
        if (cmd._type === "CreateCollection") return Promise.reject(sdkError);
        return Promise.resolve({});
      });
      const result = await adapter.provision(config, MOCK_SCOPED_CREDENTIALS);
      expect(result.resourceArn).toContain("my-test-collection");
    });

    it("wraps AccessDeniedException in PermissionError", async () => {
      const sdkError = new Error("Access Denied");
      sdkError.name = "AccessDeniedException";
      mockSend.mockImplementation((cmd: { _type: string }) => {
        if (cmd._type === "CreateSecurityPolicy")
          return Promise.resolve({ securityPolicyDetail: {} });
        if (cmd._type === "CreateCollection") return Promise.reject(sdkError);
        return Promise.resolve({});
      });
      await expect(
        adapter.provision(config, MOCK_SCOPED_CREDENTIALS),
      ).rejects.toThrow(PermissionError);
    });

    it("wraps unknown SDK errors in ProvisioningError with cause", async () => {
      const sdkError = new Error("Something broke");
      sdkError.name = "InternalError";
      mockSend.mockImplementation((cmd: { _type: string }) => {
        if (cmd._type === "CreateSecurityPolicy")
          return Promise.resolve({ securityPolicyDetail: {} });
        if (cmd._type === "CreateCollection") return Promise.reject(sdkError);
        return Promise.resolve({});
      });
      try {
        await adapter.provision(config, MOCK_SCOPED_CREDENTIALS);
        fail("Expected ProvisioningError");
      } catch (err) {
        expect(err).toBeInstanceOf(ProvisioningError);
        expect((err as DataStoreError).cause).toBe(sdkError);
      }
    });

    it("generates a name when collectionName is not in config", async () => {
      await adapter.provision({}, MOCK_SCOPED_CREDENTIALS);
      expect(CreateCollectionCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          name: expect.stringMatching(/^citadel-os-\d+$/),
        }),
      );
    });
  });

  describe("connect", () => {
    it("succeeds when collection status is ACTIVE", async () => {
      mockSend.mockResolvedValueOnce({
        collectionDetails: [{ name: "my-test-collection", status: "ACTIVE" }],
      });
      await expect(
        adapter.connect(config, MOCK_SCOPED_CREDENTIALS),
      ).resolves.toBeUndefined();
    });

    it("throws ConnectionError when collection is not ACTIVE", async () => {
      mockSend.mockResolvedValueOnce({
        collectionDetails: [{ name: "my-test-collection", status: "CREATING" }],
      });
      await expect(
        adapter.connect(config, MOCK_SCOPED_CREDENTIALS),
      ).rejects.toThrow(ConnectionError);
    });

    it("throws ResourceNotFoundError when collection is not found", async () => {
      mockSend.mockResolvedValueOnce({ collectionDetails: [] });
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

    it("uses collectionId when collectionName is not provided", async () => {
      mockSend.mockResolvedValueOnce({
        collectionDetails: [{ name: "test", status: "ACTIVE" }],
      });
      await adapter.connect(
        { collectionId: "abc123" },
        MOCK_SCOPED_CREDENTIALS,
      );
      expect(BatchGetCollectionCommand).toHaveBeenCalledWith(
        expect.objectContaining({ ids: ["abc123"], names: undefined }),
      );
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
    it("returns success with collection details", async () => {
      mockSend.mockResolvedValueOnce({
        collectionDetails: [
          {
            name: "my-test-collection",
            status: "ACTIVE",
            arn: "arn:aws:aoss:us-east-1:123:collection/abc",
            collectionEndpoint: "https://abc.us-east-1.aoss.amazonaws.com",
          },
        ],
      });
      const result = await adapter.testConnection(
        config,
        MOCK_SCOPED_CREDENTIALS,
      );
      expect(result.success).toBe(true);
      expect(result.details?.status).toBe("ACTIVE");
      expect(result.details?.arn).toBe(
        "arn:aws:aoss:us-east-1:123:collection/abc",
      );
      expect(result.details?.endpoint).toBe(
        "https://abc.us-east-1.aoss.amazonaws.com",
      );
    });

    it("returns failure when collection is not found", async () => {
      mockSend.mockResolvedValueOnce({ collectionDetails: [] });
      const result = await adapter.testConnection(
        config,
        MOCK_SCOPED_CREDENTIALS,
      );
      expect(result.success).toBe(false);
    });

    it("returns failure when BatchGetCollection fails", async () => {
      mockSend.mockRejectedValueOnce(new Error("Service error"));
      const result = await adapter.testConnection(
        config,
        MOCK_SCOPED_CREDENTIALS,
      );
      expect(result.success).toBe(false);
    });
  });

  describe("getMetrics", () => {
    it("returns placeholder metrics", async () => {
      const result = await adapter.getMetrics(
        config,
        undefined,
        MOCK_SCOPED_CREDENTIALS,
      );
      expect(result.size).toBe("N/A");
      expect(result.records).toBe(0);
    });
  });

  describe("scoped credentials", () => {
    it("constructs client with provided credentials", async () => {
      mockSend.mockResolvedValueOnce({
        collectionDetails: [{ name: "test", status: "ACTIVE" }],
      });
      await adapter.connect(
        config,
        markScopedCredentials({
          accessKeyId: "AKIA...",
          secretAccessKey: "secret",
          sessionToken: "token",
        }),
      );
      expect(OpenSearchServerlessClient).toHaveBeenCalledWith({
        credentials: {
          accessKeyId: "AKIA...",
          secretAccessKey: "secret",
          sessionToken: "token",
        },
      });
    });
  });
});
