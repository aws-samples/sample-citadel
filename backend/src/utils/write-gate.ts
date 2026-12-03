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
 */
import { createAuthContext, hasPermission } from "./auth";
import { extractOrgFromEvent, isAdminFromEvent } from "./auth-event";
import { emitMetrics } from "./emf";
import { assertProjectAccess } from "./project-access";
import { getRoleGateMode, ROLE_GATE_METRIC_NAMESPACE } from "./role-gate-mode";
import { callerMeetsAppRole, readAppManifest } from "./app-manifest-access";
import { RegistryService } from "../services/registry-service";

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
    );
  } catch (err) {
    return {
      reason: "project_access_denied",
      error: err instanceof Error ? err : new Error("Access denied"),
    };
  }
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
  if (isAdminFromEvent(event)) return null;

  const appId = row.appId;
  const denyApp = (reason: string): Denial => ({
    reason,
    error: new Error(`Access denied: requires editor role for app ${appId}`),
  });
  try {
    const record = await getRegistryService().getResource("agent", appId);
    if (!record) return denyApp("app_not_found");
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
    await assertProjectAccess(row.projectId, auth.userId, event);
  } catch (err) {
    return {
      reason: "project_access_denied",
      error: err instanceof Error ? err : new Error("Access denied"),
    };
  }
  return null;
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
  const denial =
    kind === "project"
      ? await evaluateProject(event, row)
      : kind === "workflow"
        ? await evaluateWorkflow(event, row)
        : kind === "datastore"
          ? evaluateDatastore(event, row)
          : kind === "conversation"
            ? await evaluateConversation(event, row)
            : evaluateTool(event, row);
  if (!denial) return;

  const mode = await getRoleGateMode();
  const field = fieldOf(event);
  const auth = createAuthContext(event);
  console.warn(
    JSON.stringify({
      event: "role_gate_denied",
      kind,
      field,
      userId: auth.userId,
      roles: auth.roles,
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
