/**
 * ip-guard.ts — which addresses the HTTP broker may connect to (CIT-785).
 *
 * The broker resolves a registered host itself and connects to the address it
 * checked (transport.ts), so the answer that is judged here is the answer that
 * is used. Only a public unicast address passes. The check is a deny list for
 * IPv4 and an allow list (2000::/3 minus the special-purpose blocks) for IPv6,
 * and anything that is not a plain, canonical address is refused: a name, a
 * zone id, brackets, a short or octal form.
 *
 * Forms that carry an IPv4 address inside an IPv6 one (IPv4-mapped,
 * IPv4-compatible, NAT64, 6to4, Teredo) are refused whole, whatever they
 * embed, so no embedded private or metadata address needs to be decoded.
 */
import { CapabilityError } from "../broker";

type Cidr4 = readonly [string, number];

/** IPv4 ranges that are not public unicast (IANA special-purpose registry). */
const BLOCKED_V4: readonly Cidr4[] = [
  ["0.0.0.0", 8], // this network
  ["10.0.0.0", 8], // RFC 1918
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, instance metadata, container credentials
  ["172.16.0.0", 12], // RFC 1918
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // documentation
  ["192.88.99.0", 24], // 6to4 relay anycast
  ["192.168.0.0", 16], // RFC 1918
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // documentation
  ["203.0.113.0", 24], // documentation
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, and the broadcast address
];

/** IPv6 blocks inside 2000::/3 that are not public unicast. */
const BLOCKED_V6: readonly (readonly [string, number])[] = [
  ["2001::", 32], // Teredo
  ["2001:10::", 28], // ORCHID
  ["2001:20::", 28], // ORCHIDv2
  ["2001:db8::", 32], // documentation
  ["2002::", 16], // 6to4
  ["3fff::", 20], // documentation
];

const V4_OCTET = "(?:0|[1-9]\\d{0,2})";
const V4_RE = new RegExp(`^${V4_OCTET}(?:\\.${V4_OCTET}){3}$`);

function parseV4(text: string): number[] | undefined {
  if (!V4_RE.test(text)) return undefined;
  const octets = text.split(".").map(Number);
  return octets.every((o) => o <= 255) ? octets : undefined;
}

/** Sixteen bytes of an IPv6 address, or undefined when it is not canonical text. */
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

function inCidr(
  bytes: readonly number[],
  base: readonly number[],
  bits: number,
) {
  for (let i = 0; i < bits; i++) {
    const byte = i >> 3;
    const mask = 0x80 >> (i & 7);
    if ((bytes[byte] & mask) !== (base[byte] & mask)) return false;
  }
  return true;
}

const BLOCKED_V4_BYTES = BLOCKED_V4.map(
  ([base, bits]) => [parseV4(base) as number[], bits] as const,
);
const BLOCKED_V6_BYTES = BLOCKED_V6.map(
  ([base, bits]) => [parseV6(base) as number[], bits] as const,
);
const GLOBAL_UNICAST_V6 = parseV6("2000::") as number[];

/** True only for a canonical IPv4 or IPv6 address that is public unicast. */
export function isPublicAddress(value: string): boolean {
  if (typeof value !== "string" || value.length === 0 || value.length > 45) {
    return false;
  }
  const v4 = parseV4(value);
  if (v4) return !BLOCKED_V4_BYTES.some(([b, bits]) => inCidr(v4, b, bits));

  const v6 = parseV6(value);
  if (!v6) return false;
  if (!inCidr(v6, GLOBAL_UNICAST_V6, 3)) return false;
  return !BLOCKED_V6_BYTES.some(([b, bits]) => inCidr(v6, b, bits));
}

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

/**
 * Judges a whole DNS answer and returns the address to connect to. One
 * address that is not public refuses the answer: a name that resolves to a
 * public and a private address at once is how a rebinding attempt looks.
 */
export function assertPublicAddresses(
  answers: readonly ResolvedAddress[],
): ResolvedAddress {
  if (answers.length === 0) throw new CapabilityError(403, "target_blocked");
  for (const answer of answers) {
    const expected = parseV4(answer.address) ? 4 : 6;
    if (answer.family !== expected || !isPublicAddress(answer.address)) {
      throw new CapabilityError(403, "target_blocked");
    }
  }
  // A function outside a VPC reaches the internet over IPv4, so IPv4 is preferred.
  const chosen = answers.find((a) => a.family === 4) ?? answers[0];
  return { address: chosen.address, family: chosen.family };
}
