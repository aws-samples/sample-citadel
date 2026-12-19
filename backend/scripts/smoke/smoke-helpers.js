/**
 * smoke-helpers.js — Pure helper functions for the deployed smoke test.
 *
 * CJS module so that both the ESM smoke script (deployed-smoke.mjs) and
 * the Jest test suite (CJS/ts-jest) can consume it.
 */

"use strict";

/**
 * Classify an incoming AppSync WS message for subscription checks.
 * @returns {"ack"|"turn_accepted"|"agent_message"|"error"|"keepalive"|"other"}
 */
function classifyMessage(msg) {
  if (!msg || typeof msg !== "object") return "other";
  if (msg.type === "connection_ack") return "ack";
  if (msg.type === "ka") return "keepalive";
  if (msg.type === "error" || msg.type === "connection_error") return "error";
  if (msg.type === "start_ack") return "other";
  if (msg.type === "data") {
    const raw = msg.payload?.data;
    if (!raw) return "other";
    const data = typeof raw === "string" ? JSON.parse(raw) : raw;
    const cm = data.onConversationMessage ?? data.sendMessage;
    if (!cm) return "other";
    if (cm.messageType === "TURN_ACCEPTED") return "turn_accepted";
    if (
      cm.messageType === "AGENT_RESPONSE" ||
      cm.messageType === "SYSTEM_NOTIFICATION" ||
      cm.messageType === "PROGRESS_UPDATE"
    ) {
      return "agent_message";
    }
    return "other";
  }
  return "other";
}

/**
 * Shape a final JSON report from an array of check results.
 */
function shapeReport(checks) {
  const passed = checks.filter((c) => c.pass).length;
  const failed = checks.length - passed;
  return {
    timestamp: new Date().toISOString(),
    checks,
    summary: { total: checks.length, passed, failed },
  };
}

/**
 * Race a promise against a timeout. Rejects with a descriptive error
 * if the timeout fires first.
 */
function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${label}: timed out after ${ms}ms`)),
      ms,
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Classify the outcome of a subscription-negative probe.
 *
 * @param {"start_ack"|"start_error"|"error"|"connection_error"|"timeout"} outcome
 *   The WS message type (or "timeout") observed after sending the subscribe
 *   frame for the zero-project.
 * @returns {{ pass: boolean, error?: string, detail?: string }}
 */
function classifySubNegative(outcome) {
  switch (outcome) {
    case "start_ack":
      return {
        pass: false,
        error:
          "subscription accepted for an unauthorised project; connect-time authoriser missing",
        detail: "start_ack",
      };
    case "start_error":
      return { pass: true, detail: "start_error" };
    case "error":
      return { pass: true, detail: "error" };
    case "connection_error":
      return { pass: true, detail: "connection_error" };
    case "timeout":
      return { pass: false, error: "no response", detail: "timeout" };
    default:
      return {
        pass: false,
        error: `unexpected outcome: ${outcome}`,
        detail: String(outcome),
      };
  }
}

/**
 * Terminal execution statuses as persisted by the arbiter step runner.
 * All lowercase — matches DynamoDB values in executor.py.
 */
const TERMINAL_EXECUTION_STATUSES = new Set([
  "completed",
  "failed",
  "cancelled",
  "timed_out",
]);

/** An id that no row holds: the authoriser of every probed gate throws for it. */
const ZERO_UUID = "00000000-0000-0000-0000-000000000000";

/**
 * The subscription gates the subscription-negative check probes with
 * ZERO_UUID. `document` is the key of the subscription in DOCUMENTS
 * (deployed-smoke.mjs) and `variable` its one variable.
 *
 * The backend gates (onWorkflowProgress, onAppStatusChange) are direct Lambda
 * resolvers that deny by throwing, so a lost denial (CIT-879) shows as a
 * start_ack here.
 */
const SUB_NEGATIVE_PROBES = [
  { field: "onConversationMessage", document: "subNegative", variable: "pid" },
  {
    field: "onWorkflowProgress",
    document: "subNegativeWorkflowProgress",
    variable: "eid",
  },
  {
    field: "onAppStatusChange",
    document: "subNegativeAppStatus",
    variable: "aid",
  },
];

/**
 * Combine the outcomes of the subscription-negative probes into one verdict.
 * Every probe in SUB_NEGATIVE_PROBES must have an outcome and every outcome
 * must pass classifySubNegative; each failure names its field.
 *
 * @param {Array<{ field: string, outcome: string }>} results
 * @returns {{ pass: boolean, error?: string }}
 */
function classifySubNegativeProbes(results) {
  const failures = [];
  for (const probe of SUB_NEGATIVE_PROBES) {
    const hit = results.find((r) => r.field === probe.field);
    if (!hit) {
      failures.push(`${probe.field}: probe did not run`);
      continue;
    }
    const verdict = classifySubNegative(hit.outcome);
    if (!verdict.pass) failures.push(`${probe.field}: ${verdict.error}`);
  }
  return failures.length === 0
    ? { pass: true }
    : { pass: false, error: failures.join("; ") };
}

/**
 * Check whether an execution status string represents a terminal state.
 *
 * @param {string|null|undefined} status
 * @returns {boolean}
 */
function isTerminalExecution(status) {
  return typeof status === "string" && TERMINAL_EXECUTION_STATUSES.has(status);
}

/**
 * Classify a workflow progress event's eventType to determine whether
 * it signals execution-level termination.
 *
 * The fanout Lambda maps EventBridge detail-type directly into the
 * subscription's eventType field:
 *   - "workflow.completed"  → execution completed successfully
 *   - "workflow.failed"     → execution failed
 *   - "workflow.node.*"     → node-level progress, NOT terminal
 *   - "workflow.started"    → execution started, NOT terminal
 *
 * @param {string|null|undefined} eventType
 * @returns {"completed"|"failed"|"progress"|"unknown"}
 */
function classifyWorkflowEvent(eventType) {
  if (eventType === "workflow.completed") return "completed";
  if (eventType === "workflow.failed") return "failed";
  if (typeof eventType === "string" && eventType.startsWith("workflow."))
    return "progress";
  return "unknown";
}

module.exports = {
  classifyMessage,
  classifySubNegative,
  classifySubNegativeProbes,
  classifyWorkflowEvent,
  isTerminalExecution,
  shapeReport,
  SUB_NEGATIVE_PROBES,
  TERMINAL_EXECUTION_STATUSES,
  withTimeout,
  ZERO_UUID,
};
