/**
 * Role gate for project, workflow, tool and data store write mutations.
 *
 * `assertWriteAllowed(kind, event, row)` composes the existing tenant checks
 * with a role check:
 *   - project : assertProjectAccess (tenant, update/upload only) AND the
 *               project:create / project:update matrix permission.
 *   - workflow: when `row.appId` is set, app editor (or higher) in the app's
 *               registry manifest, or admin. When it is null (org-level
 *               workflow), registry:create / registry:update.
 *   - tool    : registry:create / registry:update, as integration writes.
 *   - datastore: the same grants as integration writes (integration-resolver's
 *               requireRegistryWritePermission): registry:create to create,
 *               registry:update to update, delete, connect, disconnect and
 *               test (there is no registry:delete grant). architect and admin hold them. It is
 *               its own kind so a denial reads "... a data store" and the
 *               RoleGateDenied `Kind` dimension separates it from tool configs.
 *   - conversation: intake messages and consent records. Every platform role
 *               (admin, project_manager, architect, developer) may write; only
 *               a caller with none of them is refused. It checks the caller's
 *               roles directly, not a matrix permission, because project:update
 *               would exclude developers. When `row.projectId` is set the
 *               tenant check (assertProjectAccess) runs after the role check;
 *               the resolvers that already ran it themselves leave it out.
 *
 * Enforcement is staged by `getRoleGateMode()`: in permissive and shadow a
 * denial is logged (`role_gate_denied`) and counted (`RoleGateDenied`) and the
 * mutation proceeds; in strict it throws. An unresolved mode reads as strict
 * (role-gate-mode.ts). Only call this from client-facing dispatch;
 * service-to-service callers must not be gated.
 *
 * Which role is judged is staged separately by `getLiveMembershipMode()`
 * (CIT-551, decision 9ebd57b4). The token's `cognito:groups` claim lives as
 * long as the token, so a demoted caller keeps the old role until it expires.
 * The live role is the one on the caller's UserOrgMembership row, read once
 * per invocation through utils/live-authz-read.ts:
 *   - permissive: the claim role; no read.
 *   - shadow    : the claim role decides. A live role that differs from it, or
 *                 that cannot be had, is logged (`live_role_divergence`) and
 *                 counted (`LiveRoleDivergence`, dimensions Kind and Field).
 *   - strict    : the live role decides. A missing membership, a missing role
 *                 or a failed read is a denial (fail closed). Every check
 *                 below then sees an event whose groups are the live role.
 * A denial from the live role goes through the role-gate mode like any other.
 */
import { createAuthContext, hasPermission } from "./auth";
import {
  extractOrgFromEvent,
  isAdminFromEvent,
  readGroups,
} from "./auth-event";
import { emitMetrics } from "./emf";
import { readLiveMembershipRole, type LiveRoleLookup } from "./live-authz-read";
import { getLiveMembershipMode } from "./live-membership-mode";
import { selectMembershipRole } from "./membership-role";
import { auditCrossOrg } from "./platform-admin-audit";
import {
  adminWriteRefused,
  UNREADABLE_TARGET_ORG,
} from "./platform-admin-confinement";
import { assertProjectAccess } from "./project-access";
import { getRoleGateMode, ROLE_GATE_METRIC_NAMESPACE } from "./role-gate-mode";
import { callerMeetsAppRole, readAppManifest } from "./app-manifest-access";
import { RegistryService } from "../services/registry-service";
import { resolveKind } from "./citadel-kind";

export type WriteKind =
  "project" | "workflow" | "tool" | "datastore" | "conversation";
export type WriteAction =
  | "create"
  | "update"
  | "delete"
  | "publish"
  | "upload"
  | "import"
  | "run"
  | "cancel"
  | "resume"
  | "connect"
  | "disconnect"
  | "test"
  | "write";

/** Every platform role (the Cognito groups the permission matrix knows). */
export const PLATFORM_ROLES: readonly string[] = [
  "admin",
  "org-admin",
  "project_manager",
  "architect",
  "developer",
];

export interface WriteGateRow {
  action: WriteAction;
  /** project kind: target project for update/upload. conversation kind: when set, the tenant check runs for it. */
  projectId?: string;
  /** workflow kind: owning app, or null/undefined for an org-level workflow. */
  appId?: string | null;
}

interface Denial {
  reason: string;
  error: Error;
}

