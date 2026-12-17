/**
 * Destination validator for caller-supplied hosts that a connection test
 * connects to (CIT-858).
 *
 * One function judges every destination: the external data-store TCP and mongo
 * tests, and the Databricks and Snowflake tests. A destination passes when it
 * is a public unicast address, or when an operator allowlist entry admits a
 * private one. The order is fixed:
 *
 *   1. The host text is normalised (every IPv4 form, IPv6, brackets) and an
 *      IP literal is judged as parsed bytes, never as text.
 *   2. A name is resolved once; every answer is judged; the first validated
 *      address is returned and the caller connects to that address, so there is
 *      no second lookup for an attacker to rebind.
 *   3. Nothing opens a socket before this has returned.
 *
 * Address classes:
 *   - public: IPv4 outside the special-purpose blocks, and IPv6 inside 2000::/3
 *     outside its special-purpose blocks.
 *   - admissible: RFC 1918, 100.64.0.0/10 and fc00::/7 except fd00:ec2::254. Only
 *     an operator allowlist entry (DATASTORE_EGRESS_ALLOWLIST) admits these.
 *   - never: everything else (loopback, link-local and instance metadata,
 *     "this network", multicast, reserved, documentation, benchmarking, NAT64,
 *     6to4, Teredo, IPv4-mapped and IPv4-compatible forms of any address).
 *     No entry admits these. An IPv6 address outside 2000::/3 that is not ULA is
 *     refused whole, so a mapped form needs no decoding.
 *
 * The caller never sees why a destination was refused: the error text is
 * fixed, and the reason is for server logs only.
 */
import * as dns from "dns";
import * as net from "net";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Injectable DNS lookup returning every A and AAAA answer as text. */
export type DnsLookupFn = (hostname: string) => Promise<string[]>;

export interface SrvTarget {
  name: string;
  port: number;
}

/** Injectable SRV lookup. */
export type SrvLookupFn = (name: string) => Promise<SrvTarget[]>;

export interface ParsedIp {
  family: 4 | 6;
  bytes: number[];
  text: string;
}

export type NormalisedHost =
  { kind: "ip"; ip: ParsedIp } | { kind: "name"; name: string };

export type EgressAllowlistEntry =
  | { kind: "host"; host: string; ports: number[] }
  | {
      kind: "cidr";
      family: 4 | 6;
      base: number[];
      bits: number;
      ports: number[];
    };

export interface EgressAllowlist {
  entries: readonly EgressAllowlistEntry[];
}

export interface DestinationOptions {
  lookup?: DnsLookupFn;
  allowlist?: EgressAllowlist;
  /** Budget for the lookup, in ms (default 5000). */
  timeoutMs?: number;
}

export interface MongoDestinationOptions extends DestinationOptions {
  srvLookup?: SrvLookupFn;
}

export interface ValidatedDestination {
  /** The address to connect to: the one that was judged. */
  address: string;
  family: 4 | 6;
  /** The normalised name or literal the caller supplied. */
  host: string;
  port: number;
}

/** A refusal. The message is fixed; `reason` is for server logs only. */
export class DestinationRefusedError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super("Destination refused");
    this.name = "DestinationRefusedError";
    this.reason = reason;
  }
}

const refuse = (reason: string): never => {
  throw new DestinationRefusedError(reason);
};

// ---------------------------------------------------------------------------
// Address parsing and classification
// ---------------------------------------------------------------------------

const V4_OCTET = "(?:0|[1-9]\\d{0,2})";
const V4_RE = new RegExp(`^${V4_OCTET}(?:\\.${V4_OCTET}){3}$`);

function parseV4(text: string): number[] | undefined {
  if (!V4_RE.test(text)) return undefined;
  const octets = text.split(".").map(Number);
  return octets.every((o) => o <= 255) ? octets : undefined;
}

