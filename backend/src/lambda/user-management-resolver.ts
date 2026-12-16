import {
  CognitoIdentityProviderClient,
  AdminAddUserToGroupCommand,
  AdminRemoveUserFromGroupCommand,
  AdminUpdateUserAttributesCommand,
  AdminUserGlobalSignOutCommand,
  AdminGetUserCommand,
  AdminDeleteUserCommand,
  ListUsersCommand,
  AdminListGroupsForUserCommand,
  ListGroupsCommand,
  AdminSetUserPasswordCommand,
  AdminCreateUserCommand,
} from "@aws-sdk/client-cognito-identity-provider";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import * as crypto from "crypto";
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  ScanCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  CrossOrgAccessError,
  extractOrgFromEvent,
  isAdminFromEvent,
} from "../utils/auth-event";
import {
  assertCallerMayAdministerOrg,
  isAdminTierRole,
  isOrgAdminFromEvent,
  mayAdministerOrg,
} from "../utils/auth";
import { assertOrgNameExists } from "../utils/org-name";
import { assertLiveAuthority } from "../utils/live-authz";
import {
  nextRevocationWatermark,
  writeMembershipRole,
  writeRevocationWatermark,
} from "../utils/live-authz-core";
import {
  PLATFORM_ROLE_NAMES,
  isPlatformRole,
  selectMembershipRole,
} from "../utils/membership-role";
import { writeAuditRow } from "../utils/governance-ledger-writer";
import { invalidateUserSubscriptions } from "../utils/appsync-publish";
import { redactingLogger } from "../utils/redact-auth";
import {
  normalizeAccountIds,
  normalizeRoleArns,
} from "../utils/trusted-accounts";

const cognitoClient = new CognitoIdentityProviderClient({});
const dynamoClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const USER_POOL_ID = process.env.USER_POOL_ID!;
const ORGANISATION_TABLE = process.env.ORGANISATION_TABLE!;
// Authoritative user↔org store (decision 00d40a31, option A). The
// pre-token-generation trigger mints the `custom:organization` claim from
// this table by Cognito `sub`; the user attribute is display/back-compat.
const USER_ORG_MEMBERSHIP_TABLE = process.env.USER_ORG_MEMBERSHIP_TABLE;

// Cache for TARGET-user group listings (display only). NEVER used for
// CALLER authorization — caller admin status comes from the JWT
// `cognito:groups` claim via isAdminFromEvent (finding a: demoted admin
// kept admin on warm instances when the cache was the authority).
// Entries are invalidated on role mutations via invalidateGroupCache().
const groupCache = new Map<string, { groups: string[]; timestamp: number }>();

interface AssignUserRoleInput {
  userId: string;
  role: string;
  organization?: string;
}

interface AdminCreateUserInput {
  email: string;
  givenName: string;
  familyName: string;
  // RATIFIED decision 228b3cc8 piece 5 (finding cbbc3be1): required, not
  // optional. custom:organization must never be left unset at creation —
  // see the adminCreateUser validation below for why no default is
  // invented when this is omitted.
  organization: string;
}

interface User {
  userId: string;
  email: string;
  name: string;
  givenName: string;
  familyName: string;
  role?: string;
  organization?: string;
  status: string;
  createdAt: string;
  enabled: boolean;
}

/**
 * Invalidate a target user's cached group listing after a role mutation.
 * The cache is populated by AdminListGroupsForUser calls in listUsers/getUser
 * (display only — never used for authorization).
 */
function invalidateGroupCache(username: string): void {
  groupCache.delete(username);
}

const TARGET_HAS_NO_SUB = "TargetHasNoSubError";

/**
 * Resolves a target user's Cognito `sub` (the membership-table key) and
 * current `custom:organization` attribute. Throws when `sub` cannot be
 * resolved, so a caller can stop BEFORE changing anything it would then be
 * unable to revoke.
 */
async function requireTarget(
  userId: string,
): Promise<{ sub: string; organization?: string }> {
  const user = await cognitoClient.send(
    new AdminGetUserCommand({ UserPoolId: USER_POOL_ID, Username: userId }),
  );
  const attrs = user?.UserAttributes ?? [];
  const sub = attrs.find((a) => a.Name === "sub")?.Value;
  if (!sub) {
    const err = new Error(
      `Cannot revoke sessions: Cognito user ${userId} has no sub attribute`,
    );
    err.name = TARGET_HAS_NO_SUB;
    throw err;
  }
  return {
    sub,
    organization: attrs.find((a) => a.Name === "custom:organization")?.Value,
  };
}

/**
 * Who is administering (CIT-567 slice 2). A platform admin acts on any
 * organisation, as before. An organisation administrator (`org-admin`) acts
 * only inside the organisation named by their membership-derived claim.
 */
type AdminScope = { platform: true } | { platform: false; org: string };

/**
 * Resolves the caller's administration scope, or throws `denial` when the
 * caller is neither a platform admin nor an org-admin. Runs before any read
 * or write of the operation it guards. An org-admin whose token carries no
 * organisation claim is refused (fail closed).
 */
async function requireUserAdminScope(
  event: UserManagementResolverEvent,
  denial: string,
): Promise<AdminScope> {
  if (isAdminFromEvent(event)) return { platform: true };
  if (isOrgAdminFromEvent(event)) {
    const org = await extractOrgFromEvent(event);
    if (!org) throw new Error("Unable to determine caller's organization");
    return { platform: false, org };
  }
  throw new Error(denial);
}

/**
 * The target's organisation, from ITS UserOrgMembership row (strongly
 * consistent read by `sub`). Never from client input and never from the
 * `custom:organization` display attribute, which can disagree with the row.
 * Undefined when the target has no row (it is then in no organisation, so an
 * org-admin may not touch it). Read-only.
 */
async function readTargetMembershipOrg(
  targetSub: string,
): Promise<string | undefined> {
  if (!USER_ORG_MEMBERSHIP_TABLE) {
    throw new Error(
      "Cannot administer users: USER_ORG_MEMBERSHIP_TABLE is not configured",
    );
  }
  const res = await dynamoClient.send(
    new GetCommand({
      TableName: USER_ORG_MEMBERSHIP_TABLE,
      Key: { sub: targetSub },
      ConsistentRead: true,
    }),
  );
  const orgName = (res?.Item as { orgName?: unknown } | undefined)?.orgName;
  return typeof orgName === "string" && orgName.length > 0
    ? orgName
    : undefined;
}

