/**
 * Health Monitor Lambda
 *
 * EventBridge scheduled rule triggers this Lambda to periodically check
 * the health of all CONNECTED and ERROR data stores. Each store is tested
 * independently — one failure does not block others.
 *
 * Requirement references: 6.1–6.9, 10.3, 10.5, 10.6
 */

import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  ScanCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { STSClient } from "@aws-sdk/client-sts";
import {
  SecretsManagerClient,
  GetSecretValueCommand,
} from "@aws-sdk/client-secrets-manager";
import { getAdapter as getAdapterFromRegistry } from "./adapters/registry";
import { PolicyManager } from "../utils/policy-manager";
import { usesCrossAccountRole } from "../utils/arn-safety";

// --- Clients ---

const dynamodb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const stsClient = new STSClient({});
const secretsManager = new SecretsManagerClient({});

const DATASTORES_TABLE = process.env.DATASTORES_TABLE!;
const BATCH_SIZE = parseInt(process.env.HEALTH_CHECK_BATCH_SIZE || "10", 10);

// --- Types ---

export interface HealthCheckResult {
  dataStoreId: string;
  orgId: string;
  previousStatus: string;
  newStatus: string;
  errorMessage?: string;
  /**
   * Set when the store was not probed: the stored status is left as it is and
   * this is the reason (CIT-652).
   */
  notProbedReason?: string;
  /**
   * Set when the probe ran but its status was not written, because the store
   * was deleted or changed after the scan (CIT-871). `newStatus` is then the
   * scanned status, not what the probe found.
   */
  statusWriteSkipped?: boolean;
}

/**
 * CIT-652: the monitor does not take the customer-role hop: it runs on a
 * schedule with no caller. A store reachable only through a customer role in
 * another account is left unprobed, with its stored status unchanged.
 */
export const NOT_PROBED_CROSS_ACCOUNT = "not probed (cross-account)";

interface DataStoreItem {
  dataStoreId: string;
  orgId: string;
  type: string;
  status: string;
  config: string;
  errorMessage?: string | null;
  secretArn?: string;
  [key: string]: unknown;
}

interface AdapterLike {
  /**
   * Present on the registry adapters. A method other than IAM_ROLE means the
   * store authenticates with credentials kept in Secrets Manager and has no
   * scoped role (CIT-572). Test doubles without a spec use the scoped-role path.
   */
  spec?: { authentication: { method: string } };
  testConnection(
    config: Record<string, unknown>,
    credentials?: Record<string, unknown>,
  ): Promise<{ success: boolean; message: string }>;
}

type GetAdapterFn = (store: DataStoreItem) => AdapterLike;

/** Reads the credentials bag stored for a credential-backed data store. */
type GetStoredCredentialsFn = (
  store: DataStoreItem,
) => Promise<Record<string, unknown> | undefined>;

/**
 * Persists a probe result. Resolves `false` when the store was deleted or
 * changed after the scan and nothing was written (CIT-871); any other
 * resolution counts as written.
 */
type UpdateStoreFn = (
  dataStoreId: string,
  newStatus: string,
  errorMessage: string | null,
) => Promise<void | boolean>;

// --- Permission error detection ---

const PERMISSION_ERROR_NAMES = new Set([
  "AccessDenied",
  "AccessDeniedException",
  "UnauthorizedAccess",
  "Forbidden",
  "AuthorizationError",
]);

/**
 * Detect whether a failed testConnection result or thrown error is due to
 * insufficient Lambda IAM permissions rather than a genuine connectivity issue.
 * When the health monitor Lambda lacks permissions to reach a resource,
 * the store's status should be preserved (not flipped to ERROR).
 */
function isPermissionError(
  testResult?: { details?: Record<string, unknown>; message?: string },
  thrownError?: unknown,
): boolean {
  // Structural view of the thrown value — health checks re-throw AWS SDK
  // errors, so name/message are the fields of interest.
  const err = thrownError as { name?: string; message?: string } | undefined;
  if (testResult?.details?.isPermissionError) return true;
  if (
    testResult?.details?.errorName &&
    PERMISSION_ERROR_NAMES.has(testResult.details.errorName as string)
  )
    return true;
  if (err?.name && PERMISSION_ERROR_NAMES.has(err.name)) return true;
  // Heuristic: check message for common permission phrases
  const msg = (testResult?.message || err?.message || "").toLowerCase();
  if (
    msg.includes("access denied") ||
    msg.includes("not authorized") ||
    msg.includes("forbidden")
  )
    return true;
  // AWS SDK returns UnknownError when the caller has no permissions for the service at all
  const errorName = (
    (testResult?.details?.errorName as string | undefined) ||
    err?.name ||
    ""
  ).toLowerCase();
  if (errorName === "unknownerror") return true;
  return false;
}