/** Sixteen bytes of an IPv6 address in canonical text form, else undefined. */
function parseV6(text: string): number[] | undefined {
  if (!/^[0-9a-fA-F:.]+$/.test(text) || !text.includes(":")) return undefined;
  const halves = text.split("::");
  if (halves.length > 2) return undefined;

  const groups = (part: string): number[] | undefined => {
    if (part === "") return [];
    const out: number[] = [];
    const pieces = part.split(":");
    for (let i = 0; i < pieces.length; i++) {
      const piece = pieces[i];
      if (piece.includes(".")) {
        // A dotted tail is allowed only as the very last piece of the address.
        if (i !== pieces.length - 1) return undefined;
        const v4 = parseV4(piece);
        if (!v4) return undefined;
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(piece)) return undefined;
        out.push(parseInt(piece, 16));
      }
    }
    return out;
  };

  const head = groups(halves[0]);
  if (!head) return undefined;
  let words: number[];
  if (halves.length === 2) {
    const tail = groups(halves[1]);
    if (!tail) return undefined;
    // A dotted tail may only end the address, never sit before a "::".
    if (halves[0].includes(".")) return undefined;
    const fill = 8 - head.length - tail.length;
    if (fill < 1) return undefined;
    words = [...head, ...new Array<number>(fill).fill(0), ...tail];
  } else {
    words = head;
  }
  if (words.length !== 8) return undefined;
  return words.flatMap((w) => [w >> 8, w & 0xff]);
}

/** Parse a canonical IPv4 or IPv6 address, or return undefined. */
export function parseIpLiteral(text: string): ParsedIp | undefined {
  if (typeof text !== "string" || text.length === 0 || text.length > 45) {
    return undefined;
  }
  const v4 = parseV4(text);
  if (v4) return { family: 4, bytes: v4, text };
  const v6 = parseV6(text);
  if (v6) return { family: 6, bytes: v6, text };
  return undefined;
}

function inCidr(
  bytes: readonly number[],
  base: readonly number[],
  bits: number,
): boolean {
  for (let i = 0; i < bits; i++) {
    const byte = i >> 3;
    const mask = 0x80 >> (i & 7);
    if ((bytes[byte] & mask) !== (base[byte] & mask)) return false;
  }
  return true;
}

type Cidr = readonly [string, number];

/** IPv4 ranges no caller and no allowlist entry can reach. */
const V4_NEVER: readonly Cidr[] = [
  ["0.0.0.0", 8], // this network
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, instance metadata, container credentials
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // documentation
  ["192.88.99.0", 24], // 6to4 relay anycast
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // documentation
  ["203.0.113.0", 24], // documentation
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, and the broadcast address
];

/** IPv4 ranges only an allowlist entry can admit. */
const V4_ADMISSIBLE: readonly Cidr[] = [
  ["10.0.0.0", 8], // RFC 1918
  ["100.64.0.0", 10], // carrier-grade NAT
  ["172.16.0.0", 12], // RFC 1918
  ["192.168.0.0", 16], // RFC 1918
];

/** IPv6 blocks inside 2000::/3 that are not public unicast. */
const V6_NEVER_IN_GLOBAL: readonly Cidr[] = [
  ["2001::", 32], // Teredo
  ["2001:10::", 28], // ORCHID
  ["2001:20::", 28], // ORCHIDv2
  ["2001:db8::", 32], // documentation
  ["2002::", 16], // 6to4
  ["3fff::", 20], // documentation
];

const v4Bytes = (list: readonly Cidr[]) =>
  list.map(([b, bits]) => [parseV4(b) as number[], bits] as const);
const v6Bytes = (list: readonly Cidr[]) =>
  list.map(([b, bits]) => [parseV6(b) as number[], bits] as const);

const V4_NEVER_BYTES = v4Bytes(V4_NEVER);
const V4_ADMISSIBLE_BYTES = v4Bytes(V4_ADMISSIBLE);
const V6_NEVER_BYTES = v6Bytes(V6_NEVER_IN_GLOBAL);
const V6_GLOBAL = parseV6("2000::") as number[];
const V6_ULA = parseV6("fc00::") as number[];
const V6_AWS_NITRO = parseV6("fd00:ec2::254") as number[];

export type AddressVerdict = "public" | "admissible" | "never";

