/**
 * Name of the arbiter's orchestration table (CIT-032).
 *
 * ArbiterStack creates the table; BackendStack's execution resolver reads it to
 * list and decide supervisor orchestrations parked on an ESCALATE decision.
 * ArbiterStack depends on BackendStack (event bus, agent table), so the table
 * cannot be passed back as a construct without a cycle. Both stacks derive the
 * name from this one function instead, so it cannot drift.
 */
export function orchestrationTableName(environment: string): string {
  return `citadel-agent-orchestration-${environment}`;
}
