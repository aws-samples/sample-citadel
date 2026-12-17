/**
 * CIT-858: the connection test of an external data store validates its
 * destination before any socket opens, on the TCP path (postgresql, mysql,
 * elasticsearch, redis) and on the mongo path.
 */
import * as fs from "fs";
import * as net from "net";
import * as path from "path";
import { ExternalDatabaseAdapter } from "../external-adapter";
import { parseEgressAllowlist } from "../../../utils/destination-guard";

const PUBLIC_IP = "93.184.216.34";

let connectSpy: jest.SpyInstance;

beforeEach(() => {
  // Any socket that opens is a connect call; answer "connected" so a public
  // destination succeeds without touching the network.
  connectSpy = jest
    .spyOn(net.Socket.prototype, "connect")
    .mockImplementation(function (this: net.Socket) {
      setImmediate(() => this.emit("connect"));
      return this;
    } as never);
});

afterEach(() => {
  jest.restoreAllMocks();
});

function tcpAdapter(
  kind = "postgresql",
  lookup?: (h: string) => Promise<string[]>,
) {
  const adapter = new ExternalDatabaseAdapter(kind);
  adapter._dnsLookup = lookup ?? (async () => [PUBLIC_IP]);
  return adapter;
}

const DENIED_HOSTS = [
  "127.0.0.1",
  "127.255.255.254",
  "0.0.0.0",
  "10.0.0.1",
  "172.16.0.1",
  "172.31.255.255",
  "192.168.1.1",
  "100.64.0.1",
  "169.254.169.254",
  "169.254.170.2",
  "192.0.0.1",
  "198.18.0.1",
  "224.0.0.1",
  "240.0.0.1",
  "255.255.255.255",
  "::",
  "::1",
  "fc00::1",
  "fd00:ec2::254",
  "fe80::1",
  "ff02::1",
  // bypass forms
  "0:0:0:0:0:ffff:127.0.0.1",
  "0000:0000:0000:0000:0000:ffff:7f00:0001",
  "::ffff:127.0.0.1",
  "::ffff:169.254.169.254",
  "::127.0.0.1",
  "64:ff9b::7f00:1",
  "2002:7f00:1::",
  "[::1]",
  "fe80::1%eth0",
  "2130706433",
  "0x7f.1",
  "0177.0.0.1",
  "127.1",
  "127.0.0.1.",
  "user@127.0.0.1",
  "127.0.0.1:5432",
  "localhost.",
];

describe("TCP path: refuses before any socket opens", () => {
  it.each(["postgresql", "mysql", "elasticsearch", "redis"])(
    "%s refuses every denied destination with one fixed message",
    async (kind) => {
      for (const host of DENIED_HOSTS) {
        const adapter = tcpAdapter(kind, async () => []);
        const result = await adapter.testConnection({ host, port: 5432 });
        expect(result.success).toBe(false);
        expect(result.message).toBe(`Failed to reach ${kind} at ${host}:5432`);
      }
      expect(connectSpy).not.toHaveBeenCalled();
    },
  );

  it("refuses a name that resolves to a denied address, with the same message as an unreachable host", async () => {
    const denied = await tcpAdapter("postgresql", async () => [
      "169.254.169.254",
    ]).testConnection({ host: "evil.example.com", port: 5432 });
    expect(denied).toEqual({
      success: false,
      message: "Failed to reach postgresql at evil.example.com:5432",
    });
    expect(connectSpy).not.toHaveBeenCalled();

    connectSpy.mockImplementation(function (this: net.Socket) {
      setImmediate(() => this.emit("error", new Error("ECONNREFUSED")));
      return this;
    } as never);
    const closed = await tcpAdapter().testConnection({
      host: "evil.example.com",
      port: 5432,
    });
    expect(closed).toEqual(denied);
  });

  it.each([
    ["10.0.0.1"],
    ["127.0.0.1"],
    ["169.254.169.254"],
    ["::1"],
    ["0:0:0:0:0:ffff:127.0.0.1"],
    ["64:ff9b::7f00:1"],
  ])("refuses a name that resolves to %s", async (answer) => {
    const result = await tcpAdapter("redis", async () => [
      answer,
    ]).testConnection({ host: "x.example.com", port: 6379 });
    expect(result.success).toBe(false);
    expect(connectSpy).not.toHaveBeenCalled();
  });

  it("does not put the lookup error or any internal detail in the message", async () => {
    const adapter = tcpAdapter("postgresql", async () => {
      throw new Error("queryA ENOTFOUND internal.corp 10.9.8.7");
    });
    const result = await adapter.testConnection({
      host: "x.example.com",
      port: 5432,
    });
    expect(result.success).toBe(false);
    expect(JSON.stringify(result)).not.toMatch(
      /ENOTFOUND|10\.9\.8\.7|internal\.corp|private|loopback|denied/i,
    );
  });

  it("refuses an invalid port before any lookup", async () => {
    const lookup = jest.fn(async () => [PUBLIC_IP]);
    for (const port of [0, -1, 65536, 1.5, "abc", "0x1f90", {}, [5432]]) {
      const result = await tcpAdapter("postgresql", lookup).testConnection({
        host: "db.example.com",
        port,
      } as never);
      expect(result.success).toBe(false);
    }
    expect(lookup).not.toHaveBeenCalled();
    expect(connectSpy).not.toHaveBeenCalled();
  });

  it("still reports a missing host or port", async () => {
    const adapter = tcpAdapter();
    expect((await adapter.testConnection({ port: 5432 })).message).toMatch(
      /Missing host or port/,
    );
    expect(
      (await adapter.testConnection({ host: "db.example.com" })).message,
    ).toMatch(/Missing host or port/);
  });

  it("does not echo more than the caller's own short host text", async () => {
    const long = `${"a".repeat(300)}.example.com`;
    const result = await tcpAdapter().testConnection({
      host: long,
      port: 5432,
    });
    expect(result.success).toBe(false);
    expect(result.message.length).toBeLessThan(300);
  });
});

