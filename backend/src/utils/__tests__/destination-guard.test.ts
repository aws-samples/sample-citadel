/**
 * CIT-858: the shared destination validator for caller-supplied hosts that a
 * data-store connection test connects to.
 *
 * The deny tables below are written out in full on purpose (not imported from
 * the module): removing a range from the module must fail a test here.
 */
import * as net from "net";
import {
  DestinationRefusedError,
  parseEgressAllowlist,
  validateDestination,
  validateMongoUri,
  validateNamedDestination,
  probeTcp,
  type EgressAllowlist,
} from "../destination-guard";

const PUBLIC_IP = "93.184.216.34";
const publicLookup = async () => [PUBLIC_IP];

function allow(entries: unknown[]): EgressAllowlist {
  const parsed = parseEgressAllowlist(JSON.stringify(entries));
  expect(parsed.error).toBeUndefined();
  return parsed.allowlist;
}

async function refused(
  host: unknown,
  port: unknown = 5432,
  opts: Parameters<typeof validateDestination>[2] = {},
): Promise<void> {
  await expect(
    validateDestination(host, port, { lookup: publicLookup, ...opts }),
  ).rejects.toBeInstanceOf(DestinationRefusedError);
}

async function admitted(
  host: unknown,
  port: unknown = 5432,
  opts: Parameters<typeof validateDestination>[2] = {},
) {
  return validateDestination(host, port, { lookup: publicLookup, ...opts });
}

/** [first, last] address of every range that no caller may reach. */
const NEVER_REACHABLE_V4: Array<[string, string, string]> = [
  ["0.0.0.0", "0.255.255.255", "0/8"],
  ["127.0.0.0", "127.255.255.255", "127/8"],
  ["169.254.0.0", "169.254.255.255", "169.254/16"],
  ["192.0.0.0", "192.0.0.255", "192.0.0/24"],
  ["192.0.2.0", "192.0.2.255", "192.0.2/24"],
  ["192.88.99.0", "192.88.99.255", "192.88.99/24"],
  ["198.18.0.0", "198.19.255.255", "198.18/15"],
  ["198.51.100.0", "198.51.100.255", "198.51.100/24"],
  ["203.0.113.0", "203.0.113.255", "203.0.113/24"],
  ["224.0.0.0", "239.255.255.255", "224/4"],
  ["240.0.0.0", "255.255.255.255", "240/4"],
];

/** Ranges an operator allowlist entry can admit, and nothing else. */
const ADMISSIBLE_V4: Array<[string, string, string]> = [
  ["10.0.0.0", "10.255.255.255", "10/8"],
  ["100.64.0.0", "100.127.255.255", "100.64/10"],
  ["172.16.0.0", "172.31.255.255", "172.16/12"],
  ["192.168.0.0", "192.168.255.255", "192.168/16"],
];

/** The address just before and just after each range above is public. */
const PUBLIC_NEIGHBOURS_V4 = [
  "9.255.255.255",
  "11.0.0.0",
  "100.63.255.255",
  "100.128.0.0",
  "126.255.255.255",
  "128.0.0.0",
  "169.253.255.255",
  "169.255.0.0",
  "172.15.255.255",
  "172.32.0.0",
  "192.0.1.0",
  "192.0.3.0",
  "192.88.98.255",
  "192.88.100.0",
  "192.167.255.255",
  "192.169.0.0",
  "198.17.255.255",
  "198.20.0.0",
  "198.51.99.255",
  "198.51.101.0",
  "203.0.112.255",
  "203.0.114.0",
  "223.255.255.255",
  "1.1.1.1",
  "8.8.8.8",
  PUBLIC_IP,
];

describe("validateDestination: IPv4 literals", () => {
  for (const [first, last, label] of NEVER_REACHABLE_V4) {
    it(`refuses ${label} (${first} and ${last})`, async () => {
      await refused(first);
      await refused(last);
    });
    it(`refuses ${label} even when the allowlist lists it`, async () => {
      const list = allow([{ cidr: `${first}/32`, ports: [5432] }]);
      await refused(first, 5432, { allowlist: list });
      await refused(last, 5432, {
        allowlist: allow([{ cidr: "0.0.0.0/0", ports: [5432] }]),
      });
    });
  }

  for (const [first, last, label] of ADMISSIBLE_V4) {
    it(`refuses ${label} (${first} and ${last}) without an allowlist`, async () => {
      await refused(first);
      await refused(last);
    });
  }

  for (const ip of PUBLIC_NEIGHBOURS_V4) {
    it(`admits the public address ${ip}`, async () => {
      const dest = await admitted(ip);
      expect(dest.address).toBe(ip);
    });
  }

  it("refuses the cloud metadata and container credential addresses", async () => {
    await refused("169.254.169.254");
    await refused("169.254.170.2");
  });
});

