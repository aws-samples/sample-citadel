/**
 * Platform-admin cross-organisation audit (CIT-657, PR 2 of 6).
 *
 * A platform admin (Cognito group `admin`) may read and write rows of every
 * organisation (docs/adr/0003-org-admin-tier.md, group (c); the sites are
 * classified in backend/test/fixtures/platform-admin-sites.json). Owner
 * decision (Option 3, "read across, write home"): reads stay and are audited
 * here; writes are confined in PRs 4 to 6. This module changes no access
 * decision. It only records each use.
 *
 * One use by an admin of a row or project of ANOTHER organisation emits:
 *  - one EMF metric `PlatformAdminCrossOrgAccess` (namespace `Citadel/Authz`,
 *    dimension sets [Site, Access] and [Access]; the second set lets one
 *    alarm sum every site, see the telemetry stack), and
 *  - one structured WARN log line with the site, the access and the caller's
 *    and the targets' organisation ids. Never row content.
 *
 * Nothing is emitted for a non-admin caller, for an admin acting inside their
 * own organisation, or for a target without an organisation (an un-stamped
 * row is not another organisation's row). A site reports once per access
 * kind per event, so a loop over many rows is one metric, and a write after a
 * read in the same call is still reported. Two different sites in one call
 * (a resolver and the helper it calls) each report once. Emission never throws: an audit
 * failure must not fail the request.
 *
 * Site names the fixture row: `<file name without directory or extension>#
 * <function>`, for example `agent-config-resolver#getAgentConfigRegistry`
 * (test/platform-admin-audit-wiring.test.ts ties every call to its row).
 * `target` is the organisation of the row or project touched, an array of
 * them for a list or a loop, or a function returning either (called only for
 * an admin, and inside the never-throws guard).
 */
import type { APIGatewayProxyEventV2WithJWTAuthorizer } from "aws-lambda";
import { callerOrgClaim, isAdminFromEvent } from "./auth-event";
import {
  DIMENSION_ACCESS,
  DIMENSION_SITE,
  METRIC_NAMESPACE_AUTHZ,
  METRIC_PLATFORM_ADMIN_CONTENT_READ_WOULD_BLOCK,
  METRIC_PLATFORM_ADMIN_CROSS_ORG_ACCESS,
  METRIC_PLATFORM_ADMIN_WRITE_WOULD_BLOCK,
  UNIT_COUNT,
} from "./metrics-constants";
import { RESERVED_ORG_NAMES } from "./org-constants";
import {
  extractOrgFromHttpEvent,
  isAdminFromHttpEvent,
} from "../lambda/utils/auth-http-event";

/**
 * Values that mark a record as shared with every organisation (the registry's
 * `ALL_ORGS` sentinel and the shared "system" blueprints). They are not
 * another organisation's data, so an admin using them is not reported.
 */
const SHARED_ORGS: ReadonlySet<string> = new Set(RESERVED_ORG_NAMES);

/** Most organisation ids named in one log line; the count is always exact. */
const MAX_LOGGED_ORGS = 20;

export type PlatformAdminAccess = "read" | "write";

/**
 * What the audit records: the access kinds of the shared helpers plus
 * `content-read`, a read of tenant content (conversations, documents, report
 * links, transcripts, chatter, traces). A platform admin's `content-read` of
 * another organisation's data is confined like a write (CIT-657 PR 7,
 * platform-admin-confinement.ts), while a metadata `read` stays open and
 * audited.
 */
export type PlatformAdminAuditAccess = PlatformAdminAccess | "content-read";

/**
 * What a caller of the two project helpers (`assertProjectAccess`,
 * `assertProjectOrgAccess`) says it does with a Project. There is no plain
 * `read`: every read caller of a Project reaches tenant content, so a platform
 * admin's read of another organisation's Project is confined like a write
 * (CIT-657 PR 8, decisions 1bdd694c P2 B and 67cfcecc P7 B).
 */
export type ProjectAccess = Exclude<PlatformAdminAuditAccess, "read">;

/** What was already reported for one event, so one call is one report. */
const reported = new WeakMap<object, Set<string>>();

function alreadyReported(
  event: unknown,
  site: string,
  access: PlatformAdminAuditAccess | "would-block",
): boolean {
  if (typeof event !== "object" || event === null) return false;
  const key = `${site}|${access}`;
  const seen = reported.get(event);
  if (seen?.has(key)) return true;
  if (seen) seen.add(key);
  else reported.set(event, new Set([key]));
  return false;
}

export function foreignOrgs(
  callerOrg: string | null,
  target: unknown,
): string[] {
  const resolved = typeof target === "function" ? target() : target;
  const candidates: unknown[] = Array.isArray(resolved) ? resolved : [resolved];
  const foreign = new Set<string>();
  for (const org of candidates) {
    if (
      typeof org === "string" &&
      org.length > 0 &&
      org !== callerOrg &&
      !SHARED_ORGS.has(org)
    ) {
      foreign.add(org);
    }
  }
  return [...foreign];
}