export function classifyAddress(ip: ParsedIp): AddressVerdict {
  const { bytes } = ip;
  if (ip.family === 4) {
    if (V4_NEVER_BYTES.some(([b, bits]) => inCidr(bytes, b, bits))) {
      return "never";
    }
    if (V4_ADMISSIBLE_BYTES.some(([b, bits]) => inCidr(bytes, b, bits))) {
      return "admissible";
    }
    return "public";
  }
  if (inCidr(bytes, V6_GLOBAL, 3)) {
    return V6_NEVER_BYTES.some(([b, bits]) => inCidr(bytes, b, bits))
      ? "never"
      : "public";
  }
  if (inCidr(bytes, V6_ULA, 7)) {
    return inCidr(bytes, V6_AWS_NITRO, 128) ? "never" : "admissible";
  }
  return "never";
}

/** True only for a canonical IPv4 or IPv6 address that is public unicast. */
export function isPublicIp(text: string): boolean {
  const ip = parseIpLiteral(text);
  return ip !== undefined && classifyAddress(ip) === "public";
}

// ---------------------------------------------------------------------------
// Host and port normalisation
// ---------------------------------------------------------------------------

const NAME_LABEL = /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/;

/**
 * Normalise the host text a caller supplied. Refuses userinfo, a port, a path,
 * whitespace, a wildcard, a zone id and an over-long name. An IPv4 literal
 * must be the canonical dotted quad: a decimal, hex, octal or short form is
 * refused whatever it stands for.
 */
export function normaliseHost(input: unknown): NormalisedHost {
  if (typeof input !== "string") return refuse("host is not a string");
  const raw = input.trim();
  if (raw.length === 0 || raw.length > 255) return refuse("host length");
  // eslint-disable-next-line no-control-regex
  if (/[\s\\/?#@%*\u0000-\u001f\u007f]/.test(raw)) {
    return refuse("host has a forbidden character");
  }

  if (raw.startsWith("[")) {
    if (!raw.endsWith("]")) return refuse("unclosed bracket");
    const ip = parseV6(raw.slice(1, -1));
    if (!ip) return refuse("not an IPv6 literal");
    const text = raw.slice(1, -1).toLowerCase();
    return { kind: "ip", ip: { family: 6, bytes: ip, text } };
  }
  if (raw.includes(":")) {
    const bytes = parseV6(raw);
    if (!bytes) return refuse("colon in a host that is not an IPv6 literal");
    return {
      kind: "ip",
      ip: { family: 6, bytes, text: raw.toLowerCase() },
    };
  }

  let name = raw.toLowerCase();
  if (name.endsWith(".")) name = name.slice(0, -1);
  if (name.length === 0) return refuse("empty host");

  let canonical: string;
  try {
    const url = new URL(`http://${name}`);
    if (url.username || url.password || url.port) {
      return refuse("host carries more than a name");
    }
    canonical = url.hostname;
  } catch {
    return refuse("host does not parse");
  }

  const v4 = parseV4(canonical);
  if (v4) {
    // Decimal, hex, octal and short forms all canonicalise to a dotted quad
    // that differs from the text: refuse them whatever they stand for.
    if (canonical !== name) return refuse("non-canonical IPv4 form");
    return { kind: "ip", ip: { family: 4, bytes: v4, text: canonical } };
  }

  if (canonical.length > 253) return refuse("name too long");
  if (!canonical.split(".").every((label) => NAME_LABEL.test(label))) {
    return refuse("bad label");
  }
  return { kind: "name", name: canonical };
}

/**
 * A port as a number, or as a string of one to five digits (the console stores
 * what the user typed). Anything else, and anything outside 1..65535, is
 * refused.
 */
export function parsePort(input: unknown): number {
  let n: number;
  if (typeof input === "number") n = input;
  else if (typeof input === "string" && /^[0-9]{1,5}$/.test(input)) {
    n = Number(input);
  } else return refuse("port type");
  if (!Number.isInteger(n) || n < 1 || n > 65535) return refuse("port range");
  return n;
}

// ---------------------------------------------------------------------------
// Operator allowlist
// ---------------------------------------------------------------------------

export const EGRESS_ALLOWLIST_ENV = "DATASTORE_EGRESS_ALLOWLIST";
const MAX_ALLOWLIST_CHARS = 2000;
const MAX_ALLOWLIST_ENTRIES = 100;
const MAX_PORTS_PER_ENTRY = 50;

const EMPTY_ALLOWLIST: EgressAllowlist = Object.freeze({ entries: [] });

function parseEntry(entry: unknown): EgressAllowlistEntry {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
    return refuse("entry is not an object");
  }
  const rec = entry as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    if (key !== "host" && key !== "cidr" && key !== "ports") {
      return refuse(`unknown key ${JSON.stringify(key)}`);
    }
  }
  const hasHost = rec.host !== undefined;
  const hasCidr = rec.cidr !== undefined;
  if (hasHost === hasCidr)
    return refuse("entry needs exactly one of host, cidr");

  const ports = rec.ports;
  if (
    !Array.isArray(ports) ||
    ports.length === 0 ||
    ports.length > MAX_PORTS_PER_ENTRY ||
    !ports.every(
      (p) =>
        typeof p === "number" && Number.isInteger(p) && p >= 1 && p <= 65535,
    )
  ) {
    return refuse("ports must be integers from 1 to 65535");
  }

  if (hasHost) {
    const host = normaliseHost(rec.host);
    if (host.kind !== "name") return refuse("host entry must be a name");
    return { kind: "host", host: host.name, ports: [...(ports as number[])] };
  }

  if (typeof rec.cidr !== "string") return refuse("cidr is not a string");
  const parts = rec.cidr.split("/");
  if (parts.length !== 2 || !/^[0-9]{1,3}$/.test(parts[1])) {
    return refuse("cidr needs an address and prefix bits");
  }
  const ip = parseIpLiteral(parts[0]);
  if (!ip) return refuse("cidr address");
  const bits = Number(parts[1]);
  if (bits > (ip.family === 4 ? 32 : 128)) return refuse("cidr bits");
  // A set host bit is a typo that would admit a different range than meant.
  for (let i = bits; i < ip.bytes.length * 8; i++) {
    if (ip.bytes[i >> 3] & (0x80 >> (i & 7))) return refuse("cidr host bits");
  }
  return {
    kind: "cidr",
    family: ip.family,
    base: ip.bytes,
    bits,
    ports: [...(ports as number[])],
  };
}

