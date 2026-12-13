/**
 * Shared project-access gate.
 *
 * Security fix for finding 60a5a6ae (CRE item 1): the document,
 * document-upload, and conversation resolvers accepted a CLIENT-SUPPLIED
 * `projectId` and used it to build S3 keys / query DynamoDB / dispatch agent
 * messages WITHOUT reconciling it against the caller — a cross-tenant IDOR.
 *
 * This module factors out the access-check logic that project-resolver.ts's
 * `getProject` already implements correctly (admin bypass, else
 * owner-or-same-org, else deny) so the other resolvers can REUSE the same
 * gate instead of re-deriving it. Fail-closed: any identity/lookup failure
 * (missing org claim, project not found, Cognito lookup failure) results in
 * denial, never a silent allow.
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import { extractOrgFromEvent, isAdminFromEvent } from "./auth-event";
import { assertLiveAuthorityOnce } from "./live-authz-event";
import { projectAccessAllowed } from "./project-access-policy";
import { adminWriteRefused } from "./platform-admin-confinement";
import {
  auditCrossOrg,
  type PlatformAdminAccess,
} from "./platform-admin-audit";

const dynamoClient = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(dynamoClient);

/** Minimal shape needed for the access decision — avoids coupling to the full Project type. */
interface ProjectAccessRecord {
  owner: string;
  organization?: string;
}

/**
 * Thrown when the caller is not entitled to the given projectId. Callers
 * should let this propagate (fail closed) rather than catching and
 * continuing.
 */
export class ProjectAccessDeniedError extends Error {
  constructor(message = "Access denied") {
    super(message);
    this.name = "ProjectAccessDeniedError";
  }
}

/**
 * Reconciles a client-supplied `projectId` against the caller, mirroring
 * project-resolver.ts's `getProject` gate exactly:
 *   1. Admins bypass (isAdminFromEvent) — same as getProject.
 *   2. Otherwise the caller must share the project's organization
 *      (extractOrgFromEvent); the owner is trusted only for a legacy project
 *      that carries no organization (see projectAccessAllowed).
 *   3. Any failure to determine identity/org, or a missing project row,
 *      is treated as denial (fail closed) — never warn-and-proceed.
 *
 * Throws {@link ProjectAccessDeniedError} on denial. Callers MUST call this
 * BEFORE constructing any S3 key, presigning any URL, reading conversation
 * history, or dispatching any agent message.
 *
 * `access` says what the caller does with the project and is required, so the
 * compiler lists every caller (CIT-657 PR 5). It decides what a PLATFORM ADMIN
 * may do:
 *   - "read": the admin passes and the use is audited
 *     (platform-admin-audit.ts).
 *   - "write": an admin writing a project of ANOTHER organisation is confined
 *     to its own organisation, staged by the role-gate mode
 *     (platform-admin-confinement.ts): strict refuses with
 *     {@link ProjectAccessDeniedError} before the caller's first write,
 *     shadow and permissive allow it and record a would-block metric. An admin
 *     with no organisation claim belongs to no organisation. A legacy project
 *     without an organisation is not another organisation's.
 * A non-admin caller is judged the same whatever `access` says.
 */
export async function assertProjectAccess(
  projectId: string,
  userId: string,
  event: unknown,
  access: PlatformAdminAccess,
): Promise<void> {
  if (!projectId) {
    throw new ProjectAccessDeniedError("Access denied");
  }

  const projectsTable = process.env.PROJECTS_TABLE;
  if (!projectsTable) {
    // Fail closed: without the table we cannot reconcile ownership/org.
    throw new ProjectAccessDeniedError("Access denied");
  }

  // Project existence is required for ALL callers, including admins.
  // An admin may access a project belonging to any org, but must not be
  // able to subscribe to / read a project that does not exist (smoke
  // finding 1: the early-return let a non-existent projectId through).
  let project: ProjectAccessRecord | undefined;
  try {
    const result = await docClient.send(
      new GetCommand({ TableName: projectsTable, Key: { id: projectId } }),
    );
    project = result.Item as ProjectAccessRecord | undefined;
  } catch (err) {
    console.error("assertProjectAccess: project lookup failed", {
      projectId,
      err,
    });
    throw new ProjectAccessDeniedError("Access denied");
  }

  if (!project) {
    throw new ProjectAccessDeniedError("Access denied");
  }

  // Admin: cross-org READS of EXISTING projects pass and are audited; a WRITE
  // on another organisation's project is confined (CIT-657 PR 5).
  if (isAdminFromEvent(event)) {
    // CIT-801: the admin group is the token's; the live row must still agree.
    try {
      await assertLiveAuthorityOnce(event);
    } catch (err) {
      console.error("assertProjectAccess: live authority refused", {
        projectId,
        err,
      });
      throw new ProjectAccessDeniedError("Access denied");
    }
    if (
      access === "write" &&
      (await adminWriteRefused(
        event,
        "project-access#assertProjectAccess",
        project.organization,
      ))
    ) {
      throw new ProjectAccessDeniedError("Access denied");
    }
    auditCrossOrg(
      event,
      "project-access#assertProjectAccess",
      access,
      project.organization,
    );
    return;
  }

  let userOrganization: string | null = null;
  try {
    userOrganization = await extractOrgFromEvent(event);
  } catch (err) {
    console.error("assertProjectAccess: org lookup failed", { projectId, err });
    throw new ProjectAccessDeniedError("Access denied");
  }

  if (!projectAccessAllowed(project, userId, userOrganization)) {
    throw new ProjectAccessDeniedError("Access denied");
  }
}