function emit(
  event: unknown,
  callerOrg: string | null,
  site: string,
  access: PlatformAdminAuditAccess,
  target: unknown,
): void {
  if (access !== "read" && access !== "write" && access !== "content-read") {
    return;
  }
  if (typeof site !== "string" || site.length === 0) return;
  const targets = foreignOrgs(callerOrg, target);
  if (targets.length === 0) return;
  if (alreadyReported(event, site, access)) return;

  try {
    console.log(
      JSON.stringify({
        _aws: {
          Timestamp: Date.now(),
          CloudWatchMetrics: [
            {
              Namespace: METRIC_NAMESPACE_AUTHZ,
              Dimensions: [
                [DIMENSION_SITE, DIMENSION_ACCESS],
                [DIMENSION_ACCESS],
              ],
              Metrics: [
                {
                  Name: METRIC_PLATFORM_ADMIN_CROSS_ORG_ACCESS,
                  Unit: UNIT_COUNT,
                },
              ],
            },
          ],
        },
        [DIMENSION_SITE]: site,
        [DIMENSION_ACCESS]: access,
        [METRIC_PLATFORM_ADMIN_CROSS_ORG_ACCESS]: 1,
      }),
    );
  } catch (err) {
    console.error("platform-admin-audit: metric emit failed", err);
  }

  try {
    console.warn(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        level: "WARN",
        message: "Platform admin used another organisation's data",
        type: "platform_admin_cross_org_access",
        site,
        access,
        callerOrg,
        targetOrgs: targets.slice(0, MAX_LOGGED_ORGS),
        targetOrgCount: targets.length,
      }),
    );
  } catch (err) {
    console.error("platform-admin-audit: log emit failed", err);
  }
}

/** Audit one use from an AppSync resolver event. Never throws. */
export function auditCrossOrg(
  event: unknown,
  site: string,
  access: PlatformAdminAuditAccess,
  target: unknown,
): void {
  try {
    if (!isAdminFromEvent(event)) return;
    emit(event, callerOrgClaim(event), site, access, target);
  } catch (err) {
    console.error("platform-admin-audit: failed", err);
  }
}

/** Audit one use from an HTTP API (payload 2.0, JWT authorizer) event. */
export function auditCrossOrgHttp(
  event: APIGatewayProxyEventV2WithJWTAuthorizer,
  site: string,
  access: PlatformAdminAuditAccess,
  target: unknown,
): void {
  try {
    if (!isAdminFromHttpEvent(event)) return;
    emit(event, extractOrgFromHttpEvent(event), site, access, target);
  } catch (err) {
    console.error("platform-admin-audit: failed", err);
  }
}

/**
 * Record that a platform-admin write on another organisation's row would be
 * refused under the role-gate mode `strict` (CIT-657 PR 4), and was allowed
 * because the mode is shadow or permissive. One metric
 * `PlatformAdminWriteWouldBlock` (namespace `Citadel/Authz`, dimension `Site`)
 * and one WARN log line `platform_admin_write_would_block` with the site, the
 * mode, the caller's organisation and the target organisations. Never row
 * content. One report per site per event. Never throws. A `content-read`
 * (CIT-657 PR 7) records `PlatformAdminContentReadWouldBlock` and
 * `platform_admin_content_read_would_block` the same way.
 */
export function auditWriteWouldBlock(
  event: unknown,
  site: string,
  mode: string,
  callerOrg: string | null,
  targets: string[],
  access: "write" | "content-read" = "write",
): void {
  try {
    if (typeof site !== "string" || site.length === 0) return;
    if (targets.length === 0 || alreadyReported(event, site, "would-block")) {
      return;
    }
    const contentRead = access === "content-read";
    const metric = contentRead
      ? METRIC_PLATFORM_ADMIN_CONTENT_READ_WOULD_BLOCK
      : METRIC_PLATFORM_ADMIN_WRITE_WOULD_BLOCK;
    console.log(
      JSON.stringify({
        _aws: {
          Timestamp: Date.now(),
          CloudWatchMetrics: [
            {
              Namespace: METRIC_NAMESPACE_AUTHZ,
              Dimensions: [[DIMENSION_SITE]],
              Metrics: [
                {
                  Name: metric,
                  Unit: UNIT_COUNT,
                },
              ],
            },
          ],
        },
        [DIMENSION_SITE]: site,
        [metric]: 1,
      }),
    );
    console.warn(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        level: "WARN",
        message: contentRead
          ? "Platform admin read of another organisation's content allowed; strict would refuse it"
          : "Platform admin write on another organisation's row allowed; strict would refuse it",
        type: contentRead
          ? "platform_admin_content_read_would_block"
          : "platform_admin_write_would_block",
        site,
        mode,
        callerOrg,
        targetOrg: targets[0],
        targetOrgs: targets.slice(0, MAX_LOGGED_ORGS),
        targetOrgCount: targets.length,
      }),
    );
  } catch (err) {
    console.error("platform-admin-audit: would-block emit failed", err);
  }
}