/**
 * Org-admin confinement for ONE target user (CIT-567 slice 2). Every check
 * here is a read; the caller invokes it before its first Cognito or DynamoDB
 * write, so a refusal leaves nothing changed. Refuses, in order:
 *  - a role operation on oneself (no self-grant, no self-demotion);
 *  - a target whose organisation (from its membership row) is not the
 *    caller's, or which has no membership row;
 *  - a target that currently holds `admin` or `org-admin`;
 *  - a granted or removed role at or above the org-admin tier.
 * The refusal for a foreign organisation is the generic CrossOrgAccessError,
 * and so is the refusal for an unknown target or one with no `sub` (CIT-800),
 * so the error never says whether an email is an account on the platform.
 */
async function authoriseOrgAdminTarget(
  event: UserManagementResolverEvent,
  scope: { platform: false; org: string },
  callerUsername: string,
  userId: string,
  opts: { requestedRole?: string; roleOperation: boolean },
): Promise<void> {
  if (opts.roleOperation && userId === callerUsername) {
    throw new Error("Organisation administrators cannot change their own role");
  }
  // CIT-800: until the target's organisation is confirmed as the caller's,
  // an unknown user, a user with no `sub` and a user of another organisation
  // must all draw the same refusal, or the error tells an org-admin whether an
  // email is an account anywhere on the platform. The real reason is logged.
  let target: { sub: string; organization?: string };
  try {
    target = await requireTarget(userId);
  } catch (err: unknown) {
    const name = err && typeof err === "object" ? (err as Error).name : "";
    if (name === "UserNotFoundException" || name === TARGET_HAS_NO_SUB) {
      redactingLogger.info(
        "Org-admin target refused as cross-organisation:",
        name,
      );
      throw new CrossOrgAccessError();
    }
    throw err;
  }
  const callerSub = event.identity?.sub || event.identity?.claims?.sub;
  if (opts.roleOperation && callerSub && target.sub === callerSub) {
    throw new Error("Organisation administrators cannot change their own role");
  }
  const targetOrg = await readTargetMembershipOrg(target.sub);
  await assertCallerMayAdministerOrg(event, targetOrg);

  const groupsResponse = await cognitoClient.send(
    new AdminListGroupsForUserCommand({
      UserPoolId: USER_POOL_ID,
      Username: userId,
    }),
  );
  const currentGroups = (groupsResponse?.Groups ?? [])
    .map((g) => g.GroupName)
    .filter((name): name is string => !!name);
  if (currentGroups.some((g) => isAdminTierRole(g))) {
    throw new Error(
      "Organisation administrators cannot modify an admin or org-admin " +
        "(an organisation keeps its last org-admin)",
    );
  }
  if (opts.requestedRole !== undefined) {
    if (
      !mayAdministerOrg({
        callerRole: "org-admin",
        callerOrg: scope.org,
        targetOrg,
        targetRole: opts.requestedRole,
      })
    ) {
      throw new Error(
        "Organisation administrators cannot grant or remove the admin or " +
          "org-admin role",
      );
    }
  }
}

/**
 * Revokes the target's sessions (CIT-463): raise the `revokedBefore`
 * watermark on the membership row FIRST, then AdminUserGlobalSignOut.
 * AdminUserGlobalSignOut alone only stops refresh; an unexpired ID/access
 * token keeps working at AppSync, and the watermark is what the live
 * membership check refuses it on. If the watermark write fails the sign-out
 * is still attempted (it narrows the exposure) and the write error is then
 * rethrown, so the admin sees the failure and can retry; the retry is safe
 * because the watermark only ever rises.
 */
async function revokeTargetSessions(
  userId: string,
  sub: string,
): Promise<void> {
  let watermarkError: unknown;
  try {
    // CIT-726: the watermark is taken HERE, after the last group change or
    // password reset, not before it. A token the target refreshes while the
    // change runs carries the old claims; if the watermark were fixed
    // earlier, that token's `iat` could be at or above it and stay valid.
    await writeRevocationWatermark(sub, nextRevocationWatermark());
  } catch (err) {
    console.error("user-management: revocation watermark write failed", err);
    watermarkError = err;
  }
  await cognitoClient.send(
    new AdminUserGlobalSignOutCommand({
      UserPoolId: USER_POOL_ID,
      Username: userId,
    }),
  );
  // Best-effort (CIT-463): force-close every open subscription the target
  // holds (src/utils/subscription-invalidation.ts), so a cross-org or
  // demoted caller does not keep receiving data through a socket that
  // predates this change. If this call fails the subscribe-time live check
  // (above, always strict) is the backstop — never block or fail the
  // role/org change on it, and never run it before the watermark exists.
  await invalidateUserSubscriptions(sub).catch((err) => {
    console.error("user-management: invalidateUserSubscriptions failed", err);
  });
  if (watermarkError) throw watermarkError;
}

/**
 * Mutations that need a live (not claim-only) check on the CALLER: they all
 * change who may do what, and they are the ones a stale admin token must not
 * be able to run. Read-only fields stay claim-based.
 */
const LIVE_AUTHORITY_FIELDS: ReadonlySet<string> = new Set([
  "adminCreateUser",
  "assignUserRole",
  "removeUserRole",
  "adminResetUserPassword",
  "adminResendInvitation",
]);

/** AppSync event slice this resolver reads: Cognito identity + arguments. */
interface UserManagementResolverEvent {
  info: { fieldName: string };
  identity?: {
    username?: string;
    sub?: string;
    claims?: { username?: string; sub?: string };
  };
  arguments: {
    userId: string;
    role: string;
    input: AssignUserRoleInput & AdminCreateUserInput;
  };
}

/**
 * Resolves the caller's username from the AppSync-injected Cognito
 * identity. Throws when identity is unresolvable — every read op in this
 * module must fail closed rather than proceed with an unknown caller
 * (finding f21582e6).
 */
function requireCallerUsername(event: UserManagementResolverEvent): string {
  const callerUsername =
    event.identity?.username || event.identity?.claims?.username;
  if (!callerUsername) {
    throw new Error("Unable to determine caller identity");
  }
  return callerUsername;
}

/**
 * Resolves the caller's org for a non-admin org-scoping decision. Reuses
 * extractOrgFromEvent (JWT `custom:organization` claim, falling back to an
 * AdminGetUser lookup) rather than inventing a second identity path.
 * Throws when the org cannot be resolved — fail closed (finding f21582e6).
 */