describe("TCP path: DNS rebinding", () => {
  it("connects to the first answer, looks the name up once, and never sees the later private answer", async () => {
    let calls = 0;
    const lookup = jest.fn(async () =>
      calls++ === 0 ? [PUBLIC_IP] : ["127.0.0.1"],
    );
    const result = await tcpAdapter("postgresql", lookup).testConnection({
      host: "rebind.example.com",
      port: 5432,
    });
    expect(result.success).toBe(true);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(connectSpy).toHaveBeenCalledTimes(1);
    const arg = connectSpy.mock.calls[0][0] as net.TcpNetConnectOpts;
    expect(arg.host).toBe(PUBLIC_IP);
    expect(arg.port).toBe(5432);
  });

  it("refuses an answer that mixes a public and a private address", async () => {
    const result = await tcpAdapter("postgresql", async () => [
      PUBLIC_IP,
      "127.0.0.1",
    ]).testConnection({ host: "mix.example.com", port: 5432 });
    expect(result.success).toBe(false);
    expect(connectSpy).not.toHaveBeenCalled();
  });
});

describe("TCP path: a public destination still works", () => {
  it("connects to the validated address of a public name", async () => {
    const result = await tcpAdapter().testConnection({
      host: "db.example.com",
      port: 5432,
    });
    expect(result).toMatchObject({
      success: true,
      message: "Successfully connected to postgresql at db.example.com:5432",
    });
    expect((connectSpy.mock.calls[0][0] as net.TcpNetConnectOpts).host).toBe(
      PUBLIC_IP,
    );
  });

  it("accepts a port sent as a string of digits (the console sends strings)", async () => {
    const result = await tcpAdapter().testConnection({
      host: "db.example.com",
      port: "5432",
    });
    expect(result.success).toBe(true);
    expect((connectSpy.mock.calls[0][0] as net.TcpNetConnectOpts).port).toBe(
      5432,
    );
  });

  it("connects to a public IP literal without a lookup", async () => {
    const lookup = jest.fn(async () => []);
    const result = await tcpAdapter("mysql", lookup).testConnection({
      host: PUBLIC_IP,
      port: 3306,
    });
    expect(result.success).toBe(true);
    expect(lookup).not.toHaveBeenCalled();
  });

  it("reports an unreachable public host as failed", async () => {
    connectSpy.mockImplementation(function (this: net.Socket) {
      setImmediate(() => this.emit("error", new Error("ECONNREFUSED")));
      return this;
    } as never);
    const result = await tcpAdapter().testConnection({
      host: "db.example.com",
      port: 5432,
    });
    expect(result).toEqual({
      success: false,
      message: "Failed to reach postgresql at db.example.com:5432",
    });
  });

  it("gives up on a connect that never completes", async () => {
    connectSpy.mockImplementation(function (this: net.Socket) {
      return this;
    } as never);
    jest.useFakeTimers();
    try {
      const pending = tcpAdapter().testConnection({
        host: "db.example.com",
        port: 5432,
      });
      await jest.advanceTimersByTimeAsync(6000);
      expect((await pending).success).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe("TCP path: operator allowlist", () => {
  const list = (entries: unknown[]) =>
    parseEgressAllowlist(JSON.stringify(entries)).allowlist;

  it("refuses a private host by default and admits it when listed with its port", async () => {
    const adapter = tcpAdapter("postgresql", async () => ["10.20.0.5"]);
    expect(
      (await adapter.testConnection({ host: "db.corp.example", port: 5432 }))
        .success,
    ).toBe(false);
    expect(connectSpy).not.toHaveBeenCalled();

    adapter._allowlist = list([{ host: "db.corp.example", ports: [5432] }]);
    expect(
      (await adapter.testConnection({ host: "db.corp.example", port: 5432 }))
        .success,
    ).toBe(true);
    expect((connectSpy.mock.calls[0][0] as net.TcpNetConnectOpts).host).toBe(
      "10.20.0.5",
    );
  });

  it("refuses the same host on an unlisted port and look-alike names", async () => {
    const adapter = tcpAdapter("postgresql", async () => ["10.20.0.5"]);
    adapter._allowlist = list([{ host: "db.corp.example", ports: [5432] }]);
    for (const [host, port] of [
      ["db.corp.example", 5433],
      ["evil-db.corp.example", 5432],
      ["db.corp.example.evil.com", 5432],
    ] as const) {
      expect((await adapter.testConnection({ host, port })).success).toBe(
        false,
      );
    }
    expect(connectSpy).not.toHaveBeenCalled();
  });

  it("admits a private literal inside a listed cidr and never a floor address", async () => {
    const adapter = tcpAdapter();
    adapter._allowlist = list([
      { cidr: "10.20.0.0/24", ports: [5432] },
      { cidr: "0.0.0.0/0", ports: [5432] },
    ]);
    expect(
      (await adapter.testConnection({ host: "10.20.0.7", port: 5432 })).success,
    ).toBe(true);
    connectSpy.mockClear();
    for (const host of [
      "127.0.0.1",
      "169.254.169.254",
      "0:0:0:0:0:ffff:127.0.0.1",
      "fd00:ec2::254",
    ]) {
      expect((await adapter.testConnection({ host, port: 5432 })).success).toBe(
        false,
      );
    }
    expect(connectSpy).not.toHaveBeenCalled();
  });

  it("reads the allowlist from DATASTORE_EGRESS_ALLOWLIST when none is injected", async () => {
    const prior = process.env.DATASTORE_EGRESS_ALLOWLIST;
    process.env.DATASTORE_EGRESS_ALLOWLIST = JSON.stringify([
      { cidr: "10.20.0.0/24", ports: [5432] },
    ]);
    try {
      const adapter = tcpAdapter();
      expect(
        (await adapter.testConnection({ host: "10.20.0.7", port: 5432 }))
          .success,
      ).toBe(true);
      process.env.DATASTORE_EGRESS_ALLOWLIST = "{not json";
      jest.spyOn(console, "error").mockImplementation(() => undefined);
      expect(
        (await adapter.testConnection({ host: "10.20.0.7", port: 5432 }))
          .success,
      ).toBe(false);
    } finally {
      if (prior === undefined) delete process.env.DATASTORE_EGRESS_ALLOWLIST;
      else process.env.DATASTORE_EGRESS_ALLOWLIST = prior;
    }
  });
});

describe("mongo path", () => {
  function mongo(lookup?: (h: string) => Promise<string[]>) {
    const adapter = new ExternalDatabaseAdapter("mongodb");
    adapter._dnsLookup = lookup ?? (async () => [PUBLIC_IP]);
    return adapter;
  }

  it("connects to a public single-host URI (credentials from the secret)", async () => {
    const result = await mongo().testConnection(
      {},
      { connectionString: "mongodb://u:p@db.example.com:27018/admin" },
    );
    expect(result).toMatchObject({
      success: true,
      message: "Successfully connected to MongoDB at db.example.com:27018",
    });
    expect((connectSpy.mock.calls[0][0] as net.TcpNetConnectOpts).host).toBe(
      PUBLIC_IP,
    );
  });

  it("accepts a multi-host URI with ports when every host is public", async () => {
    const result = await mongo().testConnection({
      connectionString:
        "mongodb://a.example.com:27017,b.example.com:27017/db?replicaSet=rs0",
    });
    expect(result.success).toBe(true);
  });

  it.each([
    "mongodb://169.254.169.254:27017/admin",
    "mongodb://127.0.0.1/admin",
    "mongodb://[::1]:27017/admin",
    "mongodb://[0:0:0:0:0:ffff:127.0.0.1]/admin",
    "mongodb://2130706433/admin",
    "mongodb://good.example.com@127.0.0.1/admin",
    "mongodb://a.example.com:27017,10.0.0.5:27017/db",
    "mongodb://a.example.com:27017,[fd00:ec2::254]:27017/db",
    "ftp://example.com:25",
    "mongodb:///db",
  ])("refuses %s before any socket opens", async (connectionString) => {
    const result = await mongo().testConnection({ connectionString });
    expect(result.success).toBe(false);
    expect(connectSpy).not.toHaveBeenCalled();
  });

  it("refuses when a later host of the URI resolves to a private address", async () => {
    const lookup = async (name: string) =>
      name === "b.example.com" ? ["10.0.0.9"] : [PUBLIC_IP];
    const result = await mongo(lookup).testConnection({
      connectionString: "mongodb://a.example.com:27017,b.example.com:27017/db",
    });
    expect(result.success).toBe(false);
    expect(connectSpy).not.toHaveBeenCalled();
  });

  it("uses a fixed message for a malformed string and never echoes a parser error", async () => {
    const result = await mongo().testConnection({
      connectionString: "mongodb://[::1/db",
    });
    expect(result).toEqual({
      success: false,
      message: "Invalid MongoDB connection string",
    });
    const missing = await mongo().testConnection({});
    expect(missing).toEqual({
      success: false,
      message: "Invalid MongoDB connection string",
    });
  });

  describe("mongodb+srv", () => {
    it("validates every SRV target, connects to the first, and refuses a private target", async () => {
      const adapter = mongo(async (name) =>
        name === "s1.example.com" ? ["10.0.0.7"] : [PUBLIC_IP],
      );
      adapter._srvLookup = async () => [
        { name: "s0.example.com", port: 27017 },
        { name: "s1.example.com", port: 27017 },
      ];
      const result = await adapter.testConnection({
        connectionString: "mongodb+srv://cluster.example.com/db",
      });
      expect(result.success).toBe(false);
      expect(connectSpy).not.toHaveBeenCalled();
    });

    it("connects to the first validated SRV target when all are public", async () => {
      const adapter = mongo();
      adapter._srvLookup = async () => [
        { name: "s0.example.com", port: 27019 },
        { name: "s1.example.com", port: 27017 },
      ];
      const result = await adapter.testConnection({
        connectionString: "mongodb+srv://cluster.example.com/db",
      });
      expect(result.success).toBe(true);
      const arg = connectSpy.mock.calls[0][0] as net.TcpNetConnectOpts;
      expect(arg.host).toBe(PUBLIC_IP);
      expect(arg.port).toBe(27019);
    });

    it("refuses an SRV answer of more than 20 targets", async () => {
      const adapter = mongo();
      adapter._srvLookup = async () =>
        Array.from({ length: 21 }, (_, i) => ({
          name: `s${i}.example.com`,
          port: 27017,
        }));
      const result = await adapter.testConnection({
        connectionString: "mongodb+srv://cluster.example.com/db",
      });
      expect(result.success).toBe(false);
      expect(connectSpy).not.toHaveBeenCalled();
    });
  });

  it("stays without a driver: no topology discovery can reach an unvalidated host", () => {
    // The test is a bare TCP connect; if a driver is ever added this fails until
    // the change sets directConnection and a validating lookup on every socket.
    const pkg = JSON.parse(
      fs.readFileSync(path.join(__dirname, "../../../../package.json"), "utf8"),
    ) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const names = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });
    expect(
      names.filter((n) =>
        /^(mongodb|mongoose|mongodb-core|bson-.*client)$/.test(n),
      ),
    ).toEqual([]);
  });
});

describe("api kind is unchanged", () => {
  it("still opens no socket and refuses a private literal", async () => {
    const adapter = new ExternalDatabaseAdapter("api");
    expect(
      (await adapter.testConnection({ baseUrl: "https://169.254.169.254/x" }))
        .success,
    ).toBe(false);
    expect(
      (await adapter.testConnection({ baseUrl: "https://api.example.com/x" }))
        .success,
    ).toBe(true);
    expect(connectSpy).not.toHaveBeenCalled();
  });
});
