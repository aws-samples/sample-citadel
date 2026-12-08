/**
 * CANONICAL TENANCY RULE (ratified decision 228b3cc8): the organisation
 * NAME — never the generated `orgId` — is canonical for the
 * `custom:organization` Cognito claim, for the UserOrgMembership table's
 * `orgName` attribute, and for EVERY tenancy comparison in this codebase
 * (this file's `extractOrgFromEvent`, `utils/org-membership.ts`'s
 * `lookupOwnerOrganization`,
 * `assignUserRole`'s membership-table + Cognito attribute writes,
 * `user-management-resolver.ts`'s org-scoping filters, the governance
 * ledger, and the projects family). `assignUserRole` writes the
 * organisation's NAME (never its orgId) into the membership row's `orgName`
 * and mirrors it onto `custom:organization`; every reader of that claim
 * MUST compare it against a row's `name` field, never against `orgId`. Organisation names are
 * IMMUTABLE by design (no update/rename mutation exists — see
 * org-name-canonical-guard.test.ts) precisely so this claim never needs to
 * be re-synced after creation. Do NOT reintroduce a `row.orgId ===
 * callerOrgClaim` comparison — that comparison is always false for a real
 * row and was the root cause of a prior bug (a non-admin caller of
 * `listOrganizations` always got an empty list). If you are about to write
 * `something.orgId === <claim variable>`, you are almost certainly holding
 * a NAME on one side and a UUID on the other.
 *
 * This module intentionally has NO Cognito client: decision 00d40a31
 * removed the AdminGetUser `custom:organization` attribute-lookup helper
 * entirely. Project-owner org resolution now lives in
 * utils/org-membership.ts and reads the UserOrgMembership table.
 */

import {
  auditCrossOrg,
  type PlatformAdminAccess,
} from "./platform-admin-audit";

/**
 * Thrown by {@link assertRowOrg} when a loaded row's org does not match the
 * caller's server-derived org. Callers should let this propagate (fail
 * closed) rather than catching and continuing.
 */
export class CrossOrgAccessError extends Error {
  constructor(message = "Access denied") {
    super(message);
    this.name = "CrossOrgAccessError";
  }
}

/**
 * Reads a claim from the AppSync identity, tolerating both shapes:
 *  - `identity['custom:organization']` (Cognito user pool auth mode)
 *  - `identity.claims['custom:organization']` (some proxy/IAM modes)
 */
type IdentityBag = Record<string, unknown> & {
  claims?: Record<string, unknown> | null;
};
type EventWithIdentity = { identity?: IdentityBag | null } | null | undefined;

function readClaim(event: unknown, name: string): string | undefined {
  const identity: IdentityBag = (event as EventWithIdentity)?.identity || {};
  return (identity[name] ?? identity.claims?.[name]) as string | undefined;
}

/**
 * Extracts the caller's organization from the `custom:organization` JWT
 * CLAIM — and ONLY the claim.
 *
 * The claim is minted server-side by the pre-token-generation trigger
 * (backend/src/lambda/pre-token-generation.ts) from the UserOrgMembership
 * DynamoDB table, keyed by the caller's Cognito `sub`. It is therefore the
 * one org signal a caller cannot forge with their own token.
 *
 * Decision 00d40a31 (option A) REMOVED the former Cognito AdminGetUser
 * fallback that read the stored `custom:organization` user attribute when
 * the claim was absent (the helper itself has since been deleted from this
 * module). That attribute is display/back-compat only; a
 * caller whose token carries no claim (no membership row, stale token,
 * access token instead of ID token, anonymous/api-key auth) now resolves
 * to null. Callers are responsible for deciding whether null means "deny"
 * or "allow through" — every row-access gate in this file fails closed.
 *
 * Remains `async` so the ~40 existing call sites (`await
 * extractOrgFromEvent(event)`) are unaffected.
 */
export async function extractOrgFromEvent(
  event: unknown,
): Promise<string | null> {
  return callerOrgClaim(event);
}

/**
 * Synchronous reader of the `custom:organization` claim behind
 * {@link extractOrgFromEvent}, for callers that cannot await (the
 * platform-admin audit, utils/platform-admin-audit.ts). Same rule: the claim
 * and nothing else; null when absent or empty.
 */
export function callerOrgClaim(event: unknown): string | null {
  const claimOrg = readClaim(event, "custom:organization");
  return claimOrg ? claimOrg : null;
}

