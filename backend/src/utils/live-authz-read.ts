/**
 * Read-only live authority check (CIT-463). No mode logic, no SSM and no
 * write command: the subscription authorizers import this file directly
 * because they are always strict, and their roles hold read-only grants on
 * the membership table (handler-sdk-grant.guard.test.ts enforces that no
 * write command is reachable from them). Privileged resolvers go through
 * utils/live-authz.ts, which adds the staged shadow/strict mode. The
 * revocation watermark writer lives in live-authz-core.ts.
 *
 * Why this exists: the `custom:organization` and `cognito:groups` claims live
 * as long as the token (1 h), and AdminUserGlobalSignOut revokes refresh
 * tokens only. AppSync still accepts an unexpired ID/access token. The
 * UserOrgMembership row is the authority for the organisation, and carries a
 * `revokedBefore` watermark (epoch seconds) written by every
 * membership-changing path before it signs the user out. One strongly
 * consistent GetItem by `sub` answers both questions:
 *   1. does the org in the token's claim still equal the row's `orgName`?
 *   2. was the token issued (`iat`) at or after the watermark?
 *
 * readLiveMembershipRole (below) reads the same row for the member's platform
 * role; the role gate (utils/write-gate.ts) uses it.
 *
 * Deliberately has no Cognito client and never reads the `custom:organization`
 * user attribute (client-writable; see decision 00d40a31).
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";

export type LiveAuthzReason =
  | "sub_missing"
  | "iat_missing"
  | "membership_missing"
  | "membership_moved"
  | "session_revoked"
  | "liveauthz_lookup_failed";

export type LiveAuthzDecision =
  { allowed: true } | { allowed: false; reason: LiveAuthzReason };

const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));

type IdentityBag = Record<string, unknown> & {
  claims?: Record<string, unknown> | null;
};

function identityOf(event: unknown): IdentityBag {
  return ((event as { identity?: IdentityBag | null } | null | undefined)
    ?.identity || {}) as IdentityBag;
}

/** Same two shapes as auth-event.ts: identity[name] or identity.claims[name]. */
function readClaim(event: unknown, name: string): unknown {
  const identity = identityOf(event);
  return identity[name] ?? identity.claims?.[name];
}

function nonEmptyString(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

/** Epoch seconds from a number or a numeric string; undefined otherwise. */
function epochSeconds(v: unknown): number | undefined {
  if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
  if (typeof v === "string" && /^\d+$/.test(v)) return Number(v);
  return undefined;
}

function deny(reason: LiveAuthzReason): LiveAuthzDecision {
  return { allowed: false, reason };
}

/**
 * Checks the caller's token against the live membership row. Never throws:
 * every failure is a denial, so the caller decides whether the denial blocks
 * (strict) or is only recorded (shadow).
 */
export async function checkLiveAuthority(
  event: unknown,
): Promise<LiveAuthzDecision> {
  const sub = nonEmptyString(readClaim(event, "sub"));
  if (!sub) return deny("sub_missing");

  const iat = epochSeconds(identityOf(event).claims?.iat);
  if (iat === undefined) return deny("iat_missing");

  const membershipTable = process.env.USER_ORG_MEMBERSHIP_TABLE;
  if (!membershipTable) {
    console.error("live-authz: USER_ORG_MEMBERSHIP_TABLE is not configured");
    return deny("liveauthz_lookup_failed");
  }

  let row: Record<string, unknown> | undefined;
  try {
    const res = await docClient.send(
      new GetCommand({
        TableName: membershipTable,
        Key: { sub },
        ProjectionExpression: "orgName, revokedBefore",
        ConsistentRead: true,
      }),
    );
    row = res?.Item;
  } catch (err) {
    console.error("live-authz: membership lookup failed", err);
    return deny("liveauthz_lookup_failed");
  }

  // A claim naming an org must still match the row. No claim is the
  // less-privileged state (a token minted before an org was assigned), so it
  // is not compared; the watermark below still applies to it.
  const claimOrg = nonEmptyString(readClaim(event, "custom:organization"));
  if (claimOrg) {
    const rowOrg = nonEmptyString(row?.orgName);
    if (!rowOrg) return deny("membership_missing");
    if (rowOrg !== claimOrg) return deny("membership_moved");
  }

  if (row?.revokedBefore !== undefined) {
    const revokedBefore = epochSeconds(row.revokedBefore);
    if (revokedBefore === undefined) {
      console.error("live-authz: malformed revokedBefore on membership row");
      return deny("liveauthz_lookup_failed");
    }
    if (iat < revokedBefore) return deny("session_revoked");
  }

  return { allowed: true };
}

export type LiveRoleReason =
  "sub_missing" | "membership_missing" | "role_missing" | "lookup_failed";

export type LiveRoleLookup =
  { ok: true; role: string } | { ok: false; reason: LiveRoleReason };

/**
 * Reads the caller's platform role from the membership row (CIT-551): the
 * Cognito group name that assignUserRole / removeUserRole stamp on it. The
 * role gate (utils/write-gate.ts) uses it instead of the token's
 * `cognito:groups` claim, which lives as long as the token.
 *
 * Never throws; one strongly consistent GetItem by `sub`. The caller decides
 * what a failure means: strict mode refuses on every `ok: false`, shadow
 * mode records it. The cases stay apart so the record says which one it was.
 */
export async function readLiveMembershipRole(
  event: unknown,
): Promise<LiveRoleLookup> {
  const sub = nonEmptyString(readClaim(event, "sub"));
  if (!sub) return { ok: false, reason: "sub_missing" };

  const membershipTable = process.env.USER_ORG_MEMBERSHIP_TABLE;
  if (!membershipTable) {
    console.error("live-authz: USER_ORG_MEMBERSHIP_TABLE is not configured");
    return { ok: false, reason: "lookup_failed" };
  }

  let row: Record<string, unknown> | undefined;
  try {
    const res = await docClient.send(
      new GetCommand({
        TableName: membershipTable,
        Key: { sub },
        // `sub` is always on a row, so a row without a role still comes back
        // as an Item and is told apart from no row at all. `role` is a
        // DynamoDB reserved word.
        ProjectionExpression: "#sub, #role",
        ExpressionAttributeNames: { "#sub": "sub", "#role": "role" },
        ConsistentRead: true,
      }),
    );
    row = res?.Item;
  } catch (err) {
    console.error("live-authz: membership role lookup failed", err);
    return { ok: false, reason: "lookup_failed" };
  }

  if (!row) return { ok: false, reason: "membership_missing" };
  const role = nonEmptyString(row.role);
  if (!role) return { ok: false, reason: "role_missing" };
  return { ok: true, role };
}
