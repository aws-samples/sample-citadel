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
import { createGuardedAgentFactory } from "../../utils/guarded-agent";
import { refuseSnowflakeRedirects } from "./sdk-egress";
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
  // CIT-859: snowflake-sdk 3.5.0 detects its platform when it is first
  // loaded, with sockets to 169.254.169.254 and metadata.google.internal and
  // an STS call, outside the guarded agent. The SDK reads this switch at that
  // moment, so it is set before the import. An operator's own value is kept.
  process.env.SNOWFLAKE_DISABLE_PLATFORM_DETECTION ??= "true";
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
    let host: string;
    try {
      const account = config.accountIdentifier;
      if (
        typeof account !== "string" ||
        account.length > MAX_ACCOUNT_IDENTIFIER ||
        !ACCOUNT_IDENTIFIER.test(account)
      ) {
        throw new DestinationRefusedError("account identifier format");
      }
      host = (
        await validateNamedDestination(
          deriveSnowflakeHost(account),
          SNOWFLAKE_PORT,
          { lookup: this._dnsLookup, allowlist: this._allowlist },
        )
      ).host;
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

    // CIT-859: the SDK resolves the name again when it connects and follows
    // redirects. Every request goes through an agent that connects to the one
    // validated host, to an address the guard judged at that moment, and a
    // redirect is refused.
    const egress = createGuardedAgentFactory({
      allowedHost: host,
      port: SNOWFLAKE_PORT,
      lookup: this._dnsLookup,
      allowlist: this._allowlist,
      onRefused: (reason) => {
        emitUrlRefused("snowflake-adapter");
        console.warn(
          JSON.stringify({
            event: "datastore-destination-refused",
            kind: this.kind,
            stage: "connect",
            reason,
          }),
        );
      },
    });
    let releaseRedirects: (() => void) | undefined;
    try {
      releaseRedirects = refuseSnowflakeRedirects();
      const snowflake = await getSnowflakeSDK();
      // `agentClass` is in the SDK's connection config but not in its
      // ConnectionOptions type.
      const options = {
        account: config.accountIdentifier as string,
        username,
        password,
        warehouse: config.warehouse as string,
        database: config.database as string,
        schema: config.schema as string | undefined,
        agentClass: egress.agentClass,
      };
      const connection = snowflake.createConnection(
        options as Parameters<typeof snowflake.createConnection>[0],
      );

      await new Promise<void>((resolve, reject) => {
        connection.connect((err) => {
          if (err) reject(err);
          else resolve();
        });
      });

      // A connection that never asked for an agent was not covered by the
      // guard: the SDK has stopped honouring `agentClass`. Report it instead
      // of trusting the result.
      if (egress.handedOut() === 0) {
        throw new Error("snowflake-sdk did not use the guarded agent");
      }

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
    } finally {
      releaseRedirects?.();
      egress.destroy();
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
