/**
 * CIT-860: the EC2, ECS and EKS agent-source health checks send their probe
 * through the destination guard (safeFetch), never through the global fetch.
 *
 * The probe URL comes from a `citadel:endpoint` tag or a load balancer name in
 * the scanned account, so it is caller-supplied. None of these tests injects a
 * `fetchFn`: they exercise the default path that production uses. The global
 * fetch is spied on and must never be called; a refused destination must not
 * reach `https.request`.
 */
import { Ec2SourceAdapter } from "../ec2-source-adapter";
import { EcsSourceAdapter } from "../ecs-source-adapter";
import { EksSourceAdapter } from "../eks-source-adapter";
import type { SafeFetchTransport } from "../../../utils/url-safety";
import type { HealthCheckResult } from "../base";

// A mock of node:https so that no test can open a socket. `request` records
// the options of every call and throws, so a refusal is told from a connect.
const mockHttpsRequest = jest.fn();
jest.mock("https", () => ({
  ...jest.requireActual("https"),
  request: (...args: unknown[]) => mockHttpsRequest(...args),
}));

interface SentCommand {
  constructor: { name: string };
  input: Record<string, unknown>;
}

function senderDouble(
  handlers: Record<string, (input: Record<string, unknown>) => unknown>,
): { send: jest.Mock } {
  const send = jest.fn((command: unknown) => {
    const c = command as SentCommand;
    const handler = handlers[c.constructor.name];
    if (!handler) {
      return Promise.reject(
        new Error(`unexpected command: ${c.constructor.name}`),
      );
    }
    return Promise.resolve(handler(c.input));
  });
  return { send };
}

const INSTANCE_ID = "i-0123456789abcdef0";
const ACCOUNT = "123456789012";
const INSTANCE_ARN = `arn:aws:ec2:us-east-1:${ACCOUNT}:instance/${INSTANCE_ID}`;
const SERVICE_ARN = `arn:aws:ecs:us-east-1:${ACCOUNT}:service/my-cluster/my-agent-svc`;
const CLUSTER_NAME = "my-agent-cluster";
const CLUSTER_ARN = `arn:aws:eks:us-east-1:${ACCOUNT}:cluster/${CLUSTER_NAME}`;
const TG_ARN = `arn:aws:elasticloadbalancing:us-east-1:${ACCOUNT}:targetgroup/my-tg/abc123`;
const LB_ARN = `arn:aws:elasticloadbalancing:us-east-1:${ACCOUNT}:loadbalancer/app/my-alb/def456`;

type Probe = (
  endpoint: string,
  extra: {
    dnsLookup?: (host: string) => Promise<string[]>;
    transport?: SafeFetchTransport;
  },
) => Promise<HealthCheckResult>;

const viaEc2: Probe = (endpoint, extra) =>
  new Ec2SourceAdapter({
    ec2Sender: senderDouble({
      DescribeInstancesCommand: () => ({
        Reservations: [
          {
            OwnerId: ACCOUNT,
            Instances: [
              {
                InstanceId: INSTANCE_ID,
                Tags: [{ Key: "citadel:endpoint", Value: endpoint }],
              },
            ],
          },
        ],
      }),
    }),
    ...extra,
  }).healthCheck(INSTANCE_ARN);

const viaEcsTag: Probe = (endpoint, extra) =>
  new EcsSourceAdapter({
    ecsSender: senderDouble({
      DescribeServicesCommand: () => ({
        services: [
          {
            serviceArn: SERVICE_ARN,
            serviceName: "my-agent-svc",
            tags: [{ key: "citadel:endpoint", value: endpoint }],
          },
        ],
      }),
    }),
    ...extra,
  }).healthCheck(SERVICE_ARN);

const viaEksTag: Probe = (endpoint, extra) =>
  new EksSourceAdapter({
    eksSender: senderDouble({
      DescribeClusterCommand: () => ({
        cluster: {
          name: CLUSTER_NAME,
          arn: CLUSTER_ARN,
          tags: { "citadel:endpoint": endpoint },
        },
      }),
    }),
    ...extra,
  }).healthCheck(CLUSTER_ARN);

