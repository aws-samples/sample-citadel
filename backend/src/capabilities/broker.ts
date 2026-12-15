/**
 * broker.ts — the capability broker framework (CIT-783).
 *
 * A capability broker is a platform Lambda behind a function URL with auth
 * type AWS_IAM. Two kinds of signed caller reach it (CIT-826): the assumed
 * `citadel-int-<id>` role of an integration, or the session of an agent role
 * `citadel-agent-<id>` that the credential vender gave a grant on this broker's
 * URL. `createCapabilityBroker` wraps a capability's `handle` function in
 * everything that must hold for every broker, in this order:
 *
 *   1. identity   the caller is the signed assumed role, mapped to an
 *                 integration id or to an agent id (identity.ts). Nothing in
 *                 the payload counts.
 *   2. integration the integration row gives the organisation and the broker's
 *                 settings, and must be an AWS_LAMBDA integration of this very
 *                 broker in a usable status (integration-store.ts). For an
 *                 agent caller the agent's own record is read first
 *                 (agent-store.ts): the integration named in the
 *                 `x-citadel-integration` header must be on the list that the
 *                 record declares, and the row's organisation must be the
 *                 record's. The header is a selector that is checked against
 *                 the record, never an identity.
 *   3. admission  a minute slot, then a day slot committed in ONE transaction
 *                 with the ledger row (counters.ts, governance ledger writer).
 *                 An agent caller first takes its own share of both windows.
 *                 A call is admitted only when its row is written.
 *   4. request    the body is parsed and its identity-looking keys removed.
 *   5. capability `handle(ctx, request)` runs under the integration of the
 *                 signed caller.
 *
 * Every step refuses on failure: nothing is served on an error. The caller
 * learns only a status code and a short code; identity failures all answer the
 * same opaque 403. A call that reaches step 3 leaves exactly one ledger row
 * (`capability-call`, permit or deny). A call refused before it has an
 * organisation (steps 1 and 2) cannot be filed under one, so it leaves a log
 * line instead of a row.
 */
import type { AuditRowInput } from "../utils/governance-ledger-writer";
import {
  commitWithAuditRow,
  writeAuditRow,
} from "../utils/governance-ledger-writer";
import {
  agentShareOf,
  daySlotMutation,
  takeAgentDaySlot,
  takeAgentMinuteSlot,
  takeMinuteSlot,
  type CapabilityLimits,
} from "./counters";
import { loadAgentGrant } from "./agent-store";
import {
  resolveAgentCaller,
  resolveCaller,
  selfFromFunctionArn,
  type BrokerSelf,
} from "./identity";
import {
  loadBrokerIntegration,
  type BrokerIntegration,
} from "./integration-store";

export const CAPABILITY_LEDGER_SCOPE = "capability-call" as const;

const CAPABILITY_NAME_RE = /^[a-z][a-z0-9-]{1,31}$/;
const DEFAULT_MAX_REQUEST_BYTES = 256 * 1024;
/** Above the 6 MB Lambda payload limit nothing could arrive anyway. */
const MAX_MAX_REQUEST_BYTES = 5 * 1024 * 1024;

/** Request keys that look like an identity. They are removed, not trusted. */
const IDENTITY_KEYS: ReadonlySet<string> = new Set([
  "integrationId",
  "agentId",
  "orgId",
  "organizationId",
  "organisationId",
  "__proto__",
]);

/** Header an agent caller names its integration in; checked, never trusted. */
export const INTEGRATION_SELECTOR_HEADER = "x-citadel-integration";

const SELECTOR_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The parts of a function URL event the framework reads. */
export interface FunctionUrlEvent {
  body?: string | null;
  isBase64Encoded?: boolean;
  requestContext?: unknown;
  headers?: Record<string, string | undefined> | null;
}

/** The parts of the Lambda context the framework reads. */
export interface BrokerLambdaContext {
  invokedFunctionArn: string;
  awsRequestId: string;
}

export interface FunctionUrlResult {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
}

/** What a capability may know about the call. All of it is server-derived. */
export interface CapabilityContext {
  readonly capability: string;
  readonly integrationId: string;
  readonly orgId: string;
  /** The signed agent behind the call; absent for an integration caller. */
  readonly agentId?: string;
  /** The stored configuration of the caller's integration. */
  readonly config: Readonly<Record<string, unknown>>;
  readonly requestId: string;
}

