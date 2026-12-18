/**
 * CIT-858: the Databricks and Snowflake connection tests validate their
 * destination before the SDK opens a connection, and never return SDK text.
 */
import { DatabricksAdapter } from "../databricks-adapter";
import { SnowflakeAdapter, deriveSnowflakeHost } from "../snowflake-adapter";
import { ConnectionError, PermissionError } from "../errors";
import { parseEgressAllowlist } from "../../../utils/destination-guard";

const mockDbxConnect = jest.fn();
const mockDbxClose = jest.fn();
const mockSfConnect = jest.fn();
const mockSfDestroy = jest.fn();
const mockSfCreate = jest.fn();

jest.mock("@databricks/sql", () => ({
  DBSQLClient: jest.fn().mockImplementation(() =>
    // eslint-disable-next-line @typescript-eslint/no-require-imports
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

const PUBLIC_IP = "93.184.216.34";
const publicLookup = async () => [PUBLIC_IP];
const creds = { token: "dapi-token-123" };

beforeEach(() => {
  mockDbxConnect.mockReset();
  mockDbxClose.mockReset().mockResolvedValue(undefined);
  mockSfConnect.mockReset();
  mockSfDestroy.mockReset();
  mockSfCreate.mockReset();
  jest.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
});

function dbx(lookup: (h: string) => Promise<string[]> = publicLookup) {
  const adapter = new DatabricksAdapter();
  adapter._dnsLookup = lookup;
  return adapter;
}

const dbxConfig = (host: unknown) => ({
  host,
  httpPath: "/sql/1.0/warehouses/abc",
});

describe("Databricks: destination validation", () => {
  it.each([
    "127.0.0.1",
    "169.254.169.254",
    "10.0.0.5",
    "192.168.1.1",
    "0.0.0.0",
    "::1",
    "[::1]",
    "0:0:0:0:0:ffff:127.0.0.1",
    "64:ff9b::7f00:1",
    "fd00:ec2::254",
    "2130706433",
    "0x7f.1",
    "127.1",
    "localhost",
    "https://evil.example.com",
    "evil.example.com:443",
    "evil.example.com/path",
    "user@evil.example.com",
    "evil.example.com?x=1",
    "evil example.com",
    "*.example.com",
    "",
    "10.0.0.5.",
  ])("refuses the host %p without opening a connection", async (host) => {
    const adapter = dbx(async () => []);
    await expect(
      adapter.testConnection(dbxConfig(host), creds),
    ).rejects.toThrow(
      /Could not reach the endpoint|Missing required Databricks config field: host/,
    );
    expect(mockDbxConnect).not.toHaveBeenCalled();
  });

  // CIT-862: a public IP literal passes the address check, so only the bare
  // name rule of validateNamedDestination refuses it, before the driver is
  // built. The driver's own egress guard would stop a connect later, so the
  // refusal reason is what tells the two layers apart.
  it.each([[PUBLIC_IP], ["2606:4700:4700::1111"], ["[2606:4700:4700::1111]"]])(
    "refuses the public IP literal %p as not a DNS name, before the driver is built",
    async (host) => {
      const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
      await expect(
        dbx().testConnection(dbxConfig(host), creds),
      ).rejects.toThrow("Could not reach the endpoint");
      expect(mockDbxConnect).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        JSON.stringify({
          event: "datastore-destination-refused",
          kind: "databricks",
          reason: "an SDK endpoint must be a DNS name",
        }),
      );
    },
  );

  it("refuses a host that is not a string", async () => {
    for (const host of [12345, {}, ["a.example.com"], true]) {
      await expect(
        dbx().testConnection(dbxConfig(host), creds),
      ).rejects.toBeInstanceOf(ConnectionError);
    }
    expect(mockDbxConnect).not.toHaveBeenCalled();
  });

  it.each([
    ["10.0.0.5"],
    ["127.0.0.1"],
    ["169.254.169.254"],
    ["0:0:0:0:0:ffff:127.0.0.1"],
    ["198.18.0.1"],
  ])(
    "refuses a host that resolves to %s and says only that the endpoint was not reachable",
    async (answer) => {
      const err = await dbx(async () => [answer])
        .testConnection(dbxConfig("ws.example.com"), creds)
        .catch((e: Error) => e);
      expect(err).toBeInstanceOf(ConnectionError);
      expect((err as Error).message).toBe("Could not reach the endpoint");
      expect(mockDbxConnect).not.toHaveBeenCalled();
    },
  );

  it("refuses when one answer is private", async () => {
    await expect(
      dbx(async () => [PUBLIC_IP, "10.0.0.5"]).testConnection(
        dbxConfig("ws.example.com"),
        creds,
      ),
    ).rejects.toBeInstanceOf(ConnectionError);
    expect(mockDbxConnect).not.toHaveBeenCalled();
  });

  it("validates a public host, looks it up once, then connects with the SDK", async () => {
    mockDbxConnect.mockResolvedValue(undefined);
    const lookup = jest.fn(publicLookup);
    const result = await dbx(lookup).testConnection(
      dbxConfig("MyWorkspace.Cloud.Databricks.com"),
      creds,
    );
    expect(result.success).toBe(true);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(lookup).toHaveBeenCalledWith("myworkspace.cloud.databricks.com");
    expect(mockDbxConnect).toHaveBeenCalledTimes(1);
  });

  it("validates before the token reaches the SDK", async () => {
    await expect(
      dbx().testConnection(dbxConfig("127.0.0.1"), creds),
    ).rejects.toBeDefined();
    expect(JSON.stringify(mockDbxConnect.mock.calls)).not.toContain(
      "dapi-token-123",
    );
  });

  it("admits a private workspace only through an allowlist entry that lists port 443", async () => {
    const privateLookup = async () => ["10.20.0.5"];
    mockDbxConnect.mockResolvedValue(undefined);

    const none = dbx(privateLookup);
    await expect(
      none.testConnection(dbxConfig("ws.corp.example"), creds),
    ).rejects.toBeInstanceOf(ConnectionError);

    const wrongPort = dbx(privateLookup);
    wrongPort._allowlist = parseEgressAllowlist(
      JSON.stringify([{ host: "ws.corp.example", ports: [8443] }]),
    ).allowlist;
    await expect(
      wrongPort.testConnection(dbxConfig("ws.corp.example"), creds),
    ).rejects.toBeInstanceOf(ConnectionError);

    const listed = dbx(privateLookup);
    listed._allowlist = parseEgressAllowlist(
      JSON.stringify([{ host: "ws.corp.example", ports: [443] }]),
    ).allowlist;
    expect(
      (await listed.testConnection(dbxConfig("ws.corp.example"), creds))
        .success,
    ).toBe(true);
    await expect(
      listed.testConnection(dbxConfig("evil-ws.corp.example"), creds),
    ).rejects.toBeInstanceOf(ConnectionError);
  });

  it("returns a fixed message for an SDK failure and logs the SDK text on the server only", async () => {
    mockDbxConnect.mockRejectedValue(
      new Error("connect ECONNREFUSED 10.9.8.7:443 internal-gw"),
    );
    const err = await dbx()
      .testConnection(dbxConfig("ws.example.com"), creds)
      .catch((e: Error) => e);
    expect(err).toBeInstanceOf(ConnectionError);
    expect((err as Error).message).toBe("Could not reach the endpoint");
    expect(String((err as Error).message)).not.toMatch(
      /ECONNREFUSED|10\.9\.8\.7|internal-gw/,
    );
    expect(console.error).toHaveBeenCalled();
    expect(JSON.stringify((console.error as jest.Mock).mock.calls)).toContain(
      "ECONNREFUSED",
    );
    expect(
      JSON.stringify((console.error as jest.Mock).mock.calls),
    ).not.toContain("dapi-token-123");
  });

  it("keeps the fixed authentication message for a 401", async () => {
    mockDbxConnect.mockRejectedValue(new Error("401 Unauthorized"));
    await expect(
      dbx().testConnection(dbxConfig("ws.example.com"), creds),
    ).rejects.toBeInstanceOf(PermissionError);
  });
});

function sf(lookup: (h: string) => Promise<string[]> = publicLookup) {
  const adapter = new SnowflakeAdapter();
  adapter._dnsLookup = lookup;
  return adapter;
}

const sfConfig = (accountIdentifier: unknown) => ({
  accountIdentifier,
  warehouse: "WH",
  database: "DB",
});
const sfCreds = { username: "user", password: "pass" };

describe("Snowflake: destination validation", () => {
  it.each([
    "evil.com/x",
    "a:443",
    "a@b",
    "a?b",
    "a#b",
    "a%20b",
    "a b",
    "a\\b",
    "-bad",
    ".bad",
    "a..b",
    "evil.example.com/",
    `${"a".repeat(255)}`,
    "https://evil.example.com",
  ])(
    "refuses the account identifier %p without creating a connection",
    async (account) => {
      await expect(
        sf().testConnection(sfConfig(account), sfCreds),
      ).rejects.toBeInstanceOf(ConnectionError);
      expect(mockSfCreate).not.toHaveBeenCalled();
    },
  );

  it("refuses an identifier that is not a string", async () => {
    for (const account of [12345, {}, ["a"], true]) {
      await expect(
        sf().testConnection(sfConfig(account), sfCreds),
      ).rejects.toBeInstanceOf(ConnectionError);
    }
    expect(mockSfCreate).not.toHaveBeenCalled();
  });

  it("validates the derived host, and refuses a private answer", async () => {
    const lookup = jest.fn(async () => ["10.0.0.9"]);
    await expect(
      sf(lookup).testConnection(sfConfig("MyOrg-Acct"), sfCreds),
    ).rejects.toBeInstanceOf(ConnectionError);
    expect(lookup).toHaveBeenCalledWith("myorg-acct.snowflakecomputing.com");
    expect(mockSfCreate).not.toHaveBeenCalled();
  });

  it.each([
    ["acct", "acct.snowflakecomputing.com"],
    ["xy12345.us-east-1", "xy12345.us-east-1.snowflakecomputing.com"],
    ["xy12345.us-west-2", "xy12345.snowflakecomputing.com"],
    ["xy12345.cn-northwest-1", "xy12345.cn-northwest-1.snowflakecomputing.cn"],
    ["org-acct", "org-acct.snowflakecomputing.com"],
    [
      "My_Org-Acct.eu-west-1.aws",
      "my_org-acct.eu-west-1.aws.snowflakecomputing.com",
    ],
  ])("validates the host the SDK builds for %s", async (account, host) => {
    mockSfConnect.mockImplementation((cb: (err?: Error) => void) => cb());
    const lookup = jest.fn(publicLookup);
    await sf(lookup).testConnection(sfConfig(account), sfCreds);
    expect(lookup).toHaveBeenCalledWith(host);
    expect(deriveSnowflakeHost(account).toLowerCase()).toBe(host);
  });

  it("refuses a failed lookup and an empty answer", async () => {
    await expect(
      sf(async () => []).testConnection(sfConfig("acct"), sfCreds),
    ).rejects.toBeInstanceOf(ConnectionError);
    await expect(
      sf(async () => {
        throw new Error("ENOTFOUND");
      }).testConnection(sfConfig("acct"), sfCreds),
    ).rejects.toBeInstanceOf(ConnectionError);
    expect(mockSfCreate).not.toHaveBeenCalled();
  });

  it("connects for a public account, with a dotted region identifier", async () => {
    mockSfConnect.mockImplementation((cb: (err?: Error) => void) => cb());
    const lookup = jest.fn(publicLookup);
    const result = await sf(lookup).testConnection(
      sfConfig("xy12345.us-east-1"),
      sfCreds,
    );
    expect(result.success).toBe(true);
    expect(lookup).toHaveBeenCalledWith(
      "xy12345.us-east-1.snowflakecomputing.com",
    );
    expect(mockSfCreate).toHaveBeenCalledTimes(1);
  });

  it("returns a fixed message for an SDK failure and logs the SDK text on the server only", async () => {
    mockSfConnect.mockImplementation((cb: (err?: Error) => void) =>
      cb(new Error("getaddrinfo ENOTFOUND internal-gw 10.9.8.7")),
    );
    const err = await sf()
      .testConnection(sfConfig("acct"), sfCreds)
      .catch((e: Error) => e);
    expect(err).toBeInstanceOf(ConnectionError);
    expect((err as Error).message).toBe("Could not reach the endpoint");
    expect(JSON.stringify((console.error as jest.Mock).mock.calls)).toContain(
      "ENOTFOUND",
    );
    expect(
      JSON.stringify((console.error as jest.Mock).mock.calls),
    ).not.toContain("pass");
  });

  it("keeps the fixed authentication message", async () => {
    mockSfConnect.mockImplementation((cb: (err?: Error) => void) =>
      cb(
        Object.assign(new Error("Incorrect username or password"), {
          code: "390100",
        }),
      ),
    );
    await expect(
      sf().testConnection(sfConfig("acct"), sfCreds),
    ).rejects.toBeInstanceOf(PermissionError);
  });
});
