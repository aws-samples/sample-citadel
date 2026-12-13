/**
 * Row-organisation gate `assertRowOrg(row, event, access)`.
 *
 * Lives apart from auth-event.ts (CIT-657, PR 4 of 6) because a platform-admin
 * WRITE reads the role-gate mode (platform-admin-confinement.ts), which needs
 * the `ROLE_GATE_PARAMETER` variable and an SSM read grant. Only the Lambdas
 * that import this module pay for them; the ~40 handlers that import
 * auth-event.ts for other helpers do not.
 */
import {
  CrossOrgAccessError,
  extractOrgFromEvent,
  isAdminFromEvent,
} from "./auth-event";
import { assertLiveAuthorityOnce } from "./live-authz-event";
import { adminWriteRefused } from "./platform-admin-confinement";
import {
  auditCrossOrg,
  type PlatformAdminAccess,
} from "./platform-admin-audit";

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
 * A non-admin caller: the caller's server-derived org (extractOrgFromEvent)
 * must equal the row's `orgId`. Fail closed — a row with no orgId, or a caller
 * with no resolvable org, is denied rather than silently allowed.
 *
 * Throws {@link CrossOrgAccessError} on denial.
 *
 * `access` says what the caller does with the row and is required, so the
 * compiler lists every caller (CIT-657 PR 4). It decides what a PLATFORM ADMIN
 * may do:
 *   - "read": the admin passes and the use is audited (platform-admin-audit.ts).
 *   - "write": an admin writing a row of ANOTHER organisation is confined to
 *     its own organisation, staged by the role-gate mode
 *     (platform-admin-confinement.ts): strict refuses with
 *     {@link CrossOrgAccessError} before the caller's first write, shadow and
 *     permissive allow it and record a would-block metric. An admin with no
 *     organisation claim belongs to no organisation. A row without an
 *     organisation and the shared records are not another organisation's.
 * A non-admin caller is judged the same whatever `access` says.
 */
export async function assertRowOrg(
  row: { orgId?: unknown } | null | undefined,
  event: unknown,
  access: PlatformAdminAccess,
): Promise<void> {
  if (isAdminFromEvent(event)) {
    // CIT-801: the admin group is the token's; the live row must still agree.
    await assertLiveAuthorityOnce(event);
    if (
      access === "write" &&
      (await adminWriteRefused(
        event,
        "row-org-access#assertRowOrg",
        row?.orgId,
      ))
    ) {
      throw new CrossOrgAccessError();
    }
    auditCrossOrg(event, "row-org-access#assertRowOrg", access, row?.orgId);
    return;
  }

  const rowOrgId = typeof row?.orgId === "string" ? row.orgId : undefined;
  const callerOrgId = await extractOrgFromEvent(event);

  if (!rowOrgId || !callerOrgId || rowOrgId !== callerOrgId) {
    throw new CrossOrgAccessError();
  }
}
