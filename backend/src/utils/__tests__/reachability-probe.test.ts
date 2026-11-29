/**
 * Tests for the BACKEND-ONLY best-effort reachability probe (US-IMP-017b).
 *
 * The import-resolver Lambda runs OUTSIDE any customer VPC, so it can only
 * verify PUBLIC endpoints. Invariants pinned here:
 *   - classifyEndpointHost flags RFC1918 / loopback / link-local / internal DNS
 *     suffixes / AWS internal ALB DNS as 'private'; normal public DNS 'public'.
 *   - probeReachability is BEST-EFFORT and NEVER throws — a network error or a
 *     bounded AbortController timeout becomes { reachable:false } classified
 *     'unreachable'; a private host is 'unverifiable_private' WITHOUT a fetch;
 *     a missing/invalid endpoint is 'no_endpoint' WITHOUT a fetch; any HTTP
 *     response (even non-2xx) is 'reachable'.
 *   - the probe issues a plain GET and NEVER reads the response body (no
 *     body/secret exfiltration) and is bounded by an AbortController so a
 *     hanging endpoint cannot stall the Lambda.
 */
import { classifyEndpointHost, probeReachability } from "../reachability-probe";
import { UrlRejectedError } from "../url-safety";
import type { SafeFetchTransport, SafeResponse } from "../url-safety";

const publicLookup = jest.fn(async () => ["93.184.216.34"]);

function okTransport(status = 200): jest.Mock {
  return jest.fn(async (): Promise<SafeResponse> => ({
    status,
    headers: {},
    body: Buffer.from("SECRET-BODY"),
  }));
}

beforeEach(() => {
  publicLookup.mockClear();
});

describe("classifyEndpointHost", () => {
  it.each([
    "https://10.0.0.5/x", // 10.0.0.0/8
    "https://10.255.255.255",
    "https://0.0.0.0", // 0/8 "this network"
    "https://100.64.0.1", // 100.64/10 carrier-grade NAT
    "https://224.0.0.1", // multicast
    "https://[fd00::1]/", // IPv6 ULA fc00::/7
    "https://[fe80::1]/", // IPv6 link-local
    "https://[::ffff:127.0.0.1]/", // IPv4-mapped loopback
    "https://[::]/", // unspecified
    "https://172.16.0.1/y", // 172.16.0.0/12 lower bound
    "https://172.31.255.254",
    "https://192.168.1.1", // 192.168.0.0/16
    "https://127.0.0.1:8080", // 127.0.0.0/8 loopback
    "https://169.254.169.254/latest/meta-data", // link-local / IMDS
    "http://service.internal/health", // .internal suffix
    "http://db.local", // .local suffix
    "http://api.localhost:3000", // .localhost suffix
    "http://localhost:3000", // bare loopback name
    "http://internal-my-alb-1234567890.us-east-1.elb.amazonaws.com/x", // AWS internal ALB
  ])("classifies %s as private", (url) => {
    expect(classifyEndpointHost(url)).toBe("private");
  });

  it.each([
    "https://api.example.com/invoke",
    "https://agent.acme.io",
    "https://173.0.0.1", // public IP, not RFC1918
    "https://172.15.0.1", // just BELOW the 172.16/12 block
    "https://172.32.0.1", // just ABOVE the 172.16/12 block
    "https://192.167.0.1", // not 192.168
    "https://my-alb-123.us-east-1.elb.amazonaws.com", // public ELB (no internal- prefix)
  ])("classifies %s as public", (url) => {
    expect(classifyEndpointHost(url)).toBe("public");
  });
});

