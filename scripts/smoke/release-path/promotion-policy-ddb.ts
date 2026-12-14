/**
 * promotion-policy-ddb.ts — the harness's one read of the promotion policy.
 *
 * The fixture user (an architect) cannot read the policy through AppSync:
 * getPromotionPolicy needs admin or org-admin. The harness therefore reads the
 * one row of the fixture organisation straight from the table with the
 * operator's AWS credentials, the same credentials it already uses for the
 * eval-run seed. This module only reads; the policy is written once by an
 * operator (RUNBOOK.md, step 1e).
 *
 * Kept in its own module so a test can replace it by relative path, for the
 * same reason as eval-runs-ddb.ts.
 */

/**
 * Returns the PromotionPolicyConfig row of `orgId` as stored, or undefined
 * when the organisation has none. Consistent read: the row an operator wrote a
 * moment ago must be visible.
 */
export async function getPromotionPolicyRow(
  tableName: string,
  region: string,
  orgId: string,
): Promise<Record<string, unknown> | undefined> {
  const { DynamoDBClient } =
    require("@aws-sdk/client-dynamodb") as typeof import("@aws-sdk/client-dynamodb");
  const { DynamoDBDocumentClient, GetCommand } =
    require("@aws-sdk/lib-dynamodb") as typeof import("@aws-sdk/lib-dynamodb");

  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region }));
  const res = await doc.send(
    new GetCommand({
      TableName: tableName,
      Key: { orgId },
      ConsistentRead: true,
    }),
  );
  return res.Item as Record<string, unknown> | undefined;
}