/**
 * Whether the store's customer role is in another account. Uses the known
 * platform account, else asks STS once (GetCallerIdentity; no role is assumed).
 */
async function isCrossAccountStore(
  config: Record<string, unknown>,
  platformAccountId: string | undefined,
): Promise<boolean> {
  const accountId =
    platformAccountId ??
    (await new PolicyManager(undefined, stsClient).getAccountContext())
      .accountId;
  return usesCrossAccountRole(config, accountId);
}

// --- Testable core logic ---

/**
 * Process health checks for a list of data stores.
 *
 * This function is extracted from the Lambda handler to enable property-based
 * testing with mock adapters and update functions.
 *
 * @param stores - Data stores to check (should be CONNECTED or ERROR status)
 * @param getAdapterFn - Factory that returns an adapter for a given store
 * @param updateStoreFn - Function to persist status changes
 * @param batchSize - Number of stores to process in parallel (default 10)
 * @param getStoredCredentialsFn - Reads the stored credentials of a store whose
 *   adapter does not use IAM_ROLE auth (Snowflake, Databricks)
 * @param platformAccountId - The account the monitor runs in. When it is
 *   known, a cross-account store is recognised without any STS call; when it
 *   is not, one GetCallerIdentity answers it. A store whose
 *   config.crossAccountRoleArn is in another account is not probed: no role is
 *   assumed, the trust guard is not called, and its status is left unchanged.
 */
export async function processHealthChecks(
  stores: DataStoreItem[],
  getAdapterFn: GetAdapterFn,
  updateStoreFn: UpdateStoreFn,
  batchSize: number = 10,
  getStoredCredentialsFn?: GetStoredCredentialsFn,
  platformAccountId?: string,
): Promise<HealthCheckResult[]> {
  const results: HealthCheckResult[] = [];

  // Process in parallel batches (Req 10.6)
  for (let i = 0; i < stores.length; i += batchSize) {
    const batch = stores.slice(i, i + batchSize);

    const batchResults = await Promise.allSettled(
      batch.map(async (store) => {
        const previousStatus = store.status;
        const config =
          typeof store.config === "string"
            ? JSON.parse(store.config)
            : store.config;

        // Writes the probe result. When the store was deleted or changed after
        // the scan the write is skipped and the result keeps the scanned status.
        const persist = async (
          newStatus: string,
          errorMessage: string | null,
        ): Promise<HealthCheckResult> => {
          const written =
            (await updateStoreFn(
              store.dataStoreId,
              newStatus,
              errorMessage,
            )) !== false;
          const result: HealthCheckResult = written
            ? {
                dataStoreId: store.dataStoreId,
                orgId: store.orgId,
                previousStatus,
                newStatus,
                ...(errorMessage ? { errorMessage } : {}),
              }
            : {
                dataStoreId: store.dataStoreId,
                orgId: store.orgId,
                previousStatus,
                newStatus: previousStatus,
                statusWriteSkipped: true,
              };
          logHealthCheckResult(result);
          return result;
        };

        try {
          const adapter = getAdapterFn(store);

          // Credential-backed stores (spec method other than IAM_ROLE) have no
          // scoped role: probe them with the credentials kept in Secrets
          // Manager, the same split as dispatchCreds in datastore-resolver.ts.
          const authMethod = adapter.spec?.authentication.method;
          const credentialBacked =
            authMethod !== undefined && authMethod !== "IAM_ROLE";

          let scopedCreds: Record<string, unknown> | undefined;
          if (!credentialBacked) {
            if (
              config.crossAccountRoleArn &&
              (await isCrossAccountStore(config, platformAccountId))
            ) {
              const result: HealthCheckResult = {
                dataStoreId: store.dataStoreId,
                orgId: store.orgId,
                previousStatus,
                newStatus: previousStatus, // unchanged
                notProbedReason: NOT_PROBED_CROSS_ACCOUNT,
              };
              logHealthCheckResult(result);
              return result;
            }
            // Try to assume scoped role for this datastore via PolicyManager
            // (produces WeakSet-marked credentials that pass requireScopedCredentials)
            try {
              const policyManager = new PolicyManager(undefined, stsClient);
              const { accountId } = await policyManager.getAccountContext();
              // No session policy is passed here, so the probe session gets the full scoped-role permissions.
              scopedCreds = await policyManager.assumeScopedRole(
                store.dataStoreId,
                accountId,
                "datastore",
              );
            } catch (roleError: unknown) {
              // Role may not exist (e.g. CONNECT_EXISTING without scoped role) — fall through to default creds.
              // WARN so a missing grant or trust (AccessDenied) is visible in logs.
              console.log(
                JSON.stringify({
                  level: "WARN",
                  component: "HealthMonitor",
                  message: `No scoped role for ${store.dataStoreId}, using default creds`,
                  roleId: store.dataStoreId,
                  error:
                    roleError instanceof Error
                      ? roleError.name
                      : String(roleError),
                }),
              );
            }
          }

          const probeCreds = credentialBacked
            ? await getStoredCredentialsFn?.(store)
            : scopedCreds;
          const testResult = await adapter.testConnection(config, probeCreds);

          if (testResult.success) {
            // Connection healthy. From ERROR this is a recovery (Req 6.4); from
            // CONNECTED the write is idempotent and clears errorMessage.
            return await persist("CONNECTED", null);
          } else {
            // Connection failed — check if it's a permission error
            if (isPermissionError(testResult)) {
              // Permission error: preserve current status, don't mark as ERROR
              const result: HealthCheckResult = {
                dataStoreId: store.dataStoreId,
                orgId: store.orgId,
                previousStatus,
                newStatus: previousStatus, // unchanged
              };
              logHealthCheckResult(result);
              return result;
            }

            // Genuine connectivity failure (Req 6.3)
            return await persist("ERROR", testResult.message);
          }
        } catch (error: unknown) {
          // Check if the exception is a permission error
          if (isPermissionError(undefined, error)) {
            // Permission error: preserve current status
            const result: HealthCheckResult = {
              dataStoreId: store.dataStoreId,
              orgId: store.orgId,
              previousStatus,
              newStatus: previousStatus, // unchanged
            };
            logHealthCheckResult(result);
            return result;
          }

          // Adapter threw a genuine exception — treat as unhealthy (Req 10.3)
          const errorMessage =
            (error instanceof Error ? error.message : "") ||
            "Unknown error during health check";
          return await persist("ERROR", errorMessage);
        }
      }),
    );

    // Collect results from settled promises
    for (const settled of batchResults) {
      if (settled.status === "fulfilled") {
        results.push(settled.value);
      }
      // Rejected promises are swallowed — each store is independent (Req 6.8)
    }
  }

  return results;
}

