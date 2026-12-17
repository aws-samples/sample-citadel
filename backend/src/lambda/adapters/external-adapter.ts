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
import { ProvisioningError, ConnectionError } from "./errors";
import {
  parsePublicHttpsUrl,
  UrlRejectedError,
  emitUrlRefused,
} from "../../utils/url-safety";
import {
  DestinationRefusedError,
  parseMongoUri,
  probeTcp,
  validateDestination,
  validateMongoUri,
  type DnsLookupFn,
  type EgressAllowlist,
  type SrvLookupFn,
  type ValidatedDestination,
} from "../../utils/destination-guard";

/** Budget for validating a destination and connecting to it, in ms. */
const CONNECT_BUDGET_MS = 5000;
/** Longest stretch of the caller's own host text echoed in a message. */
const MAX_ECHOED_HOST = 100;

const shown = (value: unknown): string =>
  String(value).slice(0, MAX_ECHOED_HOST);

interface ExternalAuth {
  method: AuthenticationMethod;
  fields: string[];
  requiredConfig: string[];
}

const HOST_PORT_BASIC_AUTH: ExternalAuth = {
  method: AuthenticationMethod.BASIC_AUTH,
  fields: ["username", "password"],
  requiredConfig: ["host", "port"],
};

/**
 * Credential auth and required config per external kind (CIT-593). The fields
 * are the keys the create wizard routes into the credentials bag, and the
 * required config names are the ones `testConnection` reads.
 */
const EXTERNAL_AUTH: Record<string, ExternalAuth> = {
  postgresql: HOST_PORT_BASIC_AUTH,
  mysql: HOST_PORT_BASIC_AUTH,
  elasticsearch: HOST_PORT_BASIC_AUTH,
  redis: HOST_PORT_BASIC_AUTH,
  mongodb: {
    method: AuthenticationMethod.CONFIGURABLE,
    fields: ["connectionString"],
    requiredConfig: [],
  },
  api: {
    method: AuthenticationMethod.API_KEY,
    fields: ["apiKey"],
    requiredConfig: ["baseUrl"],
  },
};

/** A kind with no entry has no `testConnection` branch and takes no credentials. */
const UNSUPPORTED_KIND_AUTH: ExternalAuth = {
  method: AuthenticationMethod.IAM_ROLE,
  fields: [],
  requiredConfig: [],
};

/**
 * External stores have no AWS resource, so the adapter holds no IAM grants and
 * no scoped role is minted for it. It authenticates with credentials that the
 * resolver stores in Secrets Manager
 * (`/citadel/datastores/{orgId}/external_{kind}-{id}`) when the data store is
 * created and reads back from the stored secretArn on later calls and from the
 * health monitor. A method other than IAM_ROLE is what makes the resolver's
 * dispatchCreds pass those stored credentials to the adapter; under IAM_ROLE
 * it passes only platform-vended scoped credentials, which this adapter never
 * has (CIT-593, as CIT-572 did for Snowflake and Databricks).
 */
export class ExternalDatabaseAdapter implements ConnectorAdapter {
  readonly category: ConnectorCategory = "datastore";
  readonly spec: ConnectorSpec;

  /** Injectable DNS lookup for testing. */
  _dnsLookup?: DnsLookupFn;
  /** Injectable SRV lookup for testing. */
  _srvLookup?: SrvLookupFn;
  /** Injectable allowlist for testing; default is DATASTORE_EGRESS_ALLOWLIST. */
  _allowlist?: EgressAllowlist;

