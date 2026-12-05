/**
 * HOST_URL resolution (CIT-618).
 *
 * HOST_URL is the public https origin used in the Cognito email templates and
 * as the governance notifier's deep-link base. Unset is a valid state: the
 * frontend stack then derives `https://<CloudFront domain>` and the notifier
 * says the UI URL is not configured. A set value must be a real origin, so the
 * placeholder that used to ship in `.env.example` (`https://your-domain.com`)
 * is refused at synth instead of leaking into emails.
 */

/** A hostname equal to one of these, or a subdomain of one, is a placeholder. */
const PLACEHOLDER_DOMAINS = [
  "your-domain.com",
  "example.com",
  "example.org",
  "example.net",
];

/** A hostname ending in one of these reserved suffixes is a placeholder. */
const PLACEHOLDER_SUFFIXES = [".invalid", ".test", ".localhost"];

export class HostUrlPlaceholderError extends Error {
  constructor(value: string, reason: string) {
    super(
      `HOST_URL "${value}" ${reason}: unset HOST_URL (emails then use the ` +
        `CloudFront domain) or set it to your real https origin.`,
    );
    this.name = "HostUrlPlaceholderError";
  }
}

function isPlaceholderHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    PLACEHOLDER_DOMAINS.some((d) => host === d || host.endsWith(`.${d}`)) ||
    PLACEHOLDER_SUFFIXES.some((s) => host.endsWith(s))
  );
}

/**
 * Returns the validated HOST_URL without a trailing slash, or undefined when
 * it is unset or empty. Throws HostUrlPlaceholderError when the value is not
 * an https URL or its hostname is a placeholder.
 */
export function resolveHostUrl(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const raw = env.HOST_URL?.trim();
  if (!raw) return undefined;

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new HostUrlPlaceholderError(raw, "is not a valid URL");
  }
  if (url.protocol !== "https:") {
    throw new HostUrlPlaceholderError(raw, "must use https:");
  }
  if (isPlaceholderHost(url.hostname)) {
    throw new HostUrlPlaceholderError(raw, "is a placeholder host");
  }
  return raw.replace(/\/+$/, "");
}