describe("validateDestination: IPv6 literals", () => {
  const DENIED_V6 = [
    "::",
    "::1",
    "fe80::1",
    "febf:ffff::1",
    "ff00::1",
    "ff02::1",
    "fd00:ec2::254",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "0:0:0:0:0:ffff:127.0.0.1",
    "0000:0000:0000:0000:0000:ffff:7f00:0001",
    "0:0:0:0:0:ffff:7f00:1",
    "::ffff:169.254.169.254",
    "::ffff:a9fe:a9fe",
    "::ffff:10.0.0.1",
    "::ffff:93.184.216.34",
    "::127.0.0.1",
    "::0:127.0.0.1",
    "::ffff:0:127.0.0.1",
    "64:ff9b::7f00:1",
    "64:ff9b::a9fe:a9fe",
    "64:ff9b::127.0.0.1",
    "64:ff9b:1::1",
    "2002:7f00:1::",
    "2002:a9fe:a9fe::1",
    "2001::1",
    "2001:0:4136:e378:8000:63bf:3fff:fdd2",
    "2001:db8::1",
    "2001:10::1",
    "2001:20::1",
    "3fff::1",
    "3fff:fff:ffff::1",
    "1fff:ffff::1",
    "100::1",
  ];
  for (const ip of DENIED_V6) {
    it(`refuses ${ip}`, async () => {
      await refused(ip);
      await refused(`[${ip}]`);
    });
  }

  it("refuses the ULA range without an allowlist, including fc00::/7 edges", async () => {
    await refused("fc00::");
    await refused("fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff");
    await refused("fd12:3456::1");
  });

  it("refuses a zone id", async () => {
    await refused("fe80::1%eth0");
    await refused("[fe80::1%25eth0]");
    await refused("2606:4700:4700::1111%eth0");
  });

  const PUBLIC_V6 = [
    "2606:4700:4700::1111",
    "2a00:1450:4009:81f::200e",
    "2000::1",
    "3fff:1000::1",
    "2001:4860:4860::8888",
  ];
  for (const ip of PUBLIC_V6) {
    it(`admits the public address ${ip}`, async () => {
      const dest = await admitted(ip);
      expect(dest.family).toBe(6);
      expect(dest.address).toBe(ip);
    });
  }

  it("admits a bracketed public IPv6 literal and connects to the bare address", async () => {
    const dest = await admitted("[2606:4700:4700::1111]");
    expect(dest.address).toBe("2606:4700:4700::1111");
  });

  it("admits a public IPv6 address that ends in a dotted IPv4 tail", async () => {
    const dest = await admitted("2606:4700:4700::1.2.3.4");
    expect(dest.address).toBe("2606:4700:4700::1.2.3.4");
  });

  // CIT-862: a dotted tail is a valid piece only as the last piece of the
  // address. If the parser took a dotted piece in the middle, each of these
  // would read as a public address (2606:4700::/32 is in 2000::/3) and be
  // admitted instead of refused.
  it.each([
    ["a dotted piece in the middle, eight words", "2606:4700:1.2.3.4:2:3:4:5"],
    ["a dotted piece in the middle, after one group", "2606:1.2.3.4:2:3:4:5:6"],
    ["a dotted piece before a ::", "2606:4700:1.2.3.4::1"],
    ["a dotted piece after the :: but not last", "2606:4700::1.2.3.4:5"],
    ["two dotted pieces", "2606:4700:1.2.3.4:5.6.7.8"],
  ])("refuses %s", async (_label, host) => {
    await refused(host);
    await refused(`[${host}]`);
  });
});

