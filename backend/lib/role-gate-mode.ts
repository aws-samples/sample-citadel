/**
 * The shared role gate's mode parameter (CIT-657 PR 4).
 *
 * `/citadel/authz/role-gate/<env>` stages the project, workflow, tool and
 * data-store write gates and the platform-admin write confinement of
 * `assertRowOrg`. It is operator-owned, so BackendStack seeds it create-only
 * (an existing parameter is never rewritten). Name and seed value live here.
 */
import { releaseGateSeedValue } from "./release-gate-mode";

/** SSM name of the role gate's mode parameter in `environment`. */
export function roleGateParameterName(environment: string): string {
  return `/citadel/authz/role-gate/${environment}`;
}

/**
 * The value a NEW environment starts with: `strict` when the name starts with
 * `prod`, `shadow` otherwise. This is the release gate's rule
 * (`releaseGateSeedValue`), so the two gates cannot disagree on what a
 * production environment is. A new production environment therefore enforces
 * the role gate from its first deploy; every other environment records
 * would-block evidence and refuses nothing until an operator flips it.
 */
export function roleGateSeedValue(environment: string): "strict" | "shadow" {
  return releaseGateSeedValue(environment);
}
