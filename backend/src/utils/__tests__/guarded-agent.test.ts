/**
 * CIT-859: the agent that the Databricks and Snowflake connection tests give
 * their SDK. Every socket it opens goes to the one host the test validated,
 * at an address the destination guard judged at connect time, and never to a
 * name the operating system resolves again.
 */
import dns from "dns";
import net from "net";
import tls from "tls";
import {
  createGuardedAgentFactory,
  createGuardedHttpsAgent,
  createRefusingHttpAgent,
  type GuardedAgentOptions,
} from "../guarded-agent";
import {
  DestinationRefusedError,
  parseEgressAllowlist,
} from "../destination-guard";

const PUBLIC_IP = "93.184.216.34";
const HOST = "acct.example.com";

type CreateConnection = (
  options: Record<string, unknown>,
  cb: (err: Error | null, socket?: net.Socket) => void,
) => unknown;

interface Outcome {
  error?: Error;
  socket?: net.Socket;
}

function connect(
  agent: unknown,
  options: Record<string, unknown>,
): Promise<Outcome> {
  return new Promise((resolve) => {
    const create = (agent as { createConnection: CreateConnection })
      .createConnection;
    const returned = create.call(agent, options, (error, socket) =>
      resolve({ error: error ?? undefined, socket }),
    );
    // The agent answers through the callback, so nothing is returned.
    expect(returned).toBeUndefined();
  });
}

let tlsConnect: jest.SpyInstance;
let dnsLookup: jest.SpyInstance;

beforeEach(() => {
  tlsConnect = jest
    .spyOn(tls, "connect")
    .mockImplementation(() => new net.Socket() as unknown as tls.TLSSocket);
  dnsLookup = jest.spyOn(dns, "lookup");
});

afterEach(() => {
  jest.restoreAllMocks();
});

function agentFor(overrides: Partial<GuardedAgentOptions> = {}) {
  return createGuardedHttpsAgent({
    allowedHost: HOST,
    lookup: async () => [PUBLIC_IP],
    allowlist: { entries: [] },
    ...overrides,
  });
}

describe("createGuardedHttpsAgent: what it connects to", () => {
  it("connects to the validated address and keeps the name for TLS", async () => {
    const outcome = await connect(agentFor(), { host: HOST, port: 443 });

    expect(outcome.error).toBeUndefined();
    expect(tlsConnect).toHaveBeenCalledTimes(1);
    const options = tlsConnect.mock.calls[0][0] as Record<string, unknown>;
    expect(options.host).toBe(PUBLIC_IP);
    expect(options.servername).toBe(HOST);
    expect(options.port).toBe(443);
  });

  it("hands the socket no lookup that could resolve a name again", async () => {
    await connect(agentFor(), { host: HOST, port: 443 });

    const options = tlsConnect.mock.calls[0][0] as {
      lookup: (h: string, o: unknown, cb: (e: Error | null) => void) => void;
    };
    const cb = jest.fn();
    options.lookup("other.example.com", {}, cb);
    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb.mock.calls[0][0]).toBeInstanceOf(Error);
    expect(dnsLookup).not.toHaveBeenCalled();
  });

  it("accepts the pinned name in another case and with a trailing dot", async () => {
    const outcome = await connect(agentFor(), {
      host: "ACCT.Example.COM.",
      port: 443,
    });
    expect(outcome.error).toBeUndefined();
    expect(tlsConnect).toHaveBeenCalledTimes(1);
  });

  it("uses the port it was given and refuses any other", async () => {
    const agent = agentFor({ port: 8443 });
    expect((await connect(agent, { host: HOST, port: 8443 })).error).toBe(
      undefined,
    );
    const refused = await connect(agent, { host: HOST, port: 443 });
    expect(refused.error).toBeInstanceOf(DestinationRefusedError);
    expect(tlsConnect).toHaveBeenCalledTimes(1);
  });

  it("defaults to port 443 and reads a numeric string port", async () => {
    expect((await connect(agentFor(), { host: HOST, port: "443" })).error).toBe(
      undefined,
    );
    expect((await connect(agentFor(), { host: HOST })).error).toBe(undefined);
  });
});