async function requireCallerOrg(
  event: UserManagementResolverEvent,
): Promise<string> {
  const org = await extractOrgFromEvent(event);
  if (!org) {
    throw new Error("Unable to determine caller's organization");
  }
  return org;
}

export const handler = async (event: UserManagementResolverEvent) => {
  redactingLogger.info("Event:", event);

  const fieldName = event.info.fieldName;

  try {
    if (LIVE_AUTHORITY_FIELDS.has(fieldName)) {
      await assertLiveAuthority(event);
    }
    switch (fieldName) {
      case "listUsers":
        return await listUsers(event);
      case "getUser":
        return await getUser(event.arguments.userId, event);
      case "getCurrentUserProfile":
        return await getCurrentUserProfile(event);
      case "listAvailableRoles":
        return await listAvailableRoles(event);
      case "listOrganizations":
        return await listOrganizations(event);
      case "adminCreateUser":
        return await adminCreateUser(event, event.arguments.input);
      case "assignUserRole":
        return await assignUserRole(event.arguments.input, event);
      case "removeUserRole":
        return await removeUserRole(
          event.arguments.userId,
          event.arguments.role,
          event,
        );
      case "adminResetUserPassword":
        return await adminResetUserPassword(event, event.arguments.userId);
      case "adminResendInvitation":
        return await adminResendInvitation(event, event.arguments.userId);
      default:
        throw new Error(`Unknown field: ${fieldName}`);
    }
  } catch (error) {
    redactingLogger.error("Error:", error);
    throw error;
  }
};

async function listUsers(event: UserManagementResolverEvent): Promise<User[]> {
  requireCallerUsername(event); // fail closed on absent identity
  const callerIsAdmin = isAdminFromEvent(event);
  const callerOrg = callerIsAdmin ? null : await requireCallerOrg(event);

  const response = await cognitoClient.send(
    new ListUsersCommand({
      UserPoolId: USER_POOL_ID,
    }),
  );

  const users: User[] = [];

  for (const user of response.Users || []) {
    const attributes = user.Attributes || [];
    const email = attributes.find((attr) => attr.Name === "email")?.Value || "";
    const givenName =
      attributes.find((attr) => attr.Name === "given_name")?.Value || "";
    const familyName =
      attributes.find((attr) => attr.Name === "family_name")?.Value || "";
    // CIT-855: the organisation is the membership row's, never the
    // `custom:organization` display attribute. A user with no row is in no
    // organisation and is shown to platform admins only.
    const targetSub = attributes.find((attr) => attr.Name === "sub")?.Value;
    const organization = targetSub
      ? await readTargetMembershipOrg(targetSub)
      : undefined;

    if (!callerIsAdmin && organization !== callerOrg) {
      continue;
    }

    // Get user's groups (roles)
    const groupsResponse = await cognitoClient.send(
      new AdminListGroupsForUserCommand({
        UserPoolId: USER_POOL_ID,
        Username: user.Username!,
      }),
    );

    // Cognito does NOT guarantee the order in which Groups are returned for a
    // multi-group user. Selecting `Groups[0]` was flaky — if an admin happened
    // to also be in a non-admin group and Cognito returned that group first,
    // the OrganizationContext on the frontend would fall through to the
    // non-admin branch (and show "No Org" if the user had no
    // custom:organization attribute set). Prefer 'admin' if present so the
    // most-privileged role always wins; otherwise take the first returned
    // group, matching the prior behaviour for single-group users.
    const groupNames = (groupsResponse.Groups || [])
      .map((g) => g.GroupName)
      .filter((n): n is string => !!n);
    const role = groupNames.find((n) => n === "admin") ?? groupNames[0];

    users.push({
      userId: user.Username!,
      email,
      name: `${givenName} ${familyName}`.trim(),
      givenName,
      familyName,
      role,
      organization,
      status: user.UserStatus || "UNKNOWN",
      createdAt: user.UserCreateDate?.toISOString() || new Date().toISOString(),
      enabled: user.Enabled || false,
    });
  }

  return users;
}

async function getUser(
  userId: string,
  event: UserManagementResolverEvent,
): Promise<User> {
  const callerUsername = requireCallerUsername(event);
  const callerIsAdmin = isAdminFromEvent(event);

  // Wrap the Cognito lookup so that a non-existent userId produces the
  // same error as a cross-tenant mismatch — callers must not be able to
  // probe whether a username exists in another organization (finding b).
  let response;
  try {
    response = await cognitoClient.send(
      new AdminGetUserCommand({
        UserPoolId: USER_POOL_ID,
        Username: userId,
      }),
    );
  } catch (err: unknown) {
    if (
      err &&
      typeof err === "object" &&
      "name" in err &&
      (err as { name: string }).name === "UserNotFoundException"
    ) {
      throw new Error("User not found or not accessible");
    }
    throw err;
  }

  const attributes = response.UserAttributes || [];
  const email = attributes.find((attr) => attr.Name === "email")?.Value || "";
  const givenName =
    attributes.find((attr) => attr.Name === "given_name")?.Value || "";
  const familyName =
    attributes.find((attr) => attr.Name === "family_name")?.Value || "";
  // CIT-855: the organisation is the membership row's, never the
  // `custom:organization` display attribute. A target with no row is in no
  // organisation.
  const targetSub = attributes.find((attr) => attr.Name === "sub")?.Value;
  const organization = targetSub
    ? await readTargetMembershipOrg(targetSub)
    : undefined;

  if (!callerIsAdmin && userId !== callerUsername) {
    // Non-admin callers may always fetch their own profile (self-lookup,
    // used by getCurrentUserProfile). For any other target, the caller's
    // org must be resolvable and must match the target's membership-row org
    // — fail closed otherwise (finding f21582e6).
    const callerOrg = await requireCallerOrg(event);
    if (organization !== callerOrg) {
      throw new Error("User not found or not accessible");
    }
  }

  // Get user's groups (roles)
  const groupsResponse = await cognitoClient.send(
    new AdminListGroupsForUserCommand({
      UserPoolId: USER_POOL_ID,
      Username: userId,
    }),
  );

  // Cognito does NOT guarantee the order in which Groups are returned for a
  // multi-group user. Selecting `Groups[0]` was flaky — if an admin happened
  // to also be in a non-admin group and Cognito returned that group first,
  // the OrganizationContext on the frontend would fall through to the
  // non-admin branch (and show "No Org" if the user had no
  // custom:organization attribute set). Prefer 'admin' if present so the
  // most-privileged role always wins; otherwise take the first returned
  // group, matching the prior behaviour for single-group users.
  const groupNames = (groupsResponse.Groups || [])
    .map((g) => g.GroupName)
    .filter((n): n is string => !!n);
  const role = groupNames.find((n) => n === "admin") ?? groupNames[0];

  return {
    userId: response.Username!,
    email,
    name: `${givenName} ${familyName}`.trim(),
    givenName,
    familyName,
    role,
    organization,
    status: response.UserStatus || "UNKNOWN",
    createdAt:
      response.UserCreateDate?.toISOString() || new Date().toISOString(),
    enabled: response.Enabled || false,
  };
}

