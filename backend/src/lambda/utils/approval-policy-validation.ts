/**
 * approval-policy-validation.ts — validation of the approval policy admin
 * input (CIT-031).
 *
 * The worker evaluates a stored row with `parse_policy`
 * (arbiter/governance/approval_policy.py) and DROPS a row it cannot parse, so
 * a row this API accepted but the worker rejected would look configured and
 * do nothing. Every rule below is at least as strict as that parser, and the
 * limits in {@link APPROVAL_POLICY_LIMITS} are the parser's module constants.
 * Where the two differ the TypeScript side is stricter on purpose: the Python
 * patterns end in `$`, which accepts a trailing newline, and this side does
 * not.
 *
 * Errors are thrown as `Error("ValidationError: <field> ...")`, the repo's
 * resolver convention. Nothing here is written to the table or the ledger.
 */

export const APPROVAL_POLICY_ACTIONS = [
  "require_approval",
  "auto_approve",
  "deny",
] as const;
export const APPROVAL_POLICY_RISK_CLASSES = [
  "low",
  "medium",
  "high",
  "critical",
] as const;
export const APPROVAL_POLICY_CACHE_SCOPES = ["call", "execution"] as const;
export const APPROVAL_POLICY_APPROVER_ROLES = ["architect", "admin"] as const;
export const APPROVAL_POLICY_ARG_OPS = [
  "eq",
  "in",
  "prefix",
  "exists",
] as const;

export type ApprovalPolicyAction = (typeof APPROVAL_POLICY_ACTIONS)[number];
export type ApprovalPolicyCacheScope =
  (typeof APPROVAL_POLICY_CACHE_SCOPES)[number];
export type ApprovalPolicyApproverRole =
  (typeof APPROVAL_POLICY_APPROVER_ROLES)[number];
export type ApprovalPolicyArgOp = (typeof APPROVAL_POLICY_ARG_OPS)[number];

/** Limits shared with arbiter/governance/approval_policy.py. */
export const APPROVAL_POLICY_LIMITS = {
  minTimeoutSeconds: 60,
  maxTimeoutSeconds: 604800,
  maxPriority: 1000,
  maxArgMatches: 5,
  maxArgPathDepth: 3,
  maxInValues: 50,
  maxString: 1024,
  maxDescription: 500,
  maxPolicyIdLength: 128,
  maxAgentIdLength: 256,
  maxToolPatternLength: 256,
} as const;

export const DEFAULT_PRIORITY = 500;
export const WILDCARD = "*";

export type ArgScalar = string | number | boolean;

export interface ApprovalPolicyArgMatch {
  /** Dotted path into the tool arguments, at most 3 segments. */
  path: string;
  op: ApprovalPolicyArgOp;
  value: ArgScalar | ArgScalar[];
}

export interface ApprovalPolicySelector {
  agentId: string;
  toolName: string;
  riskClass: string;
  argMatch: ApprovalPolicyArgMatch[];
}

/** A validated, defaulted policy body. No server-owned fields. */
export interface ApprovalPolicyDraft {
  policyId?: string;
  enabled: boolean;
  priority: number;
  description: string;
  selector: ApprovalPolicySelector;
  action: ApprovalPolicyAction;
  cache: ApprovalPolicyCacheScope;
  timeoutSeconds?: number;
  approverRole: ApprovalPolicyApproverRole;
}

const POLICY_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
// Exact name, a trailing glob, or the wildcard. No regular expressions.
const TOOL_PATTERN_RE = /^(\*|[A-Za-z0-9_.:-]+\*?)$/;
const PATH_SEGMENT_RE = /^[A-Za-z0-9_-]{1,64}$/;
// Printable ASCII without space. The Python parser accepts any printable text;
// a narrower set cannot widen what it accepts.
const AGENT_ID_RE = /^[\x21-\x7E]{1,256}$/;

function fail(field: string, message: string): never {
  throw new Error(`ValidationError: ${field} ${message}`);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function oneOf<T extends string>(
  field: string,
  value: unknown,
  allowed: readonly T[],
): T {
  if (
    typeof value !== "string" ||
    !(allowed as readonly string[]).includes(value)
  ) {
    fail(field, `must be one of ${allowed.join(", ")}`);
  }
  return value as T;
}

function intInRange(
  field: string,
  value: unknown,
  min: number,
  max: number,
): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < min ||
    value > max
  ) {
    fail(field, `must be an integer from ${min} to ${max}`);
  }
  return value as number;
}