export type CapabilityHandler = (
  ctx: CapabilityContext,
  request: Readonly<Record<string, unknown>>,
) => Promise<unknown>;

export interface CapabilityBrokerDefinition {
  /** Lower-case name, 2 to 32 characters: `http`, `mail`, `docparse`. */
  capability: string;
  /** Caps applied to every integration separately. */
  limits: CapabilityLimits;
  /** Largest accepted request body in bytes (default 256 KiB). */
  maxRequestBytes?: number;
  handle: CapabilityHandler;
}

/** A capability's own refusal: a status from 400 to 599 and a short code. */
export class CapabilityError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string) {
    super(code);
    this.name = "CapabilityError";
    this.status =
      Number.isInteger(status) && status >= 400 && status <= 599 ? status : 502;
    this.code = code;
  }
}

function respond(status: number, error: string): FunctionUrlResult {
  return {
    statusCode: status,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ error }),
  };
}

function logCall(
  level: "log" | "warn" | "error",
  fields: Record<string, unknown>,
) {
  console[level](JSON.stringify({ msg: "capability.call", ...fields }));
}

function isPositiveInteger(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n > 0;
}

function validateDefinition(def: CapabilityBrokerDefinition): void {
  if (
    typeof def.capability !== "string" ||
    !CAPABILITY_NAME_RE.test(def.capability)
  ) {
    throw new Error(
      `capability name must match ${CAPABILITY_NAME_RE}: ${String(def.capability)}`,
    );
  }
  const { perMinute, perDay } = def.limits ?? {};
  if (!isPositiveInteger(perMinute) || !isPositiveInteger(perDay)) {
    throw new Error(
      "limits.perMinute and limits.perDay must be positive integers",
    );
  }
  if (
    def.maxRequestBytes !== undefined &&
    (!isPositiveInteger(def.maxRequestBytes) ||
      def.maxRequestBytes > MAX_MAX_REQUEST_BYTES)
  ) {
    throw new Error(
      `maxRequestBytes must be a positive integer of at most ${MAX_MAX_REQUEST_BYTES}`,
    );
  }
  if (typeof def.handle !== "function") {
    throw new Error("handle must be a function");
  }
}

type ParsedRequest =
  | { ok: true; request: Readonly<Record<string, unknown>> }
  | { ok: false; status: number; error: string };

function parseRequest(
  event: FunctionUrlEvent,
  maxBytes: number,
): ParsedRequest {
  const raw = event.body;
  if (raw === undefined || raw === null || raw === "") {
    return { ok: true, request: Object.freeze({}) };
  }
  if (typeof raw !== "string") {
    return { ok: false, status: 400, error: "invalid_request" };
  }
  const text = event.isBase64Encoded
    ? Buffer.from(raw, "base64").toString("utf8")
    : raw;
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    return { ok: false, status: 413, error: "request_too_large" };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, status: 400, error: "invalid_request" };
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, status: 400, error: "invalid_request" };
  }
  const entries = Object.entries(value as Record<string, unknown>).filter(
    ([key]) => !IDENTITY_KEYS.has(key),
  );
  return { ok: true, request: Object.freeze(Object.fromEntries(entries)) };
}

interface Admission {
  ok: boolean;
  status?: number;
  error?: string;
}

function auditRow(
  decision: "permit" | "deny",
  reason: string,
  capability: string,
  integrationId: string,
  orgId: string,
  roleName: string,
  requestId: string,
  limits: CapabilityLimits,
  agentId?: string,
): AuditRowInput {
  return {
    scope: CAPABILITY_LEDGER_SCOPE,
    decision,
    requestingAgent:
      agentId === undefined ? `integration:${integrationId}` : `agent:${agentId}`,
    targetAgent: `capability:${capability}`,
    reason,
    orgId,
    decidedBy: `role:${roleName}`,
    workflowId: `AUDIT#${CAPABILITY_LEDGER_SCOPE}#${integrationId}`,
    details: {
      capability,
      integrationId,
      requestId,
      limits,
      ...(agentId === undefined ? {} : { agentId }),
    },
  };
}

