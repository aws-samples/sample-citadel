/**
 * The authority gate's own mode parameter (CIT-817).
 *
 * The Step Runner evaluates the authority graph (case law, authority units,
 * composition contracts, constitutional layers) for each workflow node it
 * dispatches (arbiter/stepRunner/executor.py `_check_authority_gate`), as the
 * Supervisor does in `governed_process_agent_call`. It decides in the mode of
 * `/citadel/governance/dispatch-authority/<env>`, not in the shared
 * `/citadel/governance/enforce/<env>`: the shared mode is already `strict` in
 * dev, so a gate that followed it would refuse the first node whose agent no
 * authority unit covers before anyone had seen what it would refuse. The
 * parameter is operator-owned, so it is a create-only seed
 * (lib/create-only-ssm-seed.ts) hosted in GovernanceStack next to the other
 * governance mode seeds. ArbiterStack names it in the
 * `DISPATCH_AUTHORITY_MODE_PARAMETER` variable of the Step Runner and grants it
 * `ssm:GetParameter` on that one parameter. Name and seed value live here so the
 * two stacks cannot disagree.
 */
import { releaseGateSeedValue } from "./release-gate-mode";

/** SSM name of the authority gate's mode parameter in `environment`. */
export function dispatchAuthorityParameterName(environment: string): string {
  return `/citadel/governance/dispatch-authority/${environment}`;
}

/**
 * The value a NEW environment starts with: `strict` when the name starts with
 * `prod`, `shadow` otherwise. This is the release gate's rule
 * (`releaseGateSeedValue`), so the gates cannot disagree on what a production
 * environment is. A new production environment refuses a node its authority
 * graph denies from the first deploy; every other environment records the
 * finding and counts `AuthorityDispatchWouldBlock` and refuses nothing until an
 * operator flips it. An existing parameter is never rewritten.
 */
export function dispatchAuthoritySeedValue(
  environment: string,
): "strict" | "shadow" {
  return releaseGateSeedValue(environment);
}
