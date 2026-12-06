/**
 * CIT-032: pure helpers for supervisor orchestrations parked on an ESCALATE
 * decision, shared by the execution resolver's approve / deny / list paths.
 *
 * A parked orchestration is a row of the orchestration table (owned by the
 * arbiter) whose `approvalRequest` has scope `orchestration`. The existing
 * `approveExecution` / `denyExecution` mutations reach it with
 * `nodeId` = `__orchestration__` and `executionId` = the orchestration id; the
 * existing Escalations page lists it as an `Execution`. No I/O here: the
 * resolver reads the rows and emits the event; the supervisor applies it.
 */

/** `nodeId` that selects an orchestration row. Real node ids never start with `__`. */
export const ORCHESTRATION_SENTINEL = "__orchestration__";

const ORCHESTRATION_SCOPE = "orchestration";

/** DetailType the supervisor consumes (SupervisorResumeRule). */
export const ORCHESTRATION_RESUME_EVENT = "orchestration.resume.requested";

/** `workflowId` an orchestration is listed under: it has no workflow. */
export const ORCHESTRATION_WORKFLOW_ID = "supervisor";

/** Longest human reason forwarded with a denial. */
export const MAX_DECISION_REASON_CHARS = 500;

/** Attributes the resolver reads; never the conversation (it can be large). */
export const ORCHESTRATION_PROJECTION =
  "orchestrationId, #status, orgId, #instance, runId, approvalRequest";
export const ORCHESTRATION_PROJECTION_NAMES: Record<string, string> = {
  "#status": "status",
  "#instance": "instance",
};

export interface OrchestrationApprovalRequest {
  requestType?: string;
  scope?: string | null;
  reason?: string;
  requestedBy?: string;
  requestedAt?: string;
  expiresAt?: string | null;
  resumeToken?: string;
  decidedBy?: string | null;
  decidedAt?: string | null;
  decision?: string | null;
  metadata?: { appId?: string } & Record<string, unknown>;
}

export interface OrchestrationRow {
  orchestrationId: string;
  orgId?: string;
  status?: string;
  /** Epoch seconds the orchestration was created. */
  instance?: number;
  runId?: string;
  approvalRequest?: OrchestrationApprovalRequest;
}

/** The request of a row that holds an orchestration approval request, else null. */
export function orchestrationRequest(
  row: OrchestrationRow | null | undefined,
): OrchestrationApprovalRequest | null {
  const request = row?.approvalRequest;
  if (
    !request ||
    typeof request !== "object" ||
    request.scope !== ORCHESTRATION_SCOPE
  ) {
    return null;
  }
  return request;
}

/** True while the row waits for a human decision. */
export function isOpenOrchestrationRequest(
  row: OrchestrationRow | null | undefined,
): boolean {
  const request = orchestrationRequest(row);
  return !!request && row?.status === "awaiting_approval" && !request.decision;
}

/**
 * True when an approval request's expiry has passed (never for a missing,
 * null or unparseable one). Shared by the supervisor-orchestration branch and
 * the per-node / `__execution__` branches of approveExecution, so every
 * approve path refuses a request the policy's timeout has already run out.
 */
export function isApprovalRequestExpired(
  request: { expiresAt?: string | null },
  now: number = Date.now(),
): boolean {
  if (!request.expiresAt) return false;
  const expiresAt = Date.parse(request.expiresAt);
  return Number.isFinite(expiresAt) && now >= expiresAt;
}

/**
 * The row as the API `Execution` the Escalations page renders.
 *
 * Only display fields leave the resolver: never the resume token and never the
 * held-call metadata (hashes of tool inputs).
 */
