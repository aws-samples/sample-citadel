import {
  ConnectorAdapter,
  ConnectorCategory,
  ConnectorSpec,
  AuthenticationMethod,
  RequiredPolicies,
  ProvisionResult,
  ConnectionTestResult,
  MetricsResult,
} from "../../adapters/base";
import {
  DataStoreError,
  ProvisioningError,
  ConnectionError,
  PermissionError,
  ValidationError,
} from "./errors";
import { SdkError } from "./sdk-types";
import { emitUrlRefused } from "../../utils/url-safety";
import {
  DestinationRefusedError,
  validateNamedDestination,
  type DnsLookupFn,
  type EgressAllowlist,
} from "../../utils/destination-guard";

/** The one message an unreachable or refused endpoint returns (CIT-858). */
const UNREACHABLE_MESSAGE = "Could not reach the endpoint";
const SNOWFLAKE_PORT = 443;
/**
 * The SDK's own rule for an account identifier (`isCorrectSubdomain` in
 * snowflake-sdk), with the DNS name limit: word characters in dot or dash
 * separated runs. No `:`, `/`, `@`, `?`, `#` or `%` can reach the host.
 */
const ACCOUNT_IDENTIFIER = /^\w+(?:[.-]\w+)*$/;
const MAX_ACCOUNT_IDENTIFIER = 254;

/**
 * The host the SDK connects to for `account`, the way snowflake-sdk's
 * `consolidateHostAndAccount` and `constructHostname` build it (snowflake-sdk
 * 3.5.0): `<name>.snowflakecomputing.com`, with a region after the first dot
 * inserted unless it is `us-west-2`, and `.cn` for a `cn-` region. The host
 * that is validated must be the host that is connected to.
 */
export function deriveSnowflakeHost(account: string): string {
  const dot = account.indexOf(".");
  if (dot <= 0) return `${account}.snowflakecomputing.com`;
  const name = account.slice(0, dot);
  const region = account.slice(dot + 1);
  if (region === "us-west-2") return `${name}.snowflakecomputing.com`;
  if (/^cn-/i.test(region)) return `${name}.${region}.snowflakecomputing.cn`;
  return `${name}.${region}.snowflakecomputing.com`;
}

async function getSnowflakeSDK(): Promise<typeof import("snowflake-sdk")> {
  try {
    return await import("snowflake-sdk");
  } catch {
    throw new ConnectionError(
      "snowflake-sdk is not installed. Install it to use the Snowflake adapter.",
    );
  }
}

/**
 * Snowflake is an external SaaS store: it has no AWS resource, so the adapter
 * holds no IAM grants and no scoped role is minted for it (CIT-572). It
 * authenticates with a username and password that the resolver stores in
 * Secrets Manager (`/citadel/datastores/{orgId}/snowflake-{id}`) when the data
 * store is created and reads back from the stored secretArn on later calls.
 * `AuthenticationMethod.BASIC_AUTH` is what makes the resolver's dispatchCreds
 * pass those stored credentials to the adapter; under IAM_ROLE it passes only
 * platform-vended scoped credentials, which this adapter never has.
 */
export class SnowflakeAdapter implements ConnectorAdapter {
  readonly category: ConnectorCategory = "datastore";
  readonly spec: ConnectorSpec = {
    type: "SNOWFLAKE",
    provider: "Snowflake",
    category: "datastore",
    authentication: {
      method: AuthenticationMethod.BASIC_AUTH,
      fields: ["username", "password"],
      secretStructure: {
        username: "string",
        password: "string",
      },
    },
    configuration: {
      required: ["accountIdentifier", "warehouse", "database"],
      optional: ["schema"],
      ssmParameters: [],
    },
  };
  private readonly kind = "snowflake";

  /** Injectable DNS lookup for testing. */
  _dnsLookup?: DnsLookupFn;
  /** Injectable allowlist for testing; default is DATASTORE_EGRESS_ALLOWLIST. */
  _allowlist?: EgressAllowlist;

  requiredPolicies(
    _config: Record<string, unknown>,
    _accountId: string,
    _region: string,
  ): RequiredPolicies {
    return { provision: [], connect: [] };
  }

