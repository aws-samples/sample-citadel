import { deriveRoles, extractOrgFromEvent } from "../utils/auth-event";
/**
 * promotion-policy-resolver.ts — admin-only GraphQL resolver for
 * PromotionPolicyConfig storage/reads. Mirrors
 * eval-sampling-config-resolver.ts's structure and admin-gate doctrine
 * exactly: `authContext.roles.includes("admin")` directly, deliberately
 * stricter than any eval:author/eval:approve/release:promote permission
 * — this toggle controls the FLOOR every promotion quality gate in the
 * org evaluates against (decision ada70113: promotion policy becomes
 * per-org config), a platform-wide governance-policy decision, not a
 * per-release action.
 *
 * updatedBy is SERVER-DERIVED from authContext.userId, never accepted
 * from caller input — same doctrine as
 * eval-sampling-config-resolver.ts's setEvalSamplingConfig.
 *
 * This resolver only ever issues GetCommand/PutCommand against
 * PROMOTION_POLICY_CONFIG_TABLE (by orgId) — the read side used by the
 * promotion gate itself (promotion-policy-store.ts's
 * resolvePromotionPolicy) is a SEPARATE, dependency-light module; this
 * resolver is not on that read path and never imports it, so a change
 * here cannot alter the gate's fail-closed contract.
 *
 * ORG RECONCILIATION (decision c5c8429a): the client-supplied
 * `arguments.orgId` is reconciled against the caller's server-derived org
 * (`extractOrgFromEvent`) in the handler, BEFORE either op reads or
 * writes anything. A mismatch, or an unresolvable caller org, is rejected
 * with a structured access-denied error. Admin or org-admin remains
 * required (`requireAdminOrOrgAdmin` below) — this DELIBERATELY removes the prior
 * global-admin cross-org policy write (an admin could previously pass any
 * `orgId` and mutate/read another org's promotion policy floor); admins
 * are now scoped to their own organisation like every other caller.
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
} from "@aws-sdk/lib-dynamodb";
import type { PromotionPolicy } from "./utils/release-gate";
import { resolveBaseEnvironmentPolicy } from "./utils/promotion-policy-store";
import { comparePolicyStrictness } from "./utils/promotion-ladder";
import type { AuthContext, EnvironmentLiteral } from "../types";

const dynamoClient = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(dynamoClient);

const PROMOTION_POLICY_CONFIG_TABLE =
  process.env.PROMOTION_POLICY_CONFIG_TABLE!;

/**
 * Platform admin OR organisation administrator (CIT-567 slice 2). Both are
 * confined to their own organisation by `requireCallerOrgMatches`, which the
 * handler runs BEFORE either op (P6 in single-global-admin-tier-tripwire's
 * successor pins the order), so accepting `org-admin` here cannot reach
 * another organisation's policy. Any other role is refused.
 */
function requireAdminOrOrgAdmin(
  authContext: AuthContext,
  action: string,
): void {
  if (
    !authContext.roles?.includes("admin") &&
    !authContext.roles?.includes("org-admin")
  ) {
    throw new Error(`UnauthorizedError: admin role required to ${action}`);
  }
}

/**
 * Reconciles the client-supplied `arguments.orgId` against the caller's
 * server-derived organisation (decision c5c8429a). Rejects with a
 * structured access-denied error on mismatch OR when the caller's own
 * org cannot be resolved — never falls back to trusting the client
 * value. Called in the handler BEFORE either op's read/write, so a
 * cross-org `orgId` argument never reaches `setPromotionPolicy` /
 * `getPromotionPolicy` at all.
 */
async function requireCallerOrgMatches(
  event: unknown,
  requestedOrgId: string,
  action: string,
): Promise<void> {
  const callerOrgId = await extractOrgFromEvent(event);
  if (!callerOrgId) {
    throw new Error(
      `AccessDeniedError: no organization is provisioned for your account; cannot ${action}.`,
    );
  }
  if (callerOrgId !== requestedOrgId) {
    throw new Error(
      `AccessDeniedError: orgId does not match your organization; cannot ${action}.`,
    );
  }
}

export interface PromotionPolicyConfig {
  orgId: string;
  policy: Partial<PromotionPolicy>;
  perAgentPolicyOverrides: Record<string, Partial<PromotionPolicy>>;
  // G2 — per-target-env threshold overrides (DeploymentEnvironment ->
  // Partial<PromotionPolicy>). Layered highest-precedence at gate time
  // (promotion-policy-store.ts) and validated for prod≥staging
  // monotonicity at write time below.
  perEnvironmentPolicyOverrides: Record<string, Partial<PromotionPolicy>>;
  updatedAt?: string;
  updatedBy?: string;
}

export interface PromotionPolicyConfigInput {
  policy?: Partial<PromotionPolicy>;
  perAgentPolicyOverrides?: Record<string, Partial<PromotionPolicy>>;
  perEnvironmentPolicyOverrides?: Record<string, Partial<PromotionPolicy>>;
}

