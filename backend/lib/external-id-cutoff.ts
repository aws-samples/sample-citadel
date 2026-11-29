import type { Construct } from "constructs";

/**
 * Lambda environment for the legacy external-id cutoff.
 *
 * Records created before Citadel minted one STS external id per organisation
 * keep using their stored (tenant-chosen) id until this ISO date; after it the
 * hop refuses and points at re-attestation (see utils/external-id.ts). Set it
 * with `-c externalIdLegacyCutoff=2027-03-01T00:00:00Z`. Default: unset, so
 * legacy ids keep working and every use is counted by the ExternalIdLegacyUsed
 * metric.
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
