/**
 * agent-store.ts — what the record of a signed agent declares (CIT-826).
 *
 * An agent reaches a broker with its own session (`citadel-agent-<agentId>`).
 * The broker authorises that session by the agent's record in the agent
 * config table: the record's organisation, and the integration ids that its
 * `config.requiredPermissions.integrations` declares. The agent id comes from
 * the signed principal (identity.ts), never from the request.
 *
 * One `GetItem` on one key, strongly consistent, projecting `orgId` and
 * `config` only (the broker roles' IAM grant allows only these two attributes
 * and the key, CIT-830), with no cache: an edit of the record changes access on the
 * next call. The record is last-writer data, so the answer is only a
 * declaration; the broker still checks the integration row and its
 * organisation (integration-store.ts).
 *
 * Every shape that is not a clear declaration is a refusal or an empty list:
 * a missing record, a record without an organisation, a config that is not an
 * object, entries that are not non-blank strings.
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import { parseAgentConfigObject } from "../utils/agent-config-contract";
import {
  AGENT_RECORD_KEY_ATTRIBUTE,
  AGENT_RECORD_READ_ATTRIBUTES,
} from "./constants";

const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));

export interface AgentGrant {
  agentId: string;
  /** The organisation of the agent's own record. */
  orgId: string;
  /** The integration ids the record declares; empty when it declares none. */
  integrations: readonly string[];
}

export type AgentRefusal = "agent_not_found" | "agent_org_invalid";

export type AgentLookup =
  { ok: true; agent: AgentGrant } | { ok: false; reason: AgentRefusal };

function isNonBlankString(v: unknown): v is string {
  return typeof v === "string" && v.trim().length > 0;
}

function declaredIntegrations(config: unknown): string[] {
  const parsed = parseAgentConfigObject(config);
  const permissions = parsed?.requiredPermissions;
  if (permissions === null || typeof permissions !== "object") return [];
  const list = (permissions as { integrations?: unknown }).integrations;
  if (!Array.isArray(list)) return [];
  return list.filter(isNonBlankString);
}

/**
 * Reads the record of a signed agent. Throws when the table is unconfigured
 * or the read fails; the broker answers that with a refusal.
 */
export async function loadAgentGrant(agentId: string): Promise<AgentLookup> {
  const table = process.env.AGENT_CONFIG_TABLE;
  if (!table) throw new Error("AGENT_CONFIG_TABLE is not configured");

  const result = await docClient.send(
    new GetCommand({
      TableName: table,
      Key: { [AGENT_RECORD_KEY_ATTRIBUTE]: agentId },
      // Only these attributes, by plain name: the brokers' IAM grant
      // (dynamodb:Attributes) lists them, and AWS does not say how it judges
      // an ExpressionAttributeNames placeholder. None is a DynamoDB reserved
      // word, so none needs one (CIT-830).
      ProjectionExpression: AGENT_RECORD_READ_ATTRIBUTES.join(", "),
      ConsistentRead: true,
    }),
  );
  const item = result?.Item;
  if (!item) return { ok: false, reason: "agent_not_found" };
  if (!isNonBlankString(item.orgId)) {
    return { ok: false, reason: "agent_org_invalid" };
  }
  return {
    ok: true,
    agent: {
      agentId,
      orgId: item.orgId,
      integrations: declaredIntegrations(item.config),
    },
  };
}
