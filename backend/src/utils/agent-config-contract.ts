/**
 * Write-side contract for agent-cache rows.
 *
 * GraphQL `AgentConfig` declares `config: AWSJSON!` and `state: AgentState!`,
 * and the UI needs a non-blank name, so every writer of an agent-cache row
 * (registry-sync legacy/projection/GA, ensure-agent-config-rows, the backfill
 * script) must produce rows that satisfy those fields. This module is the one
 * place that rule lives.
 *
 * `canDeriveToolSchema` and `agentConfigProblem` port
 * arbiter/common/agent_config_contract.py rule for rule (same accepted shapes,
 * same depth cap) so the TypeScript writers and the supervisor agree on what a
 * usable config is. All functions are pure: they never throw or mutate input.
 */

/** Wrapper keys that hold the real input schema next to name/description. */
const INPUT_SCHEMA_KEYS = ["inputSchema", "input_schema"] as const;
/** Same nesting bound as the supervisor, so a malformed record cannot recurse. */
const MAX_SCHEMA_DEPTH = 4;

/** JSON text of an empty config object; the default for an unusable config. */
export const EMPTY_AGENT_CONFIG = "{}";

type PlainObject = Record<string, unknown>;

function isPlainObject(value: unknown): value is PlainObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function has(obj: PlainObject, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isObjectOrString(value: unknown): value is PlainObject | string {
  return typeof value === "string" || isPlainObject(value);
}

function isNonBlankString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * True when the supervisor can derive a tool input schema from `schema`.
 *
 * Accepted: `type: 'object'`; `properties` with no `type`; an OpenAPI/Swagger
 * document (`openapi`/`swagger`/`paths`); a `{function: {parameters}}`
 * wrapper; an `inputSchema`/`input_schema` wrapper; a `parameters` wrapper
 * with no `type`; or a string holding a JSON object of any of these. Every
 * wrapper's inner schema must itself be derivable.
 */
export function canDeriveToolSchema(schema: unknown, depth = 0): boolean {
  if (depth > MAX_SCHEMA_DEPTH) return false;
  if (typeof schema === "string") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(schema);
    } catch {
      return false;
    }
    if (!isPlainObject(parsed)) return false;
    return canDeriveToolSchema(parsed, depth + 1);
  }
  if (!isPlainObject(schema)) return false;

  const schemaType = schema.type ?? undefined;
  const fn = schema.function;
  if (
    isPlainObject(fn) &&
    (has(fn, "parameters") || schemaType === undefined)
  ) {
    const parameters = fn.parameters;
    if (!isObjectOrString(parameters)) return false;
    return canDeriveToolSchema(parameters, depth + 1);
  }
  if (schemaType !== "object") {
    for (const key of INPUT_SCHEMA_KEYS) {
      if (isObjectOrString(schema[key])) {
        return canDeriveToolSchema(schema[key], depth + 1);
      }
    }
  }
  if (schemaType !== undefined) return schemaType === "object";
  if (isPlainObject(schema.properties)) return true;
  if (
    has(schema, "openapi") ||
    has(schema, "swagger") ||
    has(schema, "paths")
  ) {
    return true;
  }
  if (isObjectOrString(schema.parameters)) {
    return canDeriveToolSchema(schema.parameters, depth + 1);
  }
  return false;
}

/** Why a config cannot become a supervisor tool, or `undefined` if it can. */
export function agentConfigProblem(
  name: unknown,
  description: unknown,
  schema: unknown,
): string | undefined {
  if (!isNonBlankString(name)) {
    return "name (agent_id) must be a non-empty string";
  }
  if (!isNonBlankString(description)) {
    return "description must be a non-empty string";
  }
  if (!canDeriveToolSchema(schema)) {
    return (
      "schema must be a JSON Schema object (type 'object'), or a shape the " +
      "supervisor can derive one from (OpenAPI document, function/" +
      "inputSchema/parameters wrapper)"
    );
  }
  return undefined;
}

/**
 * Parses a stored config into a plain object. Accepts an object or a string
 * holding a JSON object; anything else (absent, prose, array, scalar) is
 * `undefined`.
 */
