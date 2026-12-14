/**
 * organisation-ddb.ts — the harness's one read of the organisations table.
 *
 * `createOrganization` writes the name reservation `NAME#<name>` into this
 * table, and the product's own existence check (`assertOrgNameExists`) reads
 * only that item. The harness reads the same item with the operator's AWS
 * credentials, the ones it already uses for the eval-run seed. This module only
 * reads; the organisation is created once by a platform admin (RUNBOOK.md,
 * step 1b).
 *
 * Kept in its own module so a test can replace it by relative path, for the
 * same reason as eval-runs-ddb.ts.
 */

/**
 * Returns the item stored under `orgKey` (a `NAME#<name>` key) as stored, or
 * undefined when there is none. Consistent read: an organisation an admin
 * created a moment ago must be visible.
 */
export async function getOrganisationItem(
  tableName: string,
  region: string,
  orgKey: string,
): Promise<Record<string, unknown> | undefined> {
  const { DynamoDBClient } =
    require("@aws-sdk/client-dynamodb") as typeof import("@aws-sdk/client-dynamodb");
  const { DynamoDBDocumentClient, GetCommand } =
    require("@aws-sdk/lib-dynamodb") as typeof import("@aws-sdk/lib-dynamodb");

  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region }));
  const res = await doc.send(
    new GetCommand({
      TableName: tableName,
      Key: { orgId: orgKey },
      ConsistentRead: true,
    }),
  );
  return res.Item as Record<string, unknown> | undefined;
}
