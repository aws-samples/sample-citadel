/**
 * Start pre-flight for a workflow's agents (CIT-863, decision D34 option A).
 *
 * A workflow can be PUBLISHED while one of its agents cannot run: the agent's
 * record names no code binding (`codeKey`, `codeSha256`), or, under strict
 * governance, its registry status is not APPROVED. Both are refused later, at
 * the first node dispatched: the worker fails closed on the missing binding in
 * every mode (arbiter/workerWrapper/index.py, `load_file_from_s3_into_tmp`),
 * and the step runner's dispatch gate refuses a status other than APPROVED
 * under strict (arbiter/governance/record_approval.py, `decide`). The node
 * error is only a class name, so the owner of the run learns neither which
 * agent nor what to do.
 *
 * `findUnrunnableAgents` applies the same two rules before the execution row
 * is written, so the start can be refused with the agents named and the fix
 * stated. It is advisory: the worker and the step runner stay the authority.
 * It therefore fails open, with a logged error, when the agents table or the
 * governance mode cannot be read, and it never lists an agent whose row it
 * cannot find (the worker owns that refusal).
 *
 * A seeded agent's name-keyed row is a thin pointer (`_canonicalRecordId`, the
 * status, no code binding); the worker follows it to the canonical row and
 * takes `codeKey` and `codeSha256` from there
 * (arbiter/workerWrapper/index.py, `load_config_from_dynamodb`). The
 * pre-flight does the same, and keeps the pointer's `registryStatus` and
 * `createdAt` for the approval decision, as the dispatch gate does.
 */
import { BatchGetCommand, DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { decideGrandfathered } from "../../utils/is-grandfathered";
import {
  resolveEffectiveAtForOrgName,
  resolveEnforcementModeForOrgName,
} from "../../utils/governance-flag";
import {
  AGENT_PREFLIGHT_KEY_ATTRIBUTE,
  AGENT_PREFLIGHT_READ_ATTRIBUTES,
} from "./workflow-agent-preflight-fields";
import { REGISTRY_STATUS_FIELD } from "../approval-cache-fields";

export {
  AGENT_PREFLIGHT_KEY_ATTRIBUTE,
  AGENT_PREFLIGHT_READ_ATTRIBUTES,
} from "./workflow-agent-preflight-fields";

export type AgentNeed = "code" | "approval";

export interface UnrunnableAgent {
  agentId: string;
  /** The agent's name, or its id when the row has none. */
  name: string;
  needs: AgentNeed[];
}

type AgentRow = Record<string, unknown>;

const BATCH_GET_LIMIT = 100;
const UNPROCESSED_RETRIES = 3;
const APPROVED = "APPROVED";
const NAME_LENGTH_CAP = 80;
const LISTED_AGENT_CAP = 10;
const CANONICAL_ATTRIBUTE = "_canonicalRecordId";

/** Distinct, non-empty node agent ids in node order; empty for a bad definition. */
function agentIdsOf(definition: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(definition);
  } catch {
    // A malformed definition is refused by the publish validator and the
    // worker; there is nothing to pre-flight.
    return [];
  }
  const nodes = (parsed as { nodes?: unknown })?.nodes;
  if (!Array.isArray(nodes)) return [];
  const ids: string[] = [];
  for (const node of nodes) {
    const agentId = (node as { agentId?: unknown })?.agentId;
    if (
      typeof agentId === "string" &&
      agentId !== "" &&
      !ids.includes(agentId)
    ) {
      ids.push(agentId);
    }
  }
  return ids;
}

/** Attributes that are reserved words or start with `_` need a placeholder. */
const PLACEHOLDERS: Record<string, string> = {
  name: "#n",
  _canonicalRecordId: "#c",
};

