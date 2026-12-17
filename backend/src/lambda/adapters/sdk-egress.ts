/**
 * Egress limits for the SDKs behind the data-store connection tests (CIT-859).
 *
 * `@databricks/sql` 3.2.0 takes no `agent`, `lookup` or `redirect` option, and
 * its client builds its HTTP agents in a private method of the connection
 * provider. This module replaces those agents and turns redirects off on the
 * instance the adapter owns. It is deliberately strict about what it finds:
 * when the driver no longer has the shape this code knows, the test fails with
 * the fixed endpoint message instead of running unguarded. The real driver is
 * exercised against local servers in `datastore-sdk-egress.test.ts`, so a
 * driver upgrade that moves the hook fails that test before it fails here.
 *
 * `snowflake-sdk` 3.5.0 has a connection option, `agentClass`, that hands each
 * HTTP request an agent of the caller's choosing (see
 * `createGuardedAgentFactory` in `utils/guarded-agent.ts`); its redirect limit
 * has no option and is set below.
 */
import { ConnectionError } from "./errors";
import {
  createGuardedHttpsAgent,
  createRefusingHttpAgent,
  type GuardedAgentOptions,
} from "../../utils/guarded-agent";

/** The one message an unreachable or refused endpoint returns (CIT-858). */
const UNREACHABLE_MESSAGE = "Could not reach the endpoint";

interface ThriftConnectionLike {
  config?: Record<string, unknown>;
}

interface ProviderLike {
  createHttpsAgent?: () => unknown;
  createHttpAgent?: () => unknown;
  getThriftConnection?: () => Promise<ThriftConnectionLike>;
}

interface ClientLike {
  createConnectionProvider?: (options: { proxy?: unknown }) => ProviderLike;
}

export interface GuardedDatabricksClient {
  /** Destroy the agents created for this client. */
  destroy(): void;
}

function unsupported(what: string): ConnectionError {
  // The caller gets the fixed text; the cause is for the server log.
  console.error(`Databricks driver egress guard: ${what}`);
  return new ConnectionError(UNREACHABLE_MESSAGE);
}

/**
 * Make every socket the driver opens go through the guarded agent, and make
 * its Thrift requests refuse redirects. Call it on a new `DBSQLClient` before
 * `connect`.
 *
 * @throws {ConnectionError} when the client does not have the shape this
 *   function patches.
 */
export function guardDatabricksClient(
  client: unknown,
  options: GuardedAgentOptions,
): GuardedDatabricksClient {
  const holder = client as ClientLike | null;
  const original = holder?.createConnectionProvider;
  if (holder === null || typeof original !== "function") {
    throw unsupported("the client has no createConnectionProvider");
  }

  const httpsAgent = createGuardedHttpsAgent(options);
  const httpAgent = createRefusingHttpAgent(options.onRefused);

  holder.createConnectionProvider = (connectionOptions) => {
    // A proxy would replace the agents below with the driver's own.
    if (connectionOptions?.proxy !== undefined) {
      throw unsupported("a proxy was configured");
    }
    const provider = original.call(client, connectionOptions);
    if (
      typeof provider?.createHttpsAgent !== "function" ||
      typeof provider.createHttpAgent !== "function" ||
      typeof provider.getThriftConnection !== "function"
    ) {
      throw unsupported("the connection provider has an unexpected shape");
    }
    provider.createHttpsAgent = () => httpsAgent;
    provider.createHttpAgent = () => httpAgent;

    const getThriftConnection = provider.getThriftConnection.bind(provider);
    provider.getThriftConnection = async () => {
      const connection = await getThriftConnection();
      if (
        connection === null ||
        typeof connection !== "object" ||
        typeof connection.config !== "object"
      ) {
        throw unsupported("the Thrift connection has an unexpected shape");
      }
      // node-fetch follows redirects unless told to refuse them. The request
      // carries the token, and a redirect would re-send it.
      connection.config = { ...connection.config, redirect: "error" };
      return connection;
    };
    return provider;
  };

  return {
    destroy: () => {
      httpsAgent.destroy();
      httpAgent.destroy();
    },
  };
}

// ---------------------------------------------------------------------------
// Snowflake
// ---------------------------------------------------------------------------

interface AxiosInstanceLike {
  defaults?: { maxRedirects?: number };
}

let redirectHolds = 0;
let savedMaxRedirects: number | undefined;

/**
 * Make snowflake-sdk refuse redirects while a connection test runs.
 *
 * The SDK sends every request through one axios instance that follows up to
 * five redirects, and it hands a request an agent only for the scheme of the
 * URL it first asked for. A redirect from https to http would therefore go
 * out on Node's global http agent, outside the guarded agent. The SDK has no
 * option for this, so this sets `maxRedirects` to 0 on that instance
 * (`snowflake-sdk/dist/lib/http/axios_instance`) for as long as a holder
 * exists, and puts the old value back when the last holder lets go. A 3xx
 * answer then reaches the SDK as an ordinary non-success response and no
 * second request is made.
 *
 * @returns a function that releases this hold; calling it twice is harmless.
 * @throws {ConnectionError} when the SDK no longer has that instance.
 */
export function refuseSnowflakeRedirects(): () => void {
  let instance: AxiosInstanceLike | undefined;
  try {
    // `require`, not `import()`: the Lambda bundle is CommonJS, and native
    // dynamic import needs the file extension that a deep path here lacks.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require("snowflake-sdk/dist/lib/http/axios_instance") as {
      default?: AxiosInstanceLike;
    };
    instance = mod.default;
  } catch (error) {
    console.error("Snowflake SDK egress guard: no HTTP instance", error);
  }
  const defaults = instance?.defaults;
  if (defaults === undefined || typeof defaults !== "object") {
    throw unsupported("the SDK has no axios instance to configure");
  }

  if (redirectHolds === 0) savedMaxRedirects = defaults.maxRedirects;
  redirectHolds += 1;
  defaults.maxRedirects = 0;

  let released = false;
  return () => {
    if (released) return;
    released = true;
    redirectHolds -= 1;
    if (redirectHolds === 0) {
      if (savedMaxRedirects === undefined) delete defaults.maxRedirects;
      else defaults.maxRedirects = savedMaxRedirects;
    }
  };
}