describe("validateDestination: host normalisation", () => {
  const NUMERIC_FORMS = [
    "2130706433", // decimal 127.0.0.1
    "0x7f000001",
    "0x7f.1",
    "0177.0.0.1",
    // octal integer form of 127.0.0.1, built so no 12-digit run sits in the source
    ["0177", "00000001"].join(""),
    "127.1",
    "127.0.1",
    "0x7f.0.0.1",
    "1.1", // short form of a public address is refused too
    "16909060", // decimal form of a public address is refused too
    "010.0.0.1",
    "169.254.43518", // 169.254.169.254
    "2852039166",
  ];
  for (const form of NUMERIC_FORMS) {
    it(`refuses the numeric form ${form}`, async () => {
      await refused(form);
    });
  }

  it("refuses a trailing-dot literal of a denied address", async () => {
    await refused("127.0.0.1.");
    await refused("10.0.0.1.");
  });

  it.each([
    ["userinfo", "user@127.0.0.1"],
    ["userinfo and public name", "evil@example.com"],
    ["a port inside the host", "example.com:5432"],
    ["a port after an IPv4 literal", "93.184.216.34:5432"],
    ["a path", "example.com/x"],
    ["a query", "example.com?x=1"],
    ["a fragment", "example.com#x"],
    ["a backslash", "example.com\\@127.0.0.1"],
    ["a space", "exa mple.com"],
    ["a tab", "exam\tple.com"],
    ["a newline", "example.com\n127.0.0.1"],
    ["a wildcard", "*.example.com"],
    ["an empty label", "a..example.com"],
    ["a leading dot", ".example.com"],
    ["a percent escape", "example%2ecom"],
    ["a scheme", "https://example.com"],
    ["an empty string", ""],
    ["only spaces", "   "],
    ["a label over 63 characters", `${"a".repeat(64)}.example.com`],
    ["a name over 253 characters", `${"a".repeat(60)}.`.repeat(5) + "com"],
    ["a numeric last label", "example.123"],
    ["a null byte", "example.com\0"],
    ["a bracketed name", "[example.com]"],
    ["an unclosed bracket", "[2606:4700:4700::1111"],
    ["too many colons", "2606:4700:4700::1111::1"],
    ["a non-string", 12345],
    ["null", null],
    ["an object", { toString: () => "example.com" }],
  ])("refuses %s", async (_label, host) => {
    await refused(host);
  });

  it("trims surrounding whitespace, as a pasted host often carries it", async () => {
    const lookup = jest.fn(async () => [PUBLIC_IP]);
    const dest = await validateDestination("  db.example.com\t", 5432, {
      lookup,
    });
    expect(dest.host).toBe("db.example.com");
    expect(lookup).toHaveBeenCalledWith("db.example.com");
  });

  it("lowercases the name and removes one trailing dot before the lookup", async () => {
    const lookup = jest.fn(async () => [PUBLIC_IP]);
    const dest = await validateDestination("DB.Example.COM.", 5432, { lookup });
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(lookup).toHaveBeenCalledWith("db.example.com");
    expect(dest.host).toBe("db.example.com");
  });

  it("converts an internationalised name to ASCII", async () => {
    const lookup = jest.fn(async () => [PUBLIC_IP]);
    await validateDestination("bücher.example", 5432, { lookup });
    expect(lookup).toHaveBeenCalledWith("xn--bcher-kva.example");
  });
});

// CIT-862: an SDK that connects by name (Databricks, Snowflake) takes a bare DNS
// name only. A public IP literal passes validateDestination, so the name check
// in validateNamedDestination is the only thing that refuses it.
describe("validateNamedDestination: a bare DNS name only", () => {
  it.each([
    ["a public IPv4 literal", PUBLIC_IP],
    ["a public IPv6 literal", "2606:4700:4700::1111"],
    ["a bracketed public IPv6 literal", "[2606:4700:4700::1111]"],
  ])("refuses %s that validateDestination admits", async (_label, host) => {
    expect((await admitted(host)).address).toBeDefined();
    await expect(
      validateNamedDestination(host, 443, { lookup: publicLookup }),
    ).rejects.toBeInstanceOf(DestinationRefusedError);
  });

  it("admits a public name and returns the name as the host", async () => {
    const dest = await validateNamedDestination("ws.example.com", 443, {
      lookup: publicLookup,
    });
    expect(dest.host).toBe("ws.example.com");
  });
});

describe("validateDestination: ports", () => {
  it.each([[0], [-1], [65536], [1.5], [NaN], [Infinity], ["abc"], ["0x1f90"]])(
    "refuses port %p",
    async (port) => {
      await refused("example.com", port);
    },
  );
  it.each([[undefined], [null], [{}], [[5432]], [true]])(
    "refuses a non-number port %p",
    async (port) => {
      await expect(
        validateDestination("example.com", port, { lookup: publicLookup }),
      ).rejects.toBeInstanceOf(DestinationRefusedError);
    },
  );

  it("accepts a port as a number or as a string of digits (the console sends strings)", async () => {
    expect((await admitted("example.com", 5432)).port).toBe(5432);
    expect((await admitted("example.com", "5432")).port).toBe(5432);
    expect((await admitted("example.com", 1)).port).toBe(1);
    expect((await admitted("example.com", 65535)).port).toBe(65535);
  });

  it("refuses a padded or signed digit string", async () => {
    await refused("example.com", " 5432");
    await refused("example.com", "+5432");
    await refused("example.com", "5432 ");
    await refused("example.com", "54321234");
  });
});