async function readAgentRows(
  docClient: DynamoDBDocumentClient,
  table: string,
  agentIds: string[],
  attributes: readonly string[],
): Promise<Map<string, AgentRow>> {
  const rows = new Map<string, AgentRow>();
  // A key attribute comes back only when the projection names it, and the
  // rows are indexed by it.
  const projected = [AGENT_PREFLIGHT_KEY_ATTRIBUTE, ...attributes];
  const names: Record<string, string> = {};
  for (const a of projected) {
    if (PLACEHOLDERS[a]) names[PLACEHOLDERS[a]] = a;
  }
  for (let i = 0; i < agentIds.length; i += BATCH_GET_LIMIT) {
    let keys: Array<Record<string, string>> | undefined = agentIds
      .slice(i, i + BATCH_GET_LIMIT)
      .map((agentId) => ({ [AGENT_PREFLIGHT_KEY_ATTRIBUTE]: agentId }));
    for (let attempt = 0; keys && keys.length > 0; attempt++) {
      if (attempt > UNPROCESSED_RETRIES) {
        throw new Error("agents table BatchGet left keys unprocessed");
      }
      const result = await docClient.send(
        new BatchGetCommand({
          RequestItems: {
            [table]: {
              Keys: keys,
              // DynamoDB rejects a placeholder the projection does not use.
              ...(Object.keys(names).length > 0
                ? { ExpressionAttributeNames: names }
                : {}),
              ProjectionExpression: projected
                .map((a) => PLACEHOLDERS[a] ?? a)
                .join(", "),
            },
          },
        }),
      );
      for (const item of result?.Responses?.[table] ?? []) {
        const id = item?.[AGENT_PREFLIGHT_KEY_ATTRIBUTE];
        if (typeof id === "string") rows.set(id, item);
      }
      keys = result?.UnprocessedKeys?.[table]?.Keys as
        Array<Record<string, string>> | undefined;
    }
  }
  return rows;
}

const BINDING_ATTRIBUTES = ["codeKey", "codeSha256"] as const;

/**
 * Follow each thin pointer that has no code binding of its own to the
 * canonical row it names, and take `codeKey` and `codeSha256` from there when
 * they are non-empty, as the worker does. Returns the ids of the pointers
 * whose canonical row was not found: the worker raises KeyError for those, so
 * their code binding is unknown and not judged here.
 */
async function followPointers(
  docClient: DynamoDBDocumentClient,
  table: string,
  rows: Map<string, AgentRow>,
): Promise<Set<string>> {
  const canonicalOf = new Map<string, string>();
  for (const [agentId, row] of rows) {
    const canonicalId = row[CANONICAL_ATTRIBUTE];
    if (
      typeof canonicalId === "string" &&
      canonicalId !== "" &&
      !hasCodeBinding(row)
    ) {
      canonicalOf.set(agentId, canonicalId);
    }
  }
  const unresolved = new Set<string>();
  if (canonicalOf.size === 0) return unresolved;

  const canonicalRows = await readAgentRows(
    docClient,
    table,
    [...new Set(canonicalOf.values())],
    BINDING_ATTRIBUTES,
  );
  for (const [agentId, canonicalId] of canonicalOf) {
    const canonical = canonicalRows.get(canonicalId);
    if (!canonical) {
      unresolved.add(agentId);
      continue;
    }
    const row = rows.get(agentId)!;
    for (const field of BINDING_ATTRIBUTES) {
      const value = canonical[field];
      if (typeof value === "string" && value !== "") row[field] = value;
    }
  }
  return unresolved;
}

/** The worker's test: both fields are non-empty strings. */
function hasCodeBinding(row: AgentRow): boolean {
  return (
    typeof row.codeKey === "string" &&
    row.codeKey !== "" &&
    typeof row.codeSha256 === "string" &&
    row.codeSha256 !== ""
  );
}

function displayName(row: AgentRow, agentId: string): string {
  const name = row.name;
  if (typeof name !== "string" || name.trim() === "") return agentId;
  // eslint-disable-next-line no-control-regex
  return name.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, NAME_LENGTH_CAP);
}

/**
 * Whether strict governance would refuse this row's status at dispatch: the
 * port of `decide` for the strict branch. An explicit status other than
 * APPROVED is never excused; a row with no status field is excused only when
 * it was created before a usable grandfathering cutoff.
 */