describe("createGuardedHttpsAgent: what it refuses", () => {
  it.each([
    ["another name", "evil.example.org"],
    ["a sibling of the pinned name", "other.example.com"],
    ["a suffix of the pinned name", "example.com"],
    ["the pinned name as a suffix", `x.${HOST}`],
    ["a loopback literal", "127.0.0.1"],
    ["the metadata address", "169.254.169.254"],
    ["a private literal", "10.0.0.5"],
    ["an IPv6 loopback literal", "::1"],
    ["an IPv4-mapped IPv6 loopback literal", "::ffff:127.0.0.1"],
    ["the pinned name's public address as a literal", PUBLIC_IP],
    ["an empty host", ""],
  ])("refuses %s before any lookup or socket", async (_label, host) => {
    const lookup = jest.fn(async () => [PUBLIC_IP]);
    const outcome = await connect(agentFor({ lookup }), { host, port: 443 });

    expect(outcome.error).toBeInstanceOf(DestinationRefusedError);
    expect(outcome.error?.message).toBe("Destination refused");
    expect(lookup).not.toHaveBeenCalled();
    expect(tlsConnect).not.toHaveBeenCalled();
  });

  it("refuses a request with no host at all", async () => {
    const outcome = await connect(agentFor(), { port: 443 });
    expect(outcome.error).toBeInstanceOf(DestinationRefusedError);
    expect(tlsConnect).not.toHaveBeenCalled();
  });

  it.each([
    ["loopback", "127.0.0.1"],
    ["the metadata address", "169.254.169.254"],
    ["an RFC 1918 address", "10.1.2.3"],
    ["an IPv4-mapped loopback", "::ffff:7f00:1"],
  ])("refuses the pinned name when it answers %s", async (_l, answer) => {
    const outcome = await connect(agentFor({ lookup: async () => [answer] }), {
      host: HOST,
      port: 443,
    });
    expect(outcome.error).toBeInstanceOf(DestinationRefusedError);
    expect(tlsConnect).not.toHaveBeenCalled();
  });

  it("refuses when any one of several answers is private", async () => {
    const outcome = await connect(
      agentFor({ lookup: async () => [PUBLIC_IP, "10.0.0.9"] }),
      { host: HOST, port: 443 },
    );
    expect(outcome.error).toBeInstanceOf(DestinationRefusedError);
    expect(tlsConnect).not.toHaveBeenCalled();
  });

  it("refuses when the lookup fails or answers nothing", async () => {
    for (const lookup of [
      async () => {
        throw new Error("ENOTFOUND");
      },
      async () => [],
    ]) {
      const outcome = await connect(agentFor({ lookup }), {
        host: HOST,
        port: 443,
      });
      expect(outcome.error).toBeInstanceOf(DestinationRefusedError);
    }
    expect(tlsConnect).not.toHaveBeenCalled();
  });
});

describe("createGuardedHttpsAgent: DNS rebinding", () => {
  it("judges every new connection with a fresh lookup, so a second answer is caught", async () => {
    const answers = [[PUBLIC_IP], ["169.254.169.254"]];
    const lookup = jest.fn(async () => answers.shift() ?? ["169.254.169.254"]);
    const agent = agentFor({ lookup });

    const first = await connect(agent, { host: HOST, port: 443 });
    const second = await connect(agent, { host: HOST, port: 443 });

    expect(first.error).toBeUndefined();
    expect(second.error).toBeInstanceOf(DestinationRefusedError);
    expect(lookup).toHaveBeenCalledTimes(2);
    // Only the first connection reached a socket, and it went to the address
    // that was judged, not to a name.
    expect(tlsConnect).toHaveBeenCalledTimes(1);
    expect((tlsConnect.mock.calls[0][0] as { host: string }).host).toBe(
      PUBLIC_IP,
    );
  });

  it("makes one lookup per connection and none through the operating system", async () => {
    const lookup = jest.fn(async () => [PUBLIC_IP]);
    await connect(agentFor({ lookup }), { host: HOST, port: 443 });
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(dnsLookup).not.toHaveBeenCalled();
  });
});

