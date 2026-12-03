/**
 * Revocation watermark writer (CIT-463) plus a re-export of the read-only
 * check from live-authz-read.ts. Only membership-changing code paths import
 * this file for the write; the subscription authorizers import
 * live-authz-read.ts so their read-only role grants cover everything
 * reachable from them. See live-authz-read.ts for the check's rationale.
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, UpdateCommand } from "@aws-sdk/lib-dynamodb";

export { checkLiveAuthority } from "./live-authz-read";
export type { LiveAuthzReason, LiveAuthzDecision } from "./live-authz-read";

const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));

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