/**
 * True when the caller is an admin, determined SOLELY by Cognito group
 * membership (`cognito:groups` claim includes `admin`).
 *
 * Prior to finding 7aa877f8 this also honoured an explicit
 * `custom:role === 'admin'` claim. That was an escalation vector: absent
 * an explicit Cognito client WriteAttributes allow-list, `custom:role` is
 * a client-writable attribute — ANY authenticated user could call
 * UpdateUserAttributes and self-grant `custom:role=admin`, which this
 * function (and the ~16 resolvers gating on it) then treated as real
 * admin. Group membership can only be changed via the Admin* Cognito API
 * (server-side, e.g. `assignUserRole`), so it is the only signal a caller
 * cannot forge with their own token.
 *
 * The pre-token-generation trigger still promotes group membership into
 * `custom:role` for legacy/display purposes, but that promoted claim MUST
 * NOT be read back here as an authorization signal — doing so would just
 * reintroduce the same trust-the-writable-attribute problem one hop away.
 *
 * CIT-213 (escalation 2026-09-30): the same rule now applies to EVERY role
 * — see {@link readGroups}, {@link deriveRoles}, {@link hasRoleFromEvent}.
 * This function is `readGroups(event).includes('admin')`.
 */
export function isAdminFromEvent(event: unknown): boolean {
  return readGroups(event).includes("admin");
}

/**
 * The ONE shared reader of the `cognito:groups` claim (CIT-213). Every role
 * derivation in this file — and `auth.ts`'s `createAuthContext` — goes
 * through it, so the tolerated claim shapes are defined in exactly one
 * place:
 *  - a JS array of group names (standard JWT decoding), non-string entries
 *    dropped;
 *  - a comma-separated string (some proxies/auth modes flatten the array),
 *    split and trimmed, empty segments dropped;
 *  - located at either `identity['cognito:groups']` (Cognito user pool auth
 *    mode) or `identity.claims['cognito:groups']` (proxy/IAM modes).
 *
 * Returns `[]` for any other value, a missing claim, or a missing identity
 * — callers fail closed. The `custom:role` claim is deliberately NOT a
 * fallback (finding 7aa877f8): group membership is the only signal a
 * caller cannot forge with their own token.
 */
export function readGroups(event: unknown): string[] {
  const groups = readClaim(event, "cognito:groups") as unknown;
  if (Array.isArray(groups)) {
    return groups.filter((g): g is string => typeof g === "string");
  }
  if (typeof groups === "string") {
    return groups
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
  }
  return [];
}

/**
 * Derives the `AuthContext.roles` array for permission checks
 * (`hasPermission`, every resolver-local `requireAdmin`) from Cognito group
 * membership ONLY.
 *
 * History:
 *  - finding 7aa877f8 made the ADMIN entry group-authoritative (the
 *    client-writable `custom:role` attribute could no longer assert
 *    'admin'), but non-admin `custom:role` values were still preserved
 *    verbatim so existing non-admin permission behaviour was unchanged.
 *  - CIT-213 (escalation 2026-09-30) closed the remaining gap: a caller who
 *    could write `custom:role=architect` gained spec:approve,
 *    release:promote, tool:execute, ... through this function. The claim is
 *    no longer read AT ALL; `roles` is exactly the deduplicated
 *    `cognito:groups` claim (via {@link readGroups}).
 *
 * This is the ONE shared derivation every `authContextFromEvent` copy
 * across the governance resolvers (ADR, ExecutionSpecification,
 * InterrogationRound, AgentDesignAssessment, ProgramReview, Release,
 * EvalRun, EvalComparison, Eval, EvalSamplingConfig, PromotionPolicy,
 * Organization, ToolApproval, ToolSandbox, EnvironmentReleasePointer) and
 * auth.ts's `createAuthContext` delegate to, instead of each re-deriving
 * `roles` in isolation.
 *
 * Group names are returned verbatim — the role vocabulary consumed by
 * `hasPermission` ({admin, project_manager, architect, developer}) is the
 * CDK-declared Cognito group set (backend-stack.ts), pinned by
 * single-global-admin-tier-tripwire.test.ts P1/P4.
 */
export function deriveRoles(event: unknown): string[] {
  return Array.from(new Set(readGroups(event)));
}

/**
 * True when the caller holds the given (non-admin) role, determined SOLELY
 * by `cognito:groups` membership (via {@link readGroups}, so both the
 * array and comma-separated-string shapes and both the direct
 * `identity[...]` and nested `identity.claims[...]` locations are honoured).
 *
 * Before CIT-213 this had a "Path 1" that returned true when the
 * `custom:role` claim equalled the requested role. That path was deleted
 * (escalation 2026-09-30): it let anyone who could write the attribute
 * grant themselves `architect`. See {@link isAdminFromEvent} for the
 * finding 7aa877f8 history that first established groups as the only
 * trustworthy signal.
 *
 * This intentionally does NOT treat 'admin' as a super-role. Callers wanting
 * "admin OR <role>" semantics should compose
 * `isAdminFromEvent(event) || hasRoleFromEvent(event, role)`.
 */