let registryServiceInstance: RegistryService | null = null;
function getRegistryService(): RegistryService {
  if (!registryServiceInstance) {
    const registryId = process.env.REGISTRY_ID;
    if (!registryId) {
      throw new Error("REGISTRY_ID is required for the app ACL check");
    }
    registryServiceInstance = new RegistryService({
      registryId,
      region: process.env.AWS_REGION || "us-east-1",
    });
  }
  return registryServiceInstance;
}

/** Test-only: drop the cached registry client. */
export function __resetWriteGateForTest(): void {
  registryServiceInstance = null;
}

function isCreateLike(action: WriteAction): boolean {
  return action === "create" || action === "import";
}

function checkPermission(
  event: unknown,
  permission: string,
  action: string,
): Denial | null {
  if (hasPermission(createAuthContext(event), permission)) return null;
  return {
    reason: `missing_permission:${permission}`,
    error: new Error(
      `UnauthorizedError: ${permission} permission required to ${action}`,
    ),
  };
}

async function evaluateProject(
  event: unknown,
  row: WriteGateRow,
): Promise<Denial | null> {
  const permission =
    row.action === "create" ? "project:create" : "project:update";
  const denied = checkPermission(event, permission, `${row.action} a project`);
  if (denied) return denied;
  if (row.action === "create") return null;
  try {
    await assertProjectAccess(
      row.projectId ?? "",
      createAuthContext(event).userId,
      event,
      "write",
    );
  } catch (err) {
    return {
      reason: "project_access_denied",
      error: err instanceof Error ? err : new Error("Access denied"),
    };
  }
  return null;
}

/**
 * A platform admin's write to an app skips the app's ACL, so the app's
 * organisation is not known there. Read the record, refuse a write on another
 * organisation's app (CIT-657 PR 6: confined to the admin's own organisation,
 * staged by the role-gate mode) and audit the use. Returns `"other_org"` when
 * the write must be refused for that reason, `"not_an_app"` when the record is
 * an agent or a tool (CIT-856: its manifest, and so its organisation, is
 * caller-written and names no app; the caller denies it like any other app
 * denial: staged by the role-gate mode in evaluateWorkflow, never staged in
 * assertAppOwner), and null when the write may go on. A record that cannot be read has no known
 * organisation, so strict refuses it; a missing record has nothing to
 * confine. Never throws.
 */
async function confineAdminAppWrite(
  event: unknown,
  site: string,
  appId: string,
): Promise<"other_org" | "not_an_app" | null> {
  let orgId: unknown;
  try {
    const record = await getRegistryService().getResource("agent", appId);
    if (record && resolveKind(record) !== "app") return "not_an_app";
    orgId = record ? readAppManifest(record).orgId : undefined;
  } catch (err) {
    console.error("write-gate: admin app lookup failed", { appId, err });
    orgId = UNREADABLE_TARGET_ORG;
  }
  if (await adminWriteRefused(event, site, orgId)) return "other_org";
  if (orgId !== UNREADABLE_TARGET_ORG)
    auditCrossOrg(event, site, "write", orgId);
  return null;
}

async function evaluateWorkflow(
  event: unknown,
  row: WriteGateRow,
): Promise<Denial | null> {
  if (!row.appId) {
    const permission = isCreateLike(row.action)
      ? "registry:create"
      : "registry:update";
    return checkPermission(event, permission, `${row.action} a workflow`);
  }
  if (isAdminFromEvent(event)) {
    const confined = await confineAdminAppWrite(
      event,
      "write-gate#evaluateWorkflow",
      row.appId,
    );
    if (confined === "not_an_app") {
      return {
        reason: "app_not_found",
        error: new Error(`Access denied: app ${row.appId} not found`),
      };
    }
    return confined
      ? {
          reason: "platform_admin_other_organisation",
          error: new Error(
            `Access denied: app ${row.appId} belongs to another organization`,
          ),
        }
      : null;
  }

  const appId = row.appId;
  const denyApp = (reason: string): Denial => ({
    reason,
    error: new Error(`Access denied: requires editor role for app ${appId}`),
  });
  try {
    const record = await getRegistryService().getResource("agent", appId);
    // Kind guard (CIT-856): an agent or tool record's manifest is
    // caller-written, so its `access` map is no app ACL.
    if (!record || resolveKind(record) !== "app") {
      return denyApp("app_not_found");
    }
    const callerId = createAuthContext(event).userId;
    const callerOrgId = await extractOrgFromEvent(event);
    return callerMeetsAppRole(
      readAppManifest(record),
      callerId,
      callerOrgId,
      "editor",
    )
      ? null
      : denyApp("app_role_insufficient");
  } catch (err) {
    console.error("write-gate: app ACL lookup failed", { appId, err });
    return denyApp("app_acl_lookup_failed");
  }
}

