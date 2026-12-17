import { SnowflakeAdapter } from "../snowflake-adapter";
import { AuthenticationMethod } from "../../../adapters/base";
import type { SdkError } from "../sdk-types";
import {
  ProvisioningError,
  ConnectionError,
  PermissionError,
  ValidationError,
  DataStoreError,
} from "../errors";
import { MOCK_SCOPED_CREDENTIALS } from "./helpers/mock-credentials";

const mockConnect = jest.fn();
const mockDestroy = jest.fn();
const mockCreateConnection = jest.fn();

jest.mock("snowflake-sdk", () => ({
  createConnection: (...args: unknown[]) => {
    mockCreateConnection(...args);
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require("./helpers/sdk-mock-shapes").fakeSnowflakeConnection(
      mockConnect,
      mockDestroy,
      args[0],
    );
  },
}));

describe("SnowflakeAdapter", () => {
  let adapter: SnowflakeAdapter;
  const validConfig = {
    accountIdentifier: "myaccount",
    warehouse: "COMPUTE_WH",
    database: "MY_DB",
  };
  const validCredentials = {
    username: "user",
    password: "pass",
  };

  beforeEach(() => {
    adapter = new SnowflakeAdapter();
    // CIT-858: the derived host is validated before the SDK connects.
    adapter._dnsLookup = async () => ["93.184.216.34"];
    mockConnect.mockReset();
    mockDestroy.mockReset();
    mockCreateConnection.mockReset();
  });

  describe("spec", () => {
    it("authenticates with a username and password, not an IAM role", () => {
      expect(adapter.spec.authentication.method).toBe(
        AuthenticationMethod.BASIC_AUTH,
      );
      expect(adapter.spec.authentication.fields).toEqual([
        "username",
        "password",
      ]);
      expect(Object.keys(adapter.spec.authentication.secretStructure)).toEqual([
        "username",
        "password",
      ]);
    });

    it("lists the config fields testConnection enforces as required", () => {
      expect(adapter.spec.configuration.required).toEqual([
        "accountIdentifier",
        "warehouse",
        "database",
      ]);
      expect(adapter.spec.configuration.optional).toEqual(["schema"]);
    });

    it.each(["accountIdentifier", "warehouse", "database"])(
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
      mockConnect.mockImplementation((cb: (err: null) => void) => cb(null));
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
      ).rejects.toThrow(/snowflake/);
    });
  });

  describe("testConnection", () => {
    it("throws ValidationError when accountIdentifier is missing", async () => {
      await expect(
        adapter.testConnection(
          { warehouse: "WH", database: "DB" },
          validCredentials,
        ),
      ).rejects.toThrow(ValidationError);
    });

    it("throws ValidationError when warehouse is missing", async () => {
      await expect(
        adapter.testConnection(
          {
            accountIdentifier: "acct",
            database: "DB",
          },
          validCredentials,
        ),
      ).rejects.toThrow(ValidationError);
    });

    it("throws ValidationError when database is missing", async () => {
      await expect(
        adapter.testConnection(
          {
            accountIdentifier: "acct",
            warehouse: "WH",
          },
          validCredentials,
        ),
      ).rejects.toThrow(ValidationError);
    });

    it("throws ValidationError when username/password are missing", async () => {
      await expect(
        adapter.testConnection(
          { accountIdentifier: "acct", warehouse: "WH", database: "DB" },
          MOCK_SCOPED_CREDENTIALS,
        ),
      ).rejects.toThrow(ValidationError);
    });

    it("returns success when SDK connect succeeds", async () => {
      mockConnect.mockImplementation((cb: (err: unknown) => void) => cb(null));
      mockDestroy.mockImplementation((cb: (err: unknown) => void) => cb(null));

      const result = await adapter.testConnection(
        validConfig,
        validCredentials,
      );
      expect(result.success).toBe(true);
      expect(result.message).toContain("myaccount");
      expect(result.details?.accountIdentifier).toBe("myaccount");
      expect(result.details?.warehouse).toBe("COMPUTE_WH");
      expect(result.details?.database).toBe("MY_DB");
    });

    it("passes correct options to createConnection", async () => {
      mockConnect.mockImplementation((cb: (err: unknown) => void) => cb(null));
      mockDestroy.mockImplementation((cb: (err: unknown) => void) => cb(null));

      await adapter.testConnection(validConfig, validCredentials);
      expect(mockCreateConnection).toHaveBeenCalledWith(
        expect.objectContaining({
          account: "myaccount",
          username: "user",
          password: "pass",
          warehouse: "COMPUTE_WH",
          database: "MY_DB",
        }),
      );
    });

    it("wraps authentication errors in PermissionError", async () => {
      const sdkError: SdkError = new Error("Incorrect username or password");
      sdkError.code = "390100";
      mockConnect.mockImplementation((cb: (err: unknown) => void) =>
        cb(sdkError),
      );

      try {
        await adapter.testConnection(validConfig, validCredentials);
        fail("Expected PermissionError");
      } catch (err) {
        expect(err).toBeInstanceOf(PermissionError);
        expect((err as DataStoreError).cause).toBe(sdkError);
      }
    });

    it("wraps other SDK errors in ConnectionError with cause", async () => {
      const sdkError = new Error("Network timeout");
      mockConnect.mockImplementation((cb: (err: unknown) => void) =>
        cb(sdkError),
      );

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
      mockConnect.mockImplementation((cb: (err: unknown) => void) =>
        cb(sdkError),
      );

      try {
        await adapter.testConnection(validConfig, validCredentials);
        fail("Expected DataStoreError");
      } catch (err) {
        expect(err).toBeInstanceOf(DataStoreError);
        expect((err as DataStoreError).cause).toBe(sdkError);
      }
    });

    it("uses credentials parameter over config for username/password", async () => {
      mockConnect.mockImplementation((cb: (err: unknown) => void) => cb(null));
      mockDestroy.mockImplementation((cb: (err: unknown) => void) => cb(null));

      await adapter.testConnection(
        { accountIdentifier: "acct", warehouse: "WH", database: "DB" },
        { username: "cred-user", password: "cred-pass" },
      );
      expect(mockCreateConnection).toHaveBeenCalledWith(
        expect.objectContaining({
          username: "cred-user",
          password: "cred-pass",
        }),
      );
    });
  });

  describe("connect", () => {
    it("succeeds when testConnection returns success", async () => {
      mockConnect.mockImplementation((cb: (err: unknown) => void) => cb(null));
      mockDestroy.mockImplementation((cb: (err: unknown) => void) => cb(null));

      await expect(
        adapter.connect(validConfig, validCredentials),
      ).resolves.toBeUndefined();
    });

    it("throws ConnectionError when SDK connect fails", async () => {
      const sdkError = new Error("Connection refused");
      mockConnect.mockImplementation((cb: (err: unknown) => void) =>
        cb(sdkError),
      );

      await expect(
        adapter.connect(validConfig, validCredentials),
      ).rejects.toThrow(ConnectionError);
    });

    it("propagates ValidationError from testConnection", async () => {
      await expect(
        adapter.connect({ warehouse: "WH", database: "DB" }, validCredentials),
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
        message: expect.stringMatching(/not available.*Snowflake/i),
      });
    });
  });
});
