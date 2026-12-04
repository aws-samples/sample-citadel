/**
 * agent-referrers.ts — finds the apps and workflows that still reference an
 * agent, so deleteAgentConfigRegistry can refuse with the referrer list
 * instead of leaving dangling bindings behind.
 *
 * Where references live (no reverse index exists):
 *   - apps: `manifest.agentBindings[].agentId` in the Registry record. The
 *     AppsTable metadata rows (OrgIndex) name the apps; each app's Registry
 *     record is read for its bindings.
 *   - workflows: `definition.nodes[].agentId` in the WorkflowsTable
 *     (OrgStatusIndex carries the full item).
 *
 * A binding may hold the Registry recordId or, for older bindings, the
 * agent's name, so both are matched.
 *
 * Scope: an agent in a normal organisation is looked up through that
 * organisation's index. An agent shared with ALL_ORGS, or one with no
 * organisation, can be bound from any organisation, so both tables are
 * scanned instead.
 *
 * Fail closed: a read that fails, a missing table name, or pagination past
 * MAX_LOOKUP_PAGES throws AgentReferrerLookupError. The caller must refuse
 * the delete, because a partial answer would permit it.
 */
import {
  DynamoDBDocumentClient,
  QueryCommand,
  ScanCommand,
} from "@aws-sdk/lib-dynamodb";
import type { RegistryRecord } from "../services/registry-service";
import { isSystemOrg } from "./org-constants";

/** Upper bound on pages read per table, so a lookup cannot run unbounded. */
export const MAX_LOOKUP_PAGES = 50;

/** Registry reads in flight at once while checking app bindings. */
const APP_READ_CONCURRENCY = 5;

/** Referrers named in a refusal message before the rest are counted. */
const MAX_LISTED_REFERRERS = 20;

const APP_META_SORT_VALUE = "METADATA";
const APP_META_KIND = "app";

export interface AgentReferrer {
  kind: "app" | "workflow";
  id: string;
  name?: string;
}

export class AgentReferrerLookupError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = "AgentReferrerLookupError";
    if (cause !== undefined) (this as { cause?: unknown }).cause = cause;
  }
}

export interface FindAgentReferrersInput {
  /** Registry recordId of the agent. */
  agentId: string;
  /** Agent name; older bindings may carry it instead of the id. */
  agentName?: string;
  /** Organisation of the agent record. */
  orgId: string | undefined;
  docClient: DynamoDBDocumentClient;
  /** Reads one app's Registry record; null when it does not exist. */
  getAppRecord: (appId: string) => Promise<RegistryRecord | null>;
}

type Item = Record<string, unknown>;

