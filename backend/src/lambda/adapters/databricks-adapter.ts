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
  guardDatabricksClient,
  type GuardedDatabricksClient,
} from "./sdk-egress";
import {
  DestinationRefusedError,
  validateNamedDestination,
  type DnsLookupFn,
  type EgressAllowlist,
} from "../../utils/destination-guard";

/** The one message an unreachable or refused endpoint returns (CIT-858). */
const UNREACHABLE_MESSAGE = "Could not reach the endpoint";
/** The port the driver connects to: the workspace's HTTPS port. */
const DATABRICKS_PORT = 443;

/** Constructor type of DBSQLClient, resolved from the module's type surface. */
type DBSQLClientCtor = (typeof import("@databricks/sql"))["DBSQLClient"];

async function getDatabricksSQL(): Promise<DBSQLClientCtor> {
  try {
    const mod = await import("@databricks/sql");
    return (mod.DBSQLClient ??
      (mod as unknown as { default?: { DBSQLClient?: DBSQLClientCtor } })
        .default?.DBSQLClient) as DBSQLClientCtor;
  } catch {
    throw new ConnectionError(
      "@databricks/sql is not installed. Install it to use the Databricks adapter.",
    );
  }
}

/**
 * Databricks is an external SaaS store: it has no AWS resource, so the adapter
 * holds no IAM grants and no scoped role is minted for it (CIT-572). It
 * authenticates with a personal access token that the resolver stores in
 * Secrets Manager (`/citadel/datastores/{orgId}/databricks-{id}`) when the data
 * store is created and reads back from the stored secretArn on later calls.
 * `AuthenticationMethod.BEARER_TOKEN` is what makes the resolver's
 * dispatchCreds pass those stored credentials to the adapter; under IAM_ROLE
 * it passes only platform-vended scoped credentials, which this adapter never
 * has.
 */
export class DatabricksAdapter implements ConnectorAdapter {
  readonly category: ConnectorCategory = "datastore";
  readonly spec: ConnectorSpec = {
    type: "DATABRICKS",
    provider: "Databricks",
    category: "datastore",
    authentication: {
      method: AuthenticationMethod.BEARER_TOKEN,
      fields: ["token"],
      secretStructure: {
        token: "string",
      },
    },
    configuration: {
      required: ["host", "httpPath"],
      optional: [],
      ssmParameters: [],
    },
  };
  private readonly kind = "databricks";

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
        `Failed to connect to Databricks: ${result.message}`,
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
    if (!config.host) {
      throw new ValidationError(
        "Missing required Databricks config field: host",
      );
    }
    if (!config.httpPath) {
      throw new ValidationError(
        "Missing required Databricks config field: httpPath",
      );
    }

    const token = credentials?.token as string | undefined;
    if (!token) {
      throw new ValidationError(
        "Missing required Databricks credential: token",
      );
    }

    // CIT-858: the host is caller-supplied and the token goes to it. Validate
    // it before the driver opens a connection.
    let host: string;
    try {
      host = (
        await validateNamedDestination(config.host, DATABRICKS_PORT, {
          lookup: this._dnsLookup,
          allowlist: this._allowlist,
        })
      ).host;
    } catch (error) {
      if (error instanceof DestinationRefusedError) {
        emitUrlRefused("databricks-adapter");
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

    let client: InstanceType<DBSQLClientCtor> | undefined;
    let egress: GuardedDatabricksClient | undefined;
    try {
      const DBSQLClient = await getDatabricksSQL();
      client = new DBSQLClient();
      // CIT-859: the driver resolves the name again when it connects and
      // follows redirects. Every socket it opens goes to the one validated
      // host, to an address the guard judged at that moment, and a redirect
      // is an error.
      egress = guardDatabricksClient(client, {
        allowedHost: host,
        port: DATABRICKS_PORT,
        lookup: this._dnsLookup,
        allowlist: this._allowlist,
        onRefused: (reason) => this.logConnectRefusal(reason),
      });
      await client.connect({
        host,
        path: config.httpPath as string,
        // v2: personal-access-token auth is now one of several authType variants;
        // state it explicitly rather than relying on the default.
        authType: "access-token",
        token,
        // v2 ships driver telemetry enabled by default (out-of-band HTTP POSTs).
        // Disable it to preserve v1 behavior and avoid extra egress from Lambda.
        telemetryEnabled: false,
      });

      await client.close();

      return {
        success: true,
        message: `Successfully connected to Databricks workspace at ${host}`,
        details: {
          host,
          httpPath: config.httpPath,
        },
      };
    } catch (error) {
      const err = error as SdkError;
      if (client) {
        try {
          await client.close();
        } catch {
          /* ignore cleanup errors */
        }
      }

      if (
        err.message?.includes("401") ||
        err.message?.includes("Unauthorized") ||
        err.message?.includes("authentication")
      ) {
        throw new PermissionError(
          `Authentication failed for Databricks workspace at ${host}`,
          err,
        );
      }
      // The driver's text can carry an address or a header. Keep it in the
      // server log; the caller gets one fixed message (CIT-858).
      console.error("Databricks connection test failed:", err.message);
      throw new ConnectionError(UNREACHABLE_MESSAGE, true, err);
    } finally {
      egress?.destroy();
    }
  }

  /** A refusal at connect time: same signal as a refusal before the SDK. */
  private logConnectRefusal(reason: string): void {
    emitUrlRefused("databricks-adapter");
    console.warn(
      JSON.stringify({
        event: "datastore-destination-refused",
        kind: this.kind,
        stage: "connect",
        reason,
      }),
    );
  }

  /**
   * Databricks reports no size or record count through this adapter. Refuse
   * instead of returning a made-up "0 MB": the resolver records the data store
   * as CONNECTED with `errorMessage` "Metrics unavailable: ...".
   */
  async getMetrics(
    _config: Record<string, unknown>,
    _resourceArn?: string,
    _credentials?: Record<string, unknown>,
  ): Promise<MetricsResult> {
    throw new DataStoreError(
      "Metrics are not available for Databricks data stores",
      "METRICS_UNAVAILABLE",
      false,
    );
  }
}