async function getCurrentUserProfile(
  event: UserManagementResolverEvent,
): Promise<User> {
  // Extract username from the Cognito identity
  const username = event.identity?.username || event.identity?.claims?.username;

  if (!username) {
    throw new Error("Unable to determine current user from request context");
  }

  return await getUser(username, event);
}

/**
 * The Cognito group names that exist in the pool. A role is a group name, so
 * this is the set `assignUserRole` may assign (CIT-568).
 */
async function listPoolGroupNames(): Promise<Set<string>> {
  const names = new Set<string>();
  let nextToken: string | undefined;
  do {
    const page = await cognitoClient.send(
      new ListGroupsCommand({ UserPoolId: USER_POOL_ID, NextToken: nextToken }),
    );
    for (const group of page?.Groups ?? []) {
      if (group.GroupName) names.add(group.GroupName);
    }
    nextToken = page?.NextToken;
  } while (nextToken);
  return names;
}

/** Message of a caught value, for the partial-completion report. */
function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * assignUserRole (CIT-568): an assignment is several writes across two
 * stores, so it is ordered so that a failure between them can never leave the
 * user without a role, and a failure after the first write is reported by
 * step. In order:
 *
 *   0. validate `role` (an existing group) and `organization`, resolve the
 *      target, and write an audit row. Nothing has changed yet, so a failure
 *      here is clean (the audit row fails closed: no row, no change);
 *   1. membership row (authoritative org and the role the gate reads);
 *   2. add the new group      (the user now holds the new role)
 *   3. remove the other groups (never before step 2: no moment without one)
 *   4. organisation attribute (display mirror)
 *   5. revoke sessions        (watermark + global sign-out), whenever a
 *      Cognito group changed, even after a failure above
 *
 * A failed step 2 rolls the membership row back (nothing else changed). A
 * failure at steps 3 to 5 is not rolled back: the user already holds the new
 * role, and repeating the assignment finishes the rest (every step is
 * idempotent). Between steps 2 and 3 the user briefly holds both the old and
 * the new group; the old tokens are revoked in step 5.
 */
