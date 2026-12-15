/**
 * pending-audit.ts — the ledger row of a decision whose mutation is not a
 * DynamoDB write (CIT-698). The registry transition (approve or reject of an
 * agent, app or tool record) goes through the AgentCore Registry, so it cannot
 * share a transaction with the ledger row (see commitWithAuditRow in
 * governance-ledger-writer.ts for the DynamoDB case).
 *
 *   1. beginPendingAudit, BEFORE the mutation: a row marked PENDING. A failed
 *      write throws LedgerWriteError and the caller must not mutate.
 *   2. the mutation.
 *   3. completePendingAudit, AFTER it: the outcome row. It never throws.
 *
 * Reading the ledger: a PENDING row with no completed row after it (same
 * target, `details.pendingFindingId`) means the change may or may not have
 * been applied: look at the record itself. A completed row means it was.
 * Both rows carry the intended decision, the target, the actor and the
 * organisation. Failures count in the LedgerWriteError metric, which the
 * telemetry stack alarms on (docs/RUNBOOKS.md#citadel-ledger-write-error).
 */
import { writeAuditRow, type AuditRowInput } from "./governance-ledger-writer";

/** A pending ledger row written before a mutation that is not a DynamoDB write. */
export interface PendingAudit {
  findingId: string;
}

/**
 * Writes the PENDING row. Await it BEFORE the mutation: it throws
 * LedgerWriteError on failure and the caller must then not mutate. The row
 * carries the decision, target, actor and organisation of `input`, with the
 * reason prefixed "PENDING: " and details.phase "pending".
 */
export async function beginPendingAudit(
  input: AuditRowInput,
): Promise<PendingAudit> {
  const findingId = await writeAuditRow({
    ...input,
    reason: `PENDING: ${input.reason}`,
    details: { ...input.details, phase: "pending" },
  });
  return { findingId };
}

/**
 * Writes the completed row after the mutation of a pending audit. It never
 * throws: the mutation has been applied and the pending row already names it,
 * so a failed write is logged and counted (LedgerWriteError metric) and the
 * decision stands.
 */
export async function completePendingAudit(
  pending: PendingAudit,
  input: AuditRowInput,
): Promise<void> {
  try {
    await writeAuditRow({
      ...input,
      details: {
        ...input.details,
        phase: "completed",
        pendingFindingId: pending.findingId,
      },
    });
  } catch (err: unknown) {
    console.error(
      "pending-audit: completed row not recorded; the pending row stands",
      {
        scope: input.scope,
        target: input.targetAgent,
        pendingFindingId: pending.findingId,
        error: err instanceof Error ? err.message : String(err),
      },
    );
  }
}
