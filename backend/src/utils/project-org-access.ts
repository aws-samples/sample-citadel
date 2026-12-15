/**
 * Shared project-to-organization reconciliation gate (finding 677c1a6c).
 *
 * `assertProjectOrgAccess(projectId, event)` is the pilot piece for the
 * governance-module family: adr-resolver is the first caller; execspec,
 * program-review, interrogation-round, and agent-design-assessment are
 * expected to adopt it in follow-on findings, since their triage entries
 * describe the identical shape (client-supplied projectId -> key op, no
 * project-to-organization reconciliation).
 *
 * This deliberately reuses project-resolver.ts's OWN "may access this
 * project" semantics rather than inventing a second definition:
 *
 *   hasAccess = project.organization
 *               ? callerOrg === project.organization
 *               : project.owner === callerId   // legacy org-less project
 *
 * (see `projectAccessAllowed`). project.organization is the
 * server-derived tenant boundary stamped onto the row at createProject time
 * from the caller's `custom:organization` claim —
 * never a client-suppliable value. project-resolver.ts is not imported
 * here to avoid pulling its EventBridge/S3/lifecycle dependencies into
 * every governance module; instead the identical GetCommand-against-
 * PROJECTS_TABLE shape used there (and by agent-resolver.ts, which performs
 * the same read-the-parent-project join) is duplicated at the single-row
 * level.
 *
 * Fail-closed matrix (mirrors assertRowOrg / assertManifestAccess):
 *  - absent/unresolvable caller identity            -> deny
 *  - unresolvable caller organization on an org-scoped project -> deny
 *  - missing project                                 -> deny
 *  - project whose organization cannot be determined
 *    (no `organization` attribute) and caller is not the owner -> deny
 *  - the owner of an org-scoped project is NOT exempt: a stale owner who
 *    left the project's organization is denied
 *
 * Admin bypass is preserved via `isAdminFromEvent`, matching the sibling
 * helpers' convention: an admin passes the organisation comparison only inside
 * its own organisation (CIT-657 PR 5 and PR 8: a WRITE on, or a read of the
 * content of, another organisation's project is confined, see `access`). Since CIT-657 PR 2 the admin path reads the project first, like
 * assertProjectAccess, for two reasons: a project that does not exist now
 * fails for an admin exactly as it does for a member, and the project's
 * organisation is known, so an admin's use of another organisation's project
 * is reported (utils/platform-admin-audit.ts). The organisation of the
 * project is returned for the callers that audit their own site.
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import { getUserId } from "./appsync";
import { extractOrgFromEvent, isAdminFromEvent } from "./auth-event";
import { assertLiveAuthorityOnce } from "./live-authz-event";
import { projectAccessAllowed } from "./project-access-policy";
import {
  adminContentReadRefused,
  adminWriteRefused,
} from "./platform-admin-confinement";
import { auditCrossOrg, type ProjectAccess } from "./platform-admin-audit";

const dynamoClient = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(dynamoClient);

/**
 * Thrown by {@link assertProjectOrgAccess} on any denial. Callers should let
 * this propagate (fail closed) rather than catching and continuing — same
 * contract as {@link CrossOrgAccessError} from auth-event.ts.
 */
export class ProjectOrgAccessError extends Error {
  constructor(message = "Access denied") {
    super(message);
    this.name = "ProjectOrgAccessError";
  }
}

interface ProjectOrgRow {
  id?: string;
  owner?: unknown;
  organization?: unknown;
}

/**
 * Asserts the caller may access `projectId`, reconciling it against the
 * caller's organization the same way project-resolver.getProject does.
 * Throws {@link ProjectOrgAccessError} on any denial; resolves silently on
 * success. Must be called BEFORE any write or before returning any data
 * derived from the project's governance sub-resources (ADRs, exec specs,
 * rounds, assessments).
 *
 * `access` says what the caller does with the project and is required, so the
 * compiler lists every caller (CIT-657 PR 5, PR 8). It decides what a PLATFORM
 * ADMIN may do. Either way the admin is confined to its own organisation,
 * staged by the role-gate mode (platform-admin-confinement.ts): strict refuses
 * with {@link ProjectOrgAccessError} before the caller's first write or read
 * of content, shadow and permissive allow it and record a would-block metric.
 * An admin with no organisation claim belongs to no organisation. A legacy
 * project without an organisation is not another organisation's.
 *   - "write": a write on a project (PlatformAdminWriteWouldBlock).
 *   - "content-read": a read of the project's governance content (ADRs,
 *     execution specifications, interrogation rounds, assessments, program
 *     reviews; PlatformAdminContentReadWouldBlock). An allowed use is audited
 *     as Access=content-read (platform-admin-audit.ts). There is no plain
 *     "read" for a project: any other value is judged as "content-read", so a
 *     caller that bypasses the type is confined, not waved through.
 * A non-admin caller is judged the same whatever `access` says. Returns the
 * project's organisation (undefined for a legacy org-less project).
 */
export async function assertProjectOrgAccess(
  projectId: string,
  event: unknown,
  access: ProjectAccess,
): Promise<string | undefined> {
  const admin = isAdminFromEvent(event);

  if (typeof projectId !== "string" || projectId.length === 0) {
    throw new ProjectOrgAccessError();
  }

  const callerId = getUserId(
    (event as { identity?: Parameters<typeof getUserId>[0] })?.identity,
  );
  if (!admin && (!callerId || callerId === "anonymous")) {
    throw new ProjectOrgAccessError();
  }

  const projectsTable = process.env.PROJECTS_TABLE;
  if (!projectsTable) {
    // No table configured means we cannot verify anything — fail closed
    // rather than silently allowing every caller through.
    throw new ProjectOrgAccessError();
  }

  const result = await docClient.send(
    new GetCommand({
      TableName: projectsTable,
      Key: { id: projectId },
    }),
  );

  const project = result.Item as ProjectOrgRow | undefined;
  if (!project) {
    throw new ProjectOrgAccessError();
  }
  const projectOrg =
    typeof project.organization === "string" && project.organization.length > 0
      ? project.organization
      : undefined;

  // CIT-801: the admin group and the organisation are the token's; the live
  // membership row must still agree, for every caller, an owner of a legacy
  // org-less project included.
  try {
    await assertLiveAuthorityOnce(event);
  } catch (err) {
    console.error("assertProjectOrgAccess: live authority refused", {
      projectId,
      err,
    });
    throw new ProjectOrgAccessError();
  }

  if (admin) {
    const kind = access === "write" ? "write" : "content-read";
    const refused =
      kind === "write" ? adminWriteRefused : adminContentReadRefused;
    if (
      await refused(
        event,
        "project-org-access#assertProjectOrgAccess",
        projectOrg,
      )
    ) {
      throw new ProjectOrgAccessError();
    }
    auditCrossOrg(
      event,
      "project-org-access#assertProjectOrgAccess",
      kind,
      projectOrg,
    );
    return projectOrg;
  }

  // A legacy org-less project is decided by ownership alone; skip the org
  // lookup (and its failure modes) in that case.
  const callerOrg =
    typeof project.organization === "string" && project.organization.length > 0
      ? await extractOrgFromEvent(event)
      : null;
  if (!projectAccessAllowed(project, callerId, callerOrg)) {
    throw new ProjectOrgAccessError();
  }
  return projectOrg;
}
