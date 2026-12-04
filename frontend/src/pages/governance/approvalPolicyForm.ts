/**
 * Form model for the approval policy editor (CIT-031).
 *
 * The form holds text for every field; `validateForm` gives immediate feedback
 * with the same limits as the server, and `formToInput` builds the mutation
 * input. The server (approval-policy-resolver.ts) stays authoritative: it
 * re-validates everything with the worker's own rules.
 */

import type {
  ApprovalPolicy,
  PutApprovalPolicyInput,
} from "../../services/approvalPolicyService";
import {
  APPROVAL_POLICY_ACTIONS,
  APPROVAL_POLICY_APPROVER_ROLES,
  APPROVAL_POLICY_ARG_OPS,
  APPROVAL_POLICY_CACHE_SCOPES,
  APPROVAL_POLICY_RISK_CLASSES,
} from "../../services/approvalPolicyService";

export const WILDCARD = "*";
export const DEFAULT_PRIORITY = 500;
export const MAX_ARG_MATCHES = 5;
export const MIN_TIMEOUT_SECONDS = 60;
export const MAX_TIMEOUT_SECONDS = 604800;
export const MAX_PRIORITY = 1000;
export const MAX_DESCRIPTION = 500;

const POLICY_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const TOOL_PATTERN_RE = /^(\*|[A-Za-z0-9_.:-]+\*?)$/;
const PATH_SEGMENT_RE = /^[A-Za-z0-9_-]{1,64}$/;
const AGENT_ID_RE = /^[\x21-\x7E]{1,256}$/;

export interface ArgMatchRow {
  path: string;
  op: string;
  /** JSON text, e.g. "prod", ["a","b"], 3 or true. */
  valueText: string;
}

export interface PolicyFormState {
  /** Empty on create (the server generates one); fixed on edit. */
  policyId: string;
  /** The version the editor read; null on create. */
  expectedVersion: number | null;
  description: string;
  agentId: string;
  toolName: string;
  riskClass: string;
  action: string;
  cache: string;
  timeoutSeconds: string;
  approverRole: string;
  priority: string;
  enabled: boolean;
  argMatch: ArgMatchRow[];
}

export type FormErrors = Partial<Record<string, string>>;

export function emptyForm(): PolicyFormState {
  return {
    policyId: "",
    expectedVersion: null,
    description: "",
    agentId: WILDCARD,
    toolName: WILDCARD,
    riskClass: WILDCARD,
    action: "require_approval",
    cache: "call",
    timeoutSeconds: "",
    approverRole: "architect",
    priority: String(DEFAULT_PRIORITY),
    enabled: true,
    argMatch: [],
  };
}

export function formFromPolicy(p: ApprovalPolicy): PolicyFormState {
  return {
    policyId: p.policyId,
    expectedVersion: p.version,
    description: p.description,
    agentId: p.selector.agentId,
    toolName: p.selector.toolName,
    riskClass: p.selector.riskClass,
    action: p.action,
    cache: p.cache,
    timeoutSeconds: p.timeoutSeconds === null ? "" : String(p.timeoutSeconds),
    approverRole: p.approverRole,
    priority: String(p.priority),
    enabled: p.enabled,
    argMatch: p.selector.argMatch.map((m) => ({
      path: m.path,
      op: m.op,
      valueText: m.value,
    })),
  };
}

function isScalar(v: unknown): boolean {
  return (
    (typeof v === "string" && v.length <= 1024) ||
    typeof v === "boolean" ||
    (typeof v === "number" && Number.isFinite(v))
  );
}

/** Error text for one argMatch value, or null when it is acceptable for the op. */
export function argValueError(op: string, valueText: string): string | null {
  let value: unknown;
  try {
    value = JSON.parse(valueText);
  } catch {
    return 'Value must be valid JSON, for example "prod", 3, true or ["a","b"]';
  }
  if (op === "eq") {
    return isScalar(value) ? null : "eq takes one string, number or true/false";
  }
  if (op === "in") {
    return Array.isArray(value) &&
      value.length >= 1 &&
      value.length <= 50 &&
      value.every(isScalar)
      ? null
      : "in takes a list of 1 to 50 strings, numbers or true/false";
  }
  if (op === "prefix") {
    return typeof value === "string" &&
      value.length >= 1 &&
      value.length <= 1024
      ? null
      : "prefix takes a non-empty string";
  }
  if (op === "exists") {
    return typeof value === "boolean" ? null : "exists takes true or false";
  }
  return "Choose an operator";
}

