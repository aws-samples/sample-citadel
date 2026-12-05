/**
 * Which identity may invoke an imported AWS-native agent (CIT-477, CIT-487).
 *
 * The data-plane client used to be built from the default credential chain
 * whenever no invoke role had been vended, so a tenant architect could import
 * ANY runtime, function or agent and have the platform identity invoke it. The
 * rule below covers AGENTCORE_RUNTIME, LAMBDA_INVOKE and BEDROCK_AGENT:
 *
 *  1. Import time ({@link evaluateImportInvokeIdentity}). A non-admin must
 *     supply a cross-account invoke role whose account equals the target's
 *     account, and the target's region must equal the role's region (when the
 *     role ARN carries one; IAM role ARNs normally do not) or the deployment's
 *     region. An admin may import a PLATFORM-account target without a role;
 *     that, and only that, earns the server-stamped approval marker
 *     ({@link stampPlatformTargetApproval}). The marker is never read from
 *     client input: the validator rejects a client-supplied one.
 *  2. Invoke time ({@link authorizeImportInvoke}). The adapter invokes with
 *     vended credentials, or with the platform identity for a valid marker
 *     bound to exactly this target, or refuses.
 *
 * What names the target's account differs by protocol. A runtime or function
 * ARN carries it. A Bedrock agent handle (`<agentId>/<aliasId>`) does not, so
 * the account and region a record CLAIMS (`invocation.account`/`region`,
 * `origin.account`/`region`, an alias ARN in `origin.sourceArn`) are each
 * checked against the role or the platform account; the credentials decide
 * where the call really lands, and the claims must not contradict them.
 *
 * Legacy rule: a record imported before the marker existed carries neither
 * vended credentials nor a marker. It is REFUSED by default and points at
 * re-import. An operator can opt into a grace period by setting the cutoff to
 * a future ISO date; until that date such a record keeps working, with a
 * metric on every use. Unset, blank, unparseable and past values all refuse.
 * One cutoff covers all three protocols: `IMPORT_INVOKE_LEGACY_CUTOFF`, or the
 * CIT-477 name `AGENTCORE_RUNTIME_LEGACY_CUTOFF` when the new one is blank.
 * Same semantics as `EXTERNAL_ID_LEGACY_CUTOFF` in `external-id.ts`. A record whose marker is
 * present but invalid is tampering, not a legacy record, and is always refused.
 */
import type { AgentInvocationBlock } from "../services/registry-service";
import { emitMetrics } from "./emf";
import { accountIdFromArn, isCrossAccountRoleArn } from "./trust-path";

export const IMPORT_INVOKE_LEGACY_CUTOFF_ENV = "IMPORT_INVOKE_LEGACY_CUTOFF";
/** The CIT-477 name, still honoured when {@link IMPORT_INVOKE_LEGACY_CUTOFF_ENV} is unset. */
export const AGENTCORE_LEGACY_CUTOFF_ENV = "AGENTCORE_RUNTIME_LEGACY_CUTOFF";
export const IMPORT_IDENTITY_METRIC_NAMESPACE = "Citadel/Authz";
/**
 * The name CIT-477 introduced, kept so existing dashboards and alarms keep
 * working. The `Protocol` dimension separates the protocols.
 */
export const IMPORT_LEGACY_PLATFORM_INVOKE_METRIC =
  "AgentCoreRuntimeLegacyPlatformInvoke";

export type ImportInvokeProtocol =
  "AGENTCORE_RUNTIME" | "LAMBDA_INVOKE" | "BEDROCK_AGENT";

const IMPORT_INVOKE_PROTOCOLS: ReadonlySet<string> = new Set([
  "AGENTCORE_RUNTIME",
  "LAMBDA_INVOKE",
  "BEDROCK_AGENT",
]);

/** True for the protocols whose invoke falls back to the platform identity. */
export function isImportInvokeProtocol(
  protocol: unknown,
): protocol is ImportInvokeProtocol {
  return typeof protocol === "string" && IMPORT_INVOKE_PROTOCOLS.has(protocol);
}

/** Thrown, fail closed, when no permitted identity exists for an invoke. */
export class ImportInvokeIdentityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImportInvokeIdentityError";
  }
}

/** The CIT-477 error, kept for AGENTCORE_RUNTIME callers. */
export class AgentCoreRuntimeIdentityError extends ImportInvokeIdentityError {
  constructor(message: string) {
    super(message);
    this.name = "AgentCoreRuntimeIdentityError";
  }
}