describe("createGuardedHttpsAgent: the operator allowlist", () => {
  const privateLookup = async () => ["10.20.30.40"];

  it("refuses a private answer by default", async () => {
    const outcome = await connect(agentFor({ lookup: privateLookup }), {
      host: HOST,
      port: 443,
    });
    expect(outcome.error).toBeInstanceOf(DestinationRefusedError);
  });

  it("admits it when an entry names the host and the port", async () => {
    const allowlist = parseEgressAllowlist(
      JSON.stringify([{ host: HOST, ports: [443] }]),
    ).allowlist;
    const outcome = await connect(
      agentFor({ lookup: privateLookup, allowlist }),
      { host: HOST, port: 443 },
    );
    expect(outcome.error).toBeUndefined();
    expect((tlsConnect.mock.calls[0][0] as { host: string }).host).toBe(
      "10.20.30.40",
    );
  });

  it("never admits a loopback answer, whatever the allowlist says", async () => {
    const allowlist = parseEgressAllowlist(
      JSON.stringify([{ cidr: "127.0.0.0/8", ports: [443] }]),
    ).allowlist;
    const outcome = await connect(
      agentFor({ lookup: async () => ["127.0.0.1"], allowlist }),
      { host: HOST, port: 443 },
    );
    expect(outcome.error).toBeInstanceOf(DestinationRefusedError);
  });
});

describe("createGuardedHttpsAgent: reporting", () => {
  it("reports the reason of a refusal to the caller's hook, not to the SDK", async () => {
    const onRefused = jest.fn();
    const outcome = await connect(agentFor({ onRefused }), {
      host: "evil.example.org",
      port: 443,
    });
    expect(onRefused).toHaveBeenCalledTimes(1);
    expect(typeof onRefused.mock.calls[0][0]).toBe("string");
    expect(outcome.error?.message).toBe("Destination refused");
    expect(outcome.error?.message).not.toContain("evil");
  });

  it("uses https, closes sockets after each request and passes TLS options through", () => {
    const agent = agentFor({ agentOptions: { ca: "PEM" } });
    expect(agent.protocol).toBe("https:");
    expect(agent.options.keepAlive).toBe(false);
    expect(agent.options.ca).toBe("PEM");
  });
});

describe("createRefusingHttpAgent", () => {
  it("is an http agent that refuses every connection", async () => {
    const onRefused = jest.fn();
    const agent = createRefusingHttpAgent(onRefused);
    expect(agent.protocol).toBe("http:");

    const outcome = await connect(agent, { host: HOST, port: 80 });
    expect(outcome.error).toBeInstanceOf(DestinationRefusedError);
    expect(tlsConnect).not.toHaveBeenCalled();
    expect(onRefused).toHaveBeenCalledTimes(1);
  });
});

describe("createGuardedAgentFactory", () => {
  it("returns the guarded https agent for https and the refusing agent for http", () => {
    const factory = createGuardedAgentFactory({
      allowedHost: HOST,
      lookup: async () => [PUBLIC_IP],
      allowlist: { entries: [] },
    });

    const https1 = factory.agentClass({ protocol: "https:" });
    const https2 = factory.agentClass({ protocol: "https:" });
    const http1 = factory.agentClass({ protocol: "http:" });

    expect(https1.protocol).toBe("https:");
    expect(https2).toBe(https1);
    expect(http1.protocol).toBe("http:");
    expect(http1).not.toBe(https1);
  });

  it("counts the agents it handed out so a caller can tell the SDK used it", () => {
    const factory = createGuardedAgentFactory({
      allowedHost: HOST,
      lookup: async () => [PUBLIC_IP],
      allowlist: { entries: [] },
    });
    expect(factory.handedOut()).toBe(0);
    factory.agentClass({ protocol: "https:" });
    expect(factory.handedOut()).toBe(1);
  });

  it("destroys the agents it created", () => {
    const factory = createGuardedAgentFactory({
      allowedHost: HOST,
      lookup: async () => [PUBLIC_IP],
      allowlist: { entries: [] },
    });
    const agent = factory.agentClass({ protocol: "https:" });
    const destroy = jest.spyOn(agent, "destroy");
    factory.destroy();
    expect(destroy).toHaveBeenCalled();
  });
});
