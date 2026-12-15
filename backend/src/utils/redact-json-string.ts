/**
 * Shared "unwrap and redact" step for log and package sanitisers (CIT-746,
 * CIT-747).
 *
 * A string value can carry a whole JSON document: a GraphQL argument typed
 * AWSJSON, a tool payload, a request body. Walking only the objects and
 * arrays of a payload misses a secret key inside such a string. This helper
 * peels the string, hands the JSON object or array inside to the caller's
 * own redactor (which keeps its own secret-key list and its own marker), and
 * encodes the result again.
 *
 * - A string that parses to an object or array is redacted and re-encoded.
 * - A string that parses to another string ("double-encoded") is unwrapped
 *   one layer at a time, up to MAX_JSON_STRING_UNWRAP_DEPTH layers, and the
 *   redacted container is encoded again the same number of times, so the
 *   result parses back to the same depth.
 * - A value still wrapped after the bound is replaced whole by the caller's
 *   marker (fail closed).
 * - Any error while redacting or re-encoding returns the marker. The
 *   function never throws.
 * - Any other string (plain text, a number, a boolean, null) is not a
 *   JSON-encoded container: the function returns `undefined` and the caller
 *   applies whatever it does to plain strings.
 */

/**
 * Most JSON.parse layers peeled off one string value to reach a JSON object
 * or array.
 */
export const MAX_JSON_STRING_UNWRAP_DEPTH = 8;

/**
 * Deepest nesting a walker that uses this helper should visit. Every object,
 * array and JSON-string unwrap counts as one level. Walkers replace anything
 * below this level with their marker (fail closed), so a hostile argument
 * cannot overflow the stack.
 */
export const MAX_REDACT_DEPTH = 64;

/**
 * Redacts a container found inside a JSON-encoded string. `depth` is the
 * nesting level of the container, one deeper than the string that held it.
 */
export type ContainerRedactor = (container: object, depth: number) => unknown;

/** JSON.parse that reports failure as `ok: false` instead of throwing. */
function tryParseJson(text: string): { ok: boolean; value?: unknown } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

function isContainer(value: unknown): value is object {
  return typeof value === "object" && value !== null;
}

function unwrapAndRedact(
  text: string,
  depth: number,
  redactContainer: ContainerRedactor,
  marker: string,
): string | undefined {
  let current = text;
  for (let layers = 1; layers <= MAX_JSON_STRING_UNWRAP_DEPTH; layers++) {
    const parsed = tryParseJson(current);
    if (!parsed.ok) return undefined;
    if (typeof parsed.value === "string") {
      current = parsed.value;
      continue;
    }
    if (!isContainer(parsed.value)) return undefined;
    let encoded = JSON.stringify(redactContainer(parsed.value, depth + 1));
    if (typeof encoded !== "string") return marker;
    for (let i = 1; i < layers; i++) encoded = JSON.stringify(encoded);
    return encoded;
  }
  // `current` was reached after the bound and is a string. Plain text there
  // is left to the caller; anything that still parses as a string, object or
  // array may hide a secret deeper than the bound allows us to look.
  const rest = tryParseJson(current);
  return rest.ok && (typeof rest.value === "string" || isContainer(rest.value))
    ? marker
    : undefined;
}

/**
 * Redacts the JSON document inside a string value. Returns the re-encoded,
 * redacted string, `marker` when the value cannot be redacted safely, or
 * `undefined` when `text` is not a JSON-encoded object or array. Never throws.
 */
export function redactJsonEncodedString(
  text: string,
  depth: number,
  redactContainer: ContainerRedactor,
  marker: string,
): string | undefined {
  try {
    return unwrapAndRedact(text, depth, redactContainer, marker);
  } catch {
    // Fail closed: a value that cannot be redacted safely is not logged.
    return marker;
  }
}