export function validateForm(f: PolicyFormState): FormErrors {
  const e: FormErrors = {};
  if (f.policyId !== "" && !POLICY_ID_RE.test(f.policyId)) {
    e.policyId = "Use letters, digits and _ . : - (1 to 128 characters)";
  }
  if (f.description.length > MAX_DESCRIPTION) {
    e.description = `At most ${MAX_DESCRIPTION} characters`;
  }
  if (
    !AGENT_ID_RE.test(f.agentId) ||
    (f.agentId.includes("*") && f.agentId !== WILDCARD)
  ) {
    e.agentId = "Use * or an agent id with no spaces and no *";
  }
  if (f.toolName.length > 256 || !TOOL_PATTERN_RE.test(f.toolName)) {
    e.toolName =
      "Use *, an exact tool name, or a name ending in one * (for example aws_s3_*)";
  }
  if (
    f.riskClass !== WILDCARD &&
    !(APPROVAL_POLICY_RISK_CLASSES as readonly string[]).includes(f.riskClass)
  ) {
    e.riskClass = "Choose a risk class or *";
  }
  if (!(APPROVAL_POLICY_ACTIONS as readonly string[]).includes(f.action)) {
    e.action = "Choose an action";
  }
  if (!(APPROVAL_POLICY_CACHE_SCOPES as readonly string[]).includes(f.cache)) {
    e.cache = "Choose how long an approval is reused";
  }
  if (
    !(APPROVAL_POLICY_APPROVER_ROLES as readonly string[]).includes(
      f.approverRole,
    )
  ) {
    e.approverRole = "Choose an approver role";
  }
  if (!/^\d+$/.test(f.priority) || Number(f.priority) > MAX_PRIORITY) {
    e.priority = `A whole number from 0 to ${MAX_PRIORITY}`;
  }
  if (f.timeoutSeconds !== "") {
    const t = Number(f.timeoutSeconds);
    if (
      !/^\d+$/.test(f.timeoutSeconds) ||
      t < MIN_TIMEOUT_SECONDS ||
      t > MAX_TIMEOUT_SECONDS
    ) {
      e.timeoutSeconds = `Leave empty, or a whole number of seconds from ${MIN_TIMEOUT_SECONDS} to ${MAX_TIMEOUT_SECONDS}`;
    }
  }
  if (f.argMatch.length > MAX_ARG_MATCHES) {
    e.argMatch = `At most ${MAX_ARG_MATCHES} argument matches`;
  }
  f.argMatch.forEach((m, i) => {
    const segments = m.path.split(".");
    if (
      segments.length > 3 ||
      !segments.every((s) => PATH_SEGMENT_RE.test(s))
    ) {
      e[`argMatch.${i}.path`] =
        "Use 1 to 3 dot-separated names, for example options.region";
      return;
    }
    if (!(APPROVAL_POLICY_ARG_OPS as readonly string[]).includes(m.op)) {
      e[`argMatch.${i}.op`] = "Choose an operator";
      return;
    }
    const valueError = argValueError(m.op, m.valueText);
    if (valueError) e[`argMatch.${i}.value`] = valueError;
  });
  return e;
}

/** The mutation input for a form that has no validation errors. */
export function formToInput(
  orgId: string,
  f: PolicyFormState,
): PutApprovalPolicyInput {
  return {
    orgId,
    policyId: f.policyId === "" ? null : f.policyId,
    expectedVersion: f.expectedVersion,
    selector: {
      agentId: f.agentId,
      toolName: f.toolName,
      riskClass: f.riskClass,
      argMatch: f.argMatch.map((m) => ({
        path: m.path,
        op: m.op,
        value: m.valueText,
      })),
    },
    action: f.action,
    enabled: f.enabled,
    priority: Number(f.priority),
    description: f.description,
    cache: f.cache,
    timeoutSeconds: f.timeoutSeconds === "" ? null : Number(f.timeoutSeconds),
    approverRole: f.approverRole,
  };
}

/** Same policy with `enabled` flipped, for the list's enable/disable switch. */
export function toggledInput(
  orgId: string,
  p: ApprovalPolicy,
  enabled: boolean,
): PutApprovalPolicyInput {
  return formToInput(orgId, { ...formFromPolicy(p), enabled });
}

/** One-line description of what a policy matches, for the list. */
export function describeSelector(p: ApprovalPolicy): string {
  const parts = [
    `agent ${p.selector.agentId === WILDCARD ? "any" : p.selector.agentId}`,
    `tool ${p.selector.toolName === WILDCARD ? "any" : p.selector.toolName}`,
    `risk ${p.selector.riskClass === WILDCARD ? "any" : p.selector.riskClass}`,
  ];
  const n = p.selector.argMatch.length;
  if (n > 0) parts.push(`${n} argument ${n === 1 ? "match" : "matches"}`);
  return parts.join(" · ");
}

/** Maps a resolver error message to text an admin can act on. */
export function friendlyPolicyError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  if (message.includes("ConflictError")) {
    return "This policy changed since you opened it. Reload the list and try again.";
  }
  if (message.includes("NotFoundError")) {
    return "This policy no longer exists. Reload the list.";
  }
  if (message.includes("Forbidden") || message.includes("Not Authorized")) {
    return "Only an admin can change approval policies.";
  }
  return message.replace(/^(ValidationError|UnauthorizedError):\s*/, "");
}