// ─── Target parsing ──────────────────────────────────────────

export interface ParsedAgentCoreRuntimeArn {
  partition: string;
  region: string;
  account: string;
  runtimeId: string;
}

/**
 * Parse `arn:<partition>:bedrock-agentcore:<region>:<account>:runtime/<id>`.
 * Returns null for anything else (other service, other resource type, blank
 * region, blank or non-numeric account, blank runtime id).
 */
export function parseAgentCoreRuntimeArn(
  target: unknown,
): ParsedAgentCoreRuntimeArn | null {
  const arn = parseFullArn(target, "bedrock-agentcore");
  if (!arn || !arn.resource.startsWith("runtime/")) return null;
  const runtimeId = arn.resource.slice("runtime/".length);
  if (!runtimeId) return null;
  return {
    partition: arn.partition,
    region: arn.region,
    account: arn.account,
    runtimeId,
  };
}

export interface ParsedLambdaFunctionArn {
  partition: string;
  region: string;
  account: string;
  functionName: string;
}

/**
 * Parse `arn:<partition>:lambda:<region>:<account>:function:<name>[:<qualifier>]`.
 * A bare function name or a partial ARN returns null: neither names its account.
 */
export function parseLambdaFunctionArn(
  target: unknown,
): ParsedLambdaFunctionArn | null {
  const arn = parseFullArn(target, "lambda");
  if (!arn || !arn.resource.startsWith("function:")) return null;
  const functionName = arn.resource.slice("function:".length).split(":")[0];
  if (!functionName) return null;
  return {
    partition: arn.partition,
    region: arn.region,
    account: arn.account,
    functionName,
  };
}

/** Split an ARN into its parts when it has a region and a 12-digit account. */
function parseFullArn(
  target: unknown,
  service: string,
): {
  partition: string;
  region: string;
  account: string;
  resource: string;
} | null {
  if (typeof target !== "string") return null;
  const parts = target.split(":");
  if (parts.length < 6 || parts[0] !== "arn") return null;
  const [, partition, svc, region, account] = parts;
  if (!partition || svc !== service) return null;
  if (!region || !/^\d{12}$/.test(account)) return null;
  return { partition, region, account, resource: parts.slice(5).join(":") };
}

export interface ParsedBedrockAgentHandle {
  agentId: string;
  /** Absent for a bare agent id (the adapter then uses the test alias). */
  aliasId: string | undefined;
}

const BEDROCK_HANDLE_SEGMENT = /^[A-Za-z0-9_-]+$/;

/** Parse the `<agentId>/<aliasId>` handle the BEDROCK_AGENT adapter invokes. */
export function parseBedrockAgentHandle(
  target: unknown,
): ParsedBedrockAgentHandle | null {
  if (typeof target !== "string") return null;
  const segments = target.split("/");
  if (segments.length > 2) return null;
  if (!segments.every((s) => BEDROCK_HANDLE_SEGMENT.test(s))) return null;
  return { agentId: segments[0], aliasId: segments[1] };
}

/** `arn:<p>:bedrock:<region>:<account>:agent-alias/<agentId>/<aliasId>`. */
function parseBedrockAliasArn(
  value: unknown,
): { region: string; account: string } | null {
  const arn = parseFullArn(value, "bedrock");
  if (!arn || !arn.resource.startsWith("agent-alias/")) return null;
  return { region: arn.region, account: arn.account };
}

/** Region segment of an ARN, or undefined when it is blank (IAM role ARNs). */
function arnRegion(arn: string): string | undefined {
  const region = arn.split(":")[3];
  return region ? region : undefined;
}

// ─── Per-protocol target facts ───────────────────────────────

/** What a record says about where its target lives; every entry must agree. */
interface TargetFacts {
  accounts: string[];
  regions: string[];
}

interface ProtocolRules {
  /** "an AgentCore runtime", for the import message. */
  label: string;
  /** "runtime", for the account/region messages. */
  noun: string;
  /** Error for a target that cannot be parsed. */
  targetError: string;
  facts(
    invocation: { target: unknown; account?: unknown; region?: unknown },
    origin: ImportOriginClaims | undefined,
  ): TargetFacts | null;
}

export interface ImportOriginClaims {
  sourceArn?: unknown;
  account?: unknown;
  region?: unknown;
}

