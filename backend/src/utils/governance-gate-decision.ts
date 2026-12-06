/**
 * Pure gate-outcome decision (CIT-623).
 *
 * What a governance gate does when its requirement is NOT met:
 *   - grandfathered  => "allow"  (bypass; telemetry is the caller's job)
 *   - strict         => "reject"
 *   - shadow         => "record" (allow, and record a would-block)
 *   - permissive     => "allow"
 *
 * Vocabulary mirrors the Python side (record_approval.decide): "record" is
 * `would_block=True, refused=False`; "reject" is `refused=True`. No I/O.
 */

import type { GovernanceEnforce } from "./governance-flag";

export type GateOutcome = "allow" | "record" | "reject";

export function decideGateOutcome(
  mode: GovernanceEnforce,
  grandfathered: boolean,
): GateOutcome {
  if (grandfathered) return "allow";
  if (mode === "strict") return "reject";
  if (mode === "shadow") return "record";
  return "allow";
}
