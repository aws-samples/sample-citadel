/**
 * Table-level steps of the deleteApp cascade (registry-agent-record-resolver).
 *
 * Kept apart from the resolver so each step can be read, and tested, on its
 * own. Every function takes the DynamoDB document client and table names as
 * arguments; none reads the environment.
 *
 * Row shapes in the AppsTable (single partition key `appId`, GroupIndex on
 * `groupId` + `sortId`; see utils/apps-table-meta.ts):
 *   - METADATA row: appId = <appId>,                 sortId = METADATA
 *   - API key rows: appId = <appId>#APIKEY#<keyId>,  sortId = APIKEY#<keyId>,
 *     groupId = APP#<appId>, status ACTIVE | REVOKED. A row holds a key hash,
 *     never the key itself; nothing here logs or returns the hash.
 */
import {
  DeleteCommand,
  GetCommand,
  QueryCommand,
  type DynamoDBDocumentClient,
} from "@aws-sdk/lib-dynamodb";

export const PUBLISHED_STATUS = "PUBLISHED";
const REVOKED_STATUS = "REVOKED";

/** GroupIndex pages read when listing an app's rows; more fails closed. */
const MAX_GROUP_PAGES = 10;
/** Workflows whose executions are checked for the in-flight warning. */
const MAX_WORKFLOWS_CHECKED = 25;
/** Newest executions read per workflow (one page, never paginated). */
const EXECUTIONS_PER_WORKFLOW = 50;
const TERMINAL_EXECUTION_STATUSES: ReadonlySet<string> = new Set([
  "completed",
  "failed",
  "cancelled",
]);

type Row = Record<string, unknown>;

export interface AppKeyRow {
  /** Partition key of the row: `<appId>#APIKEY#<keyId>`. */
  pk: string;
  keyId: string;
  status: unknown;
}

export interface AppRows {
  meta: Row | undefined;
  keyRows: AppKeyRow[];
}

/** Thrown when the app's stored publish state cannot be read. Fail closed. */
export class AppStateUnverifiableError extends Error {
  constructor(appId: string) {
    super(
      `Unable to verify the publish state of app ${appId}; delete refused. Try again.`,
    );
    this.name = "AppStateUnverifiableError";
  }
}

/**
 * Reads the METADATA row (consistent read) and every API key row of an app.
 * Any read error, or a key listing that does not finish within
 * MAX_GROUP_PAGES, throws AppStateUnverifiableError: a delete must never
 * proceed on state it could not see. An absent METADATA row is not an error.
 */
export async function loadAppRows(
  doc: DynamoDBDocumentClient,
  appsTable: string,
  appId: string,
): Promise<AppRows> {
  let meta: Row | undefined;
  const keyRows: AppKeyRow[] = [];
  try {
    const got = await doc.send(
      new GetCommand({
        TableName: appsTable,
        Key: { appId },
        ConsistentRead: true,
      }),
    );
    meta = got?.Item as Row | undefined;

    const prefix = `${appId}#APIKEY#`;
    let startKey: Record<string, unknown> | undefined;
    for (let page = 0; ; page++) {
      if (page >= MAX_GROUP_PAGES) {
        throw new Error("app row listing exceeded its page budget");
      }
      const result = await doc.send(
        new QueryCommand({
          TableName: appsTable,
          IndexName: "GroupIndex",
          KeyConditionExpression: "groupId = :gid",
          ExpressionAttributeValues: { ":gid": `APP#${appId}` },
          ...(startKey ? { ExclusiveStartKey: startKey } : {}),
        }),
      );
      for (const item of (result?.Items ?? []) as Row[]) {
        const pk = item.appId;
        if (typeof pk === "string" && pk.startsWith(prefix)) {
          keyRows.push({
            pk,
            keyId: pk.slice(prefix.length),
            status: item.status,
          });
        }
      }
      startKey = result?.LastEvaluatedKey as
        Record<string, unknown> | undefined;
      if (!startKey) break;
    }
  } catch (err) {
    console.error("deleteApp: could not read app rows", {
      appId,
      error: err instanceof Error ? err.message : String(err),
    });
    throw new AppStateUnverifiableError(appId);
  }
  return { meta, keyRows };
}

/**
 * Human-readable reasons the app still counts as published. Empty means it
 * is safe to delete. Any key row whose status is not REVOKED counts, so an
 * unrecognised status is refused rather than deleted.
 */
export function publishedSignals(
  rows: AppRows,
  manifestStatus: unknown,
): string[] {
  const signals: string[] = [];
  if (manifestStatus === PUBLISHED_STATUS) {
    signals.push("its manifest status is PUBLISHED");
  }
  if (rows.meta?.status === PUBLISHED_STATUS) {
    signals.push("its metadata status is PUBLISHED");
  }
  const apiId = rows.meta?.apiId;
  if (apiId !== undefined && apiId !== null && apiId !== "") {
    signals.push("an API Gateway endpoint is still attached");
  }
  const live = rows.keyRows.filter((k) => k.status !== REVOKED_STATUS).length;
  if (live > 0) {
    signals.push(`${live} API key${live === 1 ? " is" : "s are"} not revoked`);
  }
  return signals;
}

