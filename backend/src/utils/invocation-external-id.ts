/**
 * Where the external id of an imported agent's cross-account invoke role lives.
 *
 * The id is stored in Secrets Manager (`/citadel/agents/{orgId}/{id}`, the same
 * store the import flow uses for invocation secrets). The Registry record keeps
 * only `invocation.externalIdRef`, the secret ARN. It is never written to the
 * record description or customMetadata and never returned to clients.
 *
 * Compatibility: records imported before this change carry the id inline in
 * `invocation.externalId`. {@link hydrateInvocationExternalId} reads the stored
 * secret first and falls back to the inline value, so those records keep
 * working unchanged.
 */
import type { AgentInvocationBlock } from "../services/registry-service";

export { redactInvocationExternalIdFromConfig } from "./invocation-redact";

/**
 * Return a copy of `invocation` whose `externalId` is populated for an STS
 * assume. The hydrated copy is in-memory only and must never be persisted or
 * logged. A stored reference wins over a legacy inline value; with neither, the
 * block is returned as is.
 *
 * @throws when a reference exists but the org is unknown or the secret cannot
 *   be read (fail closed: never assume a role without its external id).
 */
export async function hydrateInvocationExternalId(
  invocation: AgentInvocationBlock,
  orgId: string | undefined,
): Promise<AgentInvocationBlock> {
  const ref = invocation.externalIdRef;
  if (typeof ref !== "string" || ref === "") return invocation;
  if (!orgId) {
    throw new Error(
      "Cannot resolve the stored external id: record organization is unknown",
    );
  }
  // Loaded lazily: credential-manager builds AWS clients at import time, which
  // callers on the cold-start path (the message handler) deliberately avoid.
  const { getAgentInvocationSecret } = await import("./credential-manager");
  const externalId = await getAgentInvocationSecret(ref, orgId);
  return { ...invocation, externalId };
}
