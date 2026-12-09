/**
 * The release gate's own mode parameter (CIT-734).
 *
 * The release-aware dispatch gate (Supervisor step 5b, Step Runner
 * `_check_release_gate`) decides in the mode of
 * `/citadel/governance/release-gate/<env>`, not in the shared
 * `/citadel/governance/enforce/<env>`. The parameter is operator-owned, so it is
 * a create-only seed (lib/create-only-ssm-seed.ts) hosted in GovernanceStack
 * next to the other governance mode seeds. ArbiterStack names it in the
 * `RELEASE_GATE_MODE_PARAMETER` variable of the two functions that run the gate
 * and grants them `ssm:GetParameter` on that one parameter. Name and seed value
 * live here so the two stacks cannot disagree.
 */

/** SSM name of the release gate's mode parameter in `environment`. */
export function releaseGateParameterName(environment: string): string {
  return `/citadel/governance/release-gate/${environment}`;
}

/**
 * The value a NEW environment starts with: `strict` when the name starts with
 * `prod`, `shadow` otherwise. The prefix test is the one `setGovernanceMode`
 * applies (`env.startsWith("prod")`, governance-ui-resolver.ts
 * validateTransition). Production therefore refuses an agent that has no
 * release pointer from its first deploy; every other environment records
 * `ReleaseDispatchWouldBlock` and refuses nothing until an operator flips it.
 * An existing parameter is never rewritten.
 */
export function releaseGateSeedValue(environment: string): "strict" | "shadow" {
  return environment.startsWith("prod") ? "strict" : "shadow";
}
