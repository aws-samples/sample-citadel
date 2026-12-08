/**
 * release-binding.ts — the two bindings a release must satisfy, shared by
 * the cut (release-resolver.ts's cutAgentRelease) and by every path that
 * makes a release live (environment-release-pointer-resolver.ts: promote,
 * startCanary, promoteCanary). One definition, so a release cut before a
 * rule existed is held to the same rule when it is promoted.
 *
 *   1. Record binding (CIT-639): the registry record snapshotted into the
 *      release is the released agent's own record (record id equals the
 *      release's agentTargetId).
 *   2. Project binding (CIT-662): the execution spec the release pins
 *      belongs to the project the agent was fabricated for. The agent's
 *      project is `sourceProjectId` in its registry descriptor
 *      (customDescriptorContent); the spec's is `ExecutionSpecification.projectId`.
 *
 * No-project rule: an agent whose descriptor names no project (no
 * `sourceProjectId`, null or empty: agents created directly through
 * createAgentConfig, imported agents and platform agents are never tied to a
 * project) has no project to bind, so the project binding does not apply and
 * the organisation checks (already made by the caller) are the only boundary.
 * When BOTH name a project, they must be equal. A `sourceProjectId` that is
 * present but not a string is refused, never read as "no project".
 *
 * Every error here names no id, no project and no status. The callers run
 * these checks only after the organisation checks, so the text is never
 * reachable for another tenant's rows (CIT-634).
 */

export const RECORD_NOT_AGENTS_MESSAGE =
  "ValidationError: registry record belongs to a different agent than the release";
export const SPEC_PROJECT_MISMATCH_MESSAGE =
  "ValidationError: exec spec belongs to a different project than the agent";
export const AGENT_PROJECT_UNREADABLE_MESSAGE =
  "ValidationError: registry record project is not readable";
export const AGENT_SNAPSHOT_UNREADABLE_MESSAGE =
  "ValidationError: release agent config snapshot is not readable";

/** The record id must be the released agent's (CIT-639). */
export function assertRecordBoundToAgent(
  recordId: string,
  agentTargetId: string,
): void {
  if (recordId !== agentTargetId) {
    throw new Error(RECORD_NOT_AGENTS_MESSAGE);
  }
}

/** The agent's project from its parsed registry descriptor, or null when the
 * agent names none (see the no-project rule above). */
export function agentProjectIdFromMeta(meta: {
  sourceProjectId?: unknown;
}): string | null {
  const value = meta.sourceProjectId;
  if (value === undefined || value === null || value === "") {
    return null;
  }
  if (typeof value !== "string") {
    throw new Error(AGENT_PROJECT_UNREADABLE_MESSAGE);
  }
  return value;
}

/** Same as agentProjectIdFromMeta, for the descriptor text a release
 * snapshots in `agentConfig.content`. Unparseable text is refused. */
export function agentProjectIdFromDescriptorContent(
  content: string,
): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new Error(AGENT_SNAPSHOT_UNREADABLE_MESSAGE);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(AGENT_SNAPSHOT_UNREADABLE_MESSAGE);
  }
  return agentProjectIdFromMeta(parsed as { sourceProjectId?: unknown });
}

/** The spec's project must be the agent's project when the agent names one
 * (CIT-662). Never passes silently when two named projects differ. */
export function assertSpecProjectBoundToAgent(
  agentProjectId: string | null,
  specProjectId: string,
): void {
  if (agentProjectId !== null && agentProjectId !== specProjectId) {
    throw new Error(SPEC_PROJECT_MISMATCH_MESSAGE);
  }
}