describe("validateDestination: DNS answers", () => {
  it("connects to the validated address of a public name", async () => {
    const dest = await admitted("db.example.com", 5432);
    expect(dest).toMatchObject({
      address: PUBLIC_IP,
      family: 4,
      host: "db.example.com",
      port: 5432,
    });
  });

  for (const [first, last, label] of [
    ...NEVER_REACHABLE_V4,
    ...ADMISSIBLE_V4,
  ]) {
    it(`refuses a name that resolves to ${label}`, async () => {
      await refused("evil.example.com", 5432, { lookup: async () => [first] });
      await refused("evil.example.com", 5432, { lookup: async () => [last] });
    });
  }

  it.each([
    "0:0:0:0:0:ffff:127.0.0.1",
    "::ffff:7f00:1",
    "64:ff9b::7f00:1",
    "2002:7f00:1::",
    "fd00:ec2::254",
    "::1",
    "fe80::1",
  ])("refuses a name that resolves to %s", async (answer) => {
    await refused("evil.example.com", 5432, { lookup: async () => [answer] });
  });

  it("refuses the whole answer when one address is private", async () => {
    await refused("mixed.example.com", 5432, {
      lookup: async () => [PUBLIC_IP, "10.0.0.1"],
    });
    await refused("mixed.example.com", 5432, {
      lookup: async () => ["10.0.0.1", PUBLIC_IP],
    });
    await refused("mixed.example.com", 5432, {
      lookup: async () => [PUBLIC_IP, "::1"],
    });
  });

  it("refuses an empty answer, a failed lookup and a malformed answer", async () => {
    await refused("none.example.com", 5432, { lookup: async () => [] });
    await refused("none.example.com", 5432, {
      lookup: async () => {
        throw new Error("ENOTFOUND");
      },
    });
    await refused("odd.example.com", 5432, {
      lookup: async () => ["not-an-address"],
    });
    await refused("odd.example.com", 5432, {
      lookup: async () => ["010.0.0.1"],
    });
    await refused("odd.example.com", 5432, {
      lookup: async () => ["2130706433"],
    });
  });

  it("does not leak the denied class or the answer in the error", async () => {
    const err = await validateDestination("evil.example.com", 5432, {
      lookup: async () => ["169.254.169.254"],
    }).catch((e) => e as DestinationRefusedError);
    expect(err).toBeInstanceOf(DestinationRefusedError);
    expect((err as Error).message).toBe("Destination refused");
    expect((err as Error).message).not.toMatch(/169|metadata|link/i);
  });

  it("prefers an IPv4 answer and keeps the first of each family", async () => {
    const dest = await validateDestination("dual.example.com", 5432, {
      lookup: async () => ["2606:4700:4700::1111", "8.8.8.8", "8.8.4.4"],
    });
    expect(dest.address).toBe("8.8.8.8");
  });

  it("gives up when the lookup never answers", async () => {
    jest.useFakeTimers();
    try {
      const pending = validateDestination("slow.example.com", 5432, {
        lookup: () => new Promise<string[]>(() => undefined),
        timeoutMs: 1000,
      });
      const assertion = expect(pending).rejects.toBeInstanceOf(
        DestinationRefusedError,
      );
      await jest.advanceTimersByTimeAsync(1500);
      await assertion;
    } finally {
      jest.useRealTimers();
    }
  });
});