async function assignUserRole(
  input: AssignUserRoleInput,
  event: UserManagementResolverEvent,
) {
  const { userId, role, organization } = input;

  // Verify the caller is an admin
  const callerUsername =
    event.identity?.username || event.identity?.claims?.username;

  if (!callerUsername) {
    throw new Error("Unable to determine caller identity");
  }

  // Platform admin, or an org-admin confined to their own organisation
  // (CIT-567 slice 2). Resolved from the JWT claims (finding a).
  const scope = await requireUserAdminScope(
    event,
    "Only administrators can assign user roles",
  );

  // CIT-567: `role` names a Cognito group. Validate it BEFORE any read or
  // write: an unknown name used to fail at AdminAddUserToGroup, after the user
  // had been removed from every group they held. Exact match against the
  // platform roles, so an org-qualified or case-folded admin name is refused.
  // The rejected value is not echoed (it is caller-controlled).
  if (!isPlatformRole(role)) {
    throw new Error(`role must be one of: ${PLATFORM_ROLE_NAMES.join(", ")}`);
  }

  // CIT-567 slice 2: an org-admin may assign only roles below admin and
  // org-admin, only to a user of their own organisation (resolved from the
  // target's membership row), and may not move a user to another
  // organisation. Every refusal is a read-only check made before the first
  // write below.
  if (!scope.platform) {
    if (organization !== undefined && organization !== scope.org) {
      throw new Error(
        "Organisation administrators cannot move a user to another organisation",
      );
    }
    await authoriseOrgAdminTarget(event, scope, callerUsername, userId, {
      requestedRole: role,
      roleOperation: true,
    });
  }

  redactingLogger.info(
    `Assigning role ${role} and organization ${organization} to user ${userId}`,
  );

  // The role is a Cognito group name. Reject an unknown or blank one BEFORE
  // any write: it used to fail at AdminAddUserToGroup after the user had been
  // removed from every group.
  if (typeof role !== "string" || role.trim().length === 0) {
    throw new Error("A role is required to assign a user role");
  }
  const poolGroups = await listPoolGroupNames();
  if (!poolGroups.has(role)) {
    throw new Error(
      `Unknown role "${role}". Valid roles: ${[...poolGroups].sort().join(", ") || "(none)"}`,
    );
  }

  // Write-boundary validation (Wave-3B design item 1): reject a
  // non-existent or tombstoned organization name BEFORE any Cognito write —
  // including the group membership mutations below, which are also
  // "Cognito writes" and must not be committed on an invalid organization.
  // assertOrgNameExists throws with a distinct message for each case (see
  // backend/src/utils/org-name.ts) and the error propagates to the
  // resolver's own error handling.
  if (organization) {
    await assertOrgNameExists(dynamoClient, ORGANISATION_TABLE, organization);
  }

  // The membership row (authoritative org + the role the role gate reads) is
  // written for every assignment, so it must be configured before anything
  // changes, not discovered after the groups did.
  if (!USER_ORG_MEMBERSHIP_TABLE) {
    throw new Error(
      "Cannot assign a role: USER_ORG_MEMBERSHIP_TABLE is not configured",
    );
  }

  // Resolve the target BEFORE any group change (CIT-463): the sub keys the
  // revocation watermark, and a user whose sessions cannot be revoked must
  // not be half-changed. The same response yields the current organisation.
  const target = await requireTarget(userId);
  const targetSub = target.sub;
  const previousOrg = target.organization;
  const revokedBefore = nextRevocationWatermark();

  // The audit row is filed under the tenant the user will belong to.
  // An org-admin's audit row is filed under the caller's own (verified)
  // organisation, not the display attribute, which can disagree with the row.
  const auditOrg = scope.platform ? organization || previousOrg : scope.org;
  if (!auditOrg) {
    throw new Error(
      `User ${userId} has no organization on record; pass an organization ` +
        "to assign a role (the assignment is audited under the user's tenant)",
    );
  }

  const groupsResponse = await cognitoClient.send(
    new AdminListGroupsForUserCommand({
      UserPoolId: USER_POOL_ID,
      Username: userId,
    }),
  );
  const previousGroups = (groupsResponse?.Groups ?? [])
    .map((g) => g.GroupName)
    .filter((name): name is string => !!name);
  const previousRole = selectMembershipRole(previousGroups);

  // Audit first, fail closed (same rule as recordDeleteAudit): "assignment
  // committed to". A retry after a partial failure writes another row.
  await writeAuditRow({
    scope: "user-role-assignment",
    decision: "permit",
    requestingAgent: "user-management",
    targetAgent: targetSub,
    reason:
      `role ${previousGroups.join(",") || "none"} -> ${role}; ` +
      `org ${previousOrg ?? "none"} -> ${auditOrg}; set by ${callerUsername}`,
    orgId: auditOrg,
    decidedBy: callerUsername,
    workflowId: `AUDIT#user-role-assignment#${targetSub}`,
    details: {
      previousGroups,
      role,
      previousOrganization: previousOrg ?? null,
      organization: auditOrg,
    },
  });

  const done: string[] = [];
  // One mutable record (not loose `let`s): the steps below run in closures,
  // where TypeScript does not track assignments.
  const state: {
    failure?: { step: string; error: unknown };
    rollbackNote: string;
    cognitoGroupsChanged: boolean;
  } = { rollbackNote: "", cognitoGroupsChanged: false };

  const step = async (name: string, fn: () => Promise<void>) => {
    if (state.failure) return;
    try {
      await fn();
      done.push(name);
    } catch (error) {
      console.error(
        `user-management: assignUserRole step ${name} failed`,
        error,
      );
      state.failure = { step: name, error };
    }
  };

  // 1. Membership row. With an organisation the whole-row Put carries the
  // org, the watermark (CIT-463) and the role (CIT-551); without one the role
  // is stamped on the existing row.
  await step("membership-write", async () => {
    if (organization) {
      await dynamoClient.send(
        new PutCommand({
          TableName: USER_ORG_MEMBERSHIP_TABLE,
          Item: {
            sub: targetSub,
            orgName: organization,
            updatedAt: new Date().toISOString(),
            updatedBy: callerUsername,
            revokedBefore,
            role,
          },
        }),
      );
    } else {
      await writeMembershipRole(targetSub, role, callerUsername);
    }
  });

  // 2. Add the new group FIRST: the user never has no group.
  await step("add-group", async () => {
    await cognitoClient.send(
      new AdminAddUserToGroupCommand({
        UserPoolId: USER_POOL_ID,
        Username: userId,
        GroupName: role,
      }),
    );
    state.cognitoGroupsChanged = true;
  });

  // The add is the only step with nothing else changed in Cognito, so a
  // failure there is rolled back by restoring the membership row.
  if (state.failure?.step === "add-group") {
    try {
      if (organization && previousOrg) {
        await dynamoClient.send(
          new PutCommand({
            TableName: USER_ORG_MEMBERSHIP_TABLE,
            Item: {
              sub: targetSub,
              orgName: previousOrg,
              updatedAt: new Date().toISOString(),
              updatedBy: callerUsername,
              revokedBefore,
              ...(previousRole ? { role: previousRole } : {}),
            },
          }),
        );
        state.rollbackNote =
          "The membership row was restored to its previous role and organization. ";
      } else {
        await writeMembershipRole(targetSub, previousRole, callerUsername);
        state.rollbackNote = organization
          ? "The membership role was restored, but the organization the row now holds could not be unset (the user had none before). "
          : "The membership row was restored to its previous role. ";
      }
    } catch (rollbackError) {
      console.error(
        "user-management: assignUserRole membership rollback failed",
        rollbackError,
      );
      state.rollbackNote =
        "The membership row could NOT be restored " +
        `(${describeError(rollbackError)}); it still holds the new role` +
        `${organization ? " and organization" : ""}. `;
      // Claims minted from the row changed, so sessions must be revoked.
      state.cognitoGroupsChanged = true;
    }
  }

  // 3. Remove every group except the one just assigned.
  await step("remove-other-groups", async () => {
    for (const group of previousGroups) {
      if (group === role) continue;
      await cognitoClient.send(
        new AdminRemoveUserFromGroupCommand({
          UserPoolId: USER_POOL_ID,
          Username: userId,
          GroupName: group,
        }),
      );
    }
  });

  // 4. Display/back-compat mirror of the membership row (listUsers and the
  // admin UI read it; no authorization path does).
  if (organization) {
    await step("organization-attribute", async () => {
      await cognitoClient.send(
        new AdminUpdateUserAttributesCommand({
          UserPoolId: USER_POOL_ID,
          Username: userId,
          UserAttributes: [
            { Name: "custom:organization", Value: organization },
          ],
        }),
      );
    });
  }

  // 5. Finding (b): a role change invalidates the target's token claims
  // (cognito:groups). Revoke whenever a group changed, even after a failure
  // above: the user may hold the new role already, and their old tokens must
  // not outlive that. Runs regardless of `failure`.
  if (state.cognitoGroupsChanged) {
    invalidateGroupCache(userId);
    try {
      await revokeTargetSessions(userId, targetSub);
      done.push("revoke-sessions");
    } catch (error) {
      console.error(
        "user-management: assignUserRole step revoke-sessions failed",
        error,
      );
      state.failure ??= { step: "revoke-sessions", error };
    }
  }

  if (state.failure) {
    const { step: failedStep, error } = state.failure;
    if (done.length === 0) {
      // Nothing was written: report the plain error.
      throw error instanceof Error ? error : new Error(describeError(error));
    }
    const planned = [
      "membership-write",
      "add-group",
      "remove-other-groups",
      ...(organization ? ["organization-attribute"] : []),
      "revoke-sessions",
    ];
    const notDone = planned.filter((name) => !done.includes(name));
    throw new Error(
      `Role assignment for ${userId} did not finish: step "${failedStep}" ` +
        `failed (${describeError(error)}). ` +
        `Completed: ${done.join(", ") || "nothing"}. ` +
        `Not completed: ${notDone.join(", ")}. ` +
        state.rollbackNote +
        "It is safe to repeat the assignment; repeating it finishes the remaining steps.",
      { cause: error },
    );
  }

  redactingLogger.info(
    `Successfully assigned role ${role} and organization ${organization} to user ${userId}`,
  );

  return {
    success: true,
    message: `User ${userId} assigned to role ${role}${organization ? ` and organization ${organization}` : ""}`,
  };
}

