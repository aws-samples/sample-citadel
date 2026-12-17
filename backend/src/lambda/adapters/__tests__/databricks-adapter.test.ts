import { DatabricksAdapter } from "../databricks-adapter";
import { AuthenticationMethod } from "../../../adapters/base";
import {
  ProvisioningError,
  ConnectionError,
  PermissionError,
  ValidationError,
  DataStoreError,
} from "../errors";
import { MOCK_SCOPED_CREDENTIALS } from "./helpers/mock-credentials";

const mockConnect = jest.fn();
const mockClose = jest.fn();

jest.mock("@databricks/sql", () => ({
  DBSQLClient: jest.fn().mockImplementation(() =>
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require("./helpers/sdk-mock-shapes").fakeDatabricksClient(
      mockConnect,
      mockClose,
    ),
  ),
}));

describe("DatabricksAdapter", () => {
  let adapter: DatabricksAdapter;
  const validConfig = {
    host: "myworkspace.cloud.databricks.com",
    httpPath: "/sql/1.0/warehouses/abc123",
  };
  const validCredentials = {
    token: "dapi-token-123",
  };

  beforeEach(() => {
    adapter = new DatabricksAdapter();
    // CIT-858: the host is validated before the driver connects; answer public.
    adapter._dnsLookup = async () => ["93.184.216.34"];
    mockConnect.mockReset();
    mockClose.mockReset();
  });

  describe("spec", () => {
    it("authenticates with an access token, not an IAM role", () => {
      expect(adapter.spec.authentication.method).toBe(
        AuthenticationMethod.BEARER_TOKEN,
      );
      expect(adapter.spec.authentication.fields).toEqual(["token"]);
      expect(Object.keys(adapter.spec.authentication.secretStructure)).toEqual([
        "token",
      ]);
    });

    it("lists host and httpPath, the fields testConnection reads, as required", () => {
      expect(adapter.spec.configuration.required).toEqual(["host", "httpPath"]);
      expect(adapter.spec.configuration.required).not.toContain(
        "serverHostname",
      );
    });

    it.each(["host", "httpPath"])(
      "testConnection rejects a config that omits required field %s",
      async (field) => {
        const config: Record<string, unknown> = { ...validConfig };
        delete config[field];
        await expect(
          adapter.testConnection(config, validCredentials),
        ).rejects.toThrow(new RegExp(field));
      },
    );

    it("testConnection accepts a config with only the required fields", async () => {
      mockConnect.mockResolvedValue(undefined);
      mockClose.mockResolvedValue(undefined);
      const config = Object.fromEntries(
        adapter.spec.configuration.required.map((f) => [f, `value-${f}`]),
      );
      await expect(
        adapter.testConnection(config, validCredentials),
      ).resolves.toMatchObject({ success: true });
    });
  });

  describe("requiredPolicies", () => {
    it("returns empty arrays for both provision and connect", () => {
      const policies = adapter.requiredPolicies(
        validConfig,
        "123456789012",
        "us-east-1",
      );
      expect(policies.provision).toEqual([]);
      expect(policies.connect).toEqual([]);
    });
  });

  describe("provision", () => {
    it("throws ProvisioningError", async () => {
      await expect(
        adapter.provision(validConfig, MOCK_SCOPED_CREDENTIALS),
      ).rejects.toThrow(ProvisioningError);
    });

    it("includes kind in error message", async () => {
      await expect(
        adapter.provision(validConfig, MOCK_SCOPED_CREDENTIALS),
      ).rejects.toThrow(/databricks/);
    });
  });

  describe("testConnection", () => {
    it("throws ValidationError when host is missing", async () => {
      await expect(
        adapter.testConnection(
          { httpPath: "/path", token: "tok" },
          validCredentials,
        ),
      ).rejects.toThrow(ValidationError);
    });

    it("throws ValidationError when httpPath is missing", async () => {
      await expect(
        adapter.testConnection({ host: "h", token: "tok" }, validCredentials),
      ).rejects.toThrow(ValidationError);
    });

    it("throws ValidationError when token is missing", async () => {
      await expect(
        adapter.testConnection(
          { host: "h", httpPath: "/path" },
          MOCK_SCOPED_CREDENTIALS,
        ),
      ).rejects.toThrow(ValidationError);
    });

    it("returns success when SDK connect succeeds", async () => {
      mockConnect.mockResolvedValueOnce(undefined);
      mockClose.mockResolvedValueOnce(undefined);

      const result = await adapter.testConnection(
        validConfig,
        validCredentials,
      );
      expect(result.success).toBe(true);
      expect(result.message).toContain("myworkspace.cloud.databricks.com");
      expect(result.details?.host).toBe("myworkspace.cloud.databricks.com");
      expect(result.details?.httpPath).toBe("/sql/1.0/warehouses/abc123");
    });

    it("passes correct options to DBSQLClient.connect", async () => {
      mockConnect.mockResolvedValueOnce(undefined);
      mockClose.mockResolvedValueOnce(undefined);

      await adapter.testConnection(validConfig, validCredentials);
      expect(mockConnect).toHaveBeenCalledWith({
        host: "myworkspace.cloud.databricks.com",
        path: "/sql/1.0/warehouses/abc123",
        authType: "access-token",
        token: "dapi-token-123",
        telemetryEnabled: false,
      });
    });

    it("disables v2 driver telemetry to avoid out-of-band HTTP from Lambda", async () => {
      mockConnect.mockResolvedValueOnce(undefined);
      mockClose.mockResolvedValueOnce(undefined);

      await adapter.testConnection(validConfig, validCredentials);
      expect(mockConnect).toHaveBeenCalledWith(
        expect.objectContaining({ telemetryEnabled: false }),
      );
    });

    it("wraps authentication errors in PermissionError with cause", async () => {
      const sdkError = new Error("401 Unauthorized");
      mockConnect.mockRejectedValueOnce(sdkError);
      mockClose.mockResolvedValueOnce(undefined);

      try {
        await adapter.testConnection(validConfig, validCredentials);
        fail("Expected PermissionError");
      } catch (err) {
        expect(err).toBeInstanceOf(PermissionError);
        expect((err as DataStoreError).cause).toBe(sdkError);
      }
    });

    it("wraps other SDK errors in ConnectionError with cause", async () => {
      const sdkError = new Error("ECONNREFUSED");
      mockConnect.mockRejectedValueOnce(sdkError);
      mockClose.mockResolvedValueOnce(undefined);

      try {
        await adapter.testConnection(validConfig, validCredentials);
        fail("Expected ConnectionError");
      } catch (err) {
        expect(err).toBeInstanceOf(ConnectionError);
        expect((err as DataStoreError).cause).toBe(sdkError);
      }
    });

    it("wraps SDK errors as DataStoreError subclass", async () => {
      const sdkError = new Error("Something went wrong");
      mockConnect.mockRejectedValueOnce(sdkError);
      mockClose.mockResolvedValueOnce(undefined);

      try {
        await adapter.testConnection(validConfig, validCredentials);
        fail("Expected DataStoreError");
      } catch (err) {
        expect(err).toBeInstanceOf(DataStoreError);
        expect((err as DataStoreError).cause).toBe(sdkError);
      }
    });

    it("uses credentials parameter for token over config", async () => {
      mockConnect.mockResolvedValueOnce(undefined);
      mockClose.mockResolvedValueOnce(undefined);

      await adapter.testConnection(
        { host: "h", httpPath: "/p" },
        { token: "cred-token" },
      );
      expect(mockConnect).toHaveBeenCalledWith(
        expect.objectContaining({ token: "cred-token" }),
      );
    });

    it("closes client even on error", async () => {
      const sdkError = new Error("Connection failed");
      mockConnect.mockRejectedValueOnce(sdkError);
      mockClose.mockResolvedValueOnce(undefined);

      try {
        await adapter.testConnection(validConfig, validCredentials);
      } catch {
        /* expected */
      }

      expect(mockClose).toHaveBeenCalled();
    });
  });

  describe("connect", () => {
    it("succeeds when testConnection returns success", async () => {
      mockConnect.mockResolvedValueOnce(undefined);
      mockClose.mockResolvedValueOnce(undefined);

      await expect(
        adapter.connect(validConfig, validCredentials),
      ).resolves.toBeUndefined();
    });

    it("throws ConnectionError when SDK connect fails", async () => {
      const sdkError = new Error("Connection refused");
      mockConnect.mockRejectedValueOnce(sdkError);
      mockClose.mockResolvedValueOnce(undefined);

      await expect(
        adapter.connect(validConfig, validCredentials),
      ).rejects.toThrow(ConnectionError);
    });

    it("propagates ValidationError from testConnection", async () => {
      await expect(
        adapter.connect({ httpPath: "/path" }, MOCK_SCOPED_CREDENTIALS),
      ).rejects.toThrow(ValidationError);
    });
  });

  describe("disconnect", () => {
    it("is a no-op", async () => {
      await expect(
        adapter.disconnect(validConfig, MOCK_SCOPED_CREDENTIALS),
      ).resolves.toBeUndefined();
    });
  });

  describe("getMetrics", () => {
    it("reports metrics as unavailable instead of a fabricated 0 MB", async () => {
      await expect(
        adapter.getMetrics(validConfig, undefined, validCredentials),
      ).rejects.toMatchObject({
        name: "ConnectorError",
        code: "METRICS_UNAVAILABLE",
        retryable: false,
        message: expect.stringMatching(/not available.*Databricks/i),
      });
    });
  });
});