function nonBlank(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== ""
    ? value.trim()
    : undefined;
}

function collect(...values: unknown[]): string[] {
  return values.flatMap((v) => {
    const s = nonBlank(v);
    return s ? [s] : [];
  });
}

const RULES: Record<ImportInvokeProtocol, ProtocolRules> = {
  AGENTCORE_RUNTIME: {
    label: "an AgentCore runtime",
    noun: "runtime",
    targetError:
      "invocation.target must be an AgentCore runtime ARN (arn:<partition>:bedrock-agentcore:<region>:<account>:runtime/<id>)",
    facts: (invocation) => {
      const arn = parseAgentCoreRuntimeArn(invocation.target);
      return arn ? { accounts: [arn.account], regions: [arn.region] } : null;
    },
  },
  LAMBDA_INVOKE: {
    label: "a Lambda function",
    noun: "function",
    targetError:
      "invocation.target must be a Lambda function ARN (arn:<partition>:lambda:<region>:<account>:function:<name>)",
    facts: (invocation) => {
      const arn = parseLambdaFunctionArn(invocation.target);
      return arn ? { accounts: [arn.account], regions: [arn.region] } : null;
    },
  },
  BEDROCK_AGENT: {
    label: "a Bedrock agent",
    noun: "agent",
    targetError:
      "invocation.target must be a Bedrock agent handle (<agentId>/<agentAliasId>)",
    facts: (invocation, origin) => {
      if (!parseBedrockAgentHandle(invocation.target)) return null;
      const alias = parseBedrockAliasArn(origin?.sourceArn);
      return {
        accounts: collect(invocation.account, origin?.account, alias?.account),
        regions: collect(invocation.region, origin?.region, alias?.region),
      };
    },
  },
};

// ─── Import-time rules ───────────────────────────────────────

export interface ImportInvokeIdentityInput {
  protocol: ImportInvokeProtocol;
  /** The effective invocation block: its target, invoke role and claims. */
  invocation: {
    target: unknown;
    roleArn?: string;
    account?: unknown;
    region?: unknown;
  };
  /** The record's origin block, when the caller has one. */
  origin?: ImportOriginClaims;
  isAdmin: boolean;
  /** The platform's own account (`process.env.ACCOUNT_ID`). */
  platformAccountId: string | undefined;
  deploymentRegion: string;
}

export interface ImportInvokeIdentityResult {
  errors: string[];
  /** True only for an admin-imported platform-account target without a role. */
  platformApproved: boolean;
}

/** Import-time identity rules; see the module doc. Pure. */
export function evaluateImportInvokeIdentity(
  input: ImportInvokeIdentityInput,
): ImportInvokeIdentityResult {
  const { protocol, invocation, isAdmin, platformAccountId, deploymentRegion } =
    input;
  const rules = RULES[protocol];
  const refuse = (message: string): ImportInvokeIdentityResult => ({
    errors: [message],
    platformApproved: false,
  });

  const facts = rules.facts(invocation, input.origin);
  if (!facts) return refuse(rules.targetError);

  const roleArn = nonBlank(invocation.roleArn);
  const roleAccount = roleArn ? accountIdFromArn(roleArn) : null;
  if (roleArn && roleAccount === null) {
    return refuse("invocation.roleArn must be an IAM role ARN");
  }

  if (roleArn && isCrossAccountRoleArn(roleArn, platformAccountId)) {
    const wrongAccount = facts.accounts.find((a) => a !== roleAccount);
    if (wrongAccount !== undefined) {
      return refuse(
        `the ${rules.noun}'s account (${wrongAccount}) does not match the invoke role's account (${roleAccount})`,
      );
    }
    const expectedRegion = arnRegion(roleArn) ?? deploymentRegion;
    const wrongRegion = facts.regions.find((r) => r !== expectedRegion);
    if (wrongRegion !== undefined) {
      return refuse(
        `the ${rules.noun}'s region (${wrongRegion}) must match the invoke role's or the deployment's region (${expectedRegion})`,
      );
    }
    return { errors: [], platformApproved: false };
  }

  // No cross-account role: the only identity left is the platform's own.
  if (!isAdmin) {
    return refuse(
      `importing ${rules.label} requires a cross-account invoke role (invocationRoleArn) in the ${rules.noun}'s account; a ${rules.noun} reached with the platform identity requires the admin role`,
    );
  }
  if (!platformAccountId) {
    return refuse(
      `cannot approve a platform-account ${rules.noun}: the platform account is not configured`,
    );
  }
  const foreign = facts.accounts.find((a) => a !== platformAccountId);
  if (foreign !== undefined) {
    return refuse(
      `a ${rules.noun} in account ${foreign} requires a cross-account invoke role in that account; admin import without a role is limited to the platform account (${platformAccountId})`,
    );
  }
  return { errors: [], platformApproved: true };
}

