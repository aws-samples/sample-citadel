/**
 * Pure helpers that keep the STS external id of an imported agent's
 * cross-account invoke role out of persisted records and client responses.
 * No AWS SDK imports, so low-level modules (the registry service) can use it.
 */

/**
 * Remove `invocation.externalId` from a config JSON string (the record
 * description shape `{ name, manifest, invocation, origin }`). Anything that is
 * not a JSON object, or has no inline external id, is returned unchanged
 * (same string, byte-identical).
 */
export function redactInvocationExternalIdFromConfig(
  configJson: string,
): string;
export function redactInvocationExternalIdFromConfig(
  configJson: string | undefined,
): string | undefined;
export function redactInvocationExternalIdFromConfig(
  configJson: string | undefined,
): string | undefined {
  if (typeof configJson !== "string" || configJson === "") return configJson;
  let parsed: unknown;
  try {
    parsed = JSON.parse(configJson);
  } catch {
    // intentional-empty-catch: plain-text legacy descriptions are not JSON; nothing to redact.
    return configJson;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return configJson;
  }
  const invocation = (parsed as Record<string, unknown>).invocation;
  if (
    typeof invocation !== "object" ||
    invocation === null ||
    Array.isArray(invocation) ||
    !("externalId" in invocation)
  ) {
    return configJson;
  }
  delete (invocation as Record<string, unknown>).externalId;
  return JSON.stringify(parsed);
}
