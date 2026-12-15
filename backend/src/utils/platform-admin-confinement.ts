/**
 * Platform-admin write confinement (CIT-657, PR 4 of 6).
 *
 * Owner decision (Option 3, "read across, write home"): a platform admin keeps
 * cross-organisation reads, which are audited (platform-admin-audit.ts), and
 * its writes are confined to its own organisation. This module decides one
 * write. It is called by `assertRowOrg(row, event, "write")` and, in the
 * following PRs, by the project helpers and the resolver-local write sites.
 *
 * A write is another organisation's when the target names an organisation that
 * is not the caller's. A caller with no organisation claim belongs to no
 * organisation, so every organisation-owned target is another's. A target
 * without an organisation, and the shared `All Organizations` and `system`
 * records, are not another organisation's (the same rule as the audit and the
 * console's read-only rule, CIT-657 PR 3).
 *
 * A read of tenant CONTENT (chatter, traces; later conversations, documents,
 * report links, transcripts) is decided the same way (CIT-657 PR 7, decisions
 * 1bdd694c P2 B and 67cfcecc P7 B) by `adminContentReadRefused` (and the HTTP
 * API twin `adminContentReadRefusedHttp`). A read of metadata stays open and
 * audited.
 *
 * The decision is staged by the role-gate mode (`getRoleGateMode()`, decision
 * 67cfcecc P7 B):
 *   strict      refuse: the caller throws before any write (or content read)
 *   shadow      allow and record one `PlatformAdminWriteWouldBlock` metric
 *               (a content read: `PlatformAdminContentReadWouldBlock`)
 *   permissive  the same record, the write proceeds
 * An unreadable mode reads as strict (role-gate-mode.ts). The mode is read only
 * for an admin write or content read on another organisation's target, so
 * own-organisation calls and every non-admin call cost no SSM read.
 */
import { callerOrgClaim } from "./auth-event";
import type { APIGatewayProxyEventV2WithJWTAuthorizer } from "aws-lambda";
import { auditWriteWouldBlock, foreignOrgs } from "./platform-admin-audit";
import { extractOrgFromHttpEvent } from "../lambda/utils/auth-http-event";
import { getRoleGateMode } from "./role-gate-mode";

/**
 * Target for a write whose row cannot be read, so its organisation is unknown
 * (a registry read that failed). It names no organisation of the caller's, so
 * strict refuses the write and shadow and permissive record a would-block.
 */
export const UNREADABLE_TARGET_ORG = "(unreadable)";

/**
 * Whether a platform-admin write on `target` must be refused. The caller has
 * already established that the caller is a platform admin. `target` is the
 * organisation of the row, an array of them, or a function returning either
 * (see platform-admin-audit.ts).
 */
export async function adminWriteRefused(
  event: unknown,
  site: string,
  target: unknown,
): Promise<boolean> {
  return confinedRefused(event, callerOrgClaim(event), site, target, "write");
}

/**
 * Whether a platform-admin read of tenant content on `target` must be refused
 * (CIT-657 PR 7). Same decision, staging and records as
 * {@link adminWriteRefused}; the shadow and permissive record is
 * `PlatformAdminContentReadWouldBlock`.
 */
export async function adminContentReadRefused(
  event: unknown,
  site: string,
  target: unknown,
): Promise<boolean> {
  return confinedRefused(
    event,
    callerOrgClaim(event),
    site,
    target,
    "content-read",
  );
}

/**
 * {@link adminContentReadRefused} for an HTTP API (payload 2.0, JWT
 * authorizer) event, whose organisation claim sits in the authorizer context.
 */
export async function adminContentReadRefusedHttp(
  event: APIGatewayProxyEventV2WithJWTAuthorizer,
  site: string,
  target: unknown,
): Promise<boolean> {
  return confinedRefused(
    event,
    extractOrgFromHttpEvent(event),
    site,
    target,
    "content-read",
  );
}

async function confinedRefused(
  event: unknown,
  callerOrg: string | null,
  site: string,
  target: unknown,
  access: "write" | "content-read",
): Promise<boolean> {
  const targets = foreignOrgs(callerOrg, target);
  if (targets.length === 0) return false;

  const mode = await getRoleGateMode();
  if (mode === "strict") {
    console.warn(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        level: "WARN",
        message:
          access === "write"
            ? "Platform admin write on another organisation's row refused"
            : "Platform admin read of another organisation's content refused",
        type:
          access === "write"
            ? "platform_admin_write_refused"
            : "platform_admin_content_read_refused",
        site,
        callerOrg,
        targetOrg: targets[0],
        targetOrgCount: targets.length,
      }),
    );
    return true;
  }
  auditWriteWouldBlock(event, site, mode, callerOrg, targets, access);
  return false;
}