describe("probeReachability — classification rules", () => {
  it("public + any HTTP response (even non-2xx) -> reachable", async () => {
    const transport = okTransport(503);
    const result = await probeReachability("https://public.example.com", {
      lookup: publicLookup,
      transport,
    });
    expect(result.reachable).toBe(true);
    expect(result.classification).toBe("reachable");
    expect(result.detail).toBe("HTTP 503");
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("issues a plain GET through the injected transport with a bounded timeout", async () => {
    const transport = okTransport(204);
    await probeReachability("https://public.example.com", {
      lookup: publicLookup,
      transport,
      timeoutMs: 1234,
    });
    const [url, init, deps] = transport.mock.calls[0] as unknown as [
      string,
      { method?: string },
      { timeoutMs?: number },
    ];
    expect(url).toBe("https://public.example.com/");
    expect(init.method).toBe("GET");
    expect(deps.timeoutMs).toBe(1234);
  });

  it("never returns response body content", async () => {
    const result = await probeReachability("https://public.example.com", {
      lookup: publicLookup,
      transport: okTransport(200),
    });
    expect(JSON.stringify(result)).not.toContain("SECRET-BODY");
  });

  it("public + network error -> unreachable (never throws)", async () => {
    const transport = jest
      .fn()
      .mockRejectedValue(new Error("ECONNREFUSED")) as jest.Mock &
      SafeFetchTransport;
    const result = await probeReachability("https://public.example.com", {
      lookup: publicLookup,
      transport,
    });
    expect(result.reachable).toBe(false);
    expect(result.classification).toBe("unreachable");
    expect(result.detail).toBe("ECONNREFUSED");
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("a refused redirect -> unreachable with the rejection message", async () => {
    const transport = jest
      .fn()
      .mockRejectedValue(new UrlRejectedError("redirect refused"));
    const result = await probeReachability("https://public.example.com", {
      lookup: publicLookup,
      transport,
    });
    expect(result.reachable).toBe(false);
    expect(result.classification).toBe("unreachable");
  });

  it("a response whose body exceeds the cap is still reachable (a response was received)", async () => {
    const transport = jest
      .fn()
      .mockRejectedValue(
        new UrlRejectedError("response body exceeds max size"),
      );
    const result = await probeReachability("https://public.example.com", {
      lookup: publicLookup,
      transport,
    });
    expect(result.reachable).toBe(true);
    expect(result.classification).toBe("reachable");
  });

  it("private host -> unverifiable_private WITHOUT calling the transport", async () => {
    const transport = okTransport();
    const result = await probeReachability("https://10.1.2.3/invoke", {
      lookup: publicLookup,
      transport,
    });
    expect(result.reachable).toBe(false);
    expect(result.classification).toBe("unverifiable_private");
    expect(result.detail).toMatch(/VPC|PrivateLink|out of scope/i);
    expect(transport).not.toHaveBeenCalled();
  });

  it.each([
    "https://[fd00::1]/",
    "https://100.64.0.1/",
    "https://0.0.0.0/",
    "https://[::ffff:127.0.0.1]/",
  ])(
    "non-RFC1918 internal literal %s -> unverifiable_private WITHOUT a request",
    async (url) => {
      const transport = okTransport();
      const result = await probeReachability(url, {
        lookup: publicLookup,
        transport,
      });
      expect(result.classification).toBe("unverifiable_private");
      expect(transport).not.toHaveBeenCalled();
    },
  );

  it("a public hostname that resolves to a loopback address -> unverifiable_private, transport never called", async () => {
    const transport = okTransport();
    const lookup = jest.fn(async () => ["127.0.0.1"]);
    const result = await probeReachability("https://rebind.example.com", {
      lookup,
      transport,
    });
    expect(result.classification).toBe("unverifiable_private");
    expect(lookup).toHaveBeenCalledWith("rebind.example.com");
    expect(transport).not.toHaveBeenCalled();
  });

  it("a hostname with any private address among several -> unverifiable_private", async () => {
    const transport = okTransport();
    const lookup = jest.fn(async () => ["93.184.216.34", "10.0.0.7"]);
    const result = await probeReachability("https://mixed.example.com", {
      lookup,
      transport,
    });
    expect(result.classification).toBe("unverifiable_private");
    expect(transport).not.toHaveBeenCalled();
  });

  it("plain http:// endpoint is not probed -> unverifiable_private", async () => {
    const transport = okTransport();
    const result = await probeReachability("http://public.example.com", {
      lookup: publicLookup,
      transport,
    });
    expect(result.reachable).toBe(false);
    expect(result.classification).toBe("unverifiable_private");
    expect(result.detail).toMatch(/plain-HTTP/);
    expect(transport).not.toHaveBeenCalled();
  });

  it.each([undefined, "", "   "])(
    "missing endpoint (%p) -> no_endpoint WITHOUT a request",
    async (bad) => {
      const transport = okTransport();
      const result = await probeReachability(bad as unknown as string, {
        lookup: publicLookup,
        transport,
      });
      expect(result.reachable).toBe(false);
      expect(result.classification).toBe("no_endpoint");
      expect(transport).not.toHaveBeenCalled();
    },
  );

  it.each(["not a url", "ftp://x", "arn:aws:lambda:us-east-1:1:function:f"])(
    "invalid / non-http endpoint (%s) -> no_endpoint WITHOUT a request",
    async (bad) => {
      const transport = okTransport();
      const result = await probeReachability(bad, {
        lookup: publicLookup,
        transport,
      });
      expect(result.classification).toBe("no_endpoint");
      expect(transport).not.toHaveBeenCalled();
    },
  );
});