/** ECS with the endpoint built from a load balancer DNS name (http scheme). */
const viaEcsLb = (
  dns: string,
  protocol: "HTTP" | "HTTPS",
  extra: Parameters<Probe>[1],
) =>
  new EcsSourceAdapter({
    ecsSender: senderDouble({
      DescribeServicesCommand: () => ({
        services: [
          {
            serviceArn: SERVICE_ARN,
            serviceName: "my-agent-svc",
            loadBalancers: [{ targetGroupArn: TG_ARN }],
            tags: [],
          },
        ],
      }),
    }),
    elbSender: senderDouble({
      DescribeTargetGroupsCommand: () => ({
        TargetGroups: [
          {
            LoadBalancerArns: [LB_ARN],
            Port: protocol === "HTTPS" ? 443 : 80,
            Protocol: protocol,
          },
        ],
      }),
      DescribeLoadBalancersCommand: () => ({
        LoadBalancers: [{ DNSName: dns }],
      }),
    }),
    ...extra,
  }).healthCheck(SERVICE_ARN);

const ADAPTERS: ReadonlyArray<readonly [string, Probe]> = [
  ["EC2", viaEc2],
  ["ECS", viaEcsTag],
  ["EKS", viaEksTag],
];

const PUBLIC_IP = "93.184.216.34";

let globalFetch: jest.SpyInstance;
const httpsRequest = mockHttpsRequest;

beforeEach(() => {
  globalFetch = jest
    .spyOn(globalThis, "fetch")
    .mockRejectedValue(new Error("global fetch must not be used"));
  mockHttpsRequest.mockReset();
  mockHttpsRequest.mockImplementation(() => {
    throw new Error("no socket may be opened in this test");
  });
});

afterEach(() => {
  globalFetch.mockRestore();
});

const REFUSED_ENDPOINTS: ReadonlyArray<readonly [string, string]> = [
  ["loopback literal", "https://127.0.0.1/health"],
  ["IPv6 loopback", "https://[::1]/health"],
  ["cloud metadata address", "https://169.254.169.254/latest/meta-data/"],
  ["ECS task metadata address", "https://169.254.170.2/v2/credentials"],
  ["RFC 1918 literal", "https://10.0.0.5/health"],
  ["IPv4-mapped loopback", "https://[::ffff:127.0.0.1]/health"],
  ["decimal IPv4 spelling of loopback", "https://2130706433/health"],
  ["plain http to a public name", "http://agent.example.com/health"],
  ["plain http to a private literal", "http://10.0.0.5:8080/health"],
  [
    "userinfo that hides a private host",
    "https://agent.example.com@127.0.0.1/",
  ],
  ["non-http scheme", "file:///etc/passwd"],
];

