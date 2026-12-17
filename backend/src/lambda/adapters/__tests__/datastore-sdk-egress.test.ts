/**
 * CIT-859: the Databricks driver and the Snowflake SDK, the real packages,
 * run against local HTTPS servers. The first server answers every request
 * with a redirect; the target of the redirect must never see a request.
 *
 * Each case has a control: the same SDK with an ordinary agent follows the
 * same redirect and the target receives the request. So a target that stays
 * empty is the guard's doing, not a TLS or routing accident of the test.
 *
 * The destination guard is replaced by a stub that maps the pinned name to
 * 127.0.0.1 (the real guard refuses loopback, and `guarded-agent.test.ts`
 * covers its verdicts); these tests show that the SDKs' own sockets go
 * through the agent: no redirect followed, no name resolved again, no
 * cleartext.
 */
import dns from "dns";
import path from "path";
import { buildSync } from "esbuild";
import https from "https";
import * as guard from "../../../utils/destination-guard";
import {
  makeLocalCert,
  startPlainServer,
  startTlsServer,
  type LocalCert,
  type RecordingServer,
} from "../../../utils/__tests__/local-tls-helper";
import { createGuardedAgentFactory } from "../../../utils/guarded-agent";
import { guardDatabricksClient, refuseSnowflakeRedirects } from "../sdk-egress";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { DBSQLClient } = jest.requireActual("@databricks/sql") as {
  DBSQLClient: new () => DbClient;
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const snowflake = jest.requireActual("snowflake-sdk") as SnowflakeModule;

interface DbClient {
  connect(options: Record<string, unknown>): Promise<unknown>;
  openSession(): Promise<unknown>;
  close(): Promise<void>;
}

interface SnowflakeConnection {
  connect(cb: (err?: Error) => void): void;
}

interface SnowflakeModule {
  createConnection(options: Record<string, unknown>): SnowflakeConnection;
  configure(options: Record<string, unknown>): void;
}

const HOST = "localhost";
const PASSWORD = "hunter2-secret";

let cert: LocalCert;
let first: RecordingServer;
let target: RecordingServer;
let plainTarget: RecordingServer;
let location: string;
let dnsLookup: jest.SpyInstance;

/** Where the first server sends the client, given the targets' ports. */
interface Hop {
  label: string;
  /** The Location the first server answers with. */
  to: () => string;
  /** The server that would receive the request if it were followed. */
  receiver: () => RecordingServer;
}

const HOPS: Hop[] = [
  {
    label: "an IP literal",
    to: () => `https://127.0.0.1:${target.port}/hop`,
    receiver: () => target,
  },
  {
    label: "the pinned name on another port",
    to: () => `https://${HOST}:${target.port}/hop`,
    receiver: () => target,
  },
  {
    label: "cleartext on the pinned name",
    to: () => `http://${HOST}:${plainTarget.port}/hop`,
    receiver: () => plainTarget,
  },
];

beforeAll(() => {
  cert = makeLocalCert();
  snowflake.configure({ logLevel: "OFF" });
});

beforeEach(async () => {
  // A 400 ends the SDKs' request at once: a driver that follows a redirect
  // would otherwise wait for a Thrift reply, and the Snowflake SDK retries 5xx.
  target = await startTlsServer(cert, (_req, res) => {
    res.statusCode = 400;
    res.end("target");
  });
  plainTarget = await startPlainServer((_req, res) => {
    res.statusCode = 400;
    res.end("target");
  });
  location = "";
  first = await startTlsServer(cert, (_req, res) => {
    res.statusCode = 307;
    res.setHeader("Location", location);
    res.end();
  });
  // The stand-in for the guard: the pinned name is a public address that is
  // reachable here as 127.0.0.1. Anything else is refused as the guard would.
  jest
    .spyOn(guard, "validateDestination")
    .mockImplementation(async (host, port) => {
      if (host !== HOST) throw new guard.DestinationRefusedError("not pinned");
      return { address: "127.0.0.1", family: 4, host, port: Number(port) };
    });
  dnsLookup = jest.spyOn(dns, "lookup");
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
  jest.spyOn(console, "error").mockImplementation(() => undefined);
  // The Databricks driver logs "Created DBSQLClient" through winston.
  jest.spyOn(console, "log").mockImplementation(() => undefined);
});

afterEach(async () => {
  jest.restoreAllMocks();
  await first.close();
  await target.close();
  await plainTarget.close();
});

describe("Databricks driver (@databricks/sql)", () => {
  const connectOptions = () => ({
    host: HOST,
    port: first.port,
    path: "/sql/1.0/warehouses/abc",
    authType: "access-token",
    token: "dapi-secret-token",
    telemetryEnabled: false,
    socketTimeout: 5000,
  });

  async function guardedClient(): Promise<DbClient> {
    const client = new DBSQLClient();
    guardDatabricksClient(client, {
      allowedHost: HOST,
      port: first.port,
      agentOptions: { ca: cert.cert },
    });
    await client.connect(connectOptions());
    return client;
  }

  async function plainClient(): Promise<DbClient> {
    const client = new DBSQLClient();
    await client.connect({ ...connectOptions(), customCaCert: cert.cert });
    return client;
  }

  it("reaches the pinned host through the guarded agent", async () => {
    location = `https://${HOST}:${first.port}/same`;
    const client = await guardedClient();
    await expect(client.openSession()).rejects.toBeDefined();
    expect(first.hits.length).toBeGreaterThanOrEqual(1);
    expect(first.hits[0]).toMatch(/^POST \/sql\/1\.0\/warehouses\/abc/);
    await client.close();
  });

  describe.each(HOPS)("a redirect to $label", (hop) => {
    it("control: the driver follows it without the guard", async () => {
      location = hop.to();
      const client = await plainClient();
      await expect(client.openSession()).rejects.toBeDefined();
      // The driver's HTTPS agent cannot carry a request to an http: URL, so
      // node-fetch fails that hop by itself; every other hop is reached.
      if (hop.label !== "cleartext on the pinned name") {
        expect(hop.receiver().hits.length).toBeGreaterThanOrEqual(1);
      }
      await client.close();
    });

    it("is not followed with the guard", async () => {
      location = hop.to();
      const client = await guardedClient();

      await expect(client.openSession()).rejects.toBeDefined();

      expect(first.hits).toHaveLength(1);
      expect(hop.receiver().hits).toEqual([]);
      await client.close();
    });
  });

  it("does not follow a redirect even to the pinned host itself", async () => {
    location = `https://${HOST}:${first.port}/same`;
    const client = await guardedClient();
    await expect(client.openSession()).rejects.toBeDefined();
    expect(first.hits).toHaveLength(1);
    await client.close();
  });

  it("refuses a redirect to the metadata address", async () => {
    location = "https://169.254.169.254/latest/meta-data/";
    const client = await guardedClient();
    await expect(client.openSession()).rejects.toBeDefined();
    expect(first.hits).toHaveLength(1);
    await client.close();
  });

  it("never asks the operating system to resolve the pinned name", async () => {
    const client = await guardedClient();
    await expect(client.openSession()).rejects.toBeDefined();
    const names = dnsLookup.mock.calls.map((call) => call[0]);
    expect(names).not.toContain(HOST);
    await client.close();
  });

  it("refuses the connection when the guard refuses the pinned name", async () => {
    (
      guard.validateDestination as unknown as jest.SpyInstance
    ).mockRejectedValue(
      new guard.DestinationRefusedError("private address 10.0.0.1"),
    );
    const client = await guardedClient();
    await expect(client.openSession()).rejects.toBeDefined();
    expect(first.hits).toEqual([]);
    await client.close();
  });

  it("fails closed when the client has no hook to patch", () => {
    expect(() =>
      guardDatabricksClient({} as never, { allowedHost: HOST }),
    ).toThrow(/Could not reach the endpoint/);
  });

  it("fails closed when the connection provider has no agent hook", async () => {
    const client = new DBSQLClient() as unknown as {
      createConnectionProvider: (o: unknown) => unknown;
    } & DbClient;
    client.createConnectionProvider = () => ({});
    guardDatabricksClient(client, { allowedHost: HOST });
    await expect(client.connect(connectOptions())).rejects.toThrow();
  });

  it("fails closed when a proxy is configured", async () => {
    const client = new DBSQLClient();
    guardDatabricksClient(client, { allowedHost: HOST });
    await expect(
      client.connect({
        ...connectOptions(),
        proxy: { protocol: "http", host: "127.0.0.1", port: 3128 },
      }),
    ).rejects.toThrow();
  });
});

describe("Snowflake SDK (snowflake-sdk)", () => {
  function connection(agentClass: unknown): SnowflakeConnection {
    return snowflake.createConnection({
      account: "testacct",
      // Test-only routing: the SDK builds its host from `host`, `port` and
      // `protocol` when they are given. The adapter never sets them.
      host: HOST,
      port: first.port,
      protocol: "https",
      username: "svc",
      password: PASSWORD,
      warehouse: "WH",
      database: "DB",
      agentClass,
      timeout: 5000,
      // One attempt: the SDK retries a refused connection otherwise.
      sfRetryMaxLoginRetries: 0,
      clientSessionKeepAlive: false,
    });
  }

  function connectOnce(c: SnowflakeConnection): Promise<Error | undefined> {
    return new Promise((resolve) => c.connect((err) => resolve(err)));
  }

  const guarded = () =>
    createGuardedAgentFactory({
      allowedHost: HOST,
      port: first.port,
      agentOptions: { ca: cert.cert },
    });

  /** Run one connection the way the adapter does: agent and no redirects. */
  async function guardedConnect(
    factory: ReturnType<typeof guarded>,
  ): Promise<Error | undefined> {
    const release = refuseSnowflakeRedirects();
    try {
      return await connectOnce(connection(factory.agentClass));
    } finally {
      release();
    }
  }

  /** An ordinary agent that trusts the test certificate: no guard. */
  const ordinary = () => () => new https.Agent({ ca: cert.cert });

  it("sends the login request through the guarded agent", async () => {
    await first.close();
    first = await startTlsServer(cert, (_req, res) => {
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({ success: false, message: "nope", code: "390100" }),
      );
    });
    const factory = guarded();
    const err = await guardedConnect(factory);
    expect(err).toBeDefined();
    expect(first.hits[0]).toMatch(/^POST \/session\/v1\/login-request/);
    expect(first.bodies[0]).toContain(PASSWORD);
    expect(factory.handedOut()).toBeGreaterThanOrEqual(1);
    factory.destroy();
  }, 30000);

  describe.each(HOPS)("a redirect to $label", (hop) => {
    it("control: the SDK follows it, and re-sends the password, without the guard", async () => {
      location = hop.to();
      await connectOnce(connection(ordinary()));
      // An https agent cannot carry a request to an http: URL, so the SDK
      // fails that hop by itself; every other hop is reached.
      if (hop.label !== "cleartext on the pinned name") {
        expect(hop.receiver().hits.length).toBeGreaterThanOrEqual(1);
        expect(hop.receiver().bodies.join("")).toContain(PASSWORD);
      }
    }, 30000);

    it("is not followed with the guard, and the password stays with the first host", async () => {
      location = hop.to();
      const factory = guarded();

      const err = await guardedConnect(factory);

      expect(err).toBeDefined();
      expect(first.hits).toHaveLength(1);
      expect(hop.receiver().hits).toEqual([]);
      expect(hop.receiver().bodies.join("")).not.toContain(PASSWORD);
      factory.destroy();
    }, 30000);
  });

  it("the agent alone does not stop a redirect to cleartext (the SDK gives http requests no agent), which is why redirects are refused as well", async () => {
    location = `http://${HOST}:${plainTarget.port}/hop`;
    const factory = guarded();
    await connectOnce(connection(factory.agentClass));
    expect(plainTarget.hits).toEqual(["POST /hop"]);
    factory.destroy();
  }, 30000);

  it("restores the SDK's redirect setting once the connection is done", async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const instance = require("snowflake-sdk/dist/lib/http/axios_instance")
      .default as { defaults: { maxRedirects?: number } };
    const before = instance.defaults.maxRedirects;
    const release = refuseSnowflakeRedirects();
    expect(instance.defaults.maxRedirects).toBe(0);
    const releaseAgain = refuseSnowflakeRedirects();
    release();
    expect(instance.defaults.maxRedirects).toBe(0);
    releaseAgain();
    expect(instance.defaults.maxRedirects).toBe(before);
    releaseAgain();
    expect(instance.defaults.maxRedirects).toBe(before);
  });

  it("refuses a redirect to the metadata address", async () => {
    location = "https://169.254.169.254/latest/meta-data/";
    const factory = guarded();
    const err = await guardedConnect(factory);
    expect(err).toBeDefined();
    expect(first.hits).toHaveLength(1);
    factory.destroy();
  }, 30000);

  it("never asks the operating system to resolve the pinned name", async () => {
    const factory = guarded();
    await guardedConnect(factory);
    const names = dnsLookup.mock.calls.map((call) => call[0]);
    expect(names).not.toContain(HOST);
    factory.destroy();
  }, 30000);

  it("refuses the connection when the guard refuses the pinned name", async () => {
    (
      guard.validateDestination as unknown as jest.SpyInstance
    ).mockRejectedValue(
      new guard.DestinationRefusedError("private address 10.0.0.1"),
    );
    const factory = guarded();
    const err = await guardedConnect(factory);
    expect(err).toBeDefined();
    expect(first.hits).toEqual([]);
    factory.destroy();
  }, 30000);
});

describe("the Lambda bundle", () => {
  // build:lambda marks both SDKs external. The redirect guard reaches into an
  // SDK file by a deep path; it must stay a `require` of that path (the bundle
  // is CommonJS, and a native import of the path needs a file extension).
  const bundle = (entry: string): string =>
    buildSync({
      entryPoints: [path.join(__dirname, "..", entry)],
      bundle: true,
      platform: "node",
      target: "node22",
      format: "cjs",
      external: ["snowflake-sdk", "@databricks/sql"],
      write: false,
      logLevel: "silent",
    }).outputFiles[0].text;

  it("keeps the deep Snowflake SDK path external, loaded with require", () => {
    const text = bundle("snowflake-adapter.ts");
    expect(text).toContain(
      'require("snowflake-sdk/dist/lib/http/axios_instance")',
    );
    expect(text).not.toContain("follow-redirects");
  });

  it("keeps the Databricks driver external", () => {
    const text = bundle("databricks-adapter.ts");
    expect(text).toContain('import("@databricks/sql")');
    expect(text).not.toContain("thrift");
  });
});
