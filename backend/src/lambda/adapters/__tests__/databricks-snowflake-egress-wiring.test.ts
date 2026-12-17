/**
 * CIT-859: the Databricks and Snowflake adapters give their SDK an agent that
 * connects to the validated host only, and refuse redirects. The SDKs are
 * replaced here by doubles that have the hooks the adapters use, so the
 * tests pin the adapters' wiring; the real SDKs run against local servers in
 * `datastore-sdk-egress.test.ts`.
 */
import dns from "dns";
import net from "net";
import tls from "tls";
import { DatabricksAdapter } from "../databricks-adapter";
import { SnowflakeAdapter } from "../snowflake-adapter";
import { ConnectionError } from "../errors";
import {
  DestinationRefusedError,
  parseEgressAllowlist,
} from "../../../utils/destination-guard";

const mockDbxConnect = jest.fn();
const mockDbxClose = jest.fn();
const mockSfConnect = jest.fn();
const mockSfDestroy = jest.fn();
const mockSfCreate = jest.fn();
let mockDbxFactory: (() => unknown) | undefined;

jest.mock("@databricks/sql", () => ({
  DBSQLClient: jest.fn().mockImplementation(() =>
    mockDbxFactory
      ? mockDbxFactory()
      : // eslint-disable-next-line @typescript-eslint/no-require-imports
        require("./helpers/sdk-mock-shapes").fakeDatabricksClient(
          mockDbxConnect,
          mockDbxClose,
        ),
  ),
}));

jest.mock("snowflake-sdk", () => ({
  createConnection: (...args: unknown[]) => {
    mockSfCreate(...args);
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require("./helpers/sdk-mock-shapes").fakeSnowflakeConnection(
      mockSfConnect,
      mockSfDestroy,
      args[0],
    );
  },
}));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const sdk = require("@databricks/sql") as { DBSQLClient: jest.Mock };
// eslint-disable-next-line @typescript-eslint/no-require-imports
const axiosInstance = require("snowflake-sdk/dist/lib/http/axios_instance")
  .default as { defaults: { maxRedirects?: number } };

const PUBLIC_IP = "93.184.216.34";
const publicLookup = async () => [PUBLIC_IP];
const creds = { token: "dapi-token-123" };
const dbxConfig = {
  host: "myworkspace.cloud.databricks.com",
  httpPath: "/sql/1.0/warehouses/abc",
};
const sfConfig = {
  accountIdentifier: "myaccount",
  warehouse: "WH",
  database: "DB",
};
const sfCreds = { username: "svc", password: "pw-secret" };

type Connect = (
  options: Record<string, unknown>,
  cb: (err: Error | null, socket?: net.Socket) => void,
) => unknown;

function open(
  agent: unknown,
  options: Record<string, unknown>,
): Promise<Error | undefined> {
  return new Promise((resolve) => {
    (agent as { createConnection: Connect }).createConnection(options, (err) =>
      resolve(err ?? undefined),
    );
  });
}

let tlsConnect: jest.SpyInstance;
let warn: jest.SpyInstance;

beforeEach(() => {
  mockDbxConnect.mockReset().mockResolvedValue(undefined);
  mockDbxClose.mockReset().mockResolvedValue(undefined);
  mockSfConnect.mockReset().mockImplementation((cb: () => void) => cb());
  mockSfDestroy.mockReset();
  mockSfCreate.mockReset();
  mockDbxFactory = undefined;
  sdk.DBSQLClient.mockClear();
  tlsConnect = jest
    .spyOn(tls, "connect")
    .mockImplementation(() => new net.Socket() as unknown as tls.TLSSocket);
  warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
  jest.spyOn(console, "log").mockImplementation(() => undefined);
  jest.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
});

function dbx() {
  const adapter = new DatabricksAdapter();
  adapter._dnsLookup = publicLookup;
  return adapter;
}

function sf() {
  const adapter = new SnowflakeAdapter();
  adapter._dnsLookup = publicLookup;
  return adapter;
}

/** The client the adapter created, after the test has run. */
function createdClient(): {
  createConnectionProvider: (o: unknown) => {
    createHttpsAgent(): unknown;
    createHttpAgent(): unknown;
    getThriftConnection(): Promise<{ config: Record<string, unknown> }>;
  };
} {
  return sdk.DBSQLClient.mock.results[0].value;
}