// ─── Approval marker ─────────────────────────────────────────

/**
 * Record, on the invocation block, that an admin approved invoking exactly this
 * platform-account target with the platform identity. Call ONLY from a path
 * that has already established the caller is an admin and the evaluator
 * approved the import; the value never comes from client input.
 */
export function stampPlatformTargetApproval(
  invocation: AgentInvocationBlock,
  approvedBy: string,
  now: Date = new Date(),
): void {
  invocation.platformTargetApproval = {
    target: invocation.target,
    approvedBy,
    approvedAt: now.toISOString(),
  };
}

/**
 * True when the block carries a well-formed approval for exactly its current
 * target, and that target is one the platform identity reaches: a function or
 * runtime in the platform account, or a Bedrock agent that claims no other
 * account (its handle resolves in the caller's own account).
 */
export function hasValidPlatformTargetApproval(
  invocation: AgentInvocationBlock,
  platformAccountId: string | undefined,
  protocol: string = invocation.protocol,
): boolean {
  if (!platformAccountId || !isImportInvokeProtocol(protocol)) return false;
  const marker: unknown = invocation.platformTargetApproval;
  if (typeof marker !== "object" || marker === null) return false;
  const m = marker as Record<string, unknown>;
  if (!nonBlank(m.approvedBy) || !nonBlank(m.approvedAt)) return false;
  if (m.target !== invocation.target) return false;
  const facts = RULES[protocol].facts(invocation, undefined);
  return facts !== null && facts.accounts.every((a) => a === platformAccountId);
}

// ─── Legacy window ───────────────────────────────────────────

/**
 * Whether the platform identity may still be used for a record with no vended
 * credentials and no approval marker. Refused by default: an unset, blank,
 * unparseable or past cutoff refuses; only a valid future ISO date opens a
 * grace period. An unparseable value refuses and logs one warning.
 */
type CutoffState = "refused" | "grace";

function configuredCutoff(): { name: string; raw: string } | undefined {
  const candidates: Array<[string, string | undefined]> = [
    [IMPORT_INVOKE_LEGACY_CUTOFF_ENV, process.env.IMPORT_INVOKE_LEGACY_CUTOFF],
    [AGENTCORE_LEGACY_CUTOFF_ENV, process.env.AGENTCORE_RUNTIME_LEGACY_CUTOFF],
  ];
  for (const [name, raw] of candidates) {
    if (raw !== undefined && raw.trim() !== "") return { name, raw };
  }
  return undefined;
}

function legacyCutoffState(now: number): CutoffState {
  const cutoff = configuredCutoff();
  if (!cutoff) return "refused";
  const at = Date.parse(cutoff.raw);
  if (Number.isNaN(at)) {
    // A typo must not widen access; refuse and surface it.
    console.warn(
      `${cutoff.name} is not a valid ISO date; default-credential invokes are refused`,
    );
    return "refused";
  }
  return now >= at ? "refused" : "grace";
}

// ─── Invoke-time rule ────────────────────────────────────────

export type ImportInvokeIdentity = "vended" | "platform-approved" | "legacy";

/**
 * Decide which identity an invoke runs as, or throw. `hasVendedCredentials` is
 * true when the adapter was given assumed-role credentials; the platform
 * identity is never used otherwise unless a valid approval marker names this
 * exact target.
 */
