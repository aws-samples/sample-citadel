/**
 * Which identity may invoke an AGENTCORE_RUNTIME import (CIT-477).
 *
 * The data-plane client used to be built from the default credential chain
 * whenever no invoke role had been vended, so a tenant architect could import
 * ANY runtime ARN and have the platform identity invoke it. Two rules close it:
 *
 *  1. Import time ({@link evaluateAgentCoreRuntimeImport}). A non-admin must
 *     supply a cross-account invoke role whose account equals the runtime
 *     ARN's account, and the ARN region must equal the role's region (when the
 *     role ARN carries one; IAM role ARNs normally do not) or the deployment's
 *     region. An admin may import a PLATFORM-account runtime without a role;
 *     that, and only that, earns the server-stamped approval marker
 *     ({@link stampPlatformTargetApproval}). The marker is never read from
 *     client input: the validator rejects a client-supplied one.
 *  2. Invoke time ({@link authorizeAgentCoreRuntimeInvoke}). The adapter
 *     invokes with vended credentials, or with the platform identity for a
 *     valid marker bound to exactly this target, or refuses.
 *
 * Legacy rule: a record imported before the marker existed carries neither
 * vended credentials nor a marker. It keeps working through the legacy window,
 * with an `AgentCoreRuntimeLegacyPlatformInvoke` metric on every use, until
 * `AGENTCORE_RUNTIME_LEGACY_CUTOFF` (ISO date, unset by default) has passed;
 * after that it refuses and points at re-import. Same shape as
 * `EXTERNAL_ID_LEGACY_CUTOFF` in `external-id.ts`. A record whose marker is
 * present but invalid is tampering, not a legacy record, and is always refused.
 */
import type { AgentInvocationBlock } from "../services/registry-service";
import { emitMetrics } from "./emf";
import { accountIdFromArn, isCrossAccountRoleArn } from "./trust-path";

export const AGENTCORE_LEGACY_CUTOFF_ENV = "AGENTCORE_RUNTIME_LEGACY_CUTOFF";
export const AGENTCORE_IDENTITY_METRIC_NAMESPACE = "Citadel/Authz";
export const AGENTCORE_LEGACY_PLATFORM_INVOKE_METRIC =
  "AgentCoreRuntimeLegacyPlatformInvoke";

/** Thrown, fail closed, when no permitted identity exists for an invoke. */
export class AgentCoreRuntimeIdentityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentCoreRuntimeIdentityError";
  }
}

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
  if (typeof target !== "string") return null;
  const parts = target.split(":");
  if (parts.length < 6 || parts[0] !== "arn") return null;
  const [, partition, service, region, account] = parts;
  const resource = parts.slice(5).join(":");
  if (!partition || service !== "bedrock-agentcore") return null;
  if (!region || !/^\d{12}$/.test(account)) return null;
  if (!resource.startsWith("runtime/")) return null;
  const runtimeId = resource.slice("runtime/".length);
  if (!runtimeId) return null;
  return { partition, region, account, runtimeId };
}

/** Region segment of an ARN, or undefined when it is blank (IAM role ARNs). */
function arnRegion(arn: string): string | undefined {
  const region = arn.split(":")[3];
  return region ? region : undefined;
}

export interface AgentCoreImportPolicyInput {
  /** The effective invocation block: its target and invoke role. */
  invocation: { target: unknown; roleArn?: string };
  isAdmin: boolean;
  /** The platform's own account (`process.env.ACCOUNT_ID`). */
  platformAccountId: string | undefined;
  deploymentRegion: string;
}

export interface AgentCoreImportPolicyResult {
  errors: string[];
  /** True only for an admin-imported platform-account target without a role. */
  platformApproved: boolean;
}