/**
 * Hard owner check on an app, for the callers that must be the app's owner
 * (CIT-630: publishWorkflow on a workflow bound to a PUBLISHED app). The same
 * manifest rule as the registry resolver's `assertManifestAccess(..., "owner")`:
 * an admin, or a caller in the manifest's organisation with an owner entry (or
 * the implicit creator-owner of a legacy app). Unlike `assertWriteAllowed` it
 * is not staged by the role-gate mode. Fails closed: a missing record, an
 * unresolved organisation or a failed registry read is a denial.
 */
export async function assertAppOwner(
  appId: string,
  event: unknown,
): Promise<void> {
  if (isAdminFromEvent(event)) {
    const confined = await confineAdminAppWrite(
      event,
      "write-gate#assertAppOwner",
      appId,
    );
    if (confined === "not_an_app") {
      throw new Error(`Access denied: app ${appId} not found`);
    }
    if (confined) {
      throw new Error(
        `Access denied: app ${appId} belongs to another organization`,
      );
    }
    return;
  }
  const denied = new Error(
    `Access denied: requires owner role for app ${appId}`,
  );
  let allowed = false;
  try {
    const record = await getRegistryService().getResource("agent", appId);
    // Kind guard (CIT-856): see evaluateWorkflow's app ACL read.
    if (record && resolveKind(record) === "app") {
      allowed = callerMeetsAppRole(
        readAppManifest(record),
        createAuthContext(event).userId,
        await extractOrgFromEvent(event),
        "owner",
      );
    }
  } catch (err) {
    console.error("write-gate: app owner lookup failed", { appId, err });
  }
  if (!allowed) throw denied;
}

function evaluateTool(event: unknown, row: WriteGateRow): Denial | null {
  const permission =
    row.action === "create" ? "registry:create" : "registry:update";
  return checkPermission(event, permission, `${row.action} a tool config`);
}

function evaluateDatastore(event: unknown, row: WriteGateRow): Denial | null {
  const permission =
    row.action === "create" ? "registry:create" : "registry:update";
  return checkPermission(event, permission, `${row.action} a data store`);
}

async function evaluateConversation(
  event: unknown,
  row: WriteGateRow,
): Promise<Denial | null> {
  const auth = createAuthContext(event);
  if (!(auth.roles ?? []).some((role) => PLATFORM_ROLES.includes(role))) {
    return {
      reason: "missing_platform_role",
      error: new Error(
        "UnauthorizedError: a platform role is required to write to an intake conversation",
      ),
    };
  }
  if (!row.projectId) return null;
  try {
    await assertProjectAccess(row.projectId, auth.userId, event, "write");
  } catch (err) {
    return {
      reason: "project_access_denied",
      error: err instanceof Error ? err : new Error("Access denied"),
    };
  }
  return null;
}

/**
 * The caller's live role, read once per invocation: a second gate call on the
 * same AppSync event reuses the first read. Never rejects.
 */
const liveRoleReads = new WeakMap<object, Promise<LiveRoleLookup>>();

function lookupLiveRole(event: unknown): Promise<LiveRoleLookup> {
  const key = typeof event === "object" && event !== null ? event : null;
  const cached = key ? liveRoleReads.get(key) : undefined;
  if (cached) return cached;
  const read = readLiveMembershipRole(event).catch((err): LiveRoleLookup => {
    console.error("write-gate: live role read threw", err);
    return { ok: false, reason: "lookup_failed" };
  });
  if (key) liveRoleReads.set(key, read);
  return read;
}

/**
 * A copy of the event whose `cognito:groups` is exactly the live role, so
 * every check below (createAuthContext, isAdminFromEvent, assertProjectAccess)
 * judges the live role without knowing where it came from. The caller's event
 * is not changed. The direct `identity["cognito:groups"]` key is dropped
 * because readGroups prefers it over `identity.claims`.
 */