export function toOrchestrationApiExecution(
  row: OrchestrationRow,
): Record<string, unknown> {
  const request = orchestrationRequest(row) ?? {};
  const startedAt =
    typeof row.instance === "number" && Number.isFinite(row.instance)
      ? new Date(row.instance * 1000).toISOString()
      : (request.requestedAt ?? new Date(0).toISOString());
  return {
    executionId: row.orchestrationId,
    workflowId: ORCHESTRATION_WORKFLOW_ID,
    appId: request.metadata?.appId ?? null,
    orgId: row.orgId ?? "",
    status: "awaiting_approval",
    startedAt,
    triggeredBy: request.requestedBy ?? "supervisor",
    ...(row.runId ? { runId: row.runId } : {}),
    approvalRequests: [
      {
        nodeId: ORCHESTRATION_SENTINEL,
        requestType: request.requestType ?? "escalation",
        reason: request.reason ?? null,
        requestedBy: request.requestedBy ?? null,
        requestedAt: request.requestedAt ?? null,
        expiresAt: request.expiresAt ?? null,
        decidedBy: request.decidedBy ?? null,
        decidedAt: request.decidedAt ?? null,
        decision: request.decision ?? null,
        scope: ORCHESTRATION_SCOPE,
      },
    ],
  };
}

/**
 * Detail of `orchestration.resume.requested`.
 *
 * `decidedBy` is the verified identity, never a request argument. The org is
 * the ROW's org (the resolver already checked the caller against it; an admin
 * may decide across orgs), because the supervisor accepts the event only when
 * every org in it equals the row's.
 */
export function buildOrchestrationResumeDetail(
  row: OrchestrationRow,
  decision: "approved" | "denied",
  decidedBy: string,
  reason?: string,
): Record<string, unknown> {
  const request = orchestrationRequest(row)!;
  return {
    orchestrationId: row.orchestrationId,
    orgId: row.orgId,
    ...(row.runId ? { runId: row.runId } : {}),
    approval_decision: {
      decision,
      node_id: ORCHESTRATION_SENTINEL,
      resume_token: request.resumeToken,
      decided_by: decidedBy,
      org_id: row.orgId,
      ...(decision === "denied" && reason
        ? { reason: reason.slice(0, MAX_DECISION_REASON_CHARS) }
        : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// listAwaitingApprovals pagination
// ---------------------------------------------------------------------------

type ScanKey = Record<string, unknown>;

/**
 * One cursor per source. A key means the source has more pages; an absent key
 * means it is exhausted (or, on the first call, not started: see
 * `decodeAwaitingToken`).
 */
export interface AwaitingCursors {
  /** Executions table cursor. */
  e?: ScanKey;
  /** Orchestration table cursor. */
  o?: ScanKey;
}

export interface AwaitingPaging {
  scanExecutions: boolean;
  scanOrchestrations: boolean;
  executionKey?: ScanKey;
  orchestrationKey?: ScanKey;
}

function isKey(value: unknown): value is ScanKey {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/**
 * Where each source resumes. No token: both sources start. A token written by
 * this version holds one cursor per source that has more. A token from before
 * this change is a bare executions key (it has no `e` / `o`): it resumes the
 * executions scan only.
 */
export function decodeAwaitingToken(
  nextToken: string | undefined,
): AwaitingPaging {
  if (!nextToken) {
    return { scanExecutions: true, scanOrchestrations: true };
  }
  const parsed: unknown = JSON.parse(nextToken);
  if (!isKey(parsed)) {
    throw new Error("Invalid nextToken");
  }
  if ("e" in parsed || "o" in parsed) {
    const e = isKey(parsed.e) ? parsed.e : undefined;
    const o = isKey(parsed.o) ? parsed.o : undefined;
    return {
      scanExecutions: !!e,
      scanOrchestrations: !!o,
      executionKey: e,
      orchestrationKey: o,
    };
  }
  return {
    scanExecutions: true,
    scanOrchestrations: false,
    executionKey: parsed,
  };
}

/** The token for the next call, or undefined when both sources are exhausted. */
export function encodeAwaitingToken(
  cursors: AwaitingCursors,
): string | undefined {
  if (!cursors.e && !cursors.o) return undefined;
  return JSON.stringify({
    ...(cursors.e ? { e: cursors.e } : {}),
    ...(cursors.o ? { o: cursors.o } : {}),
  });
}