/** Import-time identity rules; see the module doc. Pure. */
export function evaluateAgentCoreRuntimeImport(
  input: AgentCoreImportPolicyInput,
): AgentCoreImportPolicyResult {
  const { invocation, isAdmin, platformAccountId, deploymentRegion } = input;
  const refuse = (message: string): AgentCoreImportPolicyResult => ({
    errors: [message],
    platformApproved: false,
  });

  const runtime = parseAgentCoreRuntimeArn(invocation.target);
  if (!runtime) {
    return refuse(
      "invocation.target must be an AgentCore runtime ARN (arn:<partition>:bedrock-agentcore:<region>:<account>:runtime/<id>)",
    );
  }

  const roleArn =
    typeof invocation.roleArn === "string" && invocation.roleArn.trim() !== ""
      ? invocation.roleArn.trim()
      : undefined;
  const roleAccount = roleArn ? accountIdFromArn(roleArn) : null;
  if (roleArn && roleAccount === null) {
    return refuse("invocation.roleArn must be an IAM role ARN");
  }

  if (roleArn && isCrossAccountRoleArn(roleArn, platformAccountId)) {
    if (runtime.account !== roleAccount) {
      return refuse(
        `the runtime's account (${runtime.account}) does not match the invoke role's account (${roleAccount})`,
      );
    }
    const expectedRegion = arnRegion(roleArn) ?? deploymentRegion;
    if (runtime.region !== expectedRegion) {
      return refuse(
        `the runtime's region (${runtime.region}) must match the invoke role's or the deployment's region (${expectedRegion})`,
      );
    }
    return { errors: [], platformApproved: false };
  }

  // No cross-account role: the only identity left is the platform's own.
  if (!isAdmin) {
    return refuse(
      "importing an AgentCore runtime requires a cross-account invoke role (invocationRoleArn) in the runtime's account; a runtime reached with the platform identity requires the admin role",
    );
  }
  if (!platformAccountId) {
    return refuse(
      "cannot approve a platform-account runtime: the platform account is not configured",
    );
  }
  if (runtime.account !== platformAccountId) {
    return refuse(
      `a runtime in account ${runtime.account} requires a cross-account invoke role in that account; admin import without a role is limited to the platform account (${platformAccountId})`,
    );
  }
  return { errors: [], platformApproved: true };
}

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
 * target, and that target is a runtime in the platform account.
 */
export function hasValidPlatformTargetApproval(
  invocation: AgentInvocationBlock,
  platformAccountId: string | undefined,
): boolean {
  if (!platformAccountId) return false;
  const marker: unknown = invocation.platformTargetApproval;
  if (typeof marker !== "object" || marker === null) return false;
  const m = marker as Record<string, unknown>;
  const nonBlank = (v: unknown): v is string =>
    typeof v === "string" && v.trim() !== "";
  if (!nonBlank(m.approvedBy) || !nonBlank(m.approvedAt)) return false;
  if (m.target !== invocation.target) return false;
  const runtime = parseAgentCoreRuntimeArn(invocation.target);
  return runtime !== null && runtime.account === platformAccountId;
}

type CutoffState = "unset" | "future" | "past";

function legacyCutoffState(now: number): CutoffState {
  const raw = process.env.AGENTCORE_RUNTIME_LEGACY_CUTOFF;
  if (!raw || raw.trim() === "") return "unset";
  const at = Date.parse(raw);
  if (Number.isNaN(at)) {
    // A typo must not cut every legacy record off; surface it instead.
    console.warn(
      `${AGENTCORE_LEGACY_CUTOFF_ENV} is not a valid ISO date; treating it as unset`,
    );
    return "unset";
  }
  return now >= at ? "past" : "future";
}

export type AgentCoreInvokeIdentity = "vended" | "platform-approved" | "legacy";

/**
 * Decide which identity an AGENTCORE_RUNTIME invoke runs as, or throw.
 * `hasVendedCredentials` is true when the adapter was given assumed-role
 * credentials; the platform identity is never used otherwise unless a valid
 * approval marker names this exact target.
 */
export function authorizeAgentCoreRuntimeInvoke(args: {
  invocation: AgentInvocationBlock;
  hasVendedCredentials: boolean;
  platformAccountId: string | undefined;
  now?: number;
}): AgentCoreInvokeIdentity {
  const { invocation, hasVendedCredentials, platformAccountId } = args;
  if (hasVendedCredentials) return "vended";
  if (hasValidPlatformTargetApproval(invocation, platformAccountId)) {
    return "platform-approved";
  }
  if (invocation.platformTargetApproval !== undefined) {
    throw new AgentCoreRuntimeIdentityError(
      "AGENTCORE_RUNTIME invoke refused: the platform-target approval on this record does not match its target; re-import the agent",
    );
  }
  if (legacyCutoffState(args.now ?? Date.now()) === "past") {
    throw new AgentCoreRuntimeIdentityError(
      "AGENTCORE_RUNTIME invoke refused: no invoke-role credentials were vended and no administrator approved a platform-account target for this record. Re-import the agent with an invoke role in the runtime's account (or, for a platform runtime, have an administrator re-import it).",
    );
  }
  emitMetrics({
    namespace: AGENTCORE_IDENTITY_METRIC_NAMESPACE,
    metrics: [
      {
        name: AGENTCORE_LEGACY_PLATFORM_INVOKE_METRIC,
        value: 1,
        unit: "Count",
      },
    ],
    dimensions: { Protocol: "AGENTCORE_RUNTIME" },
  });
  return "legacy";
}
