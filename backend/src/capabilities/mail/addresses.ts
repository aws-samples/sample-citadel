/**
 * addresses.ts — how the cap-mail broker reads an address and a domain
 * allowlist (CIT-786). No imports from the AWS SDK, so the CDK app can load it.
 *
 * An address is parsed strictly and rewritten in the form that is checked: the
 * domain in lower-case ASCII (punycode for an internationalised name) with no
 * trailing dot, the local part as written. The check and the send use that one
 * form, so what was allowed is what goes to SES. Anything that is not one plain
 * address (a display name, a quoted local part, a comment, a list, a route such
 * as `a%b@c` or `b!a@c`) is refused, not interpreted: a text that two parsers
 * read differently is how a recipient check gets bypassed.
 */
import { domainToASCII } from "node:url";
import { CapabilityError } from "../broker";

const MAX_DOMAIN_LENGTH = 253;
const MAX_LOCAL_LENGTH = 64;
const MAX_ADDRESS_LENGTH = 254;
const MAX_ALLOWED_DOMAINS = 100;

/** Dotted labels that end in an alphabetic label: no IP literal or number fits this. */
const HOST_RE =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;
/** Plain local part: no quote, comment, route (`%`, `!`, `/`), space or non-ASCII character. */
const LOCAL_CHARS_RE = /^[A-Za-z0-9._+=-]+$/;

export interface NormalizedAddress {
  /** `local@domain`, as it is checked and as it is sent. */
  readonly address: string;
  readonly local: string;
  readonly domain: string;
}

/**
 * The lower-case ASCII form of a domain, or undefined when it is not a public
 * DNS name: an IP literal, a single label, an empty label, a wildcard, a
 * character a host cannot hold. One trailing dot is dropped.
 */
export function normalizeDomain(raw: unknown): string | undefined {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 1024) {
    return undefined;
  }
  // The host parser below stops at an ASCII `/`, `?`, `#`, `:` or `@` and drops
  // tab, CR and LF wherever they are, so what it returns could be a prefix of
  // what was given. Refuse every ASCII character a name cannot hold first.
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x2c\x2f\x3a-\x40\x5b-\x60\x7b-\x7f]/.test(raw)) return undefined;
  // The WHATWG host parser lower-cases, maps full-width forms and `。` to the
  // ASCII ones, and converts an internationalised name to punycode. It returns
  // "" for a name it refuses (a space, `/`, `@`, `:`, a control character).
  let ascii = domainToASCII(raw);
  if (ascii.endsWith(".")) ascii = ascii.slice(0, -1);
  if (ascii.length === 0 || ascii.length > MAX_DOMAIN_LENGTH) return undefined;
  return HOST_RE.test(ascii) ? ascii : undefined;
}

/** One plain address in the form that is checked and sent, or undefined. */
export function normalizeRecipient(
  raw: unknown,
): NormalizedAddress | undefined {
  if (typeof raw !== "string" || raw.length > 1024) return undefined;
  const at = raw.indexOf("@");
  if (at <= 0 || at !== raw.lastIndexOf("@")) return undefined;
  const local = raw.slice(0, at);
  if (
    local.length > MAX_LOCAL_LENGTH ||
    !LOCAL_CHARS_RE.test(local) ||
    local.startsWith(".") ||
    local.endsWith(".") ||
    local.includes("..")
  ) {
    return undefined;
  }
  const domain = normalizeDomain(raw.slice(at + 1));
  if (domain === undefined) return undefined;
  const address = `${local}@${domain}`;
  if (address.length > MAX_ADDRESS_LENGTH) return undefined;
  return { address, local, domain };
}

/** The configured sender in checked form, or undefined when it is not one plain address. */
export function parseSender(raw: unknown): string | undefined {
  return normalizeRecipient(raw)?.address;
}

/**
 * The recipient domains an integration allows, from
 * `config.allowedRecipientDomains` (exact domains: no wildcard, and a
 * subdomain is a different domain). Nothing configured is an empty set, which
 * allows no recipient. A value that is not a list of valid domains refuses the
 * whole policy, so a typo can never widen it.
 */
export function parseAllowedDomains(
  config: Readonly<Record<string, unknown>>,
): ReadonlySet<string> {
  if (!Object.hasOwn(config, "allowedRecipientDomains")) return new Set();
  const raw = config.allowedRecipientDomains;
  if (!Array.isArray(raw) || raw.length > MAX_ALLOWED_DOMAINS) {
    throw new CapabilityError(403, "recipient_policy_invalid");
  }
  const out = new Set<string>();
  for (const entry of raw) {
    const domain = normalizeDomain(entry);
    if (domain === undefined) {
      throw new CapabilityError(403, "recipient_policy_invalid");
    }
    out.add(domain);
  }
  return out;
}