/** The selector header of an agent call: one uuid, or undefined. */
function integrationSelector(event: FunctionUrlEvent): string | undefined {
  const headers = event?.headers;
  if (headers === null || typeof headers !== "object") return undefined;
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() !== INTEGRATION_SELECTOR_HEADER) continue;
    return typeof value === "string" && SELECTOR_RE.test(value)
      ? value
      : undefined;
  }
  return undefined;
}

interface ResolvedCall {
  integration: BrokerIntegration;
  roleName: string;
  agentId?: string;
}

type Resolution =
  | { ok: true; call: ResolvedCall }
  | { ok: false; response: FunctionUrlResult };

function refusal(
  capability: string,
  reason: string,
  extra: Record<string, unknown> = {},
): Resolution {
  logCall("warn", { capability, decision: "refused", reason, ...extra });
  return { ok: false, response: respond(403, "forbidden") };
}

function unavailable(
  capability: string,
  reason: string,
  err: unknown,
  extra: Record<string, unknown> = {},
): Resolution {
  logCall("error", {
    capability,
    decision: "refused",
    reason,
    error: err instanceof Error ? err.name : "unknown",
    ...extra,
  });
  return { ok: false, response: respond(503, "unavailable") };
}

/**
 * Steps 1 and 2 for an agent caller (CIT-826). The agent id is the signed
 * one. Its record is the first AWS read: a missing record or organisation
 * refuses before the integration is read, and the integration must be on the
 * record's list and in the record's organisation before anything is counted.
 */
async function resolveAgentCall(
  event: FunctionUrlEvent,
  self: BrokerSelf,
  capability: string,
  agentId: string,
  roleName: string,
): Promise<Resolution> {
  const selector = integrationSelector(event);
  if (selector === undefined) {
    return refusal(capability, "selector_invalid", { agentId });
  }
  let grant;
  try {
    grant = await loadAgentGrant(agentId);
  } catch (err) {
    return unavailable(capability, "agent_lookup_failed", err, { agentId });
  }
  if (!grant.ok) return refusal(capability, grant.reason, { agentId });
  if (!grant.agent.integrations.includes(selector)) {
    return refusal(capability, "integration_not_declared", {
      agentId,
      integrationId: selector,
    });
  }
  let lookup;
  try {
    lookup = await loadBrokerIntegration(selector, self);
  } catch (err) {
    return unavailable(capability, "integration_lookup_failed", err, {
      agentId,
    });
  }
  if (!lookup.ok) {
    return refusal(capability, lookup.reason, {
      agentId,
      integrationId: selector,
    });
  }
  if (lookup.integration.orgId !== grant.agent.orgId) {
    return refusal(capability, "agent_org_mismatch", {
      agentId,
      integrationId: selector,
    });
  }
  return { ok: true, call: { integration: lookup.integration, roleName, agentId } };
}

async function resolveCall(
  event: FunctionUrlEvent,
  self: BrokerSelf,
  capability: string,
): Promise<Resolution> {
  const caller = resolveCaller(event, self);
  if (caller.ok) {
    let lookup;
    try {
      lookup = await loadBrokerIntegration(caller.integrationId, self);
    } catch (err) {
      return unavailable(capability, "integration_lookup_failed", err);
    }
    if (!lookup.ok) {
      return refusal(capability, lookup.reason, {
        integrationId: caller.integrationId,
      });
    }
    return {
      ok: true,
      call: { integration: lookup.integration, roleName: caller.roleName },
    };
  }
  if (caller.reason !== "not_integration_role") {
    return refusal(capability, caller.reason);
  }
  const agent = resolveAgentCaller(event, self);
  if (!agent.ok) {
    return refusal(
      capability,
      agent.reason === "not_agent_role" ? caller.reason : agent.reason,
    );
  }
  return resolveAgentCall(event, self, capability, agent.agentId, agent.roleName);
}

/**
 * Builds the Lambda handler of a capability broker. Throws at construction
 * (module load) when the definition is invalid, so a bad broker never deploys
 * quietly.
 */