/** Validates a policy id (the sort key). Returns it unchanged. */
export function validatePolicyId(value: unknown): string {
  if (typeof value !== "string" || !POLICY_ID_RE.test(value)) {
    fail("policyId", "must match [A-Za-z0-9_.:-] and be 1 to 128 characters");
  }
  return value as string;
}

function isScalar(v: unknown): v is ArgScalar {
  if (typeof v === "string")
    return v.length <= APPROVAL_POLICY_LIMITS.maxString;
  if (typeof v === "boolean") return true;
  return typeof v === "number" && Number.isFinite(v);
}

function decodeArgMatchEntry(
  entry: unknown,
  index: number,
): ApprovalPolicyArgMatch {
  const field = `selector.argMatch[${index}]`;
  if (!isRecord(entry)) fail(field, "must be an object");
  const e = entry as Record<string, unknown>;
  const path = e.path;
  if (typeof path !== "string") fail(`${field}.path`, "must be a string");
  const segments = (path as string).split(".");
  if (
    segments.length > APPROVAL_POLICY_LIMITS.maxArgPathDepth ||
    !segments.every((s) => PATH_SEGMENT_RE.test(s))
  ) {
    fail(
      `${field}.path`,
      `must be 1 to ${APPROVAL_POLICY_LIMITS.maxArgPathDepth} dot-separated segments of [A-Za-z0-9_-]`,
    );
  }
  const op = oneOf(`${field}.op`, e.op, APPROVAL_POLICY_ARG_OPS);

  // The API carries the value as AWSJSON (a JSON string). A stored row holds
  // the decoded value; see isStoredPolicyValid, which re-encodes it first.
  let value: unknown;
  if (typeof e.value !== "string") {
    fail(`${field}.value`, "must be a JSON string");
  }
  try {
    value = JSON.parse(e.value as string);
  } catch {
    fail(`${field}.value`, "is not valid JSON");
  }

  const bad = (why: string): never => fail(`${field}.value`, why);
  if (op === "eq") {
    if (!isScalar(value)) bad("must be a string, number or boolean for op eq");
  } else if (op === "in") {
    if (
      !Array.isArray(value) ||
      value.length < 1 ||
      value.length > APPROVAL_POLICY_LIMITS.maxInValues ||
      !value.every(isScalar)
    ) {
      bad(
        `must be an array of 1 to ${APPROVAL_POLICY_LIMITS.maxInValues} scalars for op in`,
      );
    }
  } else if (op === "prefix") {
    if (
      typeof value !== "string" ||
      value.length < 1 ||
      value.length > APPROVAL_POLICY_LIMITS.maxString
    ) {
      bad("must be a non-empty string for op prefix");
    }
  } else if (typeof value !== "boolean") {
    bad("must be true or false for op exists");
  }
  return { path: path as string, op, value: value as ArgScalar | ArgScalar[] };
}

function decodeSelector(raw: unknown): ApprovalPolicySelector {
  if (!isRecord(raw)) fail("selector", "must be an object");
  const s = raw as Record<string, unknown>;

  const agentId = s.agentId ?? WILDCARD;
  if (
    typeof agentId !== "string" ||
    !AGENT_ID_RE.test(agentId) ||
    (agentId.includes("*") && agentId !== WILDCARD)
  ) {
    fail(
      "selector.agentId",
      "must be * or an id of printable characters (no space, no *)",
    );
  }

  const toolName = s.toolName ?? WILDCARD;
  if (
    typeof toolName !== "string" ||
    toolName.length > APPROVAL_POLICY_LIMITS.maxToolPatternLength ||
    !TOOL_PATTERN_RE.test(toolName)
  ) {
    fail(
      "selector.toolName",
      "must be *, an exact tool name, or a name followed by one trailing * (no regular expressions)",
    );
  }

  const riskClass = s.riskClass ?? WILDCARD;
  if (
    riskClass !== WILDCARD &&
    !(APPROVAL_POLICY_RISK_CLASSES as readonly unknown[]).includes(riskClass)
  ) {
    fail(
      "selector.riskClass",
      `must be * or one of ${APPROVAL_POLICY_RISK_CLASSES.join(", ")}`,
    );
  }

  const rawArgs = s.argMatch ?? [];
  if (
    !Array.isArray(rawArgs) ||
    rawArgs.length > APPROVAL_POLICY_LIMITS.maxArgMatches
  ) {
    fail(
      "selector.argMatch",
      `must be a list of at most ${APPROVAL_POLICY_LIMITS.maxArgMatches} entries`,
    );
  }
  return {
    agentId: agentId as string,
    toolName: toolName as string,
    riskClass: riskClass as string,
    argMatch: (rawArgs as unknown[]).map(decodeArgMatchEntry),
  };
}