describe("validateDestination: DNS rebinding", () => {
  it("looks the name up once and uses the first answer", async () => {
    const answers = [[PUBLIC_IP], ["127.0.0.1"], ["169.254.169.254"]];
    let calls = 0;
    const lookup = jest.fn(async () => answers[Math.min(calls++, 2)]);
    const dest = await validateDestination("rebind.example.com", 5432, {
      lookup,
    });
    expect(dest.address).toBe(PUBLIC_IP);
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it("refuses an answer that mixes public and private addresses", async () => {
    await refused("rebind.example.com", 5432, {
      lookup: async () => [PUBLIC_IP, "127.0.0.1"],
    });
  });
});

describe("egress allowlist: parsing", () => {
  it("is empty by default", () => {
    expect(parseEgressAllowlist(undefined)).toEqual({
      allowlist: { entries: [] },
    });
    expect(parseEgressAllowlist("").allowlist.entries).toEqual([]);
    expect(parseEgressAllowlist("   ").allowlist.entries).toEqual([]);
    expect(parseEgressAllowlist("[]").allowlist.entries).toEqual([]);
  });

  it.each([
    ["not json", "{"],
    ["not an array", '{"host":"db.corp.example","ports":[5432]}'],
    ["an entry that is not an object", "[1]"],
    ["an entry with neither host nor cidr", '[{"ports":[5432]}]'],
    [
      "an entry with both",
      '[{"host":"a.example","cidr":"10.0.0.0/8","ports":[1]}]',
    ],
    ["an entry without ports", '[{"host":"db.corp.example"}]'],
    ["empty ports", '[{"host":"db.corp.example","ports":[]}]'],
    ["a port of 0", '[{"host":"db.corp.example","ports":[0]}]'],
    ["a port above 65535", '[{"host":"db.corp.example","ports":[65536]}]'],
    ["a string port", '[{"host":"db.corp.example","ports":["5432"]}]'],
    ["a wildcard host", '[{"host":"*.corp.example","ports":[5432]}]'],
    ["an IP literal as a host", '[{"host":"10.0.0.5","ports":[5432]}]'],
    ["a host with a port", '[{"host":"db.corp.example:5432","ports":[5432]}]'],
    ["a cidr without bits", '[{"cidr":"10.0.0.0","ports":[5432]}]'],
    ["a cidr with bits above 32", '[{"cidr":"10.0.0.0/33","ports":[5432]}]'],
    ["a cidr with host bits set", '[{"cidr":"10.0.0.1/24","ports":[5432]}]'],
    ["a cidr with a name", '[{"cidr":"db.corp.example/24","ports":[5432]}]'],
    [
      "an unknown key",
      '[{"host":"db.corp.example","ports":[5432],"any":true}]',
    ],
    [
      "more than 100 entries",
      JSON.stringify(Array(101).fill({ host: "a.example", ports: [1] })),
    ],
    [
      "more than 2000 characters",
      JSON.stringify([
        {
          host: `${"a".repeat(60)}.example`,
          ports: Array.from({ length: 400 }, (_, i) => 1000 + i),
        },
      ]),
    ],
  ])("fails closed on %s", (_label, raw) => {
    const parsed = parseEgressAllowlist(raw);
    expect(parsed.allowlist.entries).toEqual([]);
    expect(typeof parsed.error).toBe("string");
  });

  it("fails closed as a whole when one entry is invalid", () => {
    const parsed = parseEgressAllowlist(
      '[{"host":"db.corp.example","ports":[5432]},{"cidr":"10.0.0.0/99","ports":[1]}]',
    );
    expect(parsed.allowlist.entries).toEqual([]);
    expect(parsed.error).toBeDefined();
  });

  it("accepts host and cidr entries, case-folds the host", () => {
    const parsed = parseEgressAllowlist(
      JSON.stringify([
        { host: "DB.Corp.Example.", ports: [5432] },
        { cidr: "10.20.0.0/24", ports: [5432, 6379] },
        { cidr: "fd12:3456::/32", ports: [5432] },
      ]),
    );
    expect(parsed.error).toBeUndefined();
    expect(parsed.allowlist.entries).toHaveLength(3);
  });
});

describe("egress allowlist: admitting a private destination", () => {
  const hostList = () => allow([{ host: "db.corp.example", ports: [5432] }]);
  const privateLookup = async () => ["10.20.0.5"];

  it("admits a listed host on a listed port when it resolves into an admissible range", async () => {
    const dest = await validateDestination("db.corp.example", 5432, {
      lookup: privateLookup,
      allowlist: hostList(),
    });
    expect(dest.address).toBe("10.20.0.5");
  });

  it("refuses the same host on another port", async () => {
    await refused("db.corp.example", 5433, {
      lookup: privateLookup,
      allowlist: hostList(),
    });
  });

  it("refuses an unlisted host that resolves to the same address", async () => {
    await refused("other.corp.example", 5432, {
      lookup: privateLookup,
      allowlist: hostList(),
    });
  });

  it.each([
    "evil-db.corp.example",
    "xdb.corp.example",
    "db.corp.example.evil.com",
    "sub.db.corp.example",
    "db.corp.examplee",
    "corp.example",
    "db-corp.example",
  ])("refuses %s (no substring, suffix or prefix match)", async (name) => {
    await refused(name, 5432, { lookup: privateLookup, allowlist: hostList() });
  });

  it("matches the host case-insensitively and ignoring one trailing dot", async () => {
    const dest = await validateDestination("DB.CORP.EXAMPLE.", 5432, {
      lookup: privateLookup,
      allowlist: hostList(),
    });
    expect(dest.address).toBe("10.20.0.5");
  });

  it("refuses a listed host when one answer is outside every admitted range", async () => {
    await refused("db.corp.example", 5432, {
      lookup: async () => ["10.20.0.5", "127.0.0.1"],
      allowlist: hostList(),
    });
    await refused("db.corp.example", 5432, {
      lookup: async () => ["10.20.0.5", "169.254.169.254"],
      allowlist: hostList(),
    });
    await refused("db.corp.example", 5432, {
      lookup: async () => ["10.20.0.5", "198.18.0.1"],
      allowlist: hostList(),
    });
  });

  it("lets a listed host resolve to public and admissible addresses together", async () => {
    const dest = await validateDestination("db.corp.example", 5432, {
      lookup: async () => ["10.20.0.5", PUBLIC_IP],
      allowlist: hostList(),
    });
    expect(dest.address).toBe("10.20.0.5");
  });

  const cidrList = () => allow([{ cidr: "10.20.0.0/24", ports: [5432, 6379] }]);

  it("admits an IP literal inside a listed cidr on a listed port", async () => {
    expect(
      (await admitted("10.20.0.255", 5432, { allowlist: cidrList() })).address,
    ).toBe("10.20.0.255");
    expect(
      (await admitted("10.20.0.0", 6379, { allowlist: cidrList() })).address,
    ).toBe("10.20.0.0");
  });

  it("refuses the neighbours of a cidr and an unlisted port", async () => {
    await refused("10.19.255.255", 5432, { allowlist: cidrList() });
    await refused("10.20.1.0", 5432, { allowlist: cidrList() });
    await refused("10.20.0.5", 22, { allowlist: cidrList() });
  });

  it("admits a name that resolves into a listed cidr", async () => {
    const dest = await validateDestination("any.example.com", 6379, {
      lookup: async () => ["10.20.0.9"],
      allowlist: cidrList(),
    });
    expect(dest.address).toBe("10.20.0.9");
  });

  it("matches a cidr by prefix bits, not by text", async () => {
    const list = allow([{ cidr: "10.2.0.0/16", ports: [5432] }]);
    await refused("10.20.0.5", 5432, { allowlist: list });
    expect(
      (await admitted("10.2.9.9", 5432, { allowlist: list })).address,
    ).toBe("10.2.9.9");
  });

  it("admits a /32 for one private address only", async () => {
    const list = allow([{ cidr: "192.168.1.10/32", ports: [3306] }]);
    expect(
      (await admitted("192.168.1.10", 3306, { allowlist: list })).address,
    ).toBe("192.168.1.10");
    await refused("192.168.1.11", 3306, { allowlist: list });
  });

  it("admits CGNAT and ULA ranges when listed", async () => {
    const list = allow([
      { cidr: "100.64.0.0/10", ports: [5432] },
      { cidr: "fd12:3456::/32", ports: [5432] },
    ]);
    expect(
      (await admitted("100.100.1.1", 5432, { allowlist: list })).address,
    ).toBe("100.100.1.1");
    expect(
      (await admitted("fd12:3456::7", 5432, { allowlist: list })).address,
    ).toBe("fd12:3456::7");
    await refused("fd12:3457::7", 5432, { allowlist: list });
  });

  it("never lets a cidr of one family admit an address of the other", async () => {
    // 252.0.0.0/7 and fc00::/7 share their leading bits: a byte-prefix compare
    // across families would match.
    const v4Entry = allow([{ cidr: "252.0.0.0/7", ports: [5432] }]);
    await refused("fc00::1", 5432, { allowlist: v4Entry });
    await refused("fd12:3456::1", 5432, { allowlist: v4Entry });
    const v6Entry = allow([{ cidr: "a00::/8", ports: [5432] }]);
    await refused("10.0.0.1", 5432, { allowlist: v6Entry });
  });

  it("never admits a floor address, whatever the entry says", async () => {
    const list = allow([
      { cidr: "0.0.0.0/0", ports: [5432] },
      { cidr: "::/0", ports: [5432] },
      { cidr: "fc00::/7", ports: [5432] },
      { cidr: "fd00:ec2::/32", ports: [5432] },
    ]);
    for (const ip of [
      "0.0.0.1",
      "127.0.0.1",
      "169.254.169.254",
      "224.0.0.1",
      "255.255.255.255",
      "::",
      "::1",
      "fe80::1",
      "ff02::1",
      "fd00:ec2::254",
      "::ffff:127.0.0.1",
      "0:0:0:0:0:ffff:127.0.0.1",
      "::ffff:10.0.0.1",
      "64:ff9b::7f00:1",
    ]) {
      await refused(ip, 5432, { allowlist: list });
    }
    await refused("evil.example.com", 5432, {
      lookup: async () => ["127.0.0.1"],
      allowlist: allow([{ host: "evil.example.com", ports: [5432] }]),
    });
  });

  it("admits other ULA addresses next to the refused fd00:ec2::254", async () => {
    const list = allow([{ cidr: "fc00::/7", ports: [5432] }]);
    expect(
      (await admitted("fd00:ec2::253", 5432, { allowlist: list })).address,
    ).toBe("fd00:ec2::253");
    await refused("fd00:ec2::254", 5432, { allowlist: list });
  });

  it("does not let a host entry admit an IP literal", async () => {
    await refused("10.20.0.5", 5432, { allowlist: hostList() });
  });

  it("does not let an entry change what a public destination needs", async () => {
    const dest = await admitted("example.com", 1, { allowlist: hostList() });
    expect(dest.address).toBe(PUBLIC_IP);
  });
});

describe("validateMongoUri", () => {
  const ok = (uri: string, opts = {}) =>
    validateMongoUri(uri, { lookup: publicLookup, ...opts });
  const refusedUri = async (uri: string, opts = {}) =>
    expect(ok(uri, opts)).rejects.toBeInstanceOf(DestinationRefusedError);

  it("validates a plain URI and defaults the port to 27017", async () => {
    const dest = await ok("mongodb://user:pw@db.example.com/admin?x=1");
    expect(dest).toMatchObject({
      address: PUBLIC_IP,
      port: 27017,
      host: "db.example.com",
    });
  });

  it("uses the port of the first host", async () => {
    const dest = await ok("mongodb://db.example.com:27018/admin");
    expect(dest.port).toBe(27018);
  });

  it("validates every host of a multi-host URI", async () => {
    const lookup = jest.fn(async (name: string) =>
      name === "b.example.com" ? ["10.0.0.9"] : [PUBLIC_IP],
    );
    await refusedUri("mongodb://a.example.com:27017,b.example.com:27017/db", {
      lookup,
    });
    expect(lookup).toHaveBeenCalledWith("b.example.com");
    await refusedUri("mongodb://a.example.com,10.0.0.1/db");
    await refusedUri("mongodb://a.example.com,127.0.0.1:27017/db");
    await refusedUri("mongodb://a.example.com,[::1]:27017/db");
    await refusedUri("mongodb://a.example.com,0:0:0:0:0:ffff:127.0.0.1/db");
  });

  it("accepts a multi-host URI whose hosts are all public", async () => {
    const dest = await ok(
      "mongodb://a.example.com:27017,b.example.com:27017,c.example.com:27017/db?replicaSet=rs0",
    );
    expect(dest.host).toBe("a.example.com");
  });

  it("refuses more than 10 hosts", async () => {
    const hosts = Array.from(
      { length: 11 },
      (_, i) => `h${i}.example.com`,
    ).join(",");
    await refusedUri(`mongodb://${hosts}/db`);
  });

  it("looks the first host up once and uses that answer", async () => {
    let calls = 0;
    const lookup = jest.fn(async () =>
      calls++ === 0 ? [PUBLIC_IP] : ["127.0.0.1"],
    );
    const dest = await validateMongoUri("mongodb://db.example.com/db", {
      lookup,
    });
    expect(dest.address).toBe(PUBLIC_IP);
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it.each([
    "mongodb://169.254.169.254:27017/admin",
    "mongodb://127.0.0.1/admin",
    "mongodb://[::1]:27017/admin",
    "mongodb://[::ffff:7f00:1]/admin",
    "mongodb://[0:0:0:0:0:ffff:127.0.0.1]/admin",
    "mongodb://2130706433/admin",
    "mongodb://0x7f.1:27017/admin",
    "mongodb://user:pw@127.0.0.1/admin",
    "mongodb://good.example.com@127.0.0.1/admin",
    "mongodb://u:p%40ss@10.0.0.1/admin",
    "mongodb://localhost@169.254.169.254/",
  ])("refuses %s", async (uri) => {
    await refusedUri(uri);
  });

  it.each([
    ["a non-mongo scheme", "ftp://example.com:25"],
    ["http", "http://example.com"],
    ["no scheme", "db.example.com:27017"],
    ["an empty host", "mongodb:///db"],
    ["an empty host entry", "mongodb://a.example.com,,b.example.com/db"],
    ["a bad port", "mongodb://db.example.com:99999/db"],
    ["a non-numeric port", "mongodb://db.example.com:abc/db"],
    ["an unbracketed IPv6 host", "mongodb://::1/db"],
    ["an unclosed IPv6 bracket", "mongodb://[::1/db"],
    ["a space", "mongodb://db.example.com /db"],
    ["an empty string", ""],
    ["a non-string", 42 as unknown as string],
  ])("refuses %s", async (_label, uri) => {
    await refusedUri(uri);
  });

  describe("mongodb+srv", () => {
    const srv = (targets: Array<{ name: string; port: number }>) =>
      jest.fn(async () => targets);

    it("validates every SRV target and connects to the first", async () => {
      const srvLookup = srv([
        { name: "shard-0.example.com", port: 27017 },
        { name: "shard-1.example.com", port: 27018 },
      ]);
      const lookup = jest.fn(async () => [PUBLIC_IP]);
      const dest = await validateMongoUri(
        "mongodb+srv://u:p@cluster.example.com/db",
        {
          lookup,
          srvLookup,
        },
      );
      expect(srvLookup).toHaveBeenCalledWith(
        "_mongodb._tcp.cluster.example.com",
      );
      expect(lookup).toHaveBeenCalledWith("shard-0.example.com");
      expect(lookup).toHaveBeenCalledWith("shard-1.example.com");
      expect(dest).toMatchObject({
        host: "shard-0.example.com",
        port: 27017,
        address: PUBLIC_IP,
      });
    });

    it("refuses when one SRV target resolves to a private address", async () => {
      const lookup = async (name: string) =>
        name === "shard-1.example.com" ? ["10.0.0.7"] : [PUBLIC_IP];
      await expect(
        validateMongoUri("mongodb+srv://cluster.example.com/db", {
          lookup,
          srvLookup: srv([
            { name: "shard-0.example.com", port: 27017 },
            { name: "shard-1.example.com", port: 27017 },
          ]),
        }),
      ).rejects.toBeInstanceOf(DestinationRefusedError);
    });

    it("refuses an SRV target that is an IP literal of a denied address", async () => {
      await expect(
        validateMongoUri("mongodb+srv://cluster.example.com/db", {
          lookup: publicLookup,
          srvLookup: srv([{ name: "127.0.0.1", port: 27017 }]),
        }),
      ).rejects.toBeInstanceOf(DestinationRefusedError);
    });

    it("refuses more than 20 SRV targets", async () => {
      const targets = Array.from({ length: 21 }, (_, i) => ({
        name: `s${i}.example.com`,
        port: 27017,
      }));
      await expect(
        validateMongoUri("mongodb+srv://cluster.example.com/db", {
          lookup: publicLookup,
          srvLookup: srv(targets),
        }),
      ).rejects.toBeInstanceOf(DestinationRefusedError);
    });

    it("refuses an empty SRV answer and a failed SRV lookup", async () => {
      await expect(
        validateMongoUri("mongodb+srv://cluster.example.com/db", {
          lookup: publicLookup,
          srvLookup: srv([]),
        }),
      ).rejects.toBeInstanceOf(DestinationRefusedError);
      await expect(
        validateMongoUri("mongodb+srv://cluster.example.com/db", {
          lookup: publicLookup,
          srvLookup: async () => {
            throw new Error("ENODATA");
          },
        }),
      ).rejects.toBeInstanceOf(DestinationRefusedError);
    });

    it("refuses an SRV target with an invalid port", async () => {
      await expect(
        validateMongoUri("mongodb+srv://cluster.example.com/db", {
          lookup: publicLookup,
          srvLookup: srv([{ name: "s.example.com", port: 0 }]),
        }),
      ).rejects.toBeInstanceOf(DestinationRefusedError);
    });

    it("takes exactly one host without a port", async () => {
      const srvLookup = srv([{ name: "s.example.com", port: 27017 }]);
      for (const uri of [
        "mongodb+srv://a.example.com,b.example.com/db",
        "mongodb+srv://a.example.com:27017/db",
        "mongodb+srv://10.0.0.1/db",
        "mongodb+srv://127.0.0.1/db",
        "mongodb+srv://[::1]/db",
      ]) {
        await expect(
          validateMongoUri(uri, { lookup: publicLookup, srvLookup }),
        ).rejects.toBeInstanceOf(DestinationRefusedError);
      }
    });

    it("does not look the SRV name itself up as an address", async () => {
      const lookup = jest.fn(async () => [PUBLIC_IP]);
      await validateMongoUri("mongodb+srv://cluster.example.com/db", {
        lookup,
        srvLookup: srv([{ name: "s.example.com", port: 27017 }]),
      });
      expect(lookup).not.toHaveBeenCalledWith("cluster.example.com");
    });
  });

  it("honours the allowlist for a private mongo host", async () => {
    const list = allow([{ host: "mongo.corp.example", ports: [27017] }]);
    const dest = await validateMongoUri("mongodb://mongo.corp.example/db", {
      lookup: async () => ["10.1.2.3"],
      allowlist: list,
    });
    expect(dest.address).toBe("10.1.2.3");
    await expect(
      validateMongoUri("mongodb://mongo.corp.example:27018/db", {
        lookup: async () => ["10.1.2.3"],
        allowlist: list,
      }),
    ).rejects.toBeInstanceOf(DestinationRefusedError);
  });
});

describe("probeTcp", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  function fakeConnect(event: "connect" | "error" | "hang") {
    return jest
      .spyOn(net.Socket.prototype, "connect")
      .mockImplementation(function (this: net.Socket) {
        if (event !== "hang") {
          setImmediate(() =>
            this.emit(event, event === "error" ? new Error("x") : undefined),
          );
        }
        return this;
      } as never);
  }

  it("connects to the validated address, never to the name", async () => {
    const spy = fakeConnect("connect");
    const ok = await probeTcp(
      { address: PUBLIC_IP, family: 4, host: "db.example.com", port: 5432 },
      1000,
    );
    expect(ok).toBe(true);
    const arg = spy.mock.calls[0][0] as unknown as net.TcpNetConnectOpts;
    expect(arg.host).toBe(PUBLIC_IP);
    expect(arg.port).toBe(5432);
  });

  it("returns false on a connection error", async () => {
    fakeConnect("error");
    expect(
      await probeTcp(
        { address: PUBLIC_IP, family: 4, host: "h.example.com", port: 1 },
        1000,
      ),
    ).toBe(false);
  });

  it("returns false and destroys the socket when the connect hangs", async () => {
    fakeConnect("hang");
    const destroy = jest.spyOn(net.Socket.prototype, "destroy");
    const started = Date.now();
    const ok = await probeTcp(
      { address: PUBLIC_IP, family: 4, host: "h.example.com", port: 1 },
      50,
    );
    expect(ok).toBe(false);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(destroy).toHaveBeenCalled();
  });
});