export function parseAgentConfigObject(
  config: unknown,
): PlainObject | undefined {
  if (isPlainObject(config)) return config;
  if (typeof config !== "string") return undefined;
  try {
    const parsed: unknown = JSON.parse(config);
    return isPlainObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Names the parts of a projected agent config the supervisor needs to build a
 * tool (name, description, a derivable schema) that are missing or blank.
 * `["config"]` when the config is not an object; empty when it is complete.
 * `fallbackName` stands in for a blank `config.name` (the supervisor falls
 * back to the row's agentId the same way).
 */
export function missingAgentConfigParts(
  config: unknown,
  fallbackName?: string,
): string[] {
  if (!isPlainObject(config)) return ["config"];
  const missing: string[] = [];
  const name = isNonBlankString(config.name) ? config.name : fallbackName;
  if (!isNonBlankString(name)) missing.push("name");
  if (!isNonBlankString(config.description)) missing.push("description");
  if (!canDeriveToolSchema(config.schema)) missing.push("schema");
  return missing;
}

export type AgentCacheRowContractFields = {
  config: PlainObject | string;
  name: string;
  state: string;
  configStatus?: "complete" | "incomplete";
};

/**
 * Returns a copy of `item` that satisfies the GraphQL `AgentConfig` non-null
 * fields:
 *  - `config` is the object / JSON-object string the writer supplied, or
 *    `"{}"` when it is absent or not a JSON object (never `undefined`);
 *  - `name` falls back to `agentId` when blank;
 *  - `state` falls back to `"inactive"` when blank;
 *  - `configStatus` is `"incomplete"` when the config has any problem (or the
 *    writer already said so). A writer-set `"complete"` is kept as is; the
 *    field is never added otherwise.
 */
export function ensureAgentCacheRowContract<T extends object>(
  item: T,
): Omit<T, keyof AgentCacheRowContractFields> & AgentCacheRowContractFields {
  const row = item as Record<string, unknown>;
  const agentId = typeof row.agentId === "string" ? row.agentId : "";
  const name = isNonBlankString(row.name) ? row.name : agentId;
  const state = isNonBlankString(row.state) ? row.state : "inactive";

  const parsed = parseAgentConfigObject(row.config);
  const config: PlainObject | string =
    parsed === undefined
      ? EMPTY_AGENT_CONFIG
      : isPlainObject(row.config)
        ? row.config
        : (row.config as string);

  const incomplete =
    row.configStatus === "incomplete" ||
    missingAgentConfigParts(parsed, name).length > 0;

  const out: Record<string, unknown> = { ...row, config, name, state };
  if (incomplete) out.configStatus = "incomplete";
  return out as Omit<T, keyof AgentCacheRowContractFields> &
    AgentCacheRowContractFields;
}

/**
 * The rule PR #672 introduced for ensure-agent-config-rows, shared by every
 * writer that projects a registry record into the agents table: a row whose
 * config the supervisor cannot build a tool from (see
 * {@link missingAgentConfigParts}) is never `active`, whatever the record's
 * approval status. It becomes `state: "inactive"` with
 * `configStatus: "incomplete"` and one WARN naming the agent and what is
 * missing. A complete config is returned untouched.
 *
 * `missingAgentConfigParts` is called without a fallback name, so a config
 * whose own `name` is blank is incomplete, as in the supervisor.
 *
 * Returns a copy; never mutates `row`. `source` prefixes the WARN so the
 * log line identifies the writer.
 */
export function demoteIncompleteAgentConfig<
  T extends { config?: unknown; state?: string; configStatus?: string },
>(
  row: T,
  context: { source: string; agentId: string; registryStatus?: string },
): T {
  const missing = missingAgentConfigParts(parseAgentConfigObject(row.config));
  if (missing.length === 0) return row;
  console.warn(
    `${context.source}: incomplete agent config for "${context.agentId}", projecting inactive`,
    {
      agentId: context.agentId,
      registryStatus: context.registryStatus,
      missing,
    },
  );
  return { ...row, state: "inactive", configStatus: "incomplete" };
}