describe("DatabricksAdapter: egress guard on the driver", () => {
  it("gives the driver an HTTPS agent pinned to the validated host", async () => {
    await dbx().testConnection(dbxConfig, creds);

    const agent = createdClient()
      .createConnectionProvider({})
      .createHttpsAgent();
    expect(
      await open(agent, { host: "evil.example.org", port: 443 }),
    ).toBeInstanceOf(DestinationRefusedError);
    expect(
      await open(agent, { host: "169.254.169.254", port: 443 }),
    ).toBeInstanceOf(DestinationRefusedError);
    expect(
      await open(agent, { host: dbxConfig.host, port: 443 }),
    ).toBeUndefined();
    expect(
      (tlsConnect.mock.calls[0][0] as { host: string; servername: string })
        .host,
    ).toBe(PUBLIC_IP);
    expect(
      (tlsConnect.mock.calls[0][0] as { servername: string }).servername,
    ).toBe(dbxConfig.host);
  });

  it("gives the driver an HTTP agent that refuses every connection", async () => {
    await dbx().testConnection(dbxConfig, creds);

    const agent = createdClient()
      .createConnectionProvider({})
      .createHttpAgent();
    expect(
      await open(agent, { host: dbxConfig.host, port: 80 }),
    ).toBeInstanceOf(DestinationRefusedError);
  });

  it("turns redirects off on the Thrift connection", async () => {
    await dbx().testConnection(dbxConfig, creds);

    const thrift = await createdClient()
      .createConnectionProvider({})
      .getThriftConnection();
    expect(thrift.config.redirect).toBe("error");
  });

  it("asks the guard again at connect time, and a name that now answers privately is refused", async () => {
    const adapter = new DatabricksAdapter();
    adapter._dnsLookup = jest
      .fn()
      .mockResolvedValueOnce([PUBLIC_IP]) // the check before the driver
      .mockResolvedValue(["10.0.0.7"]); // the answer at connect time
    await adapter.testConnection(dbxConfig, creds);

    const agent = createdClient()
      .createConnectionProvider({})
      .createHttpsAgent();
    expect(
      await open(agent, { host: dbxConfig.host, port: 443 }),
    ).toBeInstanceOf(DestinationRefusedError);
    expect(tlsConnect).not.toHaveBeenCalled();
  });

  it("passes the adapter's allowlist to the connect-time check", async () => {
    const adapter = new DatabricksAdapter();
    adapter._allowlist = parseEgressAllowlist(
      JSON.stringify([{ host: dbxConfig.host, ports: [443] }]),
    ).allowlist;
    adapter._dnsLookup = async () => ["10.0.0.7"];
    await adapter.testConnection(dbxConfig, creds);

    const agent = createdClient()
      .createConnectionProvider({})
      .createHttpsAgent();
    expect(
      await open(agent, { host: dbxConfig.host, port: 443 }),
    ).toBeUndefined();
    expect((tlsConnect.mock.calls[0][0] as { host: string }).host).toBe(
      "10.0.0.7",
    );
  });

  it("logs a connect-time refusal with the reason, never in the error text", async () => {
    await dbx().testConnection(dbxConfig, creds);
    const agent = createdClient()
      .createConnectionProvider({})
      .createHttpsAgent();

    const err = await open(agent, { host: "evil.example.org", port: 443 });

    expect(err?.message).toBe("Destination refused");
    const line = warn.mock.calls
      .map((c) => String(c[0]))
      .find((l) => l.includes('"stage":"connect"'));
    expect(line).toBeDefined();
    expect(JSON.parse(line as string)).toMatchObject({
      event: "datastore-destination-refused",
      kind: "databricks",
      stage: "connect",
    });
  });

  it("never opens a connection when the driver has no hook to guard", async () => {
    mockDbxFactory = () => ({ connect: mockDbxConnect, close: mockDbxClose });

    await expect(dbx().testConnection(dbxConfig, creds)).rejects.toMatchObject({
      code: "CONNECTION_ERROR",
      message: "Could not reach the endpoint",
    });
    expect(mockDbxConnect).not.toHaveBeenCalled();
  });
});