/**
 * Deletes the app's API key rows. Every row is deleted under a condition
 * (status REVOKED and the app's own groupId), so a key re-activated between
 * the read and the delete is never removed. Throws on the first failure: this
 * runs before the registry delete, and a retry re-reads what is left.
 */
export async function deleteRevokedKeyRows(
  doc: DynamoDBDocumentClient,
  appsTable: string,
  appId: string,
  keyRows: readonly AppKeyRow[],
): Promise<void> {
  for (const row of keyRows) {
    try {
      await doc.send(
        new DeleteCommand({
          TableName: appsTable,
          Key: { appId: row.pk },
          ConditionExpression: "#status = :revoked AND groupId = :gid",
          ExpressionAttributeNames: { "#status": "status" },
          ExpressionAttributeValues: {
            ":revoked": REVOKED_STATUS,
            ":gid": `APP#${appId}`,
          },
        }),
      );
    } catch (err) {
      console.error("deleteApp: could not remove an API key row", {
        appId,
        keyId: row.keyId,
        error: err instanceof Error ? err.message : String(err),
      });
      throw new Error(
        `Could not remove API key ${row.keyId} of app ${appId}; the app was not deleted. Try again.`,
      );
    }
  }
}

/**
 * Removes the agents-table projection row (key `agentId` = the app's id).
 * Runs after the registry delete, so it never throws: returns false and
 * leaves it to the caller to report a warning.
 */
export async function deleteAppProjectionRow(
  doc: DynamoDBDocumentClient,
  agentsTable: string,
  appId: string,
): Promise<boolean> {
  if (!agentsTable) {
    console.warn("deleteApp: AGENT_CONFIG_TABLE unset, projection row kept");
    return false;
  }
  try {
    await doc.send(
      new DeleteCommand({
        TableName: agentsTable,
        Key: { agentId: appId },
      }),
    );
    return true;
  } catch (err) {
    console.error("deleteApp: could not remove the agents-table row", {
      appId,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

export type RunningExecutions =
  { checked: true; running: number; partial: boolean } | { checked: false };

/**
 * Counts executions of the given workflows that are not in a terminal
 * status. Reads one page of the newest EXECUTIONS_PER_WORKFLOW executions per
 * workflow (WorkflowIndex, newest first) and at most MAX_WORKFLOWS_CHECKED
 * workflows, so the cost is bounded; `partial` says a bound was hit. Any
 * read error, or a missing table, yields `checked: false`: the result only
 * feeds a warning, never a refusal.
 */
export async function countRunningExecutions(
  doc: DynamoDBDocumentClient,
  executionsTable: string | undefined,
  workflowIds: readonly string[],
): Promise<RunningExecutions> {
  if (!executionsTable) return { checked: false };
  const ids = workflowIds.slice(0, MAX_WORKFLOWS_CHECKED);
  let partial = workflowIds.length > ids.length;
  try {
    const pages = await Promise.all(
      ids.map((workflowId) =>
        doc.send(
          new QueryCommand({
            TableName: executionsTable,
            IndexName: "WorkflowIndex",
            KeyConditionExpression: "workflowId = :workflowId",
            ExpressionAttributeValues: { ":workflowId": workflowId },
            ProjectionExpression: "executionId, #status",
            ExpressionAttributeNames: { "#status": "status" },
            ScanIndexForward: false,
            Limit: EXECUTIONS_PER_WORKFLOW,
          }),
        ),
      ),
    );
    let running = 0;
    for (const page of pages) {
      for (const item of (page?.Items ?? []) as Row[]) {
        if (!TERMINAL_EXECUTION_STATUSES.has(String(item.status))) running++;
      }
      if (page?.LastEvaluatedKey) partial = true;
    }
    return { checked: true, running, partial };
  } catch (err) {
    console.error("deleteApp: could not read executions", {
      error: err instanceof Error ? err.message : String(err),
    });
    return { checked: false };
  }
}

/** Warning text for a running-executions result, or undefined for none. */
export function runningExecutionsWarning(
  result: RunningExecutions,
): string | undefined {
  if (!result.checked) {
    return "Running executions of this app's workflows could not be checked.";
  }
  if (result.running > 0) {
    const n = result.running;
    const count = `${result.partial ? "At least " : ""}${n}`;
    return `${count} execution${n === 1 ? "" : "s"} of this app's workflows ${
      n === 1 ? "is" : "are"
    } still in progress and may fail now that the app is deleted.`;
  }
  return undefined;
}