/**
 * Parse the operator allowlist: a JSON array of `{"host": name, "ports": [...]}`
 * or `{"cidr": "a.b.c.d/n", "ports": [...]}` entries. Empty or unset means no
 * entry. Any problem makes the whole list empty (fail closed) and is reported
 * in `error`.
 */
export function parseEgressAllowlist(raw: string | undefined): {
  allowlist: EgressAllowlist;
  error?: string;
} {
  if (raw === undefined || raw.trim() === "")
    return { allowlist: EMPTY_ALLOWLIST };
  const failed = (error: string) => ({ allowlist: EMPTY_ALLOWLIST, error });
  if (raw.length > MAX_ALLOWLIST_CHARS) {
    return failed(`longer than ${MAX_ALLOWLIST_CHARS} characters`);
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return failed("not valid JSON");
  }
  if (!Array.isArray(json)) return failed("not a JSON array");
  if (json.length > MAX_ALLOWLIST_ENTRIES) {
    return failed(`more than ${MAX_ALLOWLIST_ENTRIES} entries`);
  }
  try {
    return { allowlist: { entries: json.map(parseEntry) } };
  } catch (err) {
    if (err instanceof DestinationRefusedError) return failed(err.reason);
    throw err;
  }
}

/**
 * The allowlist of this Lambda, from DATASTORE_EGRESS_ALLOWLIST. An invalid
 * value is logged once and gives an empty list: public destinations only.
 */
let loggedInvalid: string | undefined;
export function loadEgressAllowlist(
  env: Record<string, string | undefined> = process.env,
): EgressAllowlist {
  const raw = env[EGRESS_ALLOWLIST_ENV];
  const parsed = parseEgressAllowlist(raw);
  if (parsed.error !== undefined && loggedInvalid !== raw) {
    loggedInvalid = raw;
    console.error(
      `${EGRESS_ALLOWLIST_ENV} is invalid (${parsed.error}); only public destinations are allowed`,
    );
  }
  return parsed.allowlist;
}

