/**
 * eval-runs-ddb.ts — the harness's one direct DynamoDB write.
 *
 * Kept in its own module so a test can replace it by relative path. A test
 * that mocks the AWS SDK classes instead patches only the copy of the SDK it
 * resolves, and this directory resolves its own copy once `npm install` has
 * run here (see RUNBOOK.md), which would send a real PutItem.
 */

/**
 * Puts `item` into `tableName` only if no row with its `evalRunId` exists.
 * Throws the SDK's ConditionalCheckFailedException when the row exists; the
 * caller treats that as "already seeded".
 */
export async function putEvalRunIfAbsent(
  tableName: string,
  region: string,
  item: Record<string, unknown>,
): Promise<void> {
  const { DynamoDBClient } =
    require("@aws-sdk/client-dynamodb") as typeof import("@aws-sdk/client-dynamodb");
  const { DynamoDBDocumentClient, PutCommand } =
    require("@aws-sdk/lib-dynamodb") as typeof import("@aws-sdk/lib-dynamodb");

  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region }));
  await doc.send(
    new PutCommand({
      TableName: tableName,
      Item: item,
      // create-if-absent — reruns converge on the same row rather than
      // clobbering completedAt/startedAt on every invocation.
      ConditionExpression: "attribute_not_exists(evalRunId)",
    }),
  );
}
