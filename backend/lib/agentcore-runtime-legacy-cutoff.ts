import type { Construct } from "constructs";

/**
 * Lambda environment for the AgentCore runtime legacy cutoff.
 *
 * An imported AGENTCORE_RUNTIME record created before administrators' approval
 * of platform-account targets was stamped on the record has neither vended
 * invoke-role credentials nor that marker. Such a record keeps invoking, with
 * the platform identity, until this ISO date; after it the invoke refuses and
 * points at re-import (see utils/agentcore-runtime-identity.ts). Set it with
 * `-c agentcoreRuntimeLegacyCutoff=2027-03-01T00:00:00Z`. Default: unset, so
 * legacy records keep working and every use is counted by the
 * AgentCoreRuntimeLegacyPlatformInvoke metric (namespace Citadel/Authz).
 */
export function agentcoreRuntimeLegacyCutoffEnv(
  scope: Construct,
): Record<string, string> {
  const raw = scope.node.tryGetContext("agentcoreRuntimeLegacyCutoff");
  if (raw === undefined || raw === null || raw === "") return {};
  if (typeof raw !== "string" || Number.isNaN(Date.parse(raw))) {
    throw new Error(
      `Invalid context agentcoreRuntimeLegacyCutoff: "${String(raw)}" is not an ISO date`,
    );
  }
  return { AGENTCORE_RUNTIME_LEGACY_CUTOFF: raw };
}