async function removeUserRole(
  userId: string,
  role: string,
  event: UserManagementResolverEvent,
) {
  // Verify the caller is an admin
  const callerUsername =
    event.identity?.username || event.identity?.claims?.username;

  if (!callerUsername) {
    throw new Error("Unable to determine caller identity");
  }

  // Platform admin, or an org-admin confined to their own organisation
  // (CIT-567 slice 2). Resolved from the JWT claims (finding a).
  const scope = await requireUserAdminScope(
    event,
    "Only administrators can remove user roles",
  );
  if (!scope.platform) {
    // An org-admin may remove only a platform role below admin and org-admin
    // from a user of their own organisation; a refusal is read-only.
    if (!isPlatformRole(role)) {
      throw new Error(`role must be one of: ${PLATFORM_ROLE_NAMES.join(", ")}`);
    }
    await authoriseOrgAdminTarget(event, scope, callerUsername, userId, {
      requestedRole: role,
      roleOperation: true,
    });
  }

  // Resolve the target BEFORE the change (CIT-463): its sub keys the
  // revocation watermark.
  const { sub: targetSub } = await requireTarget(userId);

  await cognitoClient.send(
    new AdminRemoveUserFromGroupCommand({
      UserPoolId: USER_POOL_ID,
      Username: userId,
      GroupName: role,
    }),
  );

  // CIT-551: keep the role stored on the membership row equal to the group
  // the member still holds (admin first; none removes it). The listing runs
  // after the removal, so it is the post-change truth. A failure here must
  // not skip the revocation below: hold the error and rethrow it after.
  let roleStampError: unknown;
  try {
    const remaining = await cognitoClient.send(
      new AdminListGroupsForUserCommand({
        UserPoolId: USER_POOL_ID,
        Username: userId,
      }),
    );
    const remainingRole = selectMembershipRole(
      (remaining?.Groups ?? []).map((g) => g.GroupName ?? ""),
    );
    await writeMembershipRole(targetSub, remainingRole, callerUsername);
  } catch (err) {
    console.error("user-management: membership role stamp failed", err);
    roleStampError = err;
  }

  // Finding (b): Role removal invalidates the target's token claims
  // (cognito:groups). Sign out the target so the next login picks up the
  // updated group membership, and raise the watermark so the unexpired
  // tokens are refused meanwhile. Also invalidate the target's group cache.
  invalidateGroupCache(userId);
  await revokeTargetSessions(userId, targetSub);
  if (roleStampError) throw roleStampError;

  return {
    success: true,
    message: `User ${userId} removed from role ${role}`,
  };
}

async function listAvailableRoles(
  event: UserManagementResolverEvent,
): Promise<string[]> {
  // No tenant data is returned, so this stays global — but identity must
  // still be read and resolvable, failing closed otherwise (finding
  // f21582e6).
  requireCallerUsername(event);

  const response = await cognitoClient.send(
    new ListGroupsCommand({
      UserPoolId: USER_POOL_ID,
    }),
  );

  return (response.Groups || [])
    .map((group) => group.GroupName)
    .filter((name): name is string => !!name)
    .sort();
}

const ORG_ENFORCEMENT_MODES: readonly string[] = [
  "permissive",
  "shadow",
  "strict",
];

/** The fields of an organisations-table row that listOrganizations reads. */
interface OrganisationRow {
  orgId?: string;
  name?: string;
  description?: string;
  createdAt?: string;
  itemType?: string;
  enforcementMode?: unknown;
  enforcementEffectiveAt?: unknown;
  trustedCrossAccountIds?: unknown;
  trustedCrossAccountRoleArns?: unknown;
}

/**
 * True for a real organisation row of the organisations table. Sibling rows
 * (`NAME#`, `TAG_POLICY#`, `EXTERNAL_ID#`) have an `itemType` and a `#` in
 * their `orgId`; a real organisation has neither (its orgId is a UUID).
 */
function isOrganisationRow(item: OrganisationRow): boolean {
  return (
    item.itemType === undefined &&
    typeof item.orgId === "string" &&
    !item.orgId.includes("#")
  );
}