function admittedByAllowlist(
  ip: ParsedIp,
  host: NormalisedHost,
  port: number,
  allowlist: EgressAllowlist,
): boolean {
  return allowlist.entries.some((entry) => {
    if (!entry.ports.includes(port)) return false;
    if (entry.kind === "host") {
      return host.kind === "name" && host.name === entry.host;
    }
    return (
      entry.family === ip.family && inCidr(ip.bytes, entry.base, entry.bits)
    );
  });
}

// ---------------------------------------------------------------------------
// DNS
// ---------------------------------------------------------------------------

const DNS_TIMEOUT_MS = 2000;
const DEFAULT_BUDGET_MS = 5000;

function newResolver(): dns.promises.Resolver {
  return new dns.promises.Resolver({ timeout: DNS_TIMEOUT_MS, tries: 1 });
}

/** A and AAAA answers of a name, from one resolver, asked once each. */
const defaultLookup: DnsLookupFn = async (hostname) => {
  const resolver = newResolver();
  const [a, aaaa] = await Promise.allSettled([
    resolver.resolve4(hostname),
    resolver.resolve6(hostname),
  ]);
  return [
    ...(a.status === "fulfilled" ? a.value : []),
    ...(aaaa.status === "fulfilled" ? aaaa.value : []),
  ];
};

const defaultSrvLookup: SrvLookupFn = async (name) => {
  const records = await newResolver().resolveSrv(name);
  return [...records]
    .sort((x, y) => x.priority - y.priority)
    .map((r) => ({ name: r.name, port: r.port }));
};

async function withBudget<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new DestinationRefusedError("lookup timed out")),
      ms,
    );
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

/**
 * Validate one destination and return the address to connect to.
 *
 * @throws {DestinationRefusedError} for every refusal; the message is fixed.
 */
export async function validateDestination(
  hostInput: unknown,
  portInput: unknown,
  opts: DestinationOptions = {},
): Promise<ValidatedDestination> {
  const port = parsePort(portInput);
  const host = normaliseHost(hostInput);
  const allowlist = opts.allowlist ?? loadEgressAllowlist();

  let answers: ParsedIp[];
  if (host.kind === "ip") {
    answers = [host.ip];
  } else {
    const lookup = opts.lookup ?? defaultLookup;
    let raw: string[];
    try {
      raw = await withBudget(
        Promise.resolve(lookup(host.name)),
        opts.timeoutMs ?? DEFAULT_BUDGET_MS,
      );
    } catch (err) {
      if (err instanceof DestinationRefusedError) throw err;
      return refuse("lookup failed");
    }
    if (!Array.isArray(raw) || raw.length === 0) return refuse("no answer");
    answers = raw.map((text) => parseIpLiteral(text) ?? refuse("bad answer"));
  }

  for (const ip of answers) {
    const verdict = classifyAddress(ip);
    if (verdict === "public") continue;
    if (
      verdict === "admissible" &&
      admittedByAllowlist(ip, host, port, allowlist)
    ) {
      continue;
    }
    return refuse(`${verdict} address ${ip.text}`);
  }

  // A function outside a VPC reaches the internet over IPv4: prefer it.
  const chosen = answers.find((a) => a.family === 4) ?? answers[0];
  return {
    address: chosen.text,
    family: chosen.family,
    host: host.kind === "ip" ? host.ip.text : host.name,
    port,
  };
}

/**
 * Validate a destination that an SDK connects to by name: the host must be a
 * bare DNS name (no IP literal, scheme, port or path). The caller connects with
 * the returned `host` and the SDK does its own lookup, so a name that rebinds
 * between this check and the SDK's lookup is a residual the SDK has to close;
 * the lookup here keeps the check honest at the time of the call.
 */
export async function validateNamedDestination(
  hostInput: unknown,
  portInput: unknown,
  opts: DestinationOptions = {},
): Promise<ValidatedDestination> {
  if (normaliseHost(hostInput).kind !== "name") {
    return refuse("an SDK endpoint must be a DNS name");
  }
  return validateDestination(hostInput, portInput, opts);
}

// ---------------------------------------------------------------------------
// MongoDB connection strings
// ---------------------------------------------------------------------------

const MAX_MONGO_HOSTS = 10;
const MAX_SRV_TARGETS = 20;
const MONGO_DEFAULT_PORT = 27017;

export interface MongoHost {
  host: string;
  port: number | undefined;
}

