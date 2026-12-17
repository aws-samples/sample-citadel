/**
 * CIT-858: url-safety's classifier no longer calls an address public that the
 * destination validator refuses, so every safeFetch caller gains the ranges
 * and the IPv6 forms the old classifier missed. The agreement test pins the
 * three guards (url-safety, destination-guard, the HTTP broker's ip-guard) to
 * one verdict on a shared corpus.
 */
import {
  classifyIp,
  parsePublicHttpsUrl,
  resolveAndPin,
  UrlRejectedError,
} from "../url-safety";
import { isPublicIp } from "../destination-guard";
import { isPublicAddress as brokerIsPublic } from "../../capabilities/http/ip-guard";

const NOT_PUBLIC = [
  // IPv6 forms the old classifier passed as public
  "0:0:0:0:0:ffff:127.0.0.1",
  "0000:0000:0000:0000:0000:ffff:7f00:0001",
  "::127.0.0.1",
  "64:ff9b::7f00:1",
  "64:ff9b::a9fe:a9fe",
  "::ffff:0:127.0.0.1",
  "2002:7f00:1::",
  "ff00::1",
  "ff02::1",
  "2001:db8::1",
  "2001::1",
  "fd00:ec2::254",
  // IPv4 ranges the old classifier passed as public
  "192.0.0.1",
  "192.0.2.1",
  "192.88.99.1",
  "198.18.0.1",
  "198.19.255.255",
  "198.51.100.1",
  "203.0.113.1",
  // already refused before
  "127.0.0.1",
  "10.0.0.1",
  "169.254.169.254",
  "::1",
  "::",
  "fe80::1",
  "fc00::1",
];

const PUBLIC = [
  "8.8.8.8",
  "1.1.1.1",
  "93.184.216.34",
  "192.0.1.1",
  "198.17.255.255",
  "198.20.0.1",
  "2606:4700:4700::1111",
  "2600:1f18::1",
  "2a00:1450:4009:81f::200e",
];

describe("classifyIp after CIT-858", () => {
  it.each(NOT_PUBLIC)("does not call %s public", (ip) => {
    expect(classifyIp(ip)).not.toBe("public");
    if (ip.includes(":")) expect(classifyIp(`[${ip}]`)).not.toBe("public");
  });

  it.each(PUBLIC)("still calls %s public", (ip) => {
    expect(classifyIp(ip)).toBe("public");
  });

  it("keeps the specific labels it already had", () => {
    expect(classifyIp("127.0.0.1")).toBe("loopback");
    expect(classifyIp("169.254.169.254")).toBe("metadata");
    expect(classifyIp("10.0.0.1")).toBe("private");
    expect(classifyIp("fe80::1")).toBe("link-local");
    expect(classifyIp("0:0:0:0:0:ffff:a9fe:a9fe")).toBe("metadata");
  });

  it("treats a zone id on an IPv6 literal as not public", () => {
    expect(classifyIp("fe80::1%eth0")).not.toBe("public");
  });

  it("still leaves a name for the caller to decide", () => {
    expect(classifyIp("example.com")).toBe("public");
  });
});

describe("url-safety entry points use the stricter verdict", () => {
  it("parsePublicHttpsUrl refuses the documentation and benchmarking blocks", () => {
    for (const host of [
      "192.0.2.1",
      "198.18.0.1",
      "203.0.113.1",
      "198.51.100.9",
    ]) {
      expect(() => parsePublicHttpsUrl(`https://${host}/x`)).toThrow(
        UrlRejectedError,
      );
    }
  });

  it("parsePublicHttpsUrl refuses NAT64, 6to4 and multicast IPv6 literals", () => {
    for (const host of ["[64:ff9b::7f00:1]", "[2002:7f00:1::]", "[ff02::1]"]) {
      expect(() => parsePublicHttpsUrl(`https://${host}/x`)).toThrow(
        UrlRejectedError,
      );
    }
  });

  it("parsePublicHttpsUrl still admits a public literal and a name", () => {
    expect(parsePublicHttpsUrl("https://93.184.216.34/x").hostname).toBe(
      "93.184.216.34",
    );
    expect(parsePublicHttpsUrl("https://example.com/x").hostname).toBe(
      "example.com",
    );
  });

  it("resolveAndPin refuses an answer in a range the old classifier passed", async () => {
    for (const answer of [
      "198.18.0.1",
      "0:0:0:0:0:ffff:127.0.0.1",
      "64:ff9b::7f00:1",
      "ff02::1",
    ]) {
      await expect(
        resolveAndPin(new URL("https://x.example.com"), {
          lookup: async () => [answer],
        }),
      ).rejects.toBeInstanceOf(UrlRejectedError);
    }
  });
});

describe("one verdict across url-safety, destination-guard and the broker", () => {
  it.each([...NOT_PUBLIC, ...PUBLIC])("agrees on %s", (ip) => {
    const expected = PUBLIC.includes(ip);
    expect(classifyIp(ip) === "public").toBe(expected);
    expect(isPublicIp(ip)).toBe(expected);
    expect(brokerIsPublic(ip)).toBe(expected);
  });

  it("agrees on every IPv4 range edge", () => {
    const edges = [
      "0.0.0.0",
      "0.255.255.255",
      "1.0.0.0",
      "9.255.255.255",
      "10.0.0.0",
      "10.255.255.255",
      "11.0.0.0",
      "100.63.255.255",
      "100.64.0.0",
      "100.127.255.255",
      "100.128.0.0",
      "126.255.255.255",
      "127.0.0.0",
      "127.255.255.255",
      "128.0.0.0",
      "169.253.255.255",
      "169.254.0.0",
      "169.254.255.255",
      "169.255.0.0",
      "172.15.255.255",
      "172.16.0.0",
      "172.31.255.255",
      "172.32.0.0",
      "192.0.0.0",
      "192.0.0.255",
      "192.0.1.0",
      "192.0.2.0",
      "192.0.2.255",
      "192.0.3.0",
      "192.88.98.255",
      "192.88.99.0",
      "192.88.99.255",
      "192.88.100.0",
      "192.167.255.255",
      "192.168.0.0",
      "192.168.255.255",
      "192.169.0.0",
      "198.17.255.255",
      "198.18.0.0",
      "198.19.255.255",
      "198.20.0.0",
      "198.51.99.255",
      "198.51.100.0",
      "198.51.100.255",
      "198.51.101.0",
      "203.0.112.255",
      "203.0.113.0",
      "203.0.113.255",
      "203.0.114.0",
      "223.255.255.255",
      "224.0.0.0",
      "239.255.255.255",
      "240.0.0.0",
      "255.255.255.255",
    ];
    for (const ip of edges) {
      expect({ ip, v: isPublicIp(ip) }).toEqual({ ip, v: brokerIsPublic(ip) });
      expect({ ip, v: classifyIp(ip) === "public" }).toEqual({
        ip,
        v: brokerIsPublic(ip),
      });
    }
  });
});