async function listOrganizations(event: UserManagementResolverEvent) {
  requireCallerUsername(event); // fail closed on absent identity
  const callerIsAdmin = isAdminFromEvent(event);
  // Non-admin callers are confined to their own org; the GLOBAL 'admin'
  // Cognito group retains cross-tenant visibility, preserved deliberately.
  const callerOrg = callerIsAdmin ? null : await requireCallerOrg(event);

  // Page through the whole table: a Scan stops at 1 MB, and the sibling rows
  // (up to three per organisation) would otherwise push real organisations
  // off the first page. The FilterExpression is applied AFTER each page is
  // read, so a page can come back empty with a LastEvaluatedKey: keep going
  // until the key is absent rather than stopping at an empty page.
  const rows: OrganisationRow[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await dynamoClient.send(
      new ScanCommand({
        TableName: ORGANISATION_TABLE,
        FilterExpression: "attribute_not_exists(itemType)",
        ...(startKey ? { ExclusiveStartKey: startKey } : {}),
      }),
    );
    rows.push(...((page.Items as OrganisationRow[] | undefined) || []));
    startKey = page.LastEvaluatedKey;
  } while (startKey);

  // RATIFIED decision 228b3cc8: the organisation NAME is canonical for the
  // `custom:organization` claim and every tenancy comparison in this
  // codebase (assignUserRole writes the NAME, extractOrgFromEvent reads it
  // back verbatim). `callerOrg` here is therefore always a NAME, never the
  // generated `orgId` UUID — comparing it against `item.orgId` was always
  // false for non-admins (see auth-event.ts's "Canonical tenancy claim"
  // note for the shared rule). Compare NAME to NAME.
  //
  // The table also holds sibling sentinel rows keyed off the org NAME
  // (`NAME#<name>` reservations/tombstones, `TAG_POLICY#<name>`,
  // `EXTERNAL_ID#<name>`). Every writer stamps them with an `itemType`, and a
  // real organisation row has none (the same shape `liveOrgName` in
  // utils/external-id.ts and createOrganization's drift check rely on), which
  // is what the FilterExpression above keys on. The predicate below repeats
  // that check and adds the key shape: a sibling row is always keyed
  // `<PREFIX>#<...>` while a real orgId is a UUID, so a sibling row that lost
  // its `itemType` is still excluded. Rows are never logged raw: the sibling
  // rows carry the organisation's external id.
  return rows
    .filter(isOrganisationRow)
    .filter((item) => callerIsAdmin || item.name === callerOrg)
    .map((item) => {
      // Ensure createdAt is in proper ISO 8601 format for AppSync
      let createdAt = item.createdAt;
      redactingLogger.info(
        "Original createdAt:",
        createdAt,
        "Type:",
        typeof createdAt,
      );

      if (createdAt && typeof createdAt === "string") {
        // Remove microseconds if present
        const parts = createdAt.split(".");
        if (parts.length > 1) {
          // Has microseconds, take only the date/time part
          createdAt = parts[0];
          redactingLogger.info("After removing microseconds:", createdAt);
        }
        // Ensure it ends with 'Z' (but don't add if already present)
        if (!createdAt.endsWith("Z")) {
          createdAt = createdAt + "Z";
          redactingLogger.info("Added Z:", createdAt);
        } else {
          redactingLogger.info("Already has Z, not adding");
        }
      }

      redactingLogger.info("Final createdAt:", createdAt);

      return {
        orgId: item.orgId,
        name: item.name || item.orgId,
        description: item.description,
        createdAt: createdAt,
        // Per-organisation governance override: admin-only. A value outside
        // the allowlist projects as null (the enforcement read path ignores
        // it too), so the UI never shows a mode that is not in force.
        enforcementMode:
          callerIsAdmin &&
          typeof item.enforcementMode === "string" &&
          ORG_ENFORCEMENT_MODES.includes(item.enforcementMode)
            ? item.enforcementMode
            : null,
        enforcementEffectiveAt:
          callerIsAdmin && typeof item.enforcementEffectiveAt === "string"
            ? item.enforcementEffectiveAt
            : null,
        // Cross-account role ARNs exempt from the trust inspection (CIT-651):
        // admin-only, like the other governance settings.
        trustedCrossAccountRoleArns: callerIsAdmin
          ? normalizeRoleArns(item.trustedCrossAccountRoleArns)
          : null,
        // Account ids stored by the earlier allowlist (CIT-573). They exempt
        // nothing; admins see them so the roles can be registered instead.
        trustedCrossAccountIds: callerIsAdmin
          ? normalizeAccountIds(item.trustedCrossAccountIds)
          : null,
      };
    });
}

async function adminResetUserPassword(
  event: UserManagementResolverEvent,
  userId: string,
) {
  // Verify the caller is an admin
  const callerUsername =
    event.identity?.username || event.identity?.claims?.username;

  if (!callerUsername) {
    throw new Error("Unable to determine caller identity");
  }

  // Platform admin, or an org-admin confined to their own organisation
  // (CIT-567 slice 2). Resolved from the JWT claims (finding a). The
  // org-admin target check sits OUTSIDE the try below: its refusal must throw,
  // not turn into a `success: false` body.
  const scope = await requireUserAdminScope(
    event,
    "Only administrators can reset user passwords",
  );
  if (!scope.platform) {
    await authoriseOrgAdminTarget(event, scope, callerUsername, userId, {
      roleOperation: false,
    });
  }

  try {
    // Resolve the target before the reset (CIT-463): its sub keys the
    // revocation watermark.
    const { sub: targetSub } = await requireTarget(userId);

    // Generate a temporary password (user will be forced to change it on next login)
    const tempPassword = generateTemporaryPassword();

    await cognitoClient.send(
      new AdminSetUserPasswordCommand({
        UserPoolId: USER_POOL_ID,
        Username: userId,
        Password: tempPassword,
        Permanent: false, // User must change password on next login
      }),
    );

    // Revoke all existing sessions so the old password/tokens cannot be
    // reused after the admin reset (finding a — session revocation). The
    // watermark refuses the unexpired tokens that sign-out alone leaves
    // working (CIT-463).
    await revokeTargetSessions(userId, targetSub);

    return {
      success: true,
      message:
        "Password reset successfully. All existing sessions have been revoked.",
    };
  } catch (error: unknown) {
    redactingLogger.error("Error resetting password:", error);
    return {
      success: false,
      message:
        (error instanceof Error ? error.message : "") ||
        "Failed to reset password",
    };
  }
}

