/**
 * ip-guard.test.ts — CIT-785: which resolved addresses the HTTP broker may
 * connect to. Everything that is not a public unicast address is refused.
 */
import { isPublicAddress, assertPublicAddresses } from "../ip-guard";

describe("isPublicAddress: IPv4", () => {
  test.each([
    ["8.8.8.8"],
    ["1.1.1.1"],
    ["93.184.216.34"],
    ["172.15.255.255"],
    ["172.32.0.1"],
    ["11.0.0.1"],
    ["100.63.255.255"],
    ["100.128.0.1"],
  ])("%s is public", (ip) => {
    expect(isPublicAddress(ip)).toBe(true);
  });

  test.each([
    ["0.0.0.0", "this network"],
    ["0.1.2.3", "this network"],
    ["10.0.0.1", "RFC 1918"],
    ["10.255.255.255", "RFC 1918"],
    ["100.64.0.1", "carrier-grade NAT"],
    ["100.127.255.255", "carrier-grade NAT"],
    ["127.0.0.1", "loopback"],
    ["127.255.255.254", "loopback"],
    ["169.254.169.254", "instance metadata"],
    ["169.254.170.2", "container credentials"],
    ["169.254.0.1", "link-local"],
    ["172.16.0.1", "RFC 1918"],
    ["172.31.255.255", "RFC 1918"],
    ["192.0.0.1", "IETF protocol assignments"],
    ["192.0.2.1", "documentation"],
    ["192.88.99.1", "6to4 relay"],
    ["192.168.1.1", "RFC 1918"],
    ["198.18.0.1", "benchmarking"],
    ["198.19.255.255", "benchmarking"],
    ["198.51.100.1", "documentation"],
    ["203.0.113.1", "documentation"],
    ["224.0.0.1", "multicast"],
    ["239.255.255.255", "multicast"],
    ["240.0.0.1", "reserved"],
    ["255.255.255.255", "broadcast"],
  ])("%s is refused (%s)", (ip) => {
    expect(isPublicAddress(ip)).toBe(false);
  });
});

describe("isPublicAddress: IPv6", () => {
  test.each([
    ["2606:4700:4700::1111"],
    ["2a00:1450:4001:81b::200e"],
    ["2001:4860:4860::8888"],
  ])("%s is public", (ip) => {
    expect(isPublicAddress(ip)).toBe(true);
  });

  test.each([
    ["::", "unspecified"],
    ["::1", "loopback"],
    ["0:0:0:0:0:0:0:1", "loopback, long form"],
    ["::ffff:10.0.0.1", "IPv4-mapped private"],
    ["::ffff:8.8.8.8", "IPv4-mapped public: still refused, fail closed"],
    ["::ffff:a9fe:a9fe", "IPv4-mapped metadata, hex form"],
    ["::10.0.0.1", "IPv4-compatible"],
    ["64:ff9b::a9fe:a9fe", "NAT64 of the metadata address"],
    ["64:ff9b:1::1", "local-use NAT64"],
    ["fe80::1", "link-local"],
    ["febf::1", "link-local"],
    ["fec0::1", "site-local"],
    ["fc00::1", "unique local"],
    ["fd00:ec2::254", "instance metadata over IPv6"],
    ["ff02::1", "multicast"],
    ["100::1", "discard-only"],
    ["2001::1", "Teredo"],
    ["2001:db8::1", "documentation"],
    ["2002:a9fe:a9fe::1", "6to4 of the metadata address"],
    ["3fff::1", "documentation"],
    ["4000::1", "outside 2000::/3"],
  ])("%s is refused (%s)", (ip) => {
    expect(isPublicAddress(ip)).toBe(false);
  });
});

describe("isPublicAddress: input that is not a plain address", () => {
  test.each([
    [""],
    ["localhost"],
    ["example.com"],
    ["1.2.3"],
    ["1.2.3.4.5"],
    ["256.1.1.1"],
    ["08.8.8.8"],
    ["0x7f.0.0.1"],
    ["2130706433"],
    ["8.8.8.8%eth0"],
    ["fe80::1%eth0"],
    ["[::1]"],
    ["::1::2"],
    [" 8.8.8.8"],
    ["8.8.8.8\n"],
  ])("%j is refused", (value) => {
    expect(isPublicAddress(value)).toBe(false);
  });

  test("a non-string is refused", () => {
    expect(isPublicAddress(undefined as unknown as string)).toBe(false);
    expect(isPublicAddress(null as unknown as string)).toBe(false);
    expect(isPublicAddress(8 as unknown as string)).toBe(false);
  });
});

describe("assertPublicAddresses", () => {
  test("returns the first address of a fully public answer", () => {
    expect(
      assertPublicAddresses([
        { address: "93.184.216.34", family: 4 },
        { address: "2606:2800:220:1::1", family: 6 },
      ]),
    ).toEqual({ address: "93.184.216.34", family: 4 });
  });

  test("prefers an IPv4 address when the answer has one", () => {
    expect(
      assertPublicAddresses([
        { address: "2606:2800:220:1::1", family: 6 },
        { address: "93.184.216.34", family: 4 },
      ]),
    ).toEqual({ address: "93.184.216.34", family: 4 });
  });

  test("uses the IPv6 address when it is the only kind", () => {
    expect(
      assertPublicAddresses([{ address: "2606:2800:220:1::1", family: 6 }]),
    ).toEqual({ address: "2606:2800:220:1::1", family: 6 });
  });

  test("refuses the whole answer when any one address is not public", () => {
    expect(() =>
      assertPublicAddresses([
        { address: "93.184.216.34", family: 4 },
        { address: "10.0.0.5", family: 4 },
      ]),
    ).toThrow(/target_blocked/);
  });

  test("refuses an empty answer", () => {
    expect(() => assertPublicAddresses([])).toThrow(/target_blocked/);
  });

  test("refuses an answer whose family disagrees with the address", () => {
    expect(() =>
      assertPublicAddresses([{ address: "93.184.216.34", family: 6 }]),
    ).toThrow(/target_blocked/);
  });
});
