/**
 * integration-store.ts — the integration behind a signed broker caller
 * (CIT-783).
 *
 * The caller's integration id (from identity.ts) is looked up on the
 * integrations table's `IntegrationIdIndex`. The row must be exactly the kind
 * of record that grants broker access: an AWS_LAMBDA integration whose
 * `lambdaArn` is this broker, in a usable status, with a single organisation
 * that its key and its `orgId` attribute agree on. Anything else is a refusal.
 * The organisation always comes from this row, never from the request.
 *
 * The index is eventually consistent, so a just-deleted integration can still
 * resolve for a moment; deleting the integration also removes its role
 * (CIT-782), which stops the signed call before it reaches the broker.
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { INTEGRATION_ID_INDEX } from "./constants";
import { selfFromFunctionArn, type BrokerSelf } from "./identity";

const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));

export const BROKER_INTEGRATION_TYPE = "AWS_LAMBDA";

/**
 * Statuses that may call a broker. A disconnected or failed integration is the
 * operator's off switch; the states before CONFIGURED have no usable settings.
 */
export const BROKER_ALLOWED_STATUSES: readonly string[] = [
  "CONFIGURED",
  "TESTED",
  "CONNECTED",
];

export interface BrokerIntegration {
  integrationId: string;
  orgId: string;
  /** The stored configuration (the broker's settings live here). */
  config: Readonly<Record<string, unknown>>;
}

export type IntegrationRefusal =
  | "integration_not_found"
  | "integration_ambiguous"
  | "integration_wrong_type"
  | "integration_inactive"
  | "integration_org_invalid"
  | "integration_other_broker";

export type IntegrationLookup =
  | { ok: true; integration: BrokerIntegration }
  | { ok: false; reason: IntegrationRefusal };

function isNonBlankString(v: unknown): v is string {
  return typeof v === "string" && v.trim().length > 0;
}

function namesThisBroker(lambdaArn: unknown, self: BrokerSelf): boolean {
  const named = selfFromFunctionArn(lambdaArn);
  return (
    named !== undefined &&
    named.partition === self.partition &&
    named.accountId === self.accountId &&
    named.functionName === self.functionName
  );
}

/**
 * Looks up the integration of a signed caller. Throws when the table is
 * unconfigured or the query fails; the broker answers that with a refusal.
 */
export async function loadBrokerIntegration(
  integrationId: string,
  self: BrokerSelf,
): Promise<IntegrationLookup> {
  const table = process.env.INTEGRATIONS_TABLE;
  if (!table) throw new Error("INTEGRATIONS_TABLE is not configured");

  const result = await docClient.send(
    new QueryCommand({
      TableName: table,
      IndexName: INTEGRATION_ID_INDEX,
      KeyConditionExpression: "integrationId = :id",
      ExpressionAttributeValues: { ":id": integrationId },
      Limit: 2,
    }),
  );
  const items = result.Items ?? [];
  if (items.length === 0) return { ok: false, reason: "integration_not_found" };
  if (items.length > 1) return { ok: false, reason: "integration_ambiguous" };

  const row = items[0];
  if (row.integrationType !== BROKER_INTEGRATION_TYPE) {
    return { ok: false, reason: "integration_wrong_type" };
  }
  if (
    row.integrationId !== integrationId ||
    !isNonBlankString(row.orgId) ||
    row.PK !== `ORG#${row.orgId}` ||
    row.SK !== `INTEGRATION#${BROKER_INTEGRATION_TYPE}#${integrationId}`
  ) {
    return { ok: false, reason: "integration_org_invalid" };
  }
  if (
    typeof row.status !== "string" ||
    !BROKER_ALLOWED_STATUSES.includes(row.status)
  ) {
    return { ok: false, reason: "integration_inactive" };
  }
  const config =
    row.config !== null &&
    typeof row.config === "object" &&
    !Array.isArray(row.config)
      ? (row.config as Record<string, unknown>)
      : {};
  if (!namesThisBroker(config.lambdaArn, self)) {
    return { ok: false, reason: "integration_other_broker" };
  }
  return {
    ok: true,
    integration: {
      integrationId,
      orgId: row.orgId,
      config: Object.freeze({ ...config }),
    },
  };
}