async function adminCreateUser(
  event: UserManagementResolverEvent,
  input: AdminCreateUserInput,
) {
  // Verify the caller is an admin
  const callerUsername =
    event.identity?.username || event.identity?.claims?.username;

  if (!callerUsername) {
    throw new Error("Unable to determine caller identity");
  }

  // Platform admin, or an org-admin who may create users only in their own
  // organisation (CIT-567 slice 2). Resolved from the JWT claims (finding a).
  const scope = await requireUserAdminScope(
    event,
    "Only administrators can create users",
  );

  const { email, givenName, familyName, organization } = input;

  if (!scope.platform && organization && organization !== scope.org) {
    throw new Error(
      "Organisation administrators can only create users in their own organisation",
    );
  }

  // RATIFIED decision 228b3cc8 piece 5 (finding cbbc3be1): organization is
  // REQUIRED at creation time, with NO invented default. Previously the
  // organisation was applied solely by a separate, OPTIONAL assignUserRole
  // call the frontend made only when a role was also chosen — an
  // organisation-only, no-role creation left the user with NO
  // custom:organization claim at all, which then fails closed (by design)
  // across every org-scoped resolver with no clear signal of why. A silent
  // default (e.g. "Default") would let a caller who forgot to pick an
  // organisation create a user in the wrong tenant with no warning, which
  // is worse than a clear upfront validation error — so this fails clearly
  // instead. Team.tsx's Add User dialog already collects an organization
  // from the name-valued `organizations` list (per the ratified
  // NAME-is-canonical convention), so this is a required, not an
  // impossible, ask of every caller.
  if (!organization) {
    return {
      success: false,
      message: "An organization is required to create a user.",
    };
  }

  // Write-boundary validation (Wave-3B design item 1): reject a
  // non-existent or tombstoned organization name BEFORE any Cognito write.
  await assertOrgNameExists(dynamoClient, ORGANISATION_TABLE, organization);

  try {
    // Create user with email as username
    // Cognito will send an email with temporary password automatically
    await cognitoClient.send(
      new AdminCreateUserCommand({
        UserPoolId: USER_POOL_ID,
        Username: email,
        UserAttributes: [
          { Name: "email", Value: email },
          { Name: "email_verified", Value: "true" }, // Set to true so email is verified
          { Name: "given_name", Value: givenName },
          { Name: "family_name", Value: familyName },
          // custom:organization stores the organisation NAME (ratified
          // decision 228b3cc8) and remains an admin-API-only write (PR
          // 146 keeps this attribute non-user-writable) — the value comes
          // from this admin-supplied input, never from a self-service path.
          { Name: "custom:organization", Value: organization },
        ],
        // Remove MessageAction to allow Cognito to send the welcome email
        DesiredDeliveryMediums: ["EMAIL"],
      }),
    );

    redactingLogger.info(`Successfully created user ${email}`);

    // decision 00d40a31 (option A): the UserOrgMembership table is the
    // AUTHORITATIVE source of the user's organization — the
    // pre-token-generation trigger mints the `custom:organization` claim
    // from it. Write the membership row immediately so the user's very
    // first token carries the correct claim. The shape mirrors
    // assignUserRole's PutCommand (sub, orgName, updatedAt, updatedBy). No
    // `role` (CIT-551): the user is created in no group, so there is no
    // role to store yet; the assignUserRole that gives one writes it.
    if (USER_ORG_MEMBERSHIP_TABLE) {
      // Look up the newly created user's sub for the membership row key.
      const lookupResult = await cognitoClient.send(
        new AdminGetUserCommand({
          UserPoolId: USER_POOL_ID,
          Username: email,
        }),
      );
      const newUserSub = lookupResult.UserAttributes?.find(
        (a) => a.Name === "sub",
      )?.Value;

      if (!newUserSub) {
        // Cannot write membership without a sub. Compensate: delete the
        // Cognito user so we don't leave a half-created user whose first
        // token will have no org claim (finding H20).
        redactingLogger.error(
          "adminCreateUser: created user but could not retrieve sub — compensating",
        );
        await cognitoClient.send(
          new AdminDeleteUserCommand({
            UserPoolId: USER_POOL_ID,
            Username: email,
          }),
        );
        return {
          success: false,
          message:
            "User created in Cognito but the sub attribute could not be resolved. " +
            "The Cognito user has been removed. Please retry.",
        };
      }

      try {
        await dynamoClient.send(
          new PutCommand({
            TableName: USER_ORG_MEMBERSHIP_TABLE,
            Item: {
              sub: newUserSub,
              orgName: organization,
              updatedAt: new Date().toISOString(),
              updatedBy: callerUsername ?? "adminCreateUser",
            },
          }),
        );
      } catch (membershipError: unknown) {
        // Membership write failed. Compensate: delete the Cognito user so
        // we don't leave a user whose first token will carry no org claim.
        redactingLogger.error(
          "adminCreateUser: membership write failed — compensating by deleting Cognito user",
          membershipError,
        );
        try {
          await cognitoClient.send(
            new AdminDeleteUserCommand({
              UserPoolId: USER_POOL_ID,
              Username: email,
            }),
          );
        } catch (deleteError: unknown) {
          redactingLogger.error(
            "adminCreateUser: compensation AdminDeleteUser also failed",
            deleteError,
          );
          // Finding (c): be honest — the Cognito user could NOT be removed.
          throw new Error(
            "User created in Cognito but the organization membership could not be " +
              "written, and the compensating Cognito user deletion also failed. " +
              "A partial user record may remain — an administrator should manually " +
              "remove the Cognito user for " +
              email +
              " before retrying.",
          );
        }
        throw new Error(
          "User created in Cognito but the organization membership could not be " +
            "written. The Cognito user has been removed to prevent a broken state. " +
            "Please retry.",
        );
      }
    }

    return {
      success: true,
      message: `User ${email} created successfully. An invitation email with temporary password has been sent to their email address.`,
    };
  } catch (error: unknown) {
    redactingLogger.error("Error creating user:", error);

    if (error instanceof Error && error.name === "UsernameExistsException") {
      return {
        success: false,
        message: "A user with this email already exists",
      };
    }

    return {
      success: false,
      message:
        (error instanceof Error ? error.message : "") ||
        "Failed to create user",
    };
  }
}

async function adminResendInvitation(
  event: UserManagementResolverEvent,
  userId: string,
) {
  // Verify the caller is an admin
  const callerUsername =
    event.identity?.username || event.identity?.claims?.username;

  if (!callerUsername) {
    throw new Error("Unable to determine caller identity");
  }

  // Platform admin, or an org-admin confined to their own organisation
  // (CIT-567 slice 2). Resolved from the JWT claims (finding a). The
  // org-admin target check sits OUTSIDE the try below so a refusal throws.
  const scope = await requireUserAdminScope(
    event,
    "Only administrators can resend invitations",
  );
  if (!scope.platform) {
    await authoriseOrgAdminTarget(event, scope, callerUsername, userId, {
      roleOperation: false,
    });
  }

  try {
    // Generate a temporary password and set it
    const tempPassword = generateTemporaryPassword();

    await cognitoClient.send(
      new AdminSetUserPasswordCommand({
        UserPoolId: USER_POOL_ID,
        Username: userId,
        Password: tempPassword,
        Permanent: false, // User must change password on first login
      }),
    );

    return {
      success: true,
      message: "Invitation resent.",
    };
  } catch (error: unknown) {
    redactingLogger.error("Error resending invitation:", error);
    return {
      success: false,
      message:
        (error instanceof Error ? error.message : "") ||
        "Failed to resend invitation",
    };
  }
}

function generateTemporaryPassword(): string {
  const length = 12;
  const charset =
    "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!@#$%^&*";
  let password = "";

  // Ensure password meets Cognito requirements
  password += "A"; // uppercase
  password += "a"; // lowercase
  password += "1"; // digit
  password += "!"; // symbol

  for (let i = password.length; i < length; i++) {
    password += charset.charAt(crypto.randomInt(charset.length));
  }

  // Shuffle the password using crypto-secure randomness
  const arr = password.split("");
  for (let i = arr.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr.join("");
}