  constructor(private kind: string) {
    const auth = EXTERNAL_AUTH[kind] ?? UNSUPPORTED_KIND_AUTH;
    this.spec = {
      type: `EXTERNAL_${kind.toUpperCase()}`,
      provider: "External",
      category: "datastore",
      authentication: {
        method: auth.method,
        fields: [...auth.fields],
        secretStructure: Object.fromEntries(
          auth.fields.map((f) => [f, "string"]),
        ),
      },
      configuration: {
        required: [...auth.requiredConfig],
        optional: [],
        ssmParameters: [],
      },
    };
  }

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
        `Failed to connect to ${this.kind}: ${result.message}`,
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
    switch (this.kind) {
      case "mongodb":
        return this.testMongoConnection(config, credentials);
      case "api":
        return this.testApiConnection(config, credentials);
      case "postgresql":
      case "mysql":
      case "elasticsearch":
      case "redis":
        return this.testTcpConnection(config);
      default:
        return {
          success: false,
          message: `Unsupported external kind: ${this.kind}`,
        };
    }
  }

  async getMetrics(
    _config: Record<string, unknown>,
    _resourceArn?: string,
    _credentials?: Record<string, unknown>,
  ): Promise<MetricsResult> {
    return { size: "0 MB", records: 0 };
  }

  /**
   * CIT-300, CIT-858: validate the destination, then TCP-check the address
   * that was validated. No socket opens before the validator returns, the name
   * is looked up once, and the connect goes to that address, never to the
   * name. A refusal and an unreachable host look the same to the caller.
   */
  private async checkDestination(
    validate: () => Promise<ValidatedDestination>,
  ): Promise<ValidatedDestination | undefined> {
    const deadline = Date.now() + CONNECT_BUDGET_MS;
    let timer: NodeJS.Timeout | undefined;
    const expired = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), CONNECT_BUDGET_MS);
    });
    const work = (async (): Promise<ValidatedDestination | undefined> => {
      try {
        const dest = await validate();
        const remaining = deadline - Date.now();
        if (remaining <= 0) return undefined;
        return (await probeTcp(dest, remaining)) ? dest : undefined;
      } catch (error) {
        if (error instanceof DestinationRefusedError) {
          emitUrlRefused("external-adapter");
          console.warn(
            JSON.stringify({
              event: "datastore-destination-refused",
              kind: this.kind,
              reason: error.reason,
            }),
          );
          return undefined;
        }
        throw error;
      }
    })();
    // If the budget runs out first, a later failure of `work` must not become
    // an unhandled rejection.
    work.catch(() => undefined);
    try {
      return await Promise.race([work, expired]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private destinationOptions() {
    return {
      lookup: this._dnsLookup,
      allowlist: this._allowlist,
    };
  }

  private async testMongoConnection(
    config: Record<string, unknown>,
    credentials?: Record<string, unknown>,
  ): Promise<ConnectionTestResult> {
    const connStr = credentials?.connectionString ?? config.connectionString;
    let label: string;
    try {
      const { srv, hosts } = parseMongoUri(connStr);
      const first = hosts[0];
      label = srv
        ? shown(first.host)
        : `${shown(first.host)}:${first.port ?? 27017}`;
    } catch {
      return { success: false, message: "Invalid MongoDB connection string" };
    }
    const dest = await this.checkDestination(() =>
      validateMongoUri(connStr, {
        ...this.destinationOptions(),
        srvLookup: this._srvLookup,
      }),
    );
    if (dest) {
      return {
        success: true,
        message: `Successfully connected to MongoDB at ${dest.host}:${dest.port}`,
        details: { host: dest.host, port: dest.port },
      };
    }
    return { success: false, message: `Failed to reach MongoDB at ${label}` };
  }

  private async testApiConnection(
    config: Record<string, unknown>,
    _credentials?: Record<string, unknown>,
  ): Promise<ConnectionTestResult> {
    try {
      // CIT-300: validate the URL through the full url-safety pipeline.
      parsePublicHttpsUrl(config.baseUrl as string);
      return {
        success: true,
        message: `API URL is well-formed: ${config.baseUrl}`,
        details: { baseUrl: config.baseUrl },
      };
    } catch (error) {
      if (error instanceof UrlRejectedError) {
        emitUrlRefused("external-adapter");
      }
      return {
        success: false,
        message: `Invalid API URL: ${config.baseUrl}`,
      };
    }
  }

  private async testTcpConnection(
    config: Record<string, unknown>,
  ): Promise<ConnectionTestResult> {
    const host = config.host as string | undefined;
    const port = config.port as number | undefined;
    if (!host || !port) {
      return {
        success: false,
        message: `Missing host or port for ${this.kind} connection`,
      };
    }
    const dest = await this.checkDestination(() =>
      validateDestination(host, port, this.destinationOptions()),
    );
    if (dest) {
      return {
        success: true,
        message: `Successfully connected to ${this.kind} at ${shown(host)}:${shown(port)}`,
        details: { host, port },
      };
    }
    return {
      success: false,
      message: `Failed to reach ${this.kind} at ${shown(host)}:${shown(port)}`,
    };
  }
}