/**
 * Validates and defaults the body of a policy. Only the known fields are
 * copied, so a caller cannot smuggle `orgId`, `version`, `createdBy` or any
 * other server-owned attribute through the input.
 */
export function validateApprovalPolicyInput(
  input: unknown,
): ApprovalPolicyDraft {
  if (!isRecord(input)) fail("input", "must be an object");
  const i = input as Record<string, unknown>;

  const draft: ApprovalPolicyDraft = {
    enabled: true,
    priority: DEFAULT_PRIORITY,
    description: "",
    selector: decodeSelector(i.selector),
    action: oneOf("action", i.action, APPROVAL_POLICY_ACTIONS),
    cache: "call",
    approverRole: "architect",
  };
  if (i.policyId !== undefined && i.policyId !== null) {
    draft.policyId = validatePolicyId(i.policyId);
  }
  if (i.enabled !== undefined && i.enabled !== null) {
    if (typeof i.enabled !== "boolean")
      fail("enabled", "must be true or false");
    draft.enabled = i.enabled as boolean;
  }
  if (i.priority !== undefined && i.priority !== null) {
    draft.priority = intInRange(
      "priority",
      i.priority,
      0,
      APPROVAL_POLICY_LIMITS.maxPriority,
    );
  }
  if (i.description !== undefined && i.description !== null) {
    if (
      typeof i.description !== "string" ||
      i.description.length > APPROVAL_POLICY_LIMITS.maxDescription
    ) {
      fail(
        "description",
        `must be text of at most ${APPROVAL_POLICY_LIMITS.maxDescription} characters`,
      );
    }
    draft.description = i.description as string;
  }
  if (i.cache !== undefined && i.cache !== null) {
    draft.cache = oneOf("cache", i.cache, APPROVAL_POLICY_CACHE_SCOPES);
  }
  if (i.approverRole !== undefined && i.approverRole !== null) {
    draft.approverRole = oneOf(
      "approverRole",
      i.approverRole,
      APPROVAL_POLICY_APPROVER_ROLES,
    );
  }
  if (i.timeoutSeconds !== undefined && i.timeoutSeconds !== null) {
    draft.timeoutSeconds = intInRange(
      "timeoutSeconds",
      i.timeoutSeconds,
      APPROVAL_POLICY_LIMITS.minTimeoutSeconds,
      APPROVAL_POLICY_LIMITS.maxTimeoutSeconds,
    );
  }
  return draft;
}

/**
 * True when a STORED row would be accepted by the worker's parser. The list
 * query uses it to flag rows the worker ignores (written outside this API, or
 * damaged). A stored argMatch value is the decoded JSON value, so it is
 * re-encoded to the API's JSON-string form before it goes through the same
 * validator.
 */
export function isStoredPolicyValid(row: unknown): boolean {
  if (!isRecord(row)) return false;
  try {
    const r = row as Record<string, unknown>;
    validatePolicyId(r.policyId);
    const version = r.version ?? 1;
    if (
      typeof version !== "number" ||
      !Number.isInteger(version) ||
      version < 1
    ) {
      return false;
    }
    if (typeof r.orgId !== "string" || r.orgId.length === 0) return false;
    const selector = r.selector;
    let reEncoded: unknown = selector;
    if (isRecord(selector) && Array.isArray(selector.argMatch)) {
      reEncoded = {
        ...selector,
        argMatch: selector.argMatch.map((m: unknown) =>
          isRecord(m) ? { ...m, value: JSON.stringify(m.value) } : m,
        ),
      };
    }
    validateApprovalPolicyInput({ ...r, selector: reEncoded });
    return true;
  } catch {
    // A row that fails validation is "invalid", never an error: the caller
    // asked a question and the answer is false.
    return false;
  }
}