export function hasRoleFromEvent(event: unknown, role: string): boolean {
  return readGroups(event).includes(role);
}

/**
 * True for an admin or an architect (group claim only, as above). This is the
 * predicate of `requireArchitectOrAdmin` in fabricator-request-resolver.ts
 * (decision 2763e85f), shared so the intake consent gate (CIT-720) judges the
 * fabrication actions by the same rule as `requestAgentCreation`. `org-admin`
 * does not qualify, as in that twin.
 */
export function isArchitectOrAdminFromEvent(event: unknown): boolean {
  // Same groups as `isAdminFromEvent(event) || hasRoleFromEvent(event,
  // "architect")`, written with hasRoleFromEvent so the CIT-657 platform-admin
  // site scan does not count a new site; the intake-consent catalogue parity
  // test pins the two together.
  return (
    hasRoleFromEvent(event, "admin") || hasRoleFromEvent(event, "architect")
  );
}

/**
 * Thrown by {@link requireCallerOrg} when a non-admin caller's JWT carries
 * no resolvable `custom:organization` claim. This is a HARD DENY — callers
 * must not catch and fall back to a default org. The message is
 * intentionally user-visible (surfaced via AppSync error response).
 *
 * Distinct from {@link CrossOrgAccessError}: that error means the caller
 * HAS an org but it doesn't match the target row; this error means the
 * caller has NO org at all.
 */
export class OrgUnresolvedError extends Error {
  constructor(
    message = "Organisation could not be determined for this account",
  ) {
    super(message);
    this.name = "OrgUnresolvedError";
  }
}

/**
 * Extracts the caller's org and FAILS CLOSED when it is absent.
 *
 * For list/create paths that need the caller's own org as a filter key or
 * stamp value — NOT for by-ID reads (use {@link assertRowOrg} /
 * {@link canCallerSeeRow} for those).
 *
 * Admin callers: this function does NOT special-case admins.  Admin bypass
 * logic (full-table scan, no org filter) is the caller's responsibility
 * — the admin code path should never call requireCallerOrg in the first
 * place.  If an admin somehow reaches this function, they are treated
 * identically to a non-admin: claim present → return it, claim absent →
 * throw.  This is deliberate: {@link assertRowOrg} is the admin-bypass
 * primitive for row-level reads; requireCallerOrg is the non-admin
 * primitive for list/create paths.
 *
 * Emits a `Citadel/Resolvers` → `OrgUnresolved` CloudWatch metric
 * (best-effort, never throws on metric failure) with a `resolver`
 * dimension so dashboards can identify which entry point hit the deny.
 *
 * @param event  AppSync resolver event (any shape accepted by
 *               {@link extractOrgFromEvent})
 * @param resolverName  dimension value for the OrgUnresolved metric
 *                      (e.g. `"ProjectResolver"`)
 * @returns the caller's organisation string (never null/empty)
 * @throws {OrgUnresolvedError} when the claim is absent or empty
 */
export async function requireCallerOrg(
  event: unknown,
  resolverName?: string,
): Promise<string> {
  const org = await extractOrgFromEvent(event);
  if (org) return org;

  // Best-effort metric — import dynamically so the module stays
  // side-effect-free at import time and test files don't need to mock CW
  // unless they test this path.
  if (resolverName) {
    try {
      const { CloudWatchClient, PutMetricDataCommand } =
        await import("@aws-sdk/client-cloudwatch");
      const cw = new CloudWatchClient({});
      await cw.send(
        new PutMetricDataCommand({
          Namespace: "Citadel/Resolvers",
          MetricData: [
            {
              MetricName: "OrgUnresolved",
              Value: 1,
              Unit: "Count",
              Dimensions: [{ Name: "resolver", Value: resolverName }],
            },
          ],
        }),
      );
    } catch {
      // Best effort — metric failure must never block the deny path.
    }
  }

  throw new OrgUnresolvedError();
}

