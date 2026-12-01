/**
 * Effective governance enforcement mode for an organisation.
 *
 * Mode order is permissive < shadow < strict. An organisation override can
 * only tighten the deployment mode, so the effective mode is the stricter of
 * the two. A missing or unrecognised override leaves the deployment mode in
 * place.
 *
 * This is a display copy of the rule in backend/src/utils/governance-flag.ts
 * and arbiter/governance/hierarchy.py; the backend is authoritative. All three
 * are tested against backend/test/fixtures/governance-org-mode-parity.json.
 */

export type EnforcementMode = 'permissive' | 'shadow' | 'strict';

/** Ordered from loosest to strictest. */
export const ENFORCEMENT_MODES: readonly EnforcementMode[] = ['permissive', 'shadow', 'strict'];

export function isEnforcementMode(value: unknown): value is EnforcementMode {
  return typeof value === 'string' && (ENFORCEMENT_MODES as readonly string[]).includes(value);
}

function rank(mode: EnforcementMode): number {
  return ENFORCEMENT_MODES.indexOf(mode);
}

/**
 * The stricter of the deployment mode and the organisation override.
 * Returns null when the deployment mode is not a known mode, because the
 * effective mode cannot be worked out without it.
 */
export function effectiveEnforcementMode(
  deployment: unknown,
  orgOverride: unknown,
): EnforcementMode | null {
  if (!isEnforcementMode(deployment)) return null;
  if (!isEnforcementMode(orgOverride)) return deployment;
  return rank(orgOverride) > rank(deployment) ? orgOverride : deployment;
}

/** Modes strictly stricter than `mode`, loosest first. */
export function stricterEnforcementModes(mode: EnforcementMode): EnforcementMode[] {
  return ENFORCEMENT_MODES.filter((m) => rank(m) > rank(mode));
}
