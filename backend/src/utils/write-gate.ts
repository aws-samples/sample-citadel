/**
 * Role gate for project, workflow and tool write mutations.
 *
 * `assertWriteAllowed(kind, event, row)` composes the existing tenant checks
 * with a role check:
 *   - project : assertProjectAccess (tenant, update/upload only) AND the
 *               project:create / project:update matrix permission.
 *   - workflow: when `row.appId` is set, app editor (or higher) in the app's
 *               registry manifest, or admin. When it is null (org-level
 *               workflow), registry:create / registry:update.
 *   - tool    : registry:create / registry:update, as integration writes.
 *
 * Enforcement is staged by `getRoleGateMode()`: in permissive and shadow a
 * denial is logged (`role_gate_denied`) and counted (`RoleGateDenied`) and the
 * mutation proceeds; in strict it throws. An unresolved mode reads as strict
 * (role-gate-mode.ts). Only call this from client-facing dispatch;
 * service-to-service callers must not be gated.
 *
 * Shadow carve-out (decision 8163f418, CIT-473): while the global mode is
 * strict, running, cancelling and resuming an ORG-LEVEL workflow (appId null)
 * stays in shadow, because developer and project_manager hold no
 * registry:update and strict would lock them out of the 18 published
 * org-level workflows until the permission model is decided. A carved-out
 * denial is logged and counted exactly like a shadow would-block, with
 * `carveOut` on the log line and a `CarveOut` metric dimension, and the write
 * proceeds. Every other operation is enforced. To remove the carve-out, empty
 * `ORG_LEVEL_EXECUTION_CARVE_OUT_ACTIONS`.
 */
import { createAuthContext, hasPermission } from "./auth";
import { extractOrgFromEvent, isAdminFromEvent } from "./auth-event";
import { emitMetrics } from "./emf";
import { assertProjectAccess } from "./project-access";
import { getRoleGateMode, ROLE_GATE_METRIC_NAMESPACE } from "./role-gate-mode";
import { callerMeetsAppRole, readAppManifest } from "./app-manifest-access";
import { RegistryService } from "../services/registry-service";

export type WriteKind = "project" | "workflow" | "tool";
export type WriteAction =
  | "create"
  | "update"
  | "delete"
  | "publish"
  | "upload"
  | "import"
  | "run"
  | "cancel"
  | "resume";

/**
 * Org-level workflow actions that stay in shadow while the global mode is
 * strict. Empty this array to remove the carve-out (one constant).
 */
export const ORG_LEVEL_EXECUTION_CARVE_OUT_ACTIONS: readonly WriteAction[] = [
  "run",
  "cancel",
  "resume",
];
/** Value of the `carveOut` log field and the `CarveOut` metric dimension. */
export const ORG_LEVEL_EXECUTION_CARVE_OUT_LABEL = "org_level_execution";

export interface WriteGateRow {
  action: WriteAction;
  /** project kind: target project for update/upload. */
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

function isCarvedOut(kind: WriteKind, row: WriteGateRow): boolean {
  return (
    kind === "workflow" &&
    !row.appId &&
    ORG_LEVEL_EXECUTION_CARVE_OUT_ACTIONS.includes(row.action)
  );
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
        : evaluateTool(event, row);
  if (!denial) return;

  const mode = await getRoleGateMode();
  const carvedOut = mode === "strict" && isCarvedOut(kind, row);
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
      ...(carvedOut
        ? { carveOut: ORG_LEVEL_EXECUTION_CARVE_OUT_LABEL, enforced: false }
        : {}),
    }),
  );
  emitMetrics({
    namespace: ROLE_GATE_METRIC_NAMESPACE,
    metrics: [{ name: "RoleGateDenied", value: 1, unit: "Count" }],
    dimensions: {
      Kind: kind,
      Field: field,
      ...(carvedOut ? { CarveOut: ORG_LEVEL_EXECUTION_CARVE_OUT_LABEL } : {}),
    },
  });

  if (mode === "strict" && !carvedOut) throw denial.error;
}
