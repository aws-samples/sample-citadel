/**
 * The integrations an agent declares (`requiredPermissions.integrations`),
 * as the Agent Details save writes them (CIT-847).
 *
 * The brokers and the credential vender read the declaration from the agents
 * table row, and registry-sync builds that row from the record's descriptor
 * (`customDescriptorContent.config`, plus a top-level `requiredPermissions`
 * mirror). A save therefore has to write the declaration into the descriptor,
 * and only after every id the save adds has been checked against the
 * organisation that owns the record.
 */
import { DynamoDBDocumentClient, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { ALL_ORGS } from "./org-constants";

/** At most this many integrations on one agent (same cap as CIT-831). */
export const MAX_DECLARED_INTEGRATIONS = 25;

/**
 * One opaque refusal for an unknown id, an id of another organisation, a row
 * without an organisation, a missing table and a failed lookup, so a caller
 * cannot tell a foreign integration from a missing one.
 */
export const INVALID_INTEGRATION_MESSAGE =
  "ValidationError: integration binding references an invalid or inaccessible integration";

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseObject(value: unknown): JsonObject | undefined {
  if (isObject(value)) return value;
  if (typeof value !== "string") return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    return isObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function listOf(permissions: unknown): string[] {
  if (!isObject(permissions) || !Array.isArray(permissions.integrations)) {
    return [];
  }
  return permissions.integrations.filter(
    (id): id is string => typeof id === "string" && id.length > 0,
  );
}

/**
 * The integration ids a saved config declares, deduplicated, or `undefined`
 * when the config does not mention `requiredPermissions.integrations` (the
 * save then leaves the stored declaration alone). A list with an entry that
 * is not a non-empty string, or more than the cap, is refused.
 */
export function readDeclaredIntegrations(
  config: unknown,
): string[] | undefined {
  const permissions = parseObject(config)?.requiredPermissions;
  if (!isObject(permissions) || permissions.integrations === undefined) {
    return undefined;
  }
  const list = permissions.integrations;
  if (
    !Array.isArray(list) ||
    list.some((id) => typeof id !== "string" || id.length === 0)
  ) {
    throw new Error(INVALID_INTEGRATION_MESSAGE);
  }
  const unique = [...new Set(list as string[])];
  if (unique.length > MAX_DECLARED_INTEGRATIONS) {
    throw new Error(
      `ValidationError: an agent may declare at most ${MAX_DECLARED_INTEGRATIONS} integrations`,
    );
  }
  return unique;
}

/**
 * The ids the stored descriptor declares today: the config's list (the one
 * the brokers read), else the top-level mirror.
 */
export function storedDeclaredIntegrations(descriptor: JsonObject): string[] {
  const config = parseObject(descriptor.config);
  return config
    ? listOf(config.requiredPermissions)
    : listOf(descriptor.requiredPermissions);
}

/**
 * Check every id the save adds against `orgId`, the organisation that owns
 * the record, and refuse the whole save on the first failure. An id the agent
 * already declares is kept without a lookup: keeping it grants nothing new,
 * and a since-deleted integration must not block an unrelated save.
 * Fails closed on a record without an organisation, on an unset table and on
 * a failed read. Nothing is written by this function.
 */
export async function assertAddedIntegrationsAllowed(args: {
  ids: string[];
  alreadyDeclared: string[];
  orgId: string | undefined;
  table: string | undefined;
  docClient: DynamoDBDocumentClient;
}): Promise<void> {
  const known = new Set(args.alreadyDeclared);
  const added = args.ids.filter((id) => !known.has(id));
  if (added.length === 0) return;
  if (!args.orgId || !args.table) {
    console.error(
      "agent-declared-integrations: refusing integrations for a record without an organisation or without INTEGRATIONS_TABLE",
    );
    throw new Error(INVALID_INTEGRATION_MESSAGE);
  }
  let rows: Array<Record<string, unknown> | undefined>;
  try {
    const results = await Promise.all(
      added.map((integrationId) =>
        args.docClient.send(
          new QueryCommand({
            TableName: args.table,
            IndexName: "IntegrationIdIndex",
            KeyConditionExpression: "integrationId = :id",
            ExpressionAttributeValues: { ":id": integrationId },
            Limit: 1,
          }),
        ),
      ),
    );
    rows = results.map((r) => r.Items?.[0]);
  } catch (err) {
    console.error("agent-declared-integrations: lookup failed", err);
    throw new Error(INVALID_INTEGRATION_MESSAGE);
  }
  for (const row of rows) {
    const rowOrg = row?.orgId;
    if (!row || (rowOrg !== args.orgId && rowOrg !== ALL_ORGS)) {
      throw new Error(INVALID_INTEGRATION_MESSAGE);
    }
  }
}

/**
 * The descriptor keys to overlay so the stored declaration becomes `ids`:
 * the top-level `requiredPermissions` mirror and, when the descriptor has an
 * executable `config`, that config's `requiredPermissions`. Only the
 * `integrations` list changes; every other key stays as stored. A config kept
 * as a JSON string stays a string. A descriptor without a config gets none
 * created here.
 */
export function declaredIntegrationsPatch(
  descriptor: JsonObject,
  ids: string[],
): JsonObject {
  const mirror = isObject(descriptor.requiredPermissions)
    ? descriptor.requiredPermissions
    : {};
  const patch: JsonObject = {
    requiredPermissions: { ...mirror, integrations: ids },
  };
  const config = parseObject(descriptor.config);
  if (config) {
    const inConfig = isObject(config.requiredPermissions)
      ? config.requiredPermissions
      : mirror;
    const next = {
      ...config,
      requiredPermissions: { ...inConfig, integrations: ids },
    };
    patch.config =
      typeof descriptor.config === "string" ? JSON.stringify(next) : next;
  }
  return patch;
}

/**
 * The `requiredPermissions` the descriptor enforces: its config's when it has
 * one, else the top-level mirror. `undefined` when it declares none.
 */
export function storedRequiredPermissions(
  descriptor: JsonObject,
): JsonObject | undefined {
  const inConfig = parseObject(descriptor.config)?.requiredPermissions;
  if (isObject(inConfig)) return inConfig;
  return isObject(descriptor.requiredPermissions)
    ? descriptor.requiredPermissions
    : undefined;
}

/**
 * Put the descriptor's `requiredPermissions` into the config JSON the details
 * view receives, so the view shows what the brokers enforce and a save sends
 * it back (CIT-847). The record description can hold an older copy, and the
 * descriptor wins. Returns the input unchanged when the descriptor declares
 * none or the config is not a JSON object.
 */
export function overlayRequiredPermissions(
  configJson: string,
  descriptor: JsonObject,
): string {
  const declared = storedRequiredPermissions(descriptor);
  if (!declared) return configJson;
  const parsed = parseObject(configJson);
  if (!parsed) return configJson;
  return JSON.stringify({ ...parsed, requiredPermissions: declared });
}