/**
 * Split a MongoDB connection string into its hosts without judging them. A
 * string that is not a mongodb or mongodb+srv URI with well-formed hosts and
 * ports is refused.
 */
export function parseMongoUri(uri: unknown): {
  srv: boolean;
  hosts: MongoHost[];
} {
  if (typeof uri !== "string") return refuse("connection string type");
  const m = /^(mongodb(?:\+srv)?):\/\/([^]*)$/i.exec(uri.trim());
  if (!m) return refuse("scheme");
  const srv = m[1].toLowerCase() === "mongodb+srv";
  const rest = m[2];
  const end = rest.search(/[/?#]/);
  const authority = end === -1 ? rest : rest.slice(0, end);
  if (/\s/.test(authority)) return refuse("whitespace in authority");
  const at = authority.lastIndexOf("@");
  const hostsPart = at === -1 ? authority : authority.slice(at + 1);
  const entries = hostsPart.split(",");
  if (entries.length > MAX_MONGO_HOSTS) return refuse("too many hosts");

  const hosts = entries.map((entry): MongoHost => {
    let host: string;
    let portText: string | undefined;
    if (entry.startsWith("[")) {
      const close = entry.indexOf("]");
      if (close === -1) return refuse("unclosed bracket");
      host = entry.slice(0, close + 1);
      const after = entry.slice(close + 1);
      if (after !== "") {
        if (!after.startsWith(":")) return refuse("text after bracket");
        portText = after.slice(1);
      }
    } else {
      const parts = entry.split(":");
      if (parts.length > 2) return refuse("unbracketed IPv6 host");
      host = parts[0];
      portText = parts[1];
    }
    if (host === "" || host === "[]") return refuse("empty host");
    return {
      host,
      port: portText === undefined ? undefined : parsePort(portText),
    };
  });
  return { srv, hosts };
}

/**
 * Validate a MongoDB connection string for a reachability test: every host of
 * the URI (every SRV target for mongodb+srv) must pass {@link
 * validateDestination}. Returns the first validated destination, which is the
 * one the test connects to. There is no driver, so no topology discovery can
 * reach a host that was not validated here.
 */
export async function validateMongoUri(
  uri: unknown,
  opts: MongoDestinationOptions = {},
): Promise<ValidatedDestination> {
  const { srv, hosts } = parseMongoUri(uri);

  if (!srv) {
    let first: ValidatedDestination | undefined;
    for (const h of hosts) {
      const dest = await validateDestination(
        h.host,
        h.port ?? MONGO_DEFAULT_PORT,
        opts,
      );
      first ??= dest;
    }
    return first as ValidatedDestination;
  }

  if (hosts.length !== 1 || hosts[0].port !== undefined) {
    return refuse("mongodb+srv takes one host and no port");
  }
  const seed = normaliseHost(hosts[0].host);
  if (seed.kind !== "name") return refuse("mongodb+srv takes a name");

  let targets: SrvTarget[];
  try {
    targets = await withBudget(
      Promise.resolve(
        (opts.srvLookup ?? defaultSrvLookup)(`_mongodb._tcp.${seed.name}`),
      ),
      opts.timeoutMs ?? DEFAULT_BUDGET_MS,
    );
  } catch (err) {
    if (err instanceof DestinationRefusedError) throw err;
    return refuse("srv lookup failed");
  }
  if (!Array.isArray(targets) || targets.length === 0)
    return refuse("no srv answer");
  if (targets.length > MAX_SRV_TARGETS) return refuse("too many srv targets");

  let first: ValidatedDestination | undefined;
  for (const target of targets) {
    const dest = await validateDestination(target.name, target.port, opts);
    first ??= dest;
  }
  return first as ValidatedDestination;
}

// ---------------------------------------------------------------------------
// Connect
// ---------------------------------------------------------------------------

/**
 * Open a TCP connection to an already validated address and close it. No data
 * is sent or read. The host handed to the socket is the validated IP, so the
 * socket does no lookup of its own.
 */
export function probeTcp(
  dest: ValidatedDestination,
  timeoutMs: number,
): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
    socket.connect({
      host: dest.address,
      port: dest.port,
      family: dest.family,
    });
  });
}
