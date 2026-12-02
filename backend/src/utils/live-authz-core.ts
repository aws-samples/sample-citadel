/**
 * Live authority check and revocation watermark (CIT-463). No mode logic and
 * no SSM: the subscription authorizer imports this file directly because it
 * is always strict; privileged resolvers go through utils/live-authz.ts,
 * which adds the staged shadow/strict mode.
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
 * Deliberately has no Cognito client and never reads the `custom:organization`
 * user attribute (client-writable; see decision 00d40a31).
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  GetCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";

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

  const table = process.env.USER_ORG_MEMBERSHIP_TABLE;
  if (!table) {
    console.error("live-authz: USER_ORG_MEMBERSHIP_TABLE is not configured");
    return deny("liveauthz_lookup_failed");
  }

  let row: Record<string, unknown> | undefined;
  try {
    const res = await docClient.send(
      new GetCommand({
        TableName: table,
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

/**
 * The watermark to store for a revocation happening at `nowMs`: the NEXT
 * whole second. `iat` has one-second resolution and the check is
 * `iat < revokedBefore`, so storing the current second would leave a token
 * minted earlier in that same second valid. The cost is that a fresh login
 * inside the same second is refused once; the user signs in again.
 */
export function nextRevocationWatermark(nowMs: number = Date.now()): number {
  return Math.floor(nowMs / 1000) + 1;
}

/**
 * Raises the membership row's `revokedBefore` to `revokedBefore`. Creates the
 * row when absent (a user without an org still has sessions to revoke) and
 * never lowers an existing watermark: a failed condition means a later
 * watermark is already stored, which is success. Any other error propagates.
 */
export async function writeRevocationWatermark(
  sub: string,
  revokedBefore: number,
): Promise<void> {
  if (!sub) throw new Error("Cannot write revocation watermark: empty sub");
  const table = process.env.USER_ORG_MEMBERSHIP_TABLE;
  if (!table) {
    throw new Error(
      "Cannot write revocation watermark: USER_ORG_MEMBERSHIP_TABLE is not configured",
    );
  }
  try {
    await docClient.send(
      new UpdateCommand({
        TableName: table,
        Key: { sub },
        UpdateExpression: "SET revokedBefore = :rb",
        ConditionExpression:
          "attribute_not_exists(revokedBefore) OR revokedBefore < :rb",
        ExpressionAttributeValues: { ":rb": revokedBefore },
      }),
    );
  } catch (err) {
    if ((err as { name?: string })?.name === "ConditionalCheckFailedException")
      return;
    throw err;
  }
}