export function createCapabilityBroker(
  def: CapabilityBrokerDefinition,
): (
  event: FunctionUrlEvent,
  context: BrokerLambdaContext,
) => Promise<FunctionUrlResult> {
  validateDefinition(def);
  const { capability, limits } = def;
  const maxRequestBytes = def.maxRequestBytes ?? DEFAULT_MAX_REQUEST_BYTES;

  return async (event, context) => {
    const self = selfFromFunctionArn(context?.invokedFunctionArn);
    if (!self) {
      logCall("error", {
        capability,
        decision: "refused",
        reason: "self_unknown",
      });
      return respond(503, "unavailable");
    }

    // 1. identity: the signed caller, nothing else. 2. its integration.
    const resolved = await resolveCall(event, self, capability);
    if (!resolved.ok) return resolved.response;
    const { integration, roleName, agentId } = resolved.call;
    const requestId = context.awsRequestId;

    // 3. admission: caps, and the ledger row, before anything runs.
    const admission = await admit(
      capability,
      limits,
      integration.integrationId,
      integration.orgId,
      roleName,
      requestId,
      agentId,
    );
    if (!admission.ok) {
      return respond(admission.status ?? 503, admission.error ?? "unavailable");
    }

    // 4. the request body.
    const parsed = parseRequest(event, maxRequestBytes);
    if (!parsed.ok) return respond(parsed.status, parsed.error);

    // 5. the capability, under the integration of the signed caller.
    const ctx: CapabilityContext = Object.freeze({
      capability,
      integrationId: integration.integrationId,
      orgId: integration.orgId,
      ...(agentId === undefined ? {} : { agentId }),
      config: integration.config,
      requestId,
    });
    try {
      const result = await def.handle(ctx, parsed.request);
      return {
        statusCode: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(result ?? {}),
      };
    } catch (err) {
      if (err instanceof CapabilityError) return respond(err.status, err.code);
      logCall("error", {
        capability,
        integrationId: integration.integrationId,
        requestId,
        decision: "failed",
        error: err instanceof Error ? err.name : "unknown",
      });
      return respond(502, "capability_failed");
    }
  };
}

async function admit(
  capability: string,
  limits: CapabilityLimits,
  integrationId: string,
  orgId: string,
  roleName: string,
  requestId: string,
  agentId?: string,
): Promise<Admission> {
  const row = (decision: "permit" | "deny", reason: string) =>
    auditRow(
      decision,
      reason,
      capability,
      integrationId,
      orgId,
      roleName,
      requestId,
      limits,
      agentId,
    );
  const nowMs = Date.now();
  const refuse = async (
    code: "rate_limited" | "daily_cap",
    reason: string = code,
  ): Promise<Admission> => {
    await writeAuditRow(row("deny", reason));
    logCall("warn", {
      capability,
      integrationId,
      orgId,
      decision: "deny",
      reason,
      ...(agentId === undefined ? {} : { agentId }),
    });
    return { ok: false, status: 429, error: code };
  };
  try {
    // An agent caller takes its own share first (CIT-826), so one agent
    // cannot use up the caps of an integration that others share.
    if (agentId !== undefined) {
      const share = agentShareOf(limits);
      if (!(await takeAgentMinuteSlot(capability, agentId, share, nowMs))) {
        return await refuse("rate_limited", "agent_rate_limited");
      }
      if (!(await takeAgentDaySlot(capability, agentId, share, nowMs))) {
        return await refuse("daily_cap", "agent_daily_cap");
      }
    }
    if (!(await takeMinuteSlot(capability, integrationId, limits, nowMs))) {
      return await refuse("rate_limited");
    }
    try {
      await commitWithAuditRow(
        row("permit", "admitted"),
        daySlotMutation(capability, integrationId, limits, nowMs),
      );
    } catch (err) {
      if (
        err instanceof Error &&
        err.name === "ConditionalCheckFailedException"
      ) {
        return await refuse("daily_cap");
      }
      throw err;
    }
    return { ok: true };
  } catch (err) {
    logCall("error", {
      capability,
      integrationId,
      orgId,
      decision: "refused",
      reason: "admission_failed",
      error: err instanceof Error ? err.name : "unknown",
    });
    return { ok: false, status: 503, error: "unavailable" };
  }
}
