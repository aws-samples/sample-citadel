/**
 * Shared model-catalog check for `modelOverride` values.
 *
 * One implementation used by every writer that accepts a model override:
 *   - agent-binding `modelOverride` (registry-agent-record-resolver)
 *   - workflow node `configuration.modelOverride` (workflow-resolver)
 *
 * so a node override can never reach a model that a binding override could
 * not.
 */
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";

/**
 * The override refers to a model that is missing from the catalog or not
 * `enabled`. Distinct from infrastructure failures (e.g. a DynamoDB error),
 * which propagate unchanged so callers can tell "invalid input" from "could
 * not check".
 */
export class ModelCatalogValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModelCatalogValidationError";
  }
}

/**
 * Validates that a `modelOverride` refers to a model that exists in the
 * shared model catalog AND is currently `enabled`.
 *
 * Non-breaking / grandfathering contract:
 *   - When `MODEL_CATALOG_TABLE` is not configured (local runs and unit-test
 *     paths that do not wire the catalog), this is a deliberate no-op: it
 *     logs a warning and returns, so unconfigured environments are never
 *     blocked.
 *   - Callers only invoke this for a NEW or CHANGED, non-empty override, so
 *     legacy/unchanged stored values are grandfathered and never
 *     re-validated.
 *
 * Throws {@link ModelCatalogValidationError} when the model key is unknown or
 * disabled. A catalog read failure propagates as-is (fail closed). Read-only
 * GetItem.
 */
export async function assertEnabledCatalogModel(
  docClient: DynamoDBDocumentClient,
  modelKey: string,
): Promise<void> {
  const table = process.env.MODEL_CATALOG_TABLE;
  if (!table) {
    console.warn(
      "MODEL_CATALOG_TABLE is not configured; skipping modelOverride catalog validation",
    );
    return;
  }
  const res = await docClient.send(
    new GetCommand({ TableName: table, Key: { modelKey } }),
  );
  if (!res.Item) {
    throw new ModelCatalogValidationError(
      `Invalid modelOverride '${modelKey}': not found in the model catalog`,
    );
  }
  if (res.Item.status !== "enabled") {
    throw new ModelCatalogValidationError(
      `Invalid modelOverride '${modelKey}': model is not enabled`,
    );
  }
}