/**
 * Fetch-then-verify row-org reconciliation gate. Shared by every resolver
 * that loads a client-supplied-ID row and must refuse a cross-org caller
 * BEFORE any mutation/side-effect (finding ca76d041). Mirrors the
 * already-correct `getExecution` gate in execution-resolver.ts and the
 * `assertRowOrg`/`CrossOrgRowError` pattern duplicated in
 * eval-comparison-resolver.ts and replay-package-builder.ts — this is the
 * ONE shared version new callers should use instead of inlining another
 * copy.
 *
 * Admins bypass (mirrors isAdminFromEvent usage elsewhere in this file).
 * Otherwise: the caller's server-derived org (extractOrgFromEvent) must
 * equal the row's `orgId`. Fail closed — a row with no orgId, or a caller
 * with no resolvable org, is denied rather than silently allowed.
 *
 * Throws {@link CrossOrgAccessError} on denial.
 *
 * `access` says what the caller does with the row, for the platform-admin
 * audit (CIT-657): an admin on another organisation's row is reported, as a
 * write unless the caller says it only reads. PR 4 makes the argument
 * required, so the compiler lists every caller.
 */
export async function assertRowOrg(
  row: { orgId?: unknown } | null | undefined,
  event: unknown,
  access: PlatformAdminAccess = "write",
): Promise<void> {
  if (isAdminFromEvent(event)) {
    auditCrossOrg(event, "auth-event#assertRowOrg", access, row?.orgId);
    return;
  }

  const rowOrgId = typeof row?.orgId === "string" ? row.orgId : undefined;
  const callerOrgId = await extractOrgFromEvent(event);

  if (!rowOrgId || !callerOrgId || rowOrgId !== callerOrgId) {
    throw new CrossOrgAccessError();
  }
}

/**
 * AppSync-identity twin of `resolveScopedOrg` (cost-http-shared.ts), used
 * by list-by-org reads that must resolve which org's key/filter condition
 * to use (Wave-3A, board task a6ff10ff, "Helpers"):
 *
 *  - Admin: an explicit `requestedOrgId` is honoured verbatim; absent one,
 *    falls back to the admin's own server-derived org.
 *  - Non-admin: ALWAYS the caller's server-derived org
 *    (`extractOrgFromEvent`) — `requestedOrgId` is read from the CLIENT and
 *    is never trusted, so it is intentionally ignored rather than
 *    verified-then-rejected.
 *  - Returns null when no org can be resolved (unresolvable caller org, or
 *    an admin with neither an explicit org nor a resolvable own org).
 *
 * Deliberate divergence from `resolveScopedOrg`: that HTTP helper returns
 * `{ok:false}` (→ 403) on a non-admin/mismatch request, which is correct
 * for a single-resource fetch but would turn a LIST read into an authz
 * oracle ("that org exists / you're not in it"). This helper instead
 * silently coerces to the caller's own org, matching the existing
 * `listApps` (registry-agent-record-resolver.ts) coercion convention. Do
 * not "harmonise" this back into a reject.
 */
export async function resolveScopedOrgFromEvent(
  event: unknown,
  requestedOrgId?: string,
): Promise<{ orgId: string } | null> {
  if (isAdminFromEvent(event)) {
    if (requestedOrgId) {
      auditCrossOrg(
        event,
        "auth-event#resolveScopedOrgFromEvent",
        "read",
        requestedOrgId,
      );
      return { orgId: requestedOrgId };
    }
    const ownOrgId = await extractOrgFromEvent(event);
    return ownOrgId ? { orgId: ownOrgId } : null;
  }

  const callerOrgId = await extractOrgFromEvent(event);
  return callerOrgId ? { orgId: callerOrgId } : null;
}

/**
 * Return-null-friendly twin of {@link assertRowOrg}, mirroring
 * governance-ui-resolver.ts's `callerCanSeeRow` (Wave-3A, board task
 * a6ff10ff, "Helpers"). For BY-ID reads that must return `null`/`false`
 * instead of throwing, so a cross-org id is indistinguishable from a
 * missing one (no existence oracle).
 *
 * Admins always see the row (cross-org + un-stamped). Non-admins need a
 * resolvable caller org AND a matching, present `orgId` on the row — fails
 * closed (false) when either is missing. Never throws.
 */
export async function canCallerSeeRow(
  row: { orgId?: unknown } | null | undefined,
  event: unknown,
): Promise<boolean> {
  if (isAdminFromEvent(event)) {
    auditCrossOrg(event, "auth-event#canCallerSeeRow", "read", row?.orgId);
    return true;
  }

  const rowOrgId = typeof row?.orgId === "string" ? row.orgId : undefined;
  if (!rowOrgId) return false;

  const callerOrgId = await extractOrgFromEvent(event);
  return callerOrgId === rowOrgId;
}