function requireTable(
  envName: "APPS_TABLE" | "WORKFLOWS_TABLE",
  value: string | undefined,
): string {
  if (!value) {
    throw new AgentReferrerLookupError(
      `${envName} is not configured, so references to the agent cannot be checked`,
    );
  }
  return value;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

function asObject(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
}

/** Reads every page of a Query or Scan, throwing past the page cap. */
async function readAllPages(
  what: string,
  send: (startKey: Record<string, unknown> | undefined) => Promise<{
    Items?: Item[];
    LastEvaluatedKey?: Record<string, unknown>;
  }>,
): Promise<Item[]> {
  const items: Item[] = [];
  let startKey: Record<string, unknown> | undefined;
  for (let page = 0; page < MAX_LOOKUP_PAGES; page++) {
    let result: Awaited<ReturnType<typeof send>>;
    try {
      result = await send(startKey);
    } catch (err) {
      throw new AgentReferrerLookupError(
        `could not read ${what}: ${err instanceof Error ? err.message : String(err)}`,
        err,
      );
    }
    if (result.Items) items.push(...result.Items);
    startKey = result.LastEvaluatedKey;
    if (!startKey) return items;
  }
  throw new AgentReferrerLookupError(
    `${what} has more than ${MAX_LOOKUP_PAGES} pages, so the lookup is incomplete`,
  );
}

const APP_KIND_FILTER =
  "attribute_not_exists(citadelKind) OR citadelKind = :app";

async function listAppRows(
  doc: DynamoDBDocumentClient,
  orgId: string | undefined,
): Promise<Item[]> {
  const table = requireTable("APPS_TABLE", process.env.APPS_TABLE);
  if (orgId && !isSystemOrg(orgId)) {
    return readAllPages("the apps table", (key) =>
      doc.send(
        new QueryCommand({
          TableName: table,
          IndexName: "OrgIndex",
          KeyConditionExpression: "orgId = :org",
          FilterExpression: APP_KIND_FILTER,
          ExpressionAttributeValues: { ":org": orgId, ":app": APP_META_KIND },
          ExclusiveStartKey: key,
        }),
      ),
    );
  }
  return readAllPages("the apps table", (key) =>
    doc.send(
      new ScanCommand({
        TableName: table,
        FilterExpression: `sortId = :meta AND (${APP_KIND_FILTER})`,
        ExpressionAttributeValues: {
          ":meta": APP_META_SORT_VALUE,
          ":app": APP_META_KIND,
        },
        ExclusiveStartKey: key,
      }),
    ),
  );
}

async function listWorkflowRows(
  doc: DynamoDBDocumentClient,
  orgId: string | undefined,
): Promise<Item[]> {
  const table = requireTable("WORKFLOWS_TABLE", process.env.WORKFLOWS_TABLE);
  if (orgId && !isSystemOrg(orgId)) {
    return readAllPages("the workflows table", (key) =>
      doc.send(
        new QueryCommand({
          TableName: table,
          IndexName: "OrgStatusIndex",
          KeyConditionExpression: "orgId = :org",
          ExpressionAttributeValues: { ":org": orgId },
          ExclusiveStartKey: key,
        }),
      ),
    );
  }
  return readAllPages("the workflows table", (key) =>
    doc.send(new ScanCommand({ TableName: table, ExclusiveStartKey: key })),
  );
}

function bindingsOf(record: RegistryRecord): unknown[] {
  const raw = record.customDescriptorContent;
  if (!raw) return [];
  let descriptor: unknown;
  try {
    descriptor = JSON.parse(raw);
  } catch {
    // intentional-empty-catch: an unreadable descriptor holds no bindings,
    // the same reading readManifest gives it.
    return [];
  }
  const bindings = asObject(asObject(descriptor)?.manifest)?.agentBindings;
  return Array.isArray(bindings) ? bindings : [];
}

function workflowNodes(definition: unknown): unknown[] {
  let parsed = definition;
  if (typeof definition === "string") {
    try {
      parsed = JSON.parse(definition);
    } catch {
      // intentional-empty-catch: a malformed definition cannot be saved or
      // published (validateDefinitionStructure), so it holds no live nodes.
      return [];
    }
  }
  const nodes = asObject(parsed)?.nodes;
  return Array.isArray(nodes) ? nodes : [];
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    },
  );
  await Promise.all(workers);
  return out;
}

/**
 * Returns every app and workflow that references the agent. Throws
 * AgentReferrerLookupError when the answer cannot be established in full.
 */
export async function findAgentReferrers(
  input: FindAgentReferrersInput,
): Promise<AgentReferrer[]> {
  const ids = new Set<string>([input.agentId]);
  if (input.agentName) ids.add(input.agentName);
  const refersToAgent = (candidate: unknown): boolean => {
    const id = str(asObject(candidate)?.agentId);
    return id !== undefined && ids.has(id);
  };

  const [appRows, workflowRows] = await Promise.all([
    listAppRows(input.docClient, input.orgId),
    listWorkflowRows(input.docClient, input.orgId),
  ]);

  const referrers: AgentReferrer[] = [];

  const appChecks = await mapWithConcurrency(
    appRows.filter((row) => str(row.appId) !== undefined),
    APP_READ_CONCURRENCY,
    async (row): Promise<AgentReferrer | undefined> => {
      const appId = row.appId as string;
      let record: RegistryRecord | null;
      try {
        record = await input.getAppRecord(appId);
      } catch (err) {
        throw new AgentReferrerLookupError(
          `could not read app ${appId}: ${err instanceof Error ? err.message : String(err)}`,
          err,
        );
      }
      // A metadata row with no Registry record binds nothing.
      if (!record) return undefined;
      return bindingsOf(record).some(refersToAgent)
        ? { kind: "app", id: appId, ...nameOf(row.name) }
        : undefined;
    },
  );
  for (const hit of appChecks) if (hit) referrers.push(hit);

  for (const row of workflowRows) {
    const workflowId = str(row.workflowId);
    if (!workflowId) continue;
    if (workflowNodes(row.definition).some(refersToAgent)) {
      referrers.push({ kind: "workflow", id: workflowId, ...nameOf(row.name) });
    }
  }
  return referrers;
}

function nameOf(v: unknown): { name?: string } {
  const name = str(v);
  return name ? { name } : {};
}

/** Human-readable list of referrers for a refusal message. */
export function describeReferrers(referrers: readonly AgentReferrer[]): string {
  const shown = referrers
    .slice(0, MAX_LISTED_REFERRERS)
    .map((r) =>
      r.name ? `${r.kind} "${r.name}" (${r.id})` : `${r.kind} ${r.id}`,
    );
  const left = referrers.length - shown.length;
  return left > 0 ? `${shown.join(", ")}, and ${left} more` : shown.join(", ");
}