/** The ladder, lowest→highest. Write-time monotonicity asserts each
 * higher env's AGENTLESS base policy is at least as strict as the
 * immediately-lower one's. */
const WRITE_TIME_LADDER: EnvironmentLiteral[] = ["DEV", "STAGING", "PROD"];

/**
 * Write-time prod≥staging monotonicity (G2, catch-the-common-misconfig
 * layer). Resolves the AGENTLESS per-env base policy
 * (DEFAULT←org←perEnv) for each ladder rung and rejects a non-monotonic
 * authored ladder with a ValidationError. This is the friendlier,
 * eager check; the AUTHORITATIVE, fail-closed enforcement runs at gate
 * time over the fully-resolved per-agent policy
 * (environment-release-pointer-resolver.ts's validateReleaseGate), which
 * sees per-agent overrides this check cannot.
 */
function assertMonotonicLadder(config: PromotionPolicyConfig): void {
  const baseByEnv = new Map<EnvironmentLiteral, PromotionPolicy>();
  for (const env of WRITE_TIME_LADDER) {
    baseByEnv.set(
      env,
      resolveBaseEnvironmentPolicy(
        config.policy,
        config.perEnvironmentPolicyOverrides[env],
      ),
    );
  }

  for (let i = 1; i < WRITE_TIME_LADDER.length; i += 1) {
    const higher = WRITE_TIME_LADDER[i];
    const lower = WRITE_TIME_LADDER[i - 1];
    const comparison = comparePolicyStrictness(
      baseByEnv.get(higher)!,
      baseByEnv.get(lower)!,
    );
    if (!comparison.monotonic) {
      throw new Error(
        `ValidationError: promotion policy is not monotonic — ${higher} must be at least as strict as ${lower}. Violations: ${comparison.violations
          .map((v) => v.reason)
          .join("; ")}`,
      );
    }
  }
}

export async function setPromotionPolicy(
  orgId: string,
  input: PromotionPolicyConfigInput,
  authContext: AuthContext,
): Promise<PromotionPolicyConfig> {
  requireAdminOrOrgAdmin(authContext, "modify promotion policy configuration");

  const config: PromotionPolicyConfig = {
    orgId,
    policy: input.policy ?? {},
    perAgentPolicyOverrides: input.perAgentPolicyOverrides ?? {},
    perEnvironmentPolicyOverrides: input.perEnvironmentPolicyOverrides ?? {},
    updatedAt: new Date().toISOString(),
    updatedBy: authContext.userId,
  };

  // G2 write-time monotonicity — reject the misconfig BEFORE persisting.
  assertMonotonicLadder(config);

  await docClient.send(
    new PutCommand({ TableName: PROMOTION_POLICY_CONFIG_TABLE, Item: config }),
  );

  return config;
}

export async function getPromotionPolicy(
  orgId: string,
  authContext: AuthContext,
): Promise<PromotionPolicyConfig | undefined> {
  requireAdminOrOrgAdmin(authContext, "read promotion policy configuration");

  const res = await docClient.send(
    new GetCommand({
      TableName: PROMOTION_POLICY_CONFIG_TABLE,
      Key: { orgId },
    }),
  );
  return res.Item as PromotionPolicyConfig | undefined;
}

interface PromotionPolicyResolverArguments {
  orgId: string;
  input: PromotionPolicyConfigInput;
}

interface PromotionPolicyResolverEvent {
  info?: { fieldName?: string };
  identity?: {
    sub?: string;
    username?: string;
    ["cognito:groups"]?: string[];
    claims?: Record<string, string>;
    ["custom:role"]?: string;
  };
  arguments: PromotionPolicyResolverArguments;
}

function authContextFromEvent(
  event: PromotionPolicyResolverEvent,
): AuthContext {
  const identity = event?.identity || {};
  return {
    userId: identity.sub || identity.username || "anonymous",
    username: identity.username,
    groups: identity["cognito:groups"] || [],
    roles: deriveRoles(event),
  };
}

export const handler = async (
  event: PromotionPolicyResolverEvent,
): Promise<unknown> => {
  const fieldName = event?.info?.fieldName;
  const authContext = authContextFromEvent(event);
  switch (fieldName) {
    case "setPromotionPolicy":
      await requireCallerOrgMatches(
        event,
        event.arguments.orgId,
        "modify promotion policy configuration",
      );
      return await setPromotionPolicy(
        event.arguments.orgId,
        event.arguments.input,
        authContext,
      );
    case "getPromotionPolicy":
      await requireCallerOrgMatches(
        event,
        event.arguments.orgId,
        "read promotion policy configuration",
      );
      return await getPromotionPolicy(event.arguments.orgId, authContext);
    default:
      throw new Error(`Unknown field: ${fieldName}`);
  }
};