describe("SnowflakeAdapter: egress guard on the SDK", () => {
  function agentClassOf(): (o: { protocol: string }) => {
    protocol: string;
    createConnection: Connect;
  } {
    return mockSfCreate.mock.calls[0][0].agentClass;
  }

  it("passes the SDK an agent factory pinned to the host it derived", async () => {
    await sf().testConnection(sfConfig, sfCreds);

    const agent = agentClassOf()({ protocol: "https:" });
    expect(agent.protocol).toBe("https:");
    expect(
      await open(agent, {
        host: "myaccount.snowflakecomputing.com",
        port: 443,
      }),
    ).toBeUndefined();
    expect(
      await open(agent, { host: "evil.example.org", port: 443 }),
    ).toBeInstanceOf(DestinationRefusedError);
    expect(await open(agent, { host: "127.0.0.1", port: 443 })).toBeInstanceOf(
      DestinationRefusedError,
    );
  });

  it("pins a regional account to its regional host", async () => {
    await sf().testConnection(
      { ...sfConfig, accountIdentifier: "xy12345.eu-west-1" },
      sfCreds,
    );
    const agent = agentClassOf()({ protocol: "https:" });
    expect(
      await open(agent, {
        host: "xy12345.eu-west-1.snowflakecomputing.com",
        port: 443,
      }),
    ).toBeUndefined();
    expect(
      await open(agent, {
        host: "myaccount.snowflakecomputing.com",
        port: 443,
      }),
    ).toBeInstanceOf(DestinationRefusedError);
  });

  it("hands cleartext requests an agent that refuses every connection", async () => {
    await sf().testConnection(sfConfig, sfCreds);
    const agent = agentClassOf()({ protocol: "http:" });
    expect(agent.protocol).toBe("http:");
    expect(
      await open(agent, { host: "myaccount.snowflakecomputing.com", port: 80 }),
    ).toBeInstanceOf(DestinationRefusedError);
  });

  it("asks the guard again at connect time and refuses a name that now answers privately", async () => {
    const adapter = new SnowflakeAdapter();
    adapter._dnsLookup = jest
      .fn()
      .mockResolvedValueOnce([PUBLIC_IP])
      .mockResolvedValue(["169.254.169.254"]);
    await adapter.testConnection(sfConfig, sfCreds);

    const agent = agentClassOf()({ protocol: "https:" });
    expect(
      await open(agent, {
        host: "myaccount.snowflakecomputing.com",
        port: 443,
      }),
    ).toBeInstanceOf(DestinationRefusedError);
    expect(tlsConnect).not.toHaveBeenCalled();
  });

  describe("the SDK's redirect setting", () => {
    // A sentinel, so that a setting left at 0 by an earlier test cannot pass
    // for a restored one.
    const SENTINEL = 7;
    let original: number | undefined;
    beforeEach(() => {
      original = axiosInstance.defaults.maxRedirects;
      axiosInstance.defaults.maxRedirects = SENTINEL;
    });
    afterEach(() => {
      if (original === undefined) delete axiosInstance.defaults.maxRedirects;
      else axiosInstance.defaults.maxRedirects = original;
    });

    it("refuses redirects while the SDK connects and restores its setting after", async () => {
      const before = axiosInstance.defaults.maxRedirects;
      let during: number | undefined;
      mockSfConnect.mockImplementation((cb: () => void) => {
        during = axiosInstance.defaults.maxRedirects;
        cb();
      });

      await sf().testConnection(sfConfig, sfCreds);

      expect(during).toBe(0);
      expect(axiosInstance.defaults.maxRedirects).toBe(before);
    });

    it("restores the redirect setting when the connection fails", async () => {
      const before = axiosInstance.defaults.maxRedirects;
      mockSfConnect.mockImplementation((cb: (e: Error) => void) =>
        cb(new Error("boom")),
      );

      await expect(
        sf().testConnection(sfConfig, sfCreds),
      ).rejects.toBeInstanceOf(ConnectionError);

      expect(axiosInstance.defaults.maxRedirects).toBe(before);
      expect(before).toBe(SENTINEL);
    });
  });

  it("reports failure when the SDK never asked for an agent", async () => {
    // A SDK that has dropped `agentClass` sends its requests unguarded.
    mockSfCreate.mockImplementation(() => undefined);
    const sdkModule = jest.requireMock("snowflake-sdk") as {
      createConnection: (...a: unknown[]) => unknown;
    };
    const original = sdkModule.createConnection;
    sdkModule.createConnection = () => ({
      connect: (cb: () => void) => cb(),
      destroy: mockSfDestroy,
    });
    try {
      await expect(
        sf().testConnection(sfConfig, sfCreds),
      ).rejects.toMatchObject({
        code: "CONNECTION_ERROR",
        message: "Could not reach the endpoint",
      });
    } finally {
      sdkModule.createConnection = original;
    }
  });

  it("does not resolve the derived host through the operating system", async () => {
    const lookup = jest.spyOn(dns, "lookup");
    await sf().testConnection(sfConfig, sfCreds);
    const agent = agentClassOf()({ protocol: "https:" });
    await open(agent, { host: "myaccount.snowflakecomputing.com", port: 443 });
    expect(lookup).not.toHaveBeenCalled();
  });
});
