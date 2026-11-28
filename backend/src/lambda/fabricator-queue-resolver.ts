import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { AppSyncResolverEvent } from "aws-lambda";
import { extractOrgFromEvent } from "../utils/auth-event";
import { surfaceUnlessNotFound } from "../utils/sdk-error";

const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));

// Durable per-agent fabrication status table (citadel-fabrication-jobs-${env}).
// Read at call-time so unit tests can toggle it per case.
function getFabricationJobsTable(): string | undefined {
  return process.env.FABRICATION_JOBS_TABLE;
}

// Name of the org-scoped GSI (orgId PK / submittedAt SK) added to close the
// cross-tenant exposure this resolver previously had via an unfiltered Scan
// and a projectId Query with no org reconciliation. Must match the GSI name
// registered on FabricationJobsTable in backend-stack.ts.
const ORG_INDEX_NAME = "OrgIndex";

// Upper bound on rows returned per query so the queue view stays cheap
// regardless of table size.
const QUERY_LIMIT = 100;

type FabricationStatus = "PENDING" | "PROCESSING" | "COMPLETED" | "FAILED";

const VALID_FABRICATION_STATUSES: readonly FabricationStatus[] = [
  "PENDING",
  "PROCESSING",
  "COMPLETED",
  "FAILED",
];

/**
 * Validate a raw row status against the GraphQL enum. Rows the resolver
 * cannot attribute to a real lifecycle state (missing or unrecognized
 * status) normalize to terminal FAILED — never PENDING — so anomalous
 * all-time rows can't read as in-flight work and wedge the queue badge,
 * and unknown values never pass through verbatim as an invalid enum member.
 */
function normalizeStatus(status: string | undefined): FabricationStatus {
  return (VALID_FABRICATION_STATUSES as readonly string[]).includes(
    status ?? "",
  )
    ? (status as FabricationStatus)
    : "FAILED";
}

interface FabricationQueueItem {
  requestId: string;
  agentName: string;
  taskDescription: string;
  status: FabricationStatus;
  submittedAt: string;
  errorMessage?: string;
  metadata?: Record<string, unknown>;
}

/** Fabrication-jobs DynamoDB row slice this resolver reads. */
interface FabricationJobRow {
  agentUseId: string;
  agentName?: string;
  agentId?: string;
  taskDescription?: string;
  status?: string;
  submittedAt?: string;
  updatedAt?: string;
  errorMessage?: string;
  orchestrationId?: string;
  orgId?: string;
  [key: string]: unknown;
}

/**
 * Map a fabrication-jobs DynamoDB row to the GraphQL FabricationQueueItem the
 * frontend drawer already renders. agentUseId is the per-request key the UI
 * uses as requestId; orchestrationId + agentId travel in metadata.
 */
function mapRow(item: FabricationJobRow): FabricationQueueItem {
  return {
    requestId: item.agentUseId,
    agentName:
      item.agentName || item.agentId || item.agentUseId || "Unknown Agent",
    taskDescription: item.taskDescription || "No description",
    status: normalizeStatus(item.status),
    submittedAt:
      item.submittedAt || item.updatedAt || new Date(0).toISOString(),
    errorMessage: item.errorMessage,
    metadata: {
      orchestrationId: item.orchestrationId,
      agentId: item.agentId,
    },
  };
}

/**
 * Read the durable fabrication-jobs table as the source of truth for per-agent
 * fabrication status. Replaces the previous SQS ReceiveMessage approach, which
 * was unreliable and competed with the fabricator consumer for messages.
 *
 * SECURITY (cross-tenant exposure fix, design evidence bf4a13f2): rows are
 * stamped with a server-derived `orgId` at write time (all three writers —
 * arbiter, intake, direct-UI). This resolver ALWAYS queries the new
 * `OrgIndex` GSI (orgId PK / submittedAt SK) by the caller's own
 * server-derived org (`extractOrgFromEvent`) — never a client-suppliable
 * value, and never an unfiltered table Scan. When a projectId is supplied,
 * results are additionally filtered to that project's orchestrationId, but
 * ALWAYS from within the caller's own org-scoped result set — a caller can
 * never read another tenant's rows by guessing their projectId.
 *
 * Fails closed: if the caller's organization cannot be resolved, returns []
 * without issuing any query. Rows written before this fix carry no orgId
 * and so fall out of the org-scoped query; they age out via the table's
 * 7-day TTL (no backfill — see design evidence).
 *
 * When the table env var is unset returns []. SDK/IAM errors on the read
 * (AccessDenied, Throttling, missing table) are rethrown, not mapped to [],
 * so "no jobs" always means the query succeeded and found none.
 */
export const handler = async (
  event: AppSyncResolverEvent<{ projectId?: string }>,
): Promise<FabricationQueueItem[]> => {
  const table = getFabricationJobsTable();
  if (!table) {
    console.warn(
      "FABRICATION_JOBS_TABLE unset; returning empty fabricator queue",
    );
    return [];
  }

  const callerOrg = await extractOrgFromEvent(event);
  if (!callerOrg) {
    console.warn(
      "getFabricatorQueue: caller organization could not be resolved; failing closed",
    );
    return [];
  }

  const projectId = event.arguments?.projectId;

  try {
    const response = await docClient.send(
      new QueryCommand({
        TableName: table,
        IndexName: ORG_INDEX_NAME,
        KeyConditionExpression: "orgId = :orgId",
        ExpressionAttributeValues: { ":orgId": callerOrg },
        Limit: QUERY_LIMIT,
        ScanIndexForward: false,
      }),
    );
    let items = (response.Items || []) as FabricationJobRow[];

    if (projectId) {
      // Constrain to the requested project WITHIN the caller's own
      // org-scoped result set — never a raw orchestrationId lookup across
      // tenants (that was the original defect).
      items = items.filter((item) => item.orchestrationId === projectId);
    }

    const queueItems = items.map(mapRow);
    queueItems.sort((a, b) => (a.submittedAt < b.submittedAt ? 1 : -1));
    console.log(`Returning ${queueItems.length} fabrication queue items`);
    return queueItems;
  } catch (error) {
    // Class 1 (data-correctness): [] reads as "no jobs", so an SDK/IAM
    // failure must not be mapped to it. DynamoDB has no item-level
    // not-found error (an empty Items array is the not-found answer), so
    // the allowlist is empty and every error surfaces to the caller.
    surfaceUnlessNotFound(
      error,
      [],
      "getFabricatorQueue: fabrication-jobs read failed",
    );
    return [];
  }
};