export function authorizeImportInvoke(args: {
  protocol: ImportInvokeProtocol;
  invocation: AgentInvocationBlock;
  hasVendedCredentials: boolean;
  platformAccountId: string | undefined;
  now?: number;
}): ImportInvokeIdentity {
  const { protocol, invocation, hasVendedCredentials, platformAccountId } =
    args;
  if (hasVendedCredentials) return "vended";
  if (hasValidPlatformTargetApproval(invocation, platformAccountId, protocol)) {
    return "platform-approved";
  }
  const fail = (message: string): ImportInvokeIdentityError =>
    protocol === "AGENTCORE_RUNTIME"
      ? new AgentCoreRuntimeIdentityError(message)
      : new ImportInvokeIdentityError(message);
  if (invocation.platformTargetApproval !== undefined) {
    throw fail(
      `${protocol} invoke refused: the platform-target approval on this record does not match its target; re-import the agent`,
    );
  }
  if (legacyCutoffState(args.now ?? Date.now()) === "refused") {
    const noun = RULES[protocol].noun;
    throw fail(
      `${protocol} invoke refused: no invoke-role credentials were vended and no administrator approved a platform-account target for this record. Re-import the agent with an invoke role in the ${noun}'s account (or, for a platform ${noun}, have an administrator re-import it).`,
    );
  }
  emitMetrics({
    namespace: IMPORT_IDENTITY_METRIC_NAMESPACE,
    metrics: [
      {
        name: IMPORT_LEGACY_PLATFORM_INVOKE_METRIC,
        value: 1,
        unit: "Count",
      },
    ],
    dimensions: { Protocol: protocol },
  });
  return "legacy";
}

// ─── HTTP_ENDPOINT + SIGV4 (CIT-608) ─────────────────────────

/**
 * Metric for a roleless SIGV4 HTTP invoke that the legacy grace period still
 * lets sign with the platform identity. `Protocol` is HTTP_ENDPOINT.
 */
export const HTTP_SIGV4_LEGACY_PLATFORM_INVOKE_METRIC =
  "HttpSigv4LegacyPlatformInvoke";

/** True for an invocation that signs its HTTP request with SigV4. */
export function isHttpSigv4Invocation(invocation: {
  protocol?: unknown;
  auth?: { mode?: unknown } | null;
}): boolean {
  return (
    invocation.protocol === "HTTP_ENDPOINT" && invocation.auth?.mode === "SIGV4"
  );
}

/**
 * Whose credentials sign an HTTP_ENDPOINT SIGV4 request: the credentials
 * assumed from the record's own role (`"vended"`), or, only for a roleless
 * legacy record inside the grace period, the platform's (`"legacy"`).
 *
 * A record that names a role never signs as the platform, cutoff or not: with
 * no assumed credentials it is refused. A roleless record is refused once the
 * legacy cutoff has passed (the same {@link legacyCutoffState} that governs
 * the AWS-native protocols); before it, the invoke is allowed with a warning
 * log and a metric on every use.
 */
export function authorizeHttpSigv4Invoke(args: {
  invocation: Pick<AgentInvocationBlock, "roleArn">;
  hasVendedCredentials: boolean;
  now?: number;
}): "vended" | "legacy" {
  const roleArn = nonBlank(args.invocation.roleArn);
  if (roleArn) {
    if (args.hasVendedCredentials) return "vended";
    throw new ImportInvokeIdentityError(
      "HTTP_ENDPOINT SIGV4 refused: the record's invoke role was not assumed, so no credentials are available; not signing with the platform identity",
    );
  }
  allowRolelessHttpSigvDuringGrace("invoke", args.now);
  return "legacy";
}

/**
 * Throw unless the legacy grace period still allows a roleless SIGV4 HTTP
 * record to be used. Inside the period, log a warning and count it. Used by
 * the invoke and attestation paths.
 */
export function allowRolelessHttpSigvDuringGrace(
  action: string,
  now?: number,
): void {
  if (legacyCutoffState(now ?? Date.now()) === "refused") {
    throw new ImportInvokeIdentityError(
      `HTTP_ENDPOINT SIGV4 ${action} refused: the record has no invoke role (invocation.roleArn), and SIGV4 requests are signed with the credentials of that role, never the platform's. Re-import the agent with an invoke role.`,
    );
  }
  console.warn(
    JSON.stringify({
      level: "warn",
      msg: "HTTP_ENDPOINT SIGV4 record has no invoke role; legacy grace period lets it use the platform identity",
      action,
    }),
  );
  emitMetrics({
    namespace: IMPORT_IDENTITY_METRIC_NAMESPACE,
    metrics: [
      {
        name: HTTP_SIGV4_LEGACY_PLATFORM_INVOKE_METRIC,
        value: 1,
        unit: "Count",
      },
    ],
    dimensions: { Protocol: "HTTP_ENDPOINT" },
  });
}