function withLiveRole(event: unknown, role: string): unknown {
  const base = (event ?? {}) as {
    identity?: (Record<string, unknown> & { claims?: unknown }) | null;
  };
  const identity: Record<string, unknown> = { ...(base.identity ?? {}) };
  delete identity["cognito:groups"];
  identity.claims = {
    ...((identity.claims as Record<string, unknown> | null | undefined) ?? {}),
    "cognito:groups": [role],
  };
  return { ...base, identity };
}

const NO_ROLE_MESSAGE =
  "UnauthorizedError: no active platform role found for this account";

/** A fresh denial per call: a shared Error would carry one stale stack. */
function liveDenial(
  reason: Exclude<LiveRoleLookup, { ok: true }>["reason"],
): Denial {
  switch (reason) {
    case "role_missing":
      return {
        reason: "live_role_missing",
        error: new Error(NO_ROLE_MESSAGE),
      };
    case "lookup_failed":
      return {
        reason: "live_role_lookup_failed",
        error: new Error(
          "UnauthorizedError: your platform role could not be verified; try again",
        ),
      };
    default:
      return {
        reason: "live_membership_missing",
        error: new Error(NO_ROLE_MESSAGE),
      };
  }
}

interface RoleSource {
  /** The event every check judges. */
  event: unknown;
  /** Set in strict mode when the live role cannot be had. */
  denial: Denial | null;
  source: "claim" | "live";
}

/** Applies the live-membership mode to the caller's role. */
async function resolveRoleSource(
  kind: WriteKind,
  event: unknown,
): Promise<RoleSource> {
  const claim: RoleSource = { event, denial: null, source: "claim" };
  const mode = await getLiveMembershipMode();
  if (mode === "permissive") return claim;

  const live = await lookupLiveRole(event);
  if (mode === "strict") {
    return live.ok
      ? { event: withLiveRole(event, live.role), denial: null, source: "live" }
      : { event, denial: liveDenial(live.reason), source: "live" };
  }

  // shadow: the claim decides; record where the live role disagrees.
  const claimRoles = readGroups(event);
  const claimRole = selectMembershipRole(claimRoles);
  if (live.ok && live.role === claimRole) return claim;
  const field = fieldOf(event);
  console.warn(
    JSON.stringify({
      event: "live_role_divergence",
      kind,
      field,
      userId: createAuthContext(event).userId,
      claimRoles,
      liveRole: live.ok ? live.role : undefined,
      reason: live.ok ? "role_differs" : live.reason,
      mode,
    }),
  );
  emitMetrics({
    namespace: ROLE_GATE_METRIC_NAMESPACE,
    metrics: [{ name: "LiveRoleDivergence", value: 1, unit: "Count" }],
    dimensions: { Kind: kind, Field: field },
  });
  return claim;
}

function fieldOf(event: unknown): string {
  const field = (event as { info?: { fieldName?: unknown } } | undefined)?.info
    ?.fieldName;
  return typeof field === "string" && field ? field : "unknown";
}

export async function assertWriteAllowed(
  kind: WriteKind,
  event: unknown,
  row: WriteGateRow,
): Promise<void> {
  const roleSource = await resolveRoleSource(kind, event);
  const judged = roleSource.event;
  const denial =
    roleSource.denial ??
    (kind === "project"
      ? await evaluateProject(judged, row)
      : kind === "workflow"
        ? await evaluateWorkflow(judged, row)
        : kind === "datastore"
          ? evaluateDatastore(judged, row)
          : kind === "conversation"
            ? await evaluateConversation(judged, row)
            : evaluateTool(judged, row));
  if (!denial) return;

  const mode = await getRoleGateMode();
  const field = fieldOf(event);
  const auth = createAuthContext(judged);
  console.warn(
    JSON.stringify({
      event: "role_gate_denied",
      kind,
      field,
      userId: auth.userId,
      roles: auth.roles,
      // Named only when the live role decided, so a claim-decided log keeps
      // its shape (permissive mode is unchanged).
      ...(roleSource.source === "live" ? { roleSource: "live" } : {}),
      reason: denial.reason,
      mode,
    }),
  );
  emitMetrics({
    namespace: ROLE_GATE_METRIC_NAMESPACE,
    metrics: [{ name: "RoleGateDenied", value: 1, unit: "Count" }],
    dimensions: {
      Kind: kind,
      Field: field,
    },
  });

  if (mode === "strict") throw denial.error;
}