// --- Structured logging (Req 10.5) ---

function logHealthCheckResult(result: HealthCheckResult): void {
  const level = result.statusWriteSkipped
    ? "INFO"
    : result.newStatus === "ERROR"
      ? "WARN"
      : result.notProbedReason
        ? "INFO"
        : result.previousStatus === "ERROR" && result.newStatus === "CONNECTED"
          ? "INFO"
          : "DEBUG";

  console.log(
    JSON.stringify({
      level,
      component: "HealthMonitor",
      dataStoreId: result.dataStoreId,
      orgId: result.orgId,
      previousStatus: result.previousStatus,
      newStatus: result.newStatus,
      errorMessage: result.errorMessage || null,
      notProbedReason: result.notProbedReason,
      ...(result.statusWriteSkipped
        ? {
            statusWriteSkipped: true,
            message:
              "Store deleted or changed since the scan; status not written",
          }
        : {}),
      timestamp: new Date().toISOString(),
    }),
  );
}

// --- Lambda handler ---

export async function handler(
  _event?: unknown,
  context?: { invokedFunctionArn?: string },
): Promise<void> {
  // The account the monitor runs in, from its own function ARN, so a
  // cross-account store is recognised without an STS call.
  const platformAccountId =
    context?.invokedFunctionArn?.split(":")[4] || undefined;

  console.log(
    JSON.stringify({
      level: "INFO",
      component: "HealthMonitor",
      message: "Starting health check run",
      batchSize: BATCH_SIZE,
      timestamp: new Date().toISOString(),
    }),
  );

  // 1. Query all stores with status CONNECTED or ERROR (Req 6.2, 6.9)
  const stores = await fetchCheckableStores();

  if (stores.length === 0) {
    console.log(
      JSON.stringify({
        level: "INFO",
        component: "HealthMonitor",
        message: "No stores to check",
        timestamp: new Date().toISOString(),
      }),
    );
    return;
  }

  // 2. Process health checks using the core logic. Each write is conditional
  // on the row still being the one the scan read (CIT-871).
  const scanned = new Map(stores.map((s) => [s.dataStoreId, s]));
  const results = await processHealthChecks(
    stores,
    (store) => getAdapterFromRegistry(store.type),
    (dataStoreId, newStatus, errorMessage) =>
      updateStoreInDynamo(
        dataStoreId,
        newStatus,
        errorMessage,
        scanned.get(dataStoreId),
      ),
    BATCH_SIZE,
    readStoredCredentials,
    platformAccountId,
  );
  const probed = results.filter((r) => !r.notProbedReason);

  console.log(
    JSON.stringify({
      level: "INFO",
      component: "HealthMonitor",
      message: "Health check run complete",
      totalChecked: probed.length,
      notProbed: results.length - probed.length,
      statusWriteSkipped: results.filter((r) => r.statusWriteSkipped).length,
      healthy: probed.filter(
        (r) => !r.statusWriteSkipped && r.newStatus === "CONNECTED",
      ).length,
      unhealthy: probed.filter(
        (r) => !r.statusWriteSkipped && r.newStatus === "ERROR",
      ).length,
      recovered: probed.filter(
        (r) =>
          !r.statusWriteSkipped &&
          r.previousStatus === "ERROR" &&
          r.newStatus === "CONNECTED",
      ).length,
      timestamp: new Date().toISOString(),
    }),
  );
}

