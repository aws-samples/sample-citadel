/**
 * release-finding-key.ts — the one place that derives the ledger key of a
 * release-promotion finding (CIT-754).
 *
 * Both writers (release-gate-finding-writer.ts and
 * release-promotion-approval-writer.ts) write a write-once row whose id is a
 * hash of this key. The key used to name only the org, agent, environment,
 * release and decision, so a second promotion of the same release into the
 * same environment (a re-promotion after a rollback, or promoteCanary after
 * startCanary) hit the write-once condition and was dropped: the ledger kept
 * the first approver for a promotion they did not approve.
 *
 * The key now also names the promotion attempt: the version of the
 * environment pointer the decision was taken against, and the decider. A
 * retry of one attempt (same pointer version, same user) still writes the
 * same id and dedupes; a later move of the pointer, or another approver,
 * writes a new row.
 */
import { createHash } from "crypto";
import type { EnvironmentLiteral } from "../../types";

export interface ReleaseFindingKeyInput {
  orgId: string;
  agentTargetId: string;
  environment: EnvironmentLiteral;
  releaseId: string;
  decision: string;
  /** Server-derived caller identity (authContext.userId). */
  decidedBy: string;
  /** Version of the environment pointer the decision was taken against;
   * null when no pointer exists yet (first promotion into the environment). */
  expectedPointerVersion: number | null;
  /** Segment that keeps one writer's ids apart from the other's. */
  kind?: "approval";
}

export function releaseFindingId(input: ReleaseFindingKeyInput): string {
  const version =
    input.expectedPointerVersion === null ||
    input.expectedPointerVersion === undefined
      ? "none"
      : String(input.expectedPointerVersion);
  const base = `${input.orgId}#${input.agentTargetId}#${input.environment}#${input.releaseId}`;
  const kind = input.kind ? `#${input.kind}` : "";
  const raw = `${base}${kind}#${input.decision}#v${version}#${input.decidedBy}`;
  return createHash("sha256").update(raw).digest("hex");
}
