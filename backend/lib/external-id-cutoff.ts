import type { Construct } from "constructs";

/**
 * Lambda environment for the legacy external-id grace period.
 *
 * Records created before Citadel minted one STS external id per organisation
 * carry a stored (tenant-chosen) id. Those are refused by default, and the hop
 * points at re-attestation (see utils/external-id.ts). Setting this context is
 * an opt-in grace period: the stored id keeps working until the ISO date, and
 * every use is counted by the ExternalIdLegacyUsed metric. Set it with
 * `-c externalIdLegacyCutoff=2027-03-01T00:00:00Z`, or with the
 * EXTERNAL_ID_LEGACY_CUTOFF environment variable when deploying through
 * deploy.sh. Default: unset, so legacy ids are refused. Synth throws on a value
 * that is not an ISO date.
 */
export function externalIdLegacyCutoffEnv(
  scope: Construct,
): Record<string, string> {
  const raw = scope.node.tryGetContext("externalIdLegacyCutoff");
  if (raw === undefined || raw === null || raw === "") return {};
  if (typeof raw !== "string" || Number.isNaN(Date.parse(raw))) {
    throw new Error(
      `Invalid context externalIdLegacyCutoff: "${String(raw)}" is not an ISO date`,
    );
  }
  return { EXTERNAL_ID_LEGACY_CUTOFF: raw };
}