  async provision(
    _config: Record<string, unknown>,
    _credentials?: Record<string, unknown>,
  ): Promise<ProvisionResult> {
    throw new ProvisioningError(
      `Provisioning is not supported for external ${this.kind} data stores`,
    );
  }

  async connect(
    config: Record<string, unknown>,
    credentials?: Record<string, unknown>,
  ): Promise<void> {
    const result = await this.testConnection(config, credentials);
    if (!result.success) {
      throw new ConnectionError(
        `Failed to connect to Snowflake: ${result.message}`,
      );
    }
  }

  async disconnect(
    _config: Record<string, unknown>,
    _credentials?: Record<string, unknown>,
  ): Promise<void> {
    // No-op for external stores
  }

  async testConnection(
    config: Record<string, unknown>,
    credentials?: Record<string, unknown>,
  ): Promise<ConnectionTestResult> {
    const missing: string[] = [];
    if (!config.accountIdentifier) missing.push("accountIdentifier");
    if (!config.warehouse) missing.push("warehouse");
    if (!config.database) missing.push("database");

    if (missing.length > 0) {
      throw new ValidationError(
        `Missing required Snowflake config fields: ${missing.join(", ")}`,
      );
    }

    const username = credentials?.username as string | undefined;
    const password = credentials?.password as string | undefined;

    if (!username || !password) {
      throw new ValidationError(
        "Missing required Snowflake credentials: username and password",
      );
    }

    // CIT-858: the SDK derives its host from the identifier. Accept only an
    // identifier that cannot change the host, then validate the derived host.
    try {
      const account = config.accountIdentifier;
      if (
        typeof account !== "string" ||
        account.length > MAX_ACCOUNT_IDENTIFIER ||
        !ACCOUNT_IDENTIFIER.test(account)
      ) {
        throw new DestinationRefusedError("account identifier format");
      }
      await validateNamedDestination(
        deriveSnowflakeHost(account),
        SNOWFLAKE_PORT,
        { lookup: this._dnsLookup, allowlist: this._allowlist },
      );
    } catch (error) {
      if (error instanceof DestinationRefusedError) {
        emitUrlRefused("snowflake-adapter");
        console.warn(
          JSON.stringify({
            event: "datastore-destination-refused",
            kind: this.kind,
            reason: error.reason,
          }),
        );
        throw new ConnectionError(UNREACHABLE_MESSAGE);
      }
      throw error;
    }

    try {
      const snowflake = await getSnowflakeSDK();
      const connection = snowflake.createConnection({
        account: config.accountIdentifier as string,
        username,
        password,
        warehouse: config.warehouse as string,
        database: config.database as string,
        schema: config.schema as string | undefined,
      });

      await new Promise<void>((resolve, reject) => {
        connection.connect((err) => {
          if (err) reject(err);
          else resolve();
        });
      });

      connection.destroy((err) => {
        if (err) console.error("Error destroying Snowflake connection:", err);
      });

      return {
        success: true,
        message: `Successfully connected to Snowflake account ${config.accountIdentifier}`,
        details: {
          accountIdentifier: config.accountIdentifier,
          warehouse: config.warehouse,
          database: config.database,
        },
      };
    } catch (error) {
      const err = error as SdkError;
      if (
        err.code === "390100" ||
        err.message?.includes("Incorrect username or password")
      ) {
        throw new PermissionError(
          `Authentication failed for Snowflake account ${config.accountIdentifier}`,
          err,
        );
      }
      // The SDK's text can carry an address or a header. Keep it in the server
      // log; the caller gets one fixed message (CIT-858).
      console.error("Snowflake connection test failed:", err.message);
      throw new ConnectionError(UNREACHABLE_MESSAGE, true, err);
    }
  }

  /**
   * Snowflake reports no size or record count through this adapter. Refuse
   * instead of returning a made-up "0 MB": the resolver records the data store
   * as CONNECTED with `errorMessage` "Metrics unavailable: ...".
   */
  async getMetrics(
    _config: Record<string, unknown>,
    _resourceArn?: string,
    _credentials?: Record<string, unknown>,
  ): Promise<MetricsResult> {
    throw new DataStoreError(
      "Metrics are not available for Snowflake data stores",
      "METRICS_UNAVAILABLE",
      false,
    );
  }
}
