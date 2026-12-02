/**
 * Where the external id of an imported agent's cross-account invoke role lives.
 *
 * The id is stored in Secrets Manager (`/citadel/agents/{orgId}/{id}`, the same
 * store the import flow uses for invocation secrets). The Registry record keeps
 * only `invocation.externalIdRef`, the secret ARN. It is never written to the
 * record description or customMetadata and never returned to clients.
 *
 * Since org-minted ids, NEW imports store no id at all: the hop presents the
 * organisation's id. Records imported before that carry the id in Secrets
 * Manager (`externalIdRef`) or inline in `invocation.externalId`;
 * {@link hydrateInvocationExternalId} refuses those (legacy rule) unless
 * EXTERNAL_ID_LEGACY_CUTOFF names a future date (an opt-in grace period).
 */
import type { AgentInvocationBlock } from "../services/registry-service";
import { resolveHopExternalId, type ExternalIdHop } from "./external-id";

export { redactInvocationExternalIdFromConfig } from "./invocation-redact";

/**
 * Return a copy of `invocation` whose `externalId` is populated for an STS
 * assume. The hydrated copy is in-memory only and must never be persisted or
 * logged.
 *
 * The id is the organisation's, minted by the platform
 * ({@link resolveHopExternalId}). A record imported before that carries its own
 * id (stored reference first, inline value second); it is refused unless
 * EXTERNAL_ID_LEGACY_CUTOFF names a future date, and during that grace period
 * it is used with the `ExternalIdLegacyUsed` metric. A block that names no role to assume is returned as is.
 *
 * @throws when a reference exists but the org is unknown or the secret cannot
 *   be read, when the organisation's id cannot be resolved, or when a legacy id
 *   is refused (no cutoff, or past it; fail closed: never assume a role without its external
 *   id).
 */
export async function hydrateInvocationExternalId(
  invocation: AgentInvocationBlock,
  orgId: string | undefined,
  hop: ExternalIdHop = "import-invoke",
): Promise<AgentInvocationBlock> {
  const ref = invocation.externalIdRef;
  let legacyId: string | undefined;
  if (typeof ref === "string" && ref !== "") {
    if (!orgId) {
      throw new Error(
        "Cannot resolve the stored external id: record organization is unknown",
      );
    }
    // Loaded lazily: credential-manager builds AWS clients at import time, which
    // callers on the cold-start path (the message handler) deliberately avoid.
    const { getAgentInvocationSecret } = await import("./credential-manager");
    legacyId = await getAgentInvocationSecret(ref, orgId);
  } else if (
    typeof invocation.externalId === "string" &&
    invocation.externalId.trim() !== ""
  ) {
    legacyId = invocation.externalId;
  }

  const assumesARole = Boolean(
    invocation.roleArn || invocation.analysisRoleArn,
  );
  if (legacyId === undefined && !assumesARole) return invocation;

  const externalId = await resolveHopExternalId({
    org: orgId ?? "",
    hop,
    legacyId,
  });
  return { ...invocation, externalId };
}
