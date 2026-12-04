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
  PutCommand,
  ScanCommand,
} from "@aws-sdk/lib-dynamodb";
import { extractOrgFromEvent, isAdminFromEvent } from "../utils/auth-event";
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
import { invalidateUserSubscriptions } from "../utils/appsync-publish";
import { redactingLogger } from "../utils/redact-auth";
import { normalizeAccountIds } from "../utils/trusted-accounts";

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
    throw new Error(
      `Cannot revoke sessions: Cognito user ${userId} has no sub attribute`,
    );
  }
  return {
    sub,
    organization: attrs.find((a) => a.Name === "custom:organization")?.Value,
  };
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
  revokedBefore: number,
): Promise<void> {
  let watermarkError: unknown;
  try {
    await writeRevocationWatermark(sub, revokedBefore);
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
  identity?: { username?: string; claims?: { username?: string } };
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
    const organization = attributes.find(
      (attr) => attr.Name === "custom:organization",
    )?.Value;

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
  const organization = attributes.find(
    (attr) => attr.Name === "custom:organization",
  )?.Value;

  if (!callerIsAdmin && userId !== callerUsername) {
    // Non-admin callers may always fetch their own profile (self-lookup,
    // used by getCurrentUserProfile). For any other target, the caller's
    // org must be resolvable and must match the target's org — fail
    // closed otherwise (finding f21582e6).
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

  // Check if caller is admin (JWT claim — finding a)
  const callerIsAdmin = isAdminFromEvent(event);

  if (!callerIsAdmin) {
    throw new Error("Only administrators can assign user roles");
  }

  // CIT-567: `role` names a Cognito group. Validate it BEFORE any read or
  // write: an unknown name used to fail at AdminAddUserToGroup, after the user
  // had been removed from every group they held. Exact match against the
  // platform roles, so an org-qualified or case-folded admin name is refused.
  // The rejected value is not echoed (it is caller-controlled).
  if (!isPlatformRole(role)) {
    throw new Error(`role must be one of: ${PLATFORM_ROLE_NAMES.join(", ")}`);
  }

  redactingLogger.info(
    `Assigning role ${role} and organization ${organization} to user ${userId}`,
  );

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

  // Resolve the target BEFORE any group change (CIT-463): the sub keys the
  // revocation watermark, and a user whose sessions cannot be revoked must
  // not be half-changed. The same response yields the current organisation.
  const target = await requireTarget(userId);
  const targetSub = target.sub;
  const revokedBefore = nextRevocationWatermark();

  // Get current groups to remove user from old role
  const groupsResponse = await cognitoClient.send(
    new AdminListGroupsForUserCommand({
      UserPoolId: USER_POOL_ID,
      Username: userId,
    }),
  );

  // Remove user from all existing groups
  for (const group of groupsResponse.Groups || []) {
    await cognitoClient.send(
      new AdminRemoveUserFromGroupCommand({
        UserPoolId: USER_POOL_ID,
        Username: userId,
        GroupName: group.GroupName!,
      }),
    );
  }

  // Add user to new role group
  await cognitoClient.send(
    new AdminAddUserToGroupCommand({
      UserPoolId: USER_POOL_ID,
      Username: userId,
      GroupName: role,
    }),
  );

  // Update organization if provided: membership table FIRST (authoritative),
  // then the custom attribute (display/back-compat mirror).
  if (organization) {
    // Detect a REAL organization change (Wave-3B design item 2) against the
    // target's CURRENT custom:organization (read with the sub above), using
    // an exact string compare (no normalization — matches the canonical-name
    // rule this codebase applies to every tenancy comparison; see
    // auth-event.ts).
    const previousOrg = target.organization;

    // decision 00d40a31 (option A): the UserOrgMembership table is the
    // AUTHORITATIVE source of the user's organization — the
    // pre-token-generation trigger mints the `custom:organization` claim
    // from it and NEVER reads the user attribute. Write the row BEFORE the
    // attribute so the two can never disagree in the dangerous direction
    // (attribute says X, claim says nothing/other). If this write fails,
    // abort here: the attribute is not touched and the user is not signed
    // out, so their current (correct) claim keeps working.
    if (!USER_ORG_MEMBERSHIP_TABLE) {
      throw new Error(
        "Cannot assign organization: USER_ORG_MEMBERSHIP_TABLE is not configured",
      );
    }
    await dynamoClient.send(
      new PutCommand({
        TableName: USER_ORG_MEMBERSHIP_TABLE,
        Item: {
          sub: targetSub,
          orgName: organization,
          updatedAt: new Date().toISOString(),
          updatedBy: callerUsername,
          // This Put replaces the whole row, so it must carry the
          // watermark itself (CIT-463); the next revokeTargetSessions
          // write is then a no-op rather than the only copy.
          revokedBefore,
          // The platform role (the Cognito group just added), read by the
          // role gate in strict mode (CIT-551). Same reason: a whole-row
          // Put would otherwise drop it.
          role,
        },
      }),
    );

    // Display/back-compat mirror of the membership row (listUsers and the
    // admin UI read it; no authorization path does).
    await cognitoClient.send(
      new AdminUpdateUserAttributesCommand({
        UserPoolId: USER_POOL_ID,
        Username: userId,
        UserAttributes: [
          {
            Name: "custom:organization",
            Value: organization,
          },
        ],
      }),
    );

    // Sign out the target's existing sessions on a real org change, AFTER
    // both writes complete. Role-change sign-out is handled below
    // (unconditionally), so we only need org-specific sign-out here when
    // the org actually changed AND no role-change sign-out would follow.
    // However, since role always changes in assignUserRole (all groups are
    // removed then the new one is added), the unconditional sign-out
    // below covers this case too — kept for clarity if the flow changes.
    if (organization !== previousOrg) {
      // The unconditional sign-out below will handle this.
    }
  }

  // CIT-551: the role gate reads the member's role from the membership row.
  // With an organisation the Put above already carried it; without one the
  // row is stamped here. A failed stamp must not skip the revocation below
  // (the groups have already changed), so the error is held and rethrown
  // once the sessions are revoked; the admin retries, which is idempotent.
  let roleStampError: unknown;
  if (!organization) {
    try {
      await writeMembershipRole(targetSub, role, callerUsername);
    } catch (err) {
      console.error("user-management: membership role stamp failed", err);
      roleStampError = err;
    }
  }

  // Finding (b): Role change invalidates the target's token claims
  // (cognito:groups). Sign out the target so the next login picks up the
  // new group membership. Also invalidate the target's group cache entry.
  invalidateGroupCache(userId);
  await revokeTargetSessions(userId, targetSub, revokedBefore);
  if (roleStampError) throw roleStampError;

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

  // Check if caller is admin (JWT claim — finding a)
  const callerIsAdmin = isAdminFromEvent(event);

  if (!callerIsAdmin) {
    throw new Error("Only administrators can remove user roles");
  }

  // Resolve the target BEFORE the change (CIT-463): its sub keys the
  // revocation watermark.
  const { sub: targetSub } = await requireTarget(userId);
  const revokedBefore = nextRevocationWatermark();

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
  await revokeTargetSessions(userId, targetSub, revokedBefore);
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
        // Cross-account target accounts exempt from the trust inspection
        // (CIT-573): admin-only, like the other governance settings.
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

  // Check if caller is admin (JWT claim — finding a)
  const callerIsAdmin = isAdminFromEvent(event);

  if (!callerIsAdmin) {
    throw new Error("Only administrators can reset user passwords");
  }

  try {
    // Resolve the target before the reset (CIT-463): its sub keys the
    // revocation watermark.
    const { sub: targetSub } = await requireTarget(userId);
    const revokedBefore = nextRevocationWatermark();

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
    await revokeTargetSessions(userId, targetSub, revokedBefore);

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

  // Check if caller is admin (JWT claim — finding a)
  const callerIsAdmin = isAdminFromEvent(event);

  if (!callerIsAdmin) {
    throw new Error("Only administrators can create users");
  }

  const { email, givenName, familyName, organization } = input;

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

  // Check if caller is admin (JWT claim — finding a)
  const callerIsAdmin = isAdminFromEvent(event);

  if (!callerIsAdmin) {
    throw new Error("Only administrators can resend invitations");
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