// --- Secrets Manager helper ---

/**
 * Reads the credentials bag createDataStore stored for a credential-backed
 * data store. The ARN comes from the data store row, never from a request. A
 * store with no secretArn yields undefined, so the adapter reports the missing
 * credentials itself.
 */
async function readStoredCredentials(
  store: DataStoreItem,
): Promise<Record<string, unknown> | undefined> {
  if (!store.secretArn) return undefined;
  const result = await secretsManager.send(
    new GetSecretValueCommand({ SecretId: store.secretArn }),
  );
  return JSON.parse(result.SecretString || "{}");
}

// --- DynamoDB helpers ---

async function fetchCheckableStores(): Promise<DataStoreItem[]> {
  // Scan for stores with status CONNECTED or ERROR
  // Skip PROVISIONING, DELETING, CREATED (Req 6.9)
  const result = await dynamodb.send(
    new ScanCommand({
      TableName: DATASTORES_TABLE,
      FilterExpression: "#status IN (:connected, :error)",
      ExpressionAttributeNames: { "#status": "status" },
      ExpressionAttributeValues: {
        ":connected": "CONNECTED",
        ":error": "ERROR",
      },
    }),
  );

  return (result.Items || []) as DataStoreItem[];
}

/**
 * Writes a probe result, only if the row still exists and is the one the scan
 * read: same status and same `version`. Every admin write (update, connect,
 * disconnect) bumps `version`; the monitor's own writes do not, so a second
 * run changes only the status. A row without a `version` is matched by its
 * absence. Resolves `false`, writing nothing, when the condition fails
 * (CIT-871). Without a condition an UpdateItem re-creates a deleted store as a
 * row of dataStoreId, status and updatedAt. `attribute_exists(dataStoreId)`
 * states that intent; the status clause alone also fails on a missing row.
 */
async function updateStoreInDynamo(
  dataStoreId: string,
  newStatus: string,
  errorMessage: string | null,
  scannedStore: DataStoreItem | undefined,
): Promise<boolean> {
  // A store the scan did not return has no row to match: write nothing.
  if (!scannedStore) return false;

  const scannedVersion = scannedStore.version;
  const versionCondition =
    typeof scannedVersion === "number"
      ? "#version = :scannedVersion"
      : "attribute_not_exists(#version)";
  const condition = {
    ConditionExpression: `attribute_exists(dataStoreId) AND #status = :scannedStatus AND ${versionCondition}`,
    ExpressionAttributeNames: { "#status": "status", "#version": "version" },
    ExpressionAttributeValues: {
      ":scannedStatus": scannedStore.status,
      ...(typeof scannedVersion === "number"
        ? { ":scannedVersion": scannedVersion }
        : {}),
    },
  };

  try {
    await dynamodb.send(
      new UpdateCommand({
        TableName: DATASTORES_TABLE,
        Key: { dataStoreId },
        UpdateExpression: errorMessage
          ? "SET #status = :status, errorMessage = :errorMessage, updatedAt = :now"
          : "SET #status = :status, updatedAt = :now REMOVE errorMessage",
        ConditionExpression: condition.ConditionExpression,
        ExpressionAttributeNames: condition.ExpressionAttributeNames,
        ExpressionAttributeValues: {
          ...condition.ExpressionAttributeValues,
          ":status": newStatus,
          ":now": new Date().toISOString(),
          ...(errorMessage ? { ":errorMessage": errorMessage } : {}),
        },
      }),
    );
    return true;
  } catch (error: unknown) {
    if (
      error instanceof Error &&
      error.name === "ConditionalCheckFailedException"
    ) {
      return false;
    }
    throw error;
  }
}
