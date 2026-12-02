import type { Construct } from "constructs";

/**
 * Lambda environment for the import invoke legacy cutoff.
 *
 * An imported AGENTCORE_RUNTIME, LAMBDA_INVOKE or BEDROCK_AGENT record created
 * before administrators' approval of platform-account targets was stamped on
 * the record has neither vended invoke-role credentials nor that marker. Such a
 * record keeps invoking, with the platform identity, until this ISO date; after
 * it the invoke refuses and points at re-import (see
 * utils/import-invoke-identity.ts). Set it with
 * `-c importInvokeLegacyCutoff=2027-03-01T00:00:00Z`. The CIT-477 context name
 * `agentcoreRuntimeLegacyCutoff` is honoured when the new one is unset, and now
 * covers all three protocols. Default: unset, so legacy records keep working
 * and every use is counted by the AgentCoreRuntimeLegacyPlatformInvoke metric
 * (namespace Citadel/Authz, dimension Protocol).
 */
const CONTEXT_KEYS = [
  "importInvokeLegacyCutoff",
  "agentcoreRuntimeLegacyCutoff",
] as const;

export function importInvokeLegacyCutoffEnv(
  scope: Construct,
): Record<string, string> {
  for (const key of CONTEXT_KEYS) {
    const raw = scope.node.tryGetContext(key);
    if (raw === undefined || raw === null || raw === "") continue;
    if (typeof raw !== "string" || Number.isNaN(Date.parse(raw))) {
      throw new Error(
        `Invalid context ${key}: "${String(raw)}" is not an ISO date`,
      );
    }
    return { IMPORT_INVOKE_LEGACY_CUTOFF: raw };
  }
  return {};
}