describe.each(ADAPTERS)(
  "%s health check goes through the destination guard (CIT-860)",
  (_name, probe) => {
    it.each(REFUSED_ENDPOINTS)(
      "refuses %s without any request",
      async (_label, endpoint) => {
        const res = await probe(endpoint, {
          dnsLookup: async () => [PUBLIC_IP],
        });

        expect(res.reachable).toBe(false);
        expect(globalFetch).not.toHaveBeenCalled();
        expect(httpsRequest).not.toHaveBeenCalled();
      },
    );

    it("refuses a name that resolves to a private address (DNS answer judged)", async () => {
      const res = await probe("https://agent.example.com/health", {
        dnsLookup: async () => ["10.0.0.7"],
      });

      expect(res.reachable).toBe(false);
      expect(globalFetch).not.toHaveBeenCalled();
      expect(httpsRequest).not.toHaveBeenCalled();
    });

    it("refuses a name when any one DNS answer is private (rebinding mix)", async () => {
      const res = await probe("https://agent.example.com/health", {
        dnsLookup: async () => [PUBLIC_IP, "169.254.169.254"],
      });

      expect(res.reachable).toBe(false);
      expect(globalFetch).not.toHaveBeenCalled();
      expect(httpsRequest).not.toHaveBeenCalled();
    });

    it("tells the caller nothing about why a destination was refused", async () => {
      const res = await probe("https://10.0.0.5/health", {});

      expect(res).toEqual({ reachable: false, detail: "Invalid endpoint" });
    });

    it("probes a public https endpoint through safeFetch, not the global fetch", async () => {
      const transport = jest.fn(async () => ({
        status: 200,
        headers: {},
        body: Buffer.from(""),
      }));

      const res = await probe("https://agent.example.com/health", {
        dnsLookup: async () => [PUBLIC_IP],
        transport: transport as unknown as SafeFetchTransport,
      });

      expect(res).toEqual({ reachable: true });
      expect(transport).toHaveBeenCalledTimes(1);
      expect(transport.mock.calls[0] as unknown[]).toEqual([
        "https://agent.example.com/health",
        expect.objectContaining({ method: "GET" }),
        expect.anything(),
      ]);
      expect(globalFetch).not.toHaveBeenCalled();
    });

    // CIT-862: the limits are written out here, not imported, so a change of
    // either value or dropping either one fails this test.
    it("gives the transport a 5 second time limit and a 64 KiB body cap", async () => {
      const transport = jest.fn(async () => ({
        status: 200,
        headers: {},
        body: Buffer.from(""),
      }));

      await probe("https://agent.example.com/health", {
        dnsLookup: async () => [PUBLIC_IP],
        transport: transport as unknown as SafeFetchTransport,
      });

      expect(transport).toHaveBeenCalledTimes(1);
      const deps = (transport.mock.calls[0] as unknown[])[2];
      expect(deps).toEqual(
        expect.objectContaining({ timeoutMs: 5000, maxBodyBytes: 65536 }),
      );
    });

    it("reports a non-2xx answer of a public endpoint with its status", async () => {
      const res = await probe("https://agent.example.com/health", {
        dnsLookup: async () => [PUBLIC_IP],
        transport: (async () => ({
          status: 503,
          headers: {},
          body: Buffer.from(""),
        })) as unknown as SafeFetchTransport,
      });

      expect(res.reachable).toBe(false);
      expect(res.detail).toContain("503");
    });

    it("connects to the address that was judged, never to the name", async () => {
      const seen: Array<{ hostname?: string; servername?: string }> = [];
      httpsRequest.mockImplementation(
        (opts: { hostname?: string; servername?: string }) => {
          seen.push({ hostname: opts.hostname, servername: opts.servername });
          throw new Error("stop before the network");
        },
      );

      const res = await probe("https://agent.example.com/health", {
        dnsLookup: async () => [PUBLIC_IP],
      });

      expect(res.reachable).toBe(false);
      expect(seen).toEqual([
        { hostname: PUBLIC_IP, servername: "agent.example.com" },
      ]);
      expect(globalFetch).not.toHaveBeenCalled();
    });
  },
);

describe("ECS load balancer endpoint (CIT-860)", () => {
  it("does not probe a load balancer name over plain http", async () => {
    const res = await viaEcsLb(
      "my-alb-123456.us-east-1.elb.amazonaws.com",
      "HTTP",
      { dnsLookup: async () => [PUBLIC_IP] },
    );

    expect(res.reachable).toBe(false);
    expect(globalFetch).not.toHaveBeenCalled();
    expect(httpsRequest).not.toHaveBeenCalled();
  });

  it("refuses a load balancer name that resolves to a private address", async () => {
    const res = await viaEcsLb(
      "internal-alb.us-east-1.elb.amazonaws.com",
      "HTTPS",
      {
        dnsLookup: async () => ["10.1.2.3"],
      },
    );

    expect(res.reachable).toBe(false);
    expect(globalFetch).not.toHaveBeenCalled();
    expect(httpsRequest).not.toHaveBeenCalled();
  });
});

describe("source guard (CIT-860)", () => {
  it("keeps the three adapters off the global fetch", () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const fs = require("fs") as typeof import("fs");
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const path = require("path") as typeof import("path");
    for (const file of [
      "ec2-source-adapter.ts",
      "ecs-source-adapter.ts",
      "eks-source-adapter.ts",
    ]) {
      const text = fs.readFileSync(path.join(__dirname, "..", file), "utf8");
      const code = text
        .split("\n")
        .filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line))
        .join("\n");
      expect(code).not.toMatch(/globalThis\.fetch/);
      expect(code).not.toMatch(/(^|[^.\w])fetch\(/);
    }
  });
});