function strictRefusesStatus(
  row: AgentRow,
  effectiveAt: string | null,
): boolean {
  if (REGISTRY_STATUS_FIELD in row)
    return row[REGISTRY_STATUS_FIELD] !== APPROVED;
  const createdAt =
    typeof row.createdAt === "string" && row.createdAt !== ""
      ? row.createdAt
      : null;
  if (createdAt === null) return true;
  return !decideGrandfathered(createdAt, effectiveAt, "strict").grandfathered;
}

export async function findUnrunnableAgents(args: {
  docClient: DynamoDBDocumentClient;
  /** The workflow definition JSON text. */
  definition: string;
  /** The organisation NAME the execution is filed under (the tenancy key). */
  orgName: string;
}): Promise<UnrunnableAgent[]> {
  const table = process.env.AGENT_CONFIG_TABLE;
  const agentIds = agentIdsOf(args.definition);
  if (!table || agentIds.length === 0) return [];

  let rows: Map<string, AgentRow>;
  let unresolved: Set<string>;
  try {
    rows = await readAgentRows(
      args.docClient,
      table,
      agentIds,
      AGENT_PREFLIGHT_READ_ATTRIBUTES,
    );
    unresolved = await followPointers(args.docClient, table, rows);
  } catch (err) {
    console.error(
      "workflow-agent-preflight: agent rows could not be read; the worker decides",
      err,
    );
    return [];
  }

  // Only a row that is not APPROVED can need approval, so the governance
  // mode is read only then.
  const unapproved = agentIds.filter((id) => {
    const row = rows.get(id);
    return row !== undefined && row[REGISTRY_STATUS_FIELD] !== APPROVED;
  });
  let strict = false;
  let effectiveAt: string | null = null;
  if (unapproved.length > 0) {
    try {
      strict =
        (await resolveEnforcementModeForOrgName(args.orgName)) === "strict";
      if (strict) {
        effectiveAt = await resolveEffectiveAtForOrgName(args.orgName);
      }
    } catch (err) {
      console.error(
        "workflow-agent-preflight: governance mode could not be read; approval is left to the dispatch gate",
        err,
      );
    }
  }

  const found: UnrunnableAgent[] = [];
  for (const agentId of agentIds) {
    const row = rows.get(agentId);
    if (!row) continue;
    const needs: AgentNeed[] = [];
    if (!unresolved.has(agentId) && !hasCodeBinding(row)) needs.push("code");
    if (strict && strictRefusesStatus(row, effectiveAt)) needs.push("approval");
    if (needs.length > 0) {
      found.push({ agentId, name: displayName(row, agentId), needs });
    }
  }
  return found;
}

/**
 * The refusal text for a start: each listed agent with what it needs, then
 * what to do. Short enough for a console toast.
 */
export function describeUnrunnableAgents(agents: UnrunnableAgent[]): string {
  const total = agents.length;
  const listed = agents
    .slice(0, LISTED_AGENT_CAP)
    .map((a) => `${a.name} (needs ${a.needs.join(" and ")})`)
    .join("; ");
  const more =
    total > LISTED_AGENT_CAP ? `; and ${total - LISTED_AGENT_CAP} more` : "";
  const needsCode = agents.some((a) => a.needs.includes("code"));
  const needsApproval = agents.some((a) => a.needs.includes("approval"));

  const fixes: string[] = [];
  if (needsCode) {
    fixes.push(
      "To bind code, save the agent's code in its Code tab (the save returns the agent to DRAFT)",
    );
  }
  if (needsApproval || needsCode) {
    fixes.push(
      needsApproval
        ? "To approve, submit the agent for approval and have an admin approve it"
        : "Where governance requires approval, submit the agent again afterwards",
    );
  }
  const noun = total === 1 ? "agent" : "agents";
  return (
    `${total} ${noun} of this workflow cannot run, so it was not started: ` +
    `${listed}${more}. ${fixes.join(". ")}. Then start the workflow again.`
  );
}
