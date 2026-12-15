import { AppSyncResolverEvent } from "aws-lambda";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  PutCommand,
  GetCommand,
  UpdateCommand,
  DeleteCommand,
  QueryCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  SecretsManagerClient,
  CreateSecretCommand,
  GetSecretValueCommand,
  DeleteSecretCommand,
} from "@aws-sdk/client-secrets-manager";
import { v4 as uuidv4 } from "uuid";
import { getAdapter } from "./adapters/registry";
import { AuthenticationMethod, type ConnectorAdapter } from "../adapters/base";
import { PolicyManager, type ScopedCredentials } from "../utils/policy-manager";
import type { RoleTagInput } from "../utils/policy-manager";
import { getDataStoreOperations } from "../utils/operations-registry";
import { extractOrgFromEvent, isAdminFromEvent } from "../utils/auth-event";
import { assertRowOrg } from "../utils/row-org-access";
import { auditCrossOrg } from "../utils/platform-admin-audit";
import {
  ConflictError,
  PermissionError,
  ResourceNotFoundError,
  ValidationError,
} from "./adapters/errors";
import {
  assumeStoreScopedRole,
  datastoreTrust,
  isStrictConfigRefusal,
  isTrustRefusal,
  validateAnalysisRoleOnUpdate,
  validateCrossAccountConfig,
} from "./datastore-cross-account";
import { computeTrustPath } from "../utils/trust-path";
import { rejectClientExternalId } from "../utils/external-id";
import { writeAuditRow } from "../utils/governance-ledger-writer";
import { SECRET_FIELD_KEYS } from "../utils/secret-field-keys";
import {
  MAX_JSON_STRING_UNWRAP_DEPTH,
  MAX_REDACT_DEPTH,
  redactJsonEncodedString,
} from "../utils/redact-json-string";
import { redactSecrets } from "../utils/secret-patterns";
import { redactPII } from "../utils/redact-pii";
import { parseProvisioningTags } from "../utils/tag-policy";
import { provisionerRoleTags } from "../utils/provisioner-role";
import {
  readTwinBucket,
  readTwinPolicies,
  readTwinResourceId,
  readTwinTags,
  readTwinTarget,
} from "../utils/ds-read-twin";
import { enforceTagPolicy } from "./tag-policy-check";
import { assertWriteAllowed, type WriteAction } from "../utils/write-gate";

// --- Clients ---

const dynamodb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const secretsManager = new SecretsManagerClient({});
const policyManager = new PolicyManager();

const DATASTORES_TABLE = process.env.DATASTORES_TABLE!;
const HEALTH_MONITOR_ROLE_PARAM = process.env.HEALTH_MONITOR_ROLE_PARAM || "";

// Lazy-loaded health monitor role ARN from SSM
let _healthMonitorRoleArn: string | null = null;
async function getAdditionalTrustedPrincipals(): Promise<string[]> {
  if (!HEALTH_MONITOR_ROLE_PARAM) return [];
  if (_healthMonitorRoleArn !== null)
    return _healthMonitorRoleArn ? [_healthMonitorRoleArn] : [];
  try {
    const { SSMClient, GetParameterCommand } =
      await import("@aws-sdk/client-ssm");
    const ssm = new SSMClient({});
    const result = await ssm.send(
      new GetParameterCommand({ Name: HEALTH_MONITOR_ROLE_PARAM }),
    );
    _healthMonitorRoleArn = result.Parameter?.Value || "";
  } catch {
    _healthMonitorRoleArn = "";
  }
  return _healthMonitorRoleArn ? [_healthMonitorRoleArn] : [];
}

// --- Read-only twin role of an S3 data store (CIT-787, part 2) ---
//
// `citadel-ds-ro-<id>` grants s3:GetObject on the store's bucket and trusts
// this function's role and the cap-docparse broker's role (named by an SSM
// parameter the arbiter stack writes). The cap-docparse broker assumes it, with
// a session policy for one object, to read a document for an agent. The twin
// is an addition to the store, never a condition of it: a failure to make,
// change or delete one is logged and does not fail the store operation. A store
// without a twin is simply not readable by the broker (it fails closed), and
// scripts/backfill-datastore-read-twins.ts makes the missing ones.

const BROKER_ROLE_ARN_RE = /^arn:aws:iam::(\d{12}):role\/[\w+=,.@/-]+$/;

/**
 * The broker's role ARN from SSM, or undefined when it is not configured, not
 * (yet) written or not a role of this account. Read every time, never cached: a
 * miss before the arbiter stack is deployed must not stick to a warm function.
 */
async function getDocparseBrokerRoleArn(
  accountId: string,
): Promise<string | undefined> {
  const name = process.env.DOCPARSE_BROKER_ROLE_PARAM;
  if (!name) return undefined;
  try {
    const { SSMClient, GetParameterCommand } =
      await import("@aws-sdk/client-ssm");
    const result = await new SSMClient({}).send(
      new GetParameterCommand({ Name: name }),
    );
    const value = result.Parameter?.Value?.trim();
    const role = value ? BROKER_ROLE_ARN_RE.exec(value) : null;
    return role && role[1] === accountId ? value : undefined;
  } catch (err) {
    console.warn("read twin: broker role parameter not readable", {
      name,
      err,
    });
    return undefined;
  }
}

/**
 * Makes or refreshes the read-only twin of an S3 store from its config: the
 * policy follows the bucket, the trust is set when the role is created. Never
 * throws.
 */
async function syncReadTwin(args: {
  dataStoreId: string;
  orgId: string | undefined;
  type: unknown;
  config: unknown;
  /** Looked up when the caller does not have it already. */
  accountId?: string;
  tags?: Record<string, string>;
}): Promise<void> {
  const { dataStoreId, orgId, type, config, tags } = args;
  try {
    const target = readTwinTarget(type, config);
    if (!target) return;
    const accountId =
      args.accountId ?? (await policyManager.getAccountContext()).accountId;
    const broker = await getDocparseBrokerRoleArn(accountId);
    if (!broker) return;
    await policyManager.ensureRole(
      readTwinResourceId(dataStoreId),
      readTwinPolicies(target.bucket),
      accountId,
      "datastore",
      undefined,
      [broker],
      undefined,
      { orgId, agentId: dataStoreId, tags: readTwinTags(tags) },
    );
  } catch (err) {
    console.error("read twin: could not make or update the twin role", {
      dataStoreId,
      err,
    });
  }
}

/** Deletes the twin of an S3 store (it may exist whatever the SSM parameter says). Never throws. */
async function removeReadTwin(
  dataStoreId: string,
  type: unknown,
): Promise<void> {
  if (type !== "S3") return;
  try {
    await policyManager.deleteRole(
      readTwinResourceId(dataStoreId),
      "datastore",
    );
  } catch (err) {
    console.warn("read twin: could not delete the twin role", {
      dataStoreId,
      err,
    });
  }
}

/**
 * Resource id of the transient provisioner role for a datastore (CIT-585).
 * PolicyManager names it `citadel-ds-prov-<dataStoreId>`: inside the datastore
 * role family (so the datastore permissions boundary and the existing
 * citadel-ds-* IAM grants apply) but distinct from the tenant-assumable
 * `citadel-ds-<dataStoreId>` role.
 */
function provisionerResourceId(dataStoreId: string): string {
  return `prov-${dataStoreId}`;
}

// --- Types ---

interface AppSyncEventIdentity {
  username?: string;
  sub?: string;
}

/** Create-mutation input (validated at runtime; config/credentials AWSJSON). */
interface CreateDataStoreInput {
  orgId: string;
  name: string;
  type: string;
  category: string;
  provisionMode: string;
  description?: string;
  config: string | Record<string, unknown>;
  credentials?: string | Record<string, unknown>;
  usage?: string;
  clientRequestToken?: string;
  /** User-supplied resource tags (CIT-042), AWSJSON. */
  tags?: unknown;
}

/** Update-mutation input; only provided fields are written. */
interface UpdateDataStoreInput {
  dataStoreId: string;
  version: number;
  name?: string;
  description?: string;
  config?: string | Record<string, unknown>;
  usage?: string;
}

/**
 * Config keys that name the AWS resource a datastore owns. They are fixed
 * when the datastore is created: deleteDataStore deprovisions the resource
 * these keys name, so letting a tenant rewrite them would let them point a
 * delete at someone else's resource.
 */
const IMMUTABLE_RESOURCE_CONFIG_KEYS = [
  "tableName",
  "dbInstanceIdentifier",
  // CIT-456: the other AWS types that name an existing resource. Re-pointing
  // one of these would move the datastore (and its role grant) to a resource
  // that was never preflighted.
  "dbClusterIdentifier",
  "clusterIdentifier",
  "cacheClusterId",
  "databaseName",
  "keyspaceName",
  "collectionName",
  "collectionId",
  "featureGroupName",
  "tableBucketARN",
  "tableBucketName",
] as const;

/**
 * Pin the immutable resource keys of an updated config to the recorded
 * values: a key omitted from the new config keeps its recorded value, a key
 * present with a different value is rejected.
 */
function pinImmutableResourceKeys(
  recorded: Record<string, unknown>,
  updated: Record<string, unknown>,
): void {
  for (const key of IMMUTABLE_RESOURCE_CONFIG_KEYS) {
    const recordedValue = recorded[key];
    if (recordedValue === undefined) continue;
    if (updated[key] === undefined) {
      updated[key] = recordedValue;
    } else if (updated[key] !== recordedValue) {
      throw new ValidationError(
        `Config field "${key}" cannot be changed after the data store is created`,
      );
    }
  }
}

/**
 * CIT-807: the endpoint fields of a store whose adapter sends the stored
 * credential to the address its config names. They are fixed when the store
 * is created, so an update cannot aim the stored token or password at a server
 * the caller runs. Changing one means deleting the data store and creating it
 * again, as for `crossAccountRoleArn` (CIT-652).
 */
const ENDPOINT_CONFIG_KEYS: Record<string, readonly string[]> = {
  DATABRICKS: ["host", "httpPath"],
  SNOWFLAKE: ["accountIdentifier", "warehouse", "database"],
};
const EXTERNAL_ENDPOINT_CONFIG_KEYS = ["host", "port", "baseUrl"] as const;
/** Keys whose value is a host name: compared without case and padding. */
const HOST_VALUED_KEYS = new Set(["host", "accountIdentifier"]);

function endpointKeysFor(type: string): readonly string[] {
  if (type.startsWith("EXTERNAL_")) return EXTERNAL_ENDPOINT_CONFIG_KEYS;
  return ENDPOINT_CONFIG_KEYS[type] ?? [];
}

/**
 * Pin the endpoint keys of an updated config to the recorded values: an
 * omitted key keeps its recorded value, a key present with a different value
 * is rejected. A host that differs only in case or padding is the same host
 * and keeps the recorded spelling; a trailing dot is a different value.
 */
function pinEndpointKeys(
  recorded: Record<string, unknown>,
  updated: Record<string, unknown>,
  type: string,
): void {
  const canonical = (key: string, value: unknown): string => {
    const text = String(value).trim();
    return HOST_VALUED_KEYS.has(key) ? text.toLowerCase() : text;
  };
  for (const key of endpointKeysFor(type)) {
    const recordedValue = recorded[key];
    if (recordedValue === undefined) continue;
    if (updated[key] === undefined) {
      updated[key] = recordedValue;
    } else if (
      updated[key] === null ||
      canonical(key, updated[key]) !== canonical(key, recordedValue)
    ) {
      throw new ValidationError(
        `Config field "${key}" cannot be changed after the data store is created. ` +
          "To use a different endpoint, delete the data store and create it again.",
      );
    } else {
      updated[key] = recordedValue;
    }
  }
}

/**
 * CIT-652: `config.crossAccountRoleArn` is fixed when the data store is
 * created. Delete, disconnect and connect act through that role, and an update
 * is not validated against it, so changing, adding or removing it would
 * redirect (or drop) the customer-role hop of a stored record. Changing the
 * role means deleting the data store and creating it again.
 */
function pinCrossAccountRole(
  recorded: Record<string, unknown>,
  updated: Record<string, unknown>,
): void {
  const normalise = (value: unknown): unknown =>
    value === undefined || value === null || value === "" ? undefined : value;
  if (
    normalise(recorded.crossAccountRoleArn) !==
    normalise(updated.crossAccountRoleArn)
  ) {
    throw new ValidationError(
      'Config field "crossAccountRoleArn" cannot be set, changed or removed after the data store is created. ' +
        "To use a different role, delete the data store and create it again.",
    );
  }
}

/** Merged view of every argument this resolver's fields receive. */
interface DataStoreResolverArguments {
  orgId: string;
  category?: string;
  dataStoreId: string;
  usage?: string;
  input: CreateDataStoreInput & UpdateDataStoreInput;
}

/** DynamoDB data-store row slice this resolver reads. */
interface DataStoreRecord {
  dataStoreId: string;
  type: string;
  config: string | Record<string, unknown>;
  version: number;
  provisionMode?: string;
  secretArn?: string;
  status?: string;
  usage?: string;
  orgId?: string;
  [key: string]: unknown;
}

interface AppSyncEvent extends Omit<
  AppSyncResolverEvent<DataStoreResolverArguments>,
  "identity"
> {
  identity?: AppSyncEventIdentity;
}

// --- Secret-field utilities ---

export { MAX_JSON_STRING_UNWRAP_DEPTH, MAX_REDACT_DEPTH };

const REDACTED_MARKER = "[REDACTED]";

/**
 * SECRET_FIELD_KEYS lower-cased, plus "credentials". Key matching ignores
 * case, so `Password`, `APIKEY` and `Credentials` are redacted too.
 */
const REDACT_KEYS_LOWER: ReadonlySet<string> = new Set([
  ...[...SECRET_FIELD_KEYS].map((k) => k.toLowerCase()),
  "credentials",
]);

/**
 * Deep-redact any key that appears in SECRET_FIELD_KEYS (or is exactly
 * "credentials") anywhere in a nested payload, including JSON-encoded
 * string values. Used for sanitising log output. Never throws: input nested
 * deeper than MAX_REDACT_DEPTH, or any value that raises while being walked,
 * is replaced with the redaction marker.
 */
export function deepRedactSecrets(obj: unknown): unknown {
  try {
    return redactAtDepth(obj, 0);
  } catch {
    // Fail closed: e.g. a throwing getter or proxy in the event.
    return REDACTED_MARKER;
  }
}

function redactAtDepth(obj: unknown, depth: number): unknown {
  if (obj === null || obj === undefined) return obj;
  if (depth > MAX_REDACT_DEPTH) {
    return typeof obj === "object" || typeof obj === "string"
      ? REDACTED_MARKER
      : obj;
  }
  if (typeof obj === "string") {
    return (
      redactJsonEncodedString(obj, depth, redactAtDepth, REDACTED_MARKER) ?? obj
    );
  }
  if (Array.isArray(obj)) return obj.map((v) => redactAtDepth(v, depth + 1));
  if (typeof obj === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
      const redactedValue = REDACT_KEYS_LOWER.has(key.toLowerCase())
        ? REDACTED_MARKER
        : redactAtDepth(value, depth + 1);
      Object.defineProperty(result, key, {
        value: redactedValue,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return result;
  }
  return obj;
}

/**
 * Boundary rule: reject any SECRET_FIELD_KEYS found inside a config object.
 * Throws a clear ValidationError directing the caller to use the credentials
 * bag instead.
 */
function rejectSecretsInConfig(
  config: Record<string, unknown>,
  context: string,
): void {
  const leaked = Object.keys(config).filter((k) => SECRET_FIELD_KEYS.has(k));
  if (leaked.length > 0) {
    throw new ValidationError(
      `Secret-like fields must be submitted in 'credentials', not 'config' ` +
        `(${context}): ${leaked.join(", ")}. ` +
        `Update your client to route these fields into the credentials bag.`,
    );
  }
}

// --- Handler ---

/**
 * Fail-closed resolution of the org a read-path query should be scoped to
 * (finding f0ce2b00, high). Mirrors the `requireCallerOrg` pattern in
 * user-management-resolver.ts, adapted for an explicit client-supplied
 * `orgId` argument rather than a row lookup:
 *
 *   - Admin (explicit `isAdminFromEvent` check): use the supplied argument
 *     as-is — admins may still query any org on request.
 *   - Non-admin: use ONLY the caller's own server-derived org
 *     (extractOrgFromEvent); the argument is never consulted.
 *   - Unresolved effective org (non-admin with no resolvable
 *     `custom:organization` claim — reachable, since adminCreateUser never
 *     sets that attribute, finding cbbc3be1): DENY via PermissionError.
 *
 * The prior shape (`callerOrgId || event.arguments.orgId`) coerced an
 * unresolvable caller org into the client-supplied argument instead of
 * denying — inverting the trust direction. Never reintroduce that `||`
 * fallback; see the `no-caller-org-fallback-idiom` guard test.
 *
 * The denial message intentionally does not confirm or deny whether the
 * requested org exists.
 */
async function requireEffectiveOrgId(event: AppSyncEvent): Promise<string> {
  if (isAdminFromEvent(event)) {
    auditCrossOrg(
      event,
      "datastore-resolver#requireEffectiveOrgId",
      "read",
      event.arguments.orgId,
    );
    return event.arguments.orgId;
  }
  const callerOrgId = await extractOrgFromEvent(event);
  if (!callerOrgId) {
    throw new PermissionError(
      "Access denied: no organization is provisioned for your account. Contact an administrator.",
    );
  }
  return callerOrgId;
}

/** Mutation fields behind the role gate, and the action each one needs. */
const DATASTORE_WRITE_ACTIONS: ReadonlyMap<string, WriteAction> = new Map([
  ["createDataStore", "create"],
  ["updateDataStore", "update"],
  ["deleteDataStore", "delete"],
  ["connectDataStore", "connect"],
  ["disconnectDataStore", "disconnect"],
  ["testDataStoreConnection", "test"],
]);

export async function handler(event: AppSyncEvent) {
  const sanitizedEvent = deepRedactSecrets(event);
  console.log(
    "DataStore resolver event:",
    JSON.stringify(sanitizedEvent, null, 2),
  );

  const { fieldName } = event.info;

  try {
    // Role gate (utils/write-gate.ts, "datastore" kind): the grants
    // integration-resolver applies to integration writes. registry:create
    // creates; registry:update updates, deletes, connects, disconnects and
    // tests (there is no registry:delete grant). architect and admin hold
    // them. Runs before any org lookup, Secrets Manager, IAM or DynamoDB
    // access. Staged by the role-gate mode: shadow and permissive log and
    // proceed, strict throws.
    const gatedAction = DATASTORE_WRITE_ACTIONS.get(fieldName);
    if (gatedAction) {
      await assertWriteAllowed("datastore", event, { action: gatedAction });
    }

    switch (fieldName) {
      case "listDataStores": {
        // Org scoping (finding f0ce2b00, high): fail closed, mirroring
        // requireCallerOrg in user-management-resolver.ts. An admin uses the
        // supplied argument explicitly; a non-admin uses ONLY their own
        // resolved org; an unresolved effective org is a hard denial — it
        // must never fall through to the client-supplied orgId argument
        // (the prior `callerOrgId || event.arguments.orgId` coercion did
        // exactly that, handing a caller with no org claim any tenant's
        // rows on request).
        const effectiveOrgId = await requireEffectiveOrgId(event);
        return await listDataStores(effectiveOrgId, event.arguments.category);
      }
      case "getDataStore":
        return await getDataStoreGuarded(event.arguments.dataStoreId, event);
      case "getDataStoreStats": {
        // Org scoping (finding f0ce2b00, high): same fail-closed gate as
        // listDataStores above.
        const effectiveOrgId = await requireEffectiveOrgId(event);
        return await getDataStoreStats(effectiveOrgId);
      }
      case "createDataStore":
        return await createDataStore(
          event.arguments.input,
          event.identity?.username || "system",
          event,
        );
      case "updateDataStore":
        return await updateDataStore(event.arguments.input, event);
      case "deleteDataStore":
        return await deleteDataStore(event.arguments.dataStoreId, event);
      case "connectDataStore":
        return await connectDataStore(event.arguments.dataStoreId, event);
      case "disconnectDataStore":
        return await disconnectDataStore(event.arguments.dataStoreId, event);
      case "testDataStoreConnection":
        return await testDataStoreConnection(
          event.arguments.dataStoreId,
          event,
        );
      case "listAvailableDataSources": {
        // Org scoping (finding f0ce2b00, high): same fail-closed gate as
        // listDataStores/getDataStoreStats above.
        const effectiveOrgId = await requireEffectiveOrgId(event);
        return await listAvailableDataSources(
          effectiveOrgId,
          event.arguments.usage,
        );
      }
      default:
        throw new Error(`Unknown field: ${fieldName}`);
    }
  } catch (error: unknown) {
    console.error("DataStore resolver error:", error);
    throw error;
  }
}

// --- Helpers ---

/** Longest errorMessage written to a data store row. */
const ERROR_MESSAGE_MAX_LENGTH = 300;

/**
 * Message stored on a row whose create or connect failed. Adapter and SDK
 * errors can carry secrets, account ids and e-mail addresses, and the row is
 * read by the UI, so the text is redacted, flattened to one line and bounded.
 */
function sanitizedErrorMessage(prefix: string, error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? "");
  const text = redactPII(redactSecrets(raw)).replace(/\s+/g, " ").trim();
  const message = text ? `${prefix}: ${text}` : prefix;
  return message.length > ERROR_MESSAGE_MAX_LENGTH
    ? `${message.slice(0, ERROR_MESSAGE_MAX_LENGTH - 1)}…`
    : message;
}

/**
 * CIT-700: record a failed create or connect on the row as status ERROR with
 * a sanitised errorMessage. This never deletes the row: only deleteDataStore
 * does, so a throttle or a bad reconnect cannot erase an existing store's
 * record and strand its secret and role. The write is conditional on the row
 * existing, so it never creates one. A failed write is logged and never masks
 * the error the caller is about to rethrow.
 *
 * `recorded` holds ARNs a failed create could not clean up. They are written
 * to the row so deleteDataStore can retry: it needs resourceArn to deprovision
 * a DynamoDB table or an RDS instance, and secretArn to delete the secret.
 */
async function persistErrorState(
  dataStoreId: string,
  error: unknown,
  prefix: string,
  recorded: { resourceArn?: string; secretArn?: string } = {},
): Promise<void> {
  const assignments = [
    "#status = :status",
    "errorMessage = :errorMessage",
    "updatedAt = :now",
  ];
  const values: Record<string, unknown> = {
    ":status": "ERROR",
    ":errorMessage": sanitizedErrorMessage(prefix, error),
    ":now": new Date().toISOString(),
  };
  if (recorded.resourceArn !== undefined) {
    assignments.push("resourceArn = :resourceArn");
    values[":resourceArn"] = recorded.resourceArn;
  }
  if (recorded.secretArn !== undefined) {
    assignments.push("secretArn = :secretArn");
    values[":secretArn"] = recorded.secretArn;
  }
  try {
    await dynamodb.send(
      new UpdateCommand({
        TableName: DATASTORES_TABLE,
        Key: { dataStoreId },
        UpdateExpression: `SET ${assignments.join(", ")}`,
        ConditionExpression: "attribute_exists(dataStoreId)",
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: values,
      }),
    );
  } catch (persistError) {
    console.error("Failed to record data store ERROR state:", persistError);
  }
}

/**
 * CIT-298: emit a CloudWatch EMF metric when a vended IAM role is rolled
 * back after a failed connect or provision.
 */
function emitRoleRolledBack(): void {
  try {
    console.log(
      JSON.stringify({
        _aws: {
          Timestamp: Date.now(),
          CloudWatchMetrics: [
            {
              Namespace: "Citadel/Adapters",
              Dimensions: [["Scope"]],
              Metrics: [{ Name: "RoleRolledBack", Unit: "Count" }],
            },
          ],
        },
        Scope: "datastore",
        RoleRolledBack: 1,
      }),
    );
  } catch {
    // metrics must never break the caller
  }
}

async function retryOptimisticLock<T>(
  fn: () => Promise<T>,
  maxRetries = 3,
  baseDelayMs = 100,
): Promise<T> {
  let lastError: Error | undefined;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (error: unknown) {
      if (
        (error instanceof Error &&
          error.name === "ConditionalCheckFailedException") ||
        error instanceof ConflictError
      ) {
        lastError = error;
        if (attempt < maxRetries) {
          const delay = baseDelayMs * Math.pow(2, attempt);
          await new Promise((resolve) => setTimeout(resolve, delay));
          continue;
        }
      }
      throw error;
    }
  }
  throw new ConflictError(
    "Version conflict: data store was modified concurrently",
    lastError,
  );
}

/**
 * Error names AWS SDK v3 clients use for an IAM AccessDenied rejection.
 * Any other error name/shape is NOT retried — it propagates immediately.
 */
const ACCESS_DENIED_ERROR_NAMES = new Set([
  "AccessDenied",
  "AccessDeniedException",
]);

function isAccessDeniedError(error: unknown): boolean {
  return error instanceof Error && ACCESS_DENIED_ERROR_NAMES.has(error.name);
}

/**
 * Bounded retry for the FIRST scoped call made with a freshly assumed IAM
 * role (connect or getMetrics in createDataStore). Replaces a fixed 10s
 * sleep after `PolicyManager.ensureRole`: IAM is eventually consistent, so
 * the inline policy may not have propagated yet, producing an AccessDenied
 * on the very first scoped call. Retries ONLY on AccessDenied/
 * AccessDeniedException, up to `maxAttempts` total attempts, with the given
 * backoff schedule (ms) between attempts. Any other error is rethrown
 * immediately without retrying. Total worst-case wait (2+4+6+8 = 20s) stays
 * well inside the 10-minute resolver timeout (backend-stack.ts
 * DataStoreResolverFunction).
 */
async function retryFirstScopedCallOnAccessDenied<T>(
  fn: () => Promise<T>,
  options: { maxAttempts?: number; backoffMs?: number[] } = {},
): Promise<T> {
  const maxAttempts = options.maxAttempts ?? 5;
  const backoffMs = options.backoffMs ?? [2000, 4000, 6000, 8000];

  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (!isAccessDeniedError(error)) {
        throw error;
      }
      lastError = error;
      if (attempt < maxAttempts) {
        const delay = backoffMs[attempt - 1] ?? backoffMs[backoffMs.length - 1];
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }
  throw lastError;
}

/**
 * H4: dispatch credentials for an adapter call. Replaces the
 * `scopedCredentials || credentials` idiom, which fell back to the
 * CALLER-SUPPLIED `credentials` (parsed from `input.credentials`, an
 * attacker-controlled GraphQL argument) whenever no scoped role was
 * vended for that adapter — exactly the KnowledgeBaseAdapter's
 * CREATE_NEW connect path before this fix, since its provision policies
 * were empty (CIT-299) so `scopedCredentials` stayed `undefined`.
 *
 * All AWS datastore adapters use IAM_ROLE authentication: for those,
 * ONLY the platform-vended scoped credentials are ever dispatched —
 * caller-supplied `credentials` can never reach an IAM_ROLE adapter's
 * data-plane call. Non-AWS (external/SaaS) adapters keep their existing
 * caller-credential model, since they have no scoped-role concept.
 */
function dispatchCreds(
  adapter: ConnectorAdapter,
  scopedCredentials: ScopedCredentials | undefined,
  credentials: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (adapter.spec.authentication.method === AuthenticationMethod.IAM_ROLE) {
    return scopedCredentials;
  }
  return scopedCredentials ?? credentials;
}

// --- Queries ---

async function listDataStores(orgId: string, category?: string) {
  const params: {
    TableName: string;
    IndexName: string;
    KeyConditionExpression: string;
    ExpressionAttributeValues: Record<string, string>;
    ScanIndexForward: boolean;
    FilterExpression?: string;
  } = {
    TableName: DATASTORES_TABLE,
    IndexName: "OrgIndex",
    KeyConditionExpression: "orgId = :orgId",
    ExpressionAttributeValues: { ":orgId": orgId },
    ScanIndexForward: false,
  };

  if (category) {
    params.FilterExpression = "category = :category";
    params.ExpressionAttributeValues[":category"] = category;
  }

  const result = await dynamodb.send(new QueryCommand(params));
  // Backward compatibility: default usage to 'both' for legacy items (Req 1.10)
  const items = result.Items || [];
  for (const item of items) {
    item.usage = (item.usage || "both").toUpperCase();
  }
  return items;
}

async function getDataStore(dataStoreId: string): Promise<DataStoreRecord> {
  const result = await dynamodb.send(
    new GetCommand({
      TableName: DATASTORES_TABLE,
      Key: { dataStoreId },
    }),
  );

  if (!result.Item) {
    throw new ResourceNotFoundError(`Data store not found: ${dataStoreId}`);
  }

  // Backward compatibility: default usage to 'both' for legacy items (Req 1.10)
  const item = result.Item;
  item.usage = (item.usage || "both").toUpperCase();

  return item as DataStoreRecord;
}

/**
 * Fetch-then-verify gate for the `getDataStore` GraphQL field itself
 * (finding ca76d041, datastore half; CRE item 2). Unlike the collection
 * reads above (listDataStores/getDataStoreStats/listAvailableDataSources),
 * a single by-ID read has no orgId argument to coerce against — there is
 * nothing to fall back to, so an unresolvable/mismatched caller org is a
 * hard denial via the shared `assertRowOrg` gate, same as every mutation
 * below. Admins bypass (assertRowOrg honours isAdminFromEvent).
 */
async function getDataStoreGuarded(
  dataStoreId: string,
  event: unknown,
): Promise<DataStoreRecord> {
  const item = await getDataStore(dataStoreId);
  await assertRowOrg(item, event, "read");
  return item;
}

async function getDataStoreStats(orgId: string) {
  const result = await dynamodb.send(
    new QueryCommand({
      TableName: DATASTORES_TABLE,
      IndexName: "OrgIndex",
      KeyConditionExpression: "orgId = :orgId",
      ExpressionAttributeValues: { ":orgId": orgId },
    }),
  );

  const items = result.Items || [];
  const byCategory: Record<string, number> = {};
  const byType: Record<string, number> = {};
  let connected = 0;
  let errorCount = 0;

  for (const item of items) {
    byCategory[item.category] = (byCategory[item.category] || 0) + 1;
    byType[item.type] = (byType[item.type] || 0) + 1;
    if (item.status === "CONNECTED") connected++;
    if (item.status === "ERROR") errorCount++;
  }

  return {
    total: items.length,
    connected,
    error: errorCount,
    byCategory: JSON.stringify(byCategory),
    byType: JSON.stringify(byType),
  };
}

async function listAvailableDataSources(orgId: string, usage?: string) {
  // Query all data stores for the org
  const result = await dynamodb.send(
    new QueryCommand({
      TableName: DATASTORES_TABLE,
      IndexName: "OrgIndex",
      KeyConditionExpression: "orgId = :orgId",
      ExpressionAttributeValues: { ":orgId": orgId },
    }),
  );

  const items = result.Items || [];

  // Filter to only CONNECTED stores (Req 3.7)
  let connectedStores = items.filter((item) => item.status === "CONNECTED");

  // Apply usage filter when provided (Req 3.5)
  if (usage) {
    const filterUpper = usage.toUpperCase();
    if (filterUpper !== "BOTH") {
      connectedStores = connectedStores.filter((item) => {
        const storeUsage = (item.usage || "BOTH").toUpperCase();
        return storeUsage === filterUpper || storeUsage === "BOTH";
      });
    }
    // When filter is 'both', return all connected stores (no additional filtering)
  }

  // Get account context for scopedRoleArn computation
  let accountId: string | null = null;
  try {
    const ctx = await policyManager.getAccountContext();
    accountId = ctx.accountId;
  } catch (error) {
    console.warn("Failed to get account context for scopedRoleArn:", error);
  }

  // Enrich each store with capabilities and scopedRoleArn (Req 3.3, 3.4)
  return connectedStores.map((item) => ({
    dataStoreId: item.dataStoreId,
    name: item.name,
    type: item.type,
    category: item.category,
    usage: (item.usage || "BOTH").toUpperCase(),
    status: item.status,
    provider: item.provider,
    capabilities: getDataStoreOperations(item.type),
    scopedRoleArn: accountId
      ? `arn:aws:iam::${accountId}:role/citadel-ds-${item.dataStoreId}`
      : null,
  }));
}

// --- Mutations ---

/**
 * Tags persisted at create time (CIT-674), re-applied when connect recreates
 * the citadel-ds-* role. They were validated on the way in; a row that does
 * not parse is logged and treated as untagged rather than failing connect.
 */
function storedRoleTags(
  raw: unknown,
  dataStoreId: string,
): Record<string, string> | undefined {
  if (typeof raw !== "string") return undefined;
  try {
    return parseProvisioningTags(raw);
  } catch (err) {
    console.error("connectDataStore: ignoring unparseable stored tags", {
      dataStoreId,
      error: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }
}

async function createDataStore(
  input: CreateDataStoreInput,
  createdBy: string,
  event: unknown,
) {
  // Org scoping (finding ca76d041, datastore half; CRE item 2; superseded by
  // Wave-3B design item 4): createDataStore now derives the caller's org
  // server-side and uses it for EVERY write, ignoring a client-supplied
  // input.orgId outright rather than comparing against it. The prior
  // reject-not-coerce equality check (decision b5d463f2) closed the
  // privilege-escalation angle (an admin writing an arbitrary orgId) but
  // left a diagnosability/staleness trap: a caller whose cached profile org
  // drifted from their live token org (e.g. right after an
  // AdminUserGlobalSignOut-triggered re-auth) got a confusing
  // "does not match your organization" rejection even though they were
  // never trying to write into another tenant. Making the server the SOLE
  // authority for orgId removes that failure mode without reopening the
  // escalation: input.orgId is still REQUIRED on the wire (no schema
  // change) but its value is now vestigial — accepted, never trusted.
  //
  // Diagnosability: the only remaining fail-closed case is "no org claim
  // resolved for the caller at all" — a genuine provisioning gap, not a
  // security check to bypass.
  const callerOrgId = await extractOrgFromEvent(event);
  if (!callerOrgId) {
    console.warn("createDataStore: no organization claim resolved for caller", {
      createdBy,
    });
    throw new PermissionError(
      "Access denied: no organization is provisioned for your account. Contact an administrator.",
    );
  }

  const dataStoreId = uuidv4();
  const timestamp = new Date().toISOString();

  // CIT-042 / CIT-674: tag-policy enforcement at provisioning time. Same
  // contract as registry records: format limits always apply to supplied
  // tags, the org policy is enforced BEFORE any write (secret, row, role),
  // and omitted tags skip enforcement.
  const tags = parseProvisioningTags(input.tags);
  if (tags !== undefined) {
    await enforceTagPolicy({
      orgId: callerOrgId,
      tags,
      action: "createDatastore",
      subjectId: dataStoreId,
    });
  }

  // Check for idempotent creation via clientRequestToken
  if (input.clientRequestToken) {
    const existingResult = await dynamodb.send(
      new QueryCommand({
        TableName: DATASTORES_TABLE,
        IndexName: "OrgIndex",
        KeyConditionExpression: "orgId = :orgId",
        FilterExpression: "clientRequestToken = :token",
        ExpressionAttributeValues: {
          ":orgId": callerOrgId,
          ":token": input.clientRequestToken,
        },
      }),
    );

    // A row left in ERROR by a failed create is not a result to replay: the
    // caller retrying with the same token needs a fresh attempt.
    const replayable = existingResult.Items?.find(
      (item) => item.status !== "ERROR",
    );
    if (replayable) {
      return replayable;
    }
  }

  const adapter = getAdapter(input.type);
  const config =
    typeof input.config === "string" ? JSON.parse(input.config) : input.config;

  // Inject the data store name into config so adapters can use it as the
  // resource name. This bridges the gap between the frontend wizard (which
  // sends a separate `name` field) and adapters (which read from config).
  if (!config.name && input.name) {
    config.name = input.name;
  }

  const credentials = input.credentials
    ? typeof input.credentials === "string"
      ? JSON.parse(input.credentials)
      : input.credentials
    : undefined;

  // Boundary rule: reject secret-like keys in config
  rejectSecretsInConfig(config, "createDataStore");

  // Determine icon and provider from type metadata
  const icon = "Database";
  const provider = input.type.startsWith("EXTERNAL_")
    ? "External"
    : "Amazon Web Services";

  // Validate and default usage field (defense in depth — Req 10.2)
  const VALID_USAGE_VALUES = ["KNOWLEDGE", "OPERATIONAL", "BOTH"];
  const usage = input.usage ? input.usage.toUpperCase() : "BOTH";
  if (!VALID_USAGE_VALUES.includes(usage)) {
    throw new ValidationError(
      `Invalid usage value: ${input.usage}. Allowed values: KNOWLEDGE, OPERATIONAL, BOTH`,
    );
  }

  // Conditional PutItem to prevent duplicate dataStoreId
  const item: Record<string, unknown> = {
    dataStoreId,
    name: input.name,
    description: input.description || null,
    type: input.type,
    category: input.category,
    status: "CREATED",
    icon,
    provider,
    provisionMode: input.provisionMode,
    orgId: callerOrgId,
    createdBy,
    createdAt: timestamp,
    updatedAt: timestamp,
    config: typeof config === "string" ? config : JSON.stringify(config),
    usage,
    version: 1,
    clientRequestToken: input.clientRequestToken || null,
    ...(tags !== undefined ? { tags: JSON.stringify(tags) } : {}),
  };

  try {
    await dynamodb.send(
      new PutCommand({
        TableName: DATASTORES_TABLE,
        Item: item,
        ConditionExpression: "attribute_not_exists(dataStoreId)",
      }),
    );
  } catch (error: unknown) {
    if (
      error instanceof Error &&
      error.name === "ConditionalCheckFailedException"
    ) {
      throw new ConflictError(
        `Data store with ID ${dataStoreId} already exists`,
      );
    }
    throw error;
  }

  let roleCreated = false;
  // What this create made, so a failure can undo it (CIT-700). The row itself
  // is kept and marked ERROR; it is never deleted here.
  let secretArn: string | undefined;
  let provisionedResourceArn: string | undefined;
  try {
    // Store credentials in Secrets Manager
    if (credentials) {
      const secretName = `/citadel/datastores/${callerOrgId}/${input.type.toLowerCase()}-${dataStoreId}`;
      const createSecretResponse = await secretsManager.send(
        new CreateSecretCommand({
          Name: secretName,
          SecretString: JSON.stringify(credentials),
        }),
      );
      secretArn = createSecretResponse.ARN;
    }

    // Inject dataStoreId + orgId BEFORE requiredPolicies/preflight so both
    // the policy derivation and the ownership check see the real ids.
    config.dataStoreId = dataStoreId;
    config.orgId = callerOrgId;

    const { accountId, region } = await policyManager.getAccountContext();

    // C2: preflight ownership check BEFORE creating any IAM role OR
    // provisioning anything, run UNCONDITIONALLY. Uses platform Lambda
    // credentials, not scoped creds.
    if (adapter.preflight) {
      await adapter.preflight(config, {
        dataStoreId,
        orgId: callerOrgId,
        provisionMode: input.provisionMode,
        accountId,
        region,
      });
    }

    // Dispatch to adapter
    let resourceArn: string | undefined;
    let size: string | undefined;
    let records: number | undefined;

    if (input.provisionMode === "CREATE_NEW") {
      // Fix (post-#634 regression): most adapters
      // (DynamoDBAdapter.platformProvisionClient, RdsAdapter.platformProvisionClient,
      // KnowledgeBaseAdapter.platformBedrockProvisionClient) provision via an
      // AMBIENT platform client and never call requireScopedCredentials in
      // provision() — for those, no scoped role is needed yet. S3Adapter is
      // the exception: S3Adapter.provision routes through makeClient() ->
      // requireScopedCredentials() like every other S3 data-plane call, so
      // passing `undefined` credentials (as this code used to, unconditionally)
      // throws CredentialMissingError for every CREATE_NEW S3 datastore. Fix:
      // gate on the adapter's own explicit opt-in flag
      // (`provisionRequiresScopedCredentials`), not on whether its `provision`
      // policy set happens to be non-empty — DynamoDB/RDS/KnowledgeBase all
      // declare non-empty `provision` policies for IAM purposes even though
      // their provision() call never consumes scoped credentials, so gating
      // on policy-set size wrongly roped the platform-path adapters into this
      // branch too. When the flag is set, assume a role scoped to the
      // adapter's provision policies BEFORE calling provision(), and pass the
      // resulting scoped credentials through unmodified (no spread) so the
      // retry wrapper never strips the scoped marker. Adapters that don't set
      // the flag are unaffected — `provisionScopedCredentials` stays
      // undefined and provision() is called exactly as before.
      let provisionScopedCredentials: ScopedCredentials | undefined;
      // CIT-585: the provision policies (s3:CreateBucket, ...) are attached to
      // a transient PROVISIONER role, never to the tenant-assumable
      // citadel-ds-<id> role (which is minted from `.connect` below). The
      // provisioner is trusted by the platform Lambda role alone: no
      // crossAccountRoleArn and no additional principal reach its trust
      // policy, and it is assumed without the tenant's cross-account hop. It
      // is a `citadel-ds-` role, so it carries the datastore permissions
      // boundary (CIT-557) and falls under the existing citadel-ds-* grants.
      const provisionerId = provisionerResourceId(dataStoreId);
      let provisionerCreated = false;
      try {
        if (adapter.provisionRequiresScopedCredentials === true) {
          const provisionPolicies = adapter.requiredPolicies(
            config,
            accountId,
            region,
          ).provision;
          // Same write-time validation of the tenant's crossAccountRoleArn as
          // the connect path; the id it returns is for the tenant hop, which
          // the provisioner does not make.
          await validateCrossAccountConfig(config, policyManager, {
            org: callerOrgId,
            mode: "new",
          });
          provisionerCreated = true;
          await policyManager.ensureRole(
            provisionerId,
            provisionPolicies,
            accountId,
            "datastore",
            undefined,
            [],
            undefined,
            {
              orgId: callerOrgId,
              agentId: dataStoreId,
              // citadel:transient lets the orphan sweeper tell this role
              // from any other citadel-ds-prov-* name (CIT-602).
              tags: provisionerRoleTags(tags),
            },
          );
          provisionScopedCredentials = await policyManager.assumeScopedRole(
            provisionerId,
            accountId,
            "datastore",
          );
        }

        // Update status to PROVISIONING
        await dynamodb.send(
          new UpdateCommand({
            TableName: DATASTORES_TABLE,
            Key: { dataStoreId },
            UpdateExpression: "SET #status = :status, updatedAt = :now",
            ExpressionAttributeNames: { "#status": "status" },
            ExpressionAttributeValues: {
              ":status": "PROVISIONING",
              ":now": new Date().toISOString(),
            },
          }),
        );

        const provisionResult = provisionScopedCredentials
          ? await retryFirstScopedCallOnAccessDenied(() =>
              adapter.provision!(config, provisionScopedCredentials),
            )
          : await adapter.provision!(config, undefined);
        resourceArn = provisionResult.resourceArn;
        provisionedResourceArn = provisionResult.resourceArn;
        size = provisionResult.size;
        records = provisionResult.records;
      } finally {
        // The provisioner only exists to create the resource: drop it as soon
        // as provisioning ends, success or failure. A failed delete is logged
        // and never masks the provisioning outcome.
        if (provisionerCreated) {
          try {
            await policyManager.deleteRole(provisionerId, "datastore");
          } catch (cleanupErr) {
            console.error(
              "createDataStore: failed to delete provisioner role (best-effort)",
              { dataStoreId, cleanupErr },
            );
          }
        }
      }

      // CIT-299: adapters may enrich config during provision (e.g.
      // KnowledgeBaseAdapter adds collectionId). Persist the updated config
      // so subsequent connect operations have the scoping identifiers.
      await dynamodb.send(
        new UpdateCommand({
          TableName: DATASTORES_TABLE,
          Key: { dataStoreId },
          UpdateExpression: "SET config = :config",
          ExpressionAttributeValues: {
            ":config": JSON.stringify(config),
          },
        }),
      );
    }

    // Continuum C3 (PR-2): the tenant-assumable citadel-ds-<id> role is
    // ALWAYS minted from `.connect` — never `.provision`. For CREATE_NEW,
    // provisioning (above) has already resolved concrete resource
    // identifiers into `config`, so `.connect` now reflects the real
    // resource ARN rather than a placeholder. This is the ONLY `ensureRole`
    // call on the create path, and `roleCreated` flips true only here, so
    // a provisioning failure above has no role to roll back.
    const policies = adapter.requiredPolicies(
      config,
      accountId,
      region,
    ).connect;

    let scopedCredentials: ScopedCredentials | undefined;
    if (policies.length > 0) {
      // CIT-254 C12: validate crossAccountRoleArn at write time + trust-path probe
      const crossAccountExternalId = await validateCrossAccountConfig(
        config,
        policyManager,
        { org: callerOrgId, mode: "new" },
      );
      const roleTagInput: RoleTagInput = {
        orgId: callerOrgId,
        agentId: dataStoreId,
        tags,
      };
      await policyManager.ensureRole(
        dataStoreId,
        policies,
        accountId,
        "datastore",
        config.crossAccountRoleArn,
        await getAdditionalTrustedPrincipals(),
        crossAccountExternalId,
        roleTagInput,
      );
      roleCreated = true;
      // Trust-path probe (soft gate — log findings, do not block)
      if (config.crossAccountRoleArn) {
        try {
          const dsRoleArn = `arn:aws:iam::${accountId}:role/citadel-ds-${dataStoreId}`;
          const tp = await computeTrustPath(dsRoleArn, {
            crossAccountRoleArn: config.crossAccountRoleArn as string,
          });
          if (!tp.clean) {
            console.warn("createDataStore: trust-path probe findings", {
              dataStoreId,
              findings: tp.findings,
            });
          }
        } catch (e) {
          console.warn(
            "createDataStore: trust-path probe error (non-fatal)",
            e,
          );
        }
      }
      const creds = await policyManager.assumeScopedRole(
        dataStoreId,
        accountId,
        "datastore",
        config.crossAccountRoleArn,
        crossAccountExternalId,
        datastoreTrust(config, callerOrgId),
      );
      scopedCredentials = creds;
    }

    // The first scoped call made with the freshly assumed role may hit
    // AccessDenied while the inline policy propagates — retry it (bounded)
    // instead of sleeping a fixed 10s beforehand. Only the FIRST call is
    // wrapped: whichever of connect/getMetrics runs first for this
    // provisionMode. A non-AccessDenied error is not retried.
    let firstScopedCallDone = false;

    if (input.provisionMode !== "CREATE_NEW") {
      await retryFirstScopedCallOnAccessDenied(() =>
        adapter.connect(
          config,
          dispatchCreds(adapter, scopedCredentials, credentials),
        ),
      );
      firstScopedCallDone = true;
    }

    // Get metrics (use scoped credentials if available). A metrics
    // failure (e.g. AccessDenied listing bucket objects) does not block
    // the connection — the resource itself is reachable — but it MUST be
    // visible on the record via errorMessage instead of a silent warning
    // behind status=CONNECTED, so an operator can tell "connected, no
    // metrics" apart from "connected, metrics unknown because IAM is
    // still wrong".
    let metricsErrorMessage: string | undefined;
    try {
      const metrics = firstScopedCallDone
        ? await adapter.getMetrics!(
            config,
            resourceArn,
            dispatchCreds(adapter, scopedCredentials, credentials),
          )
        : await retryFirstScopedCallOnAccessDenied(() =>
            adapter.getMetrics!(
              config,
              resourceArn,
              dispatchCreds(adapter, scopedCredentials, credentials),
            ),
          );
      size = size || metrics.size;
      records = records ?? metrics.records;
    } catch (metricsError) {
      console.warn("Failed to get metrics (non-fatal):", metricsError);
      metricsErrorMessage =
        metricsError instanceof Error
          ? `Metrics unavailable: ${metricsError.message}`
          : "Metrics unavailable: unknown error";
    }

    // Update final state
    const finalUpdate = await dynamodb.send(
      new UpdateCommand({
        TableName: DATASTORES_TABLE,
        Key: { dataStoreId },
        UpdateExpression: metricsErrorMessage
          ? "SET #status = :status, updatedAt = :now, resourceArn = :arn, secretArn = :secret, #size = :size, records = :records, errorMessage = :errorMessage"
          : "SET #status = :status, updatedAt = :now, resourceArn = :arn, secretArn = :secret, #size = :size, records = :records REMOVE errorMessage",
        ExpressionAttributeNames: {
          "#status": "status",
          "#size": "size",
        },
        ExpressionAttributeValues: {
          ":status": "CONNECTED",
          ":now": new Date().toISOString(),
          ":arn": resourceArn || null,
          ":secret": secretArn || null,
          ":size": size || null,
          ":records": records ?? null,
          ...(metricsErrorMessage
            ? { ":errorMessage": metricsErrorMessage }
            : {}),
        },
        ReturnValues: "ALL_NEW",
      }),
    );

    // CIT-787: the read-only twin, last: only a store that is CONNECTED gets one.
    await syncReadTwin({
      dataStoreId,
      orgId: callerOrgId,
      type: input.type,
      config,
      accountId,
      tags,
    });

    return finalUpdate.Attributes;
  } catch (error) {
    // CIT-298: roll back the IAM role on failed provision/connect so it doesn't persist
    if (roleCreated) {
      try {
        await policyManager.deleteRole(dataStoreId, "datastore");
        emitRoleRolledBack();
      } catch (rollbackErr) {
        console.error(
          "createDataStore: failed to roll back IAM role (best-effort)",
          { dataStoreId, rollbackErr },
        );
      }
    }
    // CIT-700: undo what this create made. A resource this create provisioned
    // is deprovisioned the way deleteDataStore does it (platform path, record
    // values override the tenant-editable config), and the secret it stored is
    // deleted; the row has no resourceArn or secretArn until the final update,
    // so nothing else points at either. A resource that was only connected,
    // never provisioned here, is left alone. When a rollback step fails, its
    // ARN is written to the ERROR row so deleteDataStore can retry it:
    // DynamoDB and RDS refuse to deprovision without the recorded ARN.
    const unrecovered: { resourceArn?: string; secretArn?: string } = {};
    if (provisionedResourceArn !== undefined && adapter.deprovision) {
      try {
        await adapter.deprovision(
          {
            ...config,
            dataStoreId,
            orgId: callerOrgId,
            recordedResourceArn: provisionedResourceArn,
          },
          undefined,
        );
      } catch (rollbackErr) {
        unrecovered.resourceArn = provisionedResourceArn;
        console.error(
          "createDataStore: failed to roll back provisioned resource (best-effort)",
          { dataStoreId, rollbackErr },
        );
      }
    }
    if (secretArn) {
      try {
        await secretsManager.send(
          new DeleteSecretCommand({
            SecretId: secretArn,
            ForceDeleteWithoutRecovery: true,
          }),
        );
      } catch (rollbackErr) {
        unrecovered.secretArn = secretArn;
        console.error(
          "createDataStore: failed to roll back secret (best-effort)",
          { dataStoreId, rollbackErr },
        );
      }
    }
    await persistErrorState(dataStoreId, error, "Create failed", unrecovered);
    throw error;
  }
}

async function updateDataStore(input: UpdateDataStoreInput, event: unknown) {
  const dataStoreId = input.dataStoreId;
  const existing = await getDataStore(dataStoreId);

  // Org scoping (finding ca76d041): reconcile BEFORE the optimistic-lock
  // check or any write — a cross-org caller must never learn version info
  // via a ConflictError side channel either.
  await assertRowOrg(existing, event, "write");

  // Optimistic locking
  if (existing.version !== input.version) {
    throw new ConflictError(
      `Version conflict: expected ${input.version}, found ${existing.version}`,
    );
  }

  const updates: Record<string, unknown> = {
    updatedAt: new Date().toISOString(),
    version: existing.version + 1,
  };

  // CIT-787: set when the update changes the bucket of an S3 store.
  let movedTwinConfig: Record<string, unknown> | undefined;

  if (input.name !== undefined) updates.name = input.name;
  if (input.description !== undefined) updates.description = input.description;
  if (input.config !== undefined) {
    // Boundary rule: reject secret-like keys in config on update too
    const parsedConfig =
      typeof input.config === "string"
        ? JSON.parse(input.config)
        : input.config;
    rejectSecretsInConfig(parsedConfig, "updateDataStore");
    const recordedConfig =
      typeof existing.config === "string"
        ? JSON.parse(existing.config)
        : (existing.config ?? {});
    pinImmutableResourceKeys(recordedConfig, parsedConfig);
    pinCrossAccountRole(recordedConfig, parsedConfig);
    pinEndpointKeys(recordedConfig, parsedConfig, existing.type);
    // CIT-731: analysisRoleArn is stored and later names the client the trust
    // guard reads the customer role through, so it gets the check create and
    // connect run, before anything is written.
    await validateAnalysisRoleOnUpdate(
      recordedConfig,
      parsedConfig,
      policyManager,
      existing.orgId as string | undefined,
    );
    // CIT-456: a config change must still name a resource this organisation
    // owns. The resource keys are pinned above, so this re-proves ownership of
    // the recorded resource (and of any non-pinned resource key, e.g. an S3
    // bucket name) against what is about to be stored. Updates that carry no
    // config (rename, description, usage) do not run it.
    const updateAdapter = getAdapter(existing.type);
    if (updateAdapter.preflight) {
      const { accountId, region } = await policyManager.getAccountContext();
      await updateAdapter.preflight(
        {
          ...parsedConfig,
          dataStoreId,
          orgId: existing.orgId,
        },
        {
          dataStoreId,
          orgId: existing.orgId as string,
          // An update, like a connect, acts on a resource that already exists:
          // the recorded CREATE_NEW mode would make the preflight refuse the
          // `citadel-*` identifier the platform generated for this record. The
          // CONNECT_EXISTING check accepts a platform name only when the
          // resource's tags name this datastore and organisation.
          provisionMode: "CONNECT_EXISTING",
          accountId,
          region,
        },
      );
    }
    // CIT-406: the external id is minted by the platform. A legacy record may
    // re-send its own stored id unchanged; nothing else is accepted.
    if (parsedConfig.externalId !== recordedConfig.externalId) {
      rejectClientExternalId(
        parsedConfig.externalId,
        (m) => new ValidationError(m),
      );
    }
    updates.config = JSON.stringify(parsedConfig);
    if (readTwinBucket(parsedConfig) !== readTwinBucket(recordedConfig)) {
      movedTwinConfig = parsedConfig;
    }
  }
  if (input.usage !== undefined) {
    // Validate usage field (defense in depth — Req 10.2)
    const VALID_USAGE_VALUES = ["KNOWLEDGE", "OPERATIONAL", "BOTH"];
    const usageValue = input.usage.toUpperCase();
    if (!VALID_USAGE_VALUES.includes(usageValue)) {
      throw new ValidationError(
        `Invalid usage value: ${input.usage}. Allowed values: KNOWLEDGE, OPERATIONAL, BOTH`,
      );
    }
    updates.usage = usageValue;
  }

  const setExpressions: string[] = [];
  const exprNames: Record<string, string> = {};
  const exprValues: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(updates)) {
    const nameKey = `#${key}`;
    const valueKey = `:${key}`;
    setExpressions.push(`${nameKey} = ${valueKey}`);
    exprNames[nameKey] = key;
    exprValues[valueKey] = value;
  }

  exprValues[":expectedVersion"] = input.version;

  try {
    const result = await dynamodb.send(
      new UpdateCommand({
        TableName: DATASTORES_TABLE,
        Key: { dataStoreId },
        UpdateExpression: `SET ${setExpressions.join(", ")}`,
        ConditionExpression: "#version = :expectedVersion",
        ExpressionAttributeNames: { ...exprNames, "#version": "version" },
        ExpressionAttributeValues: exprValues,
        ReturnValues: "ALL_NEW",
      }),
    );

    // CIT-787: the twin's policy names the bucket, so it follows a new bucket.
    if (movedTwinConfig !== undefined) {
      await syncReadTwin({
        dataStoreId,
        orgId: existing.orgId as string | undefined,
        type: existing.type,
        config: movedTwinConfig,
        tags: storedRoleTags(existing.tags, dataStoreId),
      });
    }

    return result.Attributes;
  } catch (error: unknown) {
    if (
      error instanceof Error &&
      error.name === "ConditionalCheckFailedException"
    ) {
      throw new ConflictError(
        "Version conflict: data store was modified concurrently",
      );
    }
    // CIT-700: a failed update (a throttle, a service error) changes nothing
    // about the store, so the row stays exactly as it was.
    throw error;
  }
}

async function deleteDataStore(dataStoreId: string, event: unknown) {
  let existing: DataStoreRecord | undefined;

  try {
    existing = await getDataStore(dataStoreId);
  } catch (error) {
    if (error instanceof ResourceNotFoundError) {
      return {
        success: true,
        message: "Data store not found or already deleted",
      };
    }
    throw error;
  }

  // Org scoping (finding ca76d041): reconcile BEFORE disconnect, deprovision,
  // secret deletion, IAM role deletion, or the DynamoDB delete — this is the
  // worst-case operation (it deprovisions infrastructure, force-deletes the
  // secret, and deletes the citadel-ds IAM role), so the gate must run before
  // any of that, not just before the final DynamoDB delete.
  await assertRowOrg(existing, event, "write");

  const adapter = getAdapter(existing.type);
  const config =
    typeof existing.config === "string"
      ? JSON.parse(existing.config)
      : existing.config;

  // Get scoped credentials for disconnect (data-plane; the connect-only
  // citadel-ds-<id> role still applies here). A cross-account store takes the
  // customer-role hop connect takes (CIT-652). Under strict the trust guard may
  // refuse that hop; any other failure to get credentials stays a warning, as
  // before.
  let scopedCredentials: ScopedCredentials | undefined;
  let hopRefused = false;
  try {
    const { accountId } = await policyManager.getAccountContext();
    scopedCredentials = await assumeStoreScopedRole(policyManager, {
      dataStoreId,
      accountId,
      config,
      org: existing.orgId as string | undefined,
    });
  } catch (error) {
    // CIT-731: a stored cross-account configuration that fails validation
    // (a row written before updates were checked) is a refusal under strict,
    // like the guard's own.
    if (
      isTrustRefusal(error) ||
      (await isStrictConfigRefusal(error, existing.orgId as string | undefined))
    ) {
      hopRefused = true;
    } else {
      console.warn("Failed to assume scoped role for cleanup:", error);
    }
  }

  // CIT-652: a refused hop must not make a store impossible to delete. Record
  // the refusal first (fail closed: if the row cannot be written the delete
  // fails and nothing has been removed), then skip only the customer-side
  // disconnect and finish the platform-side clean-up below. The row carries no
  // role ARN or account id.
  if (hopRefused) {
    await writeAuditRow({
      scope: "datastore-delete-trust-refused",
      decision: "deny",
      requestingAgent: "datastore-resolver",
      targetAgent: dataStoreId,
      reason:
        "trust guard refused the customer-role hop (or the stored cross-account configuration is invalid under strict): customer-side disconnect skipped, " +
        "platform-side clean-up (deprovision, secret, citadel-ds role, record) follows",
      orgId: existing.orgId as string,
      decidedBy: (event as AppSyncEvent).identity?.username || "system",
      workflowId: `AUDIT#datastore-delete-trust-refused#${dataStoreId}`,
      details: { dataStoreId, type: existing.type },
    });
  }

  // Disconnect first (the customer side). Skipped when the guard refused the
  // hop: nothing reaches the customer's account.
  if (!hopRefused) {
    try {
      await adapter.disconnect(config, scopedCredentials);
    } catch (error) {
      console.warn("Failed to disconnect:", error);
    }
  }

  // Continuum C3 (PR-2): deprovision (Delete*) runs on the PLATFORM path —
  // NEVER under the tenant-assumable citadel-ds-<id> role, which (post-PR-2)
  // no longer even carries a Delete* grant. Adapters build their own
  // ambient/named platform clients internally for deprovision.
  //
  // The stored `config` is tenant-editable JSON, so it must not decide what
  // gets deleted. The platform role's IAM grant only requires that a
  // citadel:dataStoreId tag EXISTS on the target, so the adapter compares the
  // target's tags and name to the values injected here, which come from the
  // datastore record, not from `config`: the record key, the record's org,
  // and the resource ARN stored when the resource was created. These
  // assignments override anything the tenant put under the same keys.
  if (existing.provisionMode === "CREATE_NEW" && adapter.deprovision) {
    const trustedConfig = {
      ...config,
      dataStoreId,
      orgId: existing.orgId,
      recordedResourceArn:
        typeof existing.resourceArn === "string"
          ? existing.resourceArn
          : undefined,
    };
    try {
      await adapter.deprovision(trustedConfig, undefined);
    } catch (error) {
      if (error instanceof Error && error.name === "ResourceOwnershipError") {
        console.error(
          "Datastore deprovision refused: resource ownership verification failed",
          { dataStoreId },
        );
      } else {
        // Any other failure means the platform resource may still exist.
        // Keep the row, the secret and the citadel-ds role: the row is the
        // only record of what is left and carries the resourceArn a retry
        // needs. Record ERROR with the reason and report the failure instead
        // of "deleted successfully". An ownership refusal (above) is
        // different: the platform will not touch that resource, so a retry
        // cannot succeed and the record is still removed.
        console.error("Failed to deprovision infrastructure:", {
          dataStoreId,
          error,
        });
        await persistErrorState(dataStoreId, error, "Delete failed");
        throw new Error(sanitizedErrorMessage("Delete failed", error));
      }
    }
  }

  // Delete secret from Secrets Manager
  if (existing.secretArn) {
    try {
      await secretsManager.send(
        new DeleteSecretCommand({
          SecretId: existing.secretArn,
          ForceDeleteWithoutRecovery: true,
        }),
      );
    } catch (error) {
      console.warn("Failed to delete secret:", error);
    }
  }

  // Delete IAM role
  try {
    await policyManager.deleteRole(dataStoreId, "datastore");
  } catch (error) {
    console.warn("Failed to delete IAM role:", error);
  }

  // CIT-787: the read-only twin goes with the store.
  await removeReadTwin(dataStoreId, existing.type);

  // Delete from DynamoDB
  await dynamodb.send(
    new DeleteCommand({
      TableName: DATASTORES_TABLE,
      Key: { dataStoreId },
    }),
  );

  return {
    success: true,
    message: hopRefused
      ? "Data store deleted. The customer-side disconnect was skipped because the trust guard refused the customer role, or the stored cross-account configuration is invalid."
      : "Data store deleted successfully",
  };
}

async function connectDataStore(dataStoreId: string, event: unknown) {
  return retryOptimisticLock(async () => {
    const existing = await getDataStore(dataStoreId);

    // Org scoping (finding ca76d041): reconcile BEFORE assuming any scoped
    // role, retrieving credentials, or calling adapter.connect.
    await assertRowOrg(existing, event, "write");

    const currentVersion = existing.version;

    const adapter = getAdapter(existing.type);
    const config =
      typeof existing.config === "string"
        ? JSON.parse(existing.config)
        : existing.config;

    // CIT-298: inject dataStoreId and orgId into config so adapters (e.g.
    // S3Adapter.connect) can verify resource ownership tags.
    config.dataStoreId = dataStoreId;
    config.orgId = existing.orgId;

    // Retrieve credentials from Secrets Manager if available
    let credentials: Record<string, unknown> | undefined;
    if (existing.secretArn) {
      try {
        const secretResult = await secretsManager.send(
          new GetSecretValueCommand({ SecretId: existing.secretArn }),
        );
        credentials = JSON.parse(secretResult.SecretString || "{}");
      } catch (error) {
        console.warn("Failed to retrieve credentials:", error);
      }
    }

    // Set up scoped credentials if needed
    const { accountId, region } = await policyManager.getAccountContext();
    let scopedCredentials: ScopedCredentials | undefined;

    // C2: preflight ownership check BEFORE creating any IAM role, run
    // UNCONDITIONALLY — see the matching comment in createDataStore for why
    // gating this on policies.length silently skips the ownership check on
    // adapters whose connect policies are empty when scoping identifiers
    // are absent. Uses platform Lambda credentials, not scoped creds.
    if (adapter.preflight) {
      await adapter.preflight(config, {
        dataStoreId,
        orgId: existing.orgId as string,
        provisionMode: "CONNECT_EXISTING",
        accountId,
        region,
      });
    }

    // Built AFTER the preflight: it may resolve identifiers (an OpenSearch
    // collection name to its id) that the grant is derived from.
    const policies = adapter.requiredPolicies(
      config,
      accountId,
      region,
    ).connect;

    if (policies.length > 0) {
      // CIT-254 C12: validate crossAccountRoleArn at connect time + trust-path probe
      const crossAccountExternalId = await validateCrossAccountConfig(
        config,
        policyManager,
        { org: existing.orgId as string | undefined, mode: "existing" },
      );
      const roleTagInput: RoleTagInput = {
        orgId: existing.orgId as string | undefined,
        agentId: dataStoreId,
        tags: storedRoleTags(existing.tags, dataStoreId),
      };
      await policyManager.ensureRole(
        dataStoreId,
        policies,
        accountId,
        "datastore",
        config.crossAccountRoleArn,
        await getAdditionalTrustedPrincipals(),
        crossAccountExternalId,
        roleTagInput,
      );
      // Trust-path probe (soft gate — log findings, do not block)
      if (config.crossAccountRoleArn) {
        try {
          const dsRoleArn = `arn:aws:iam::${accountId}:role/citadel-ds-${dataStoreId}`;
          const tp = await computeTrustPath(dsRoleArn, {
            crossAccountRoleArn: config.crossAccountRoleArn as string,
          });
          if (!tp.clean) {
            console.warn("connectDataStore: trust-path probe findings", {
              dataStoreId,
              findings: tp.findings,
            });
          }
        } catch (e) {
          console.warn(
            "connectDataStore: trust-path probe error (non-fatal)",
            e,
          );
        }
      }
      // IAM is eventually consistent — wait for policy propagation
      await new Promise((resolve) => setTimeout(resolve, 5000));
      scopedCredentials = await policyManager.assumeScopedRole(
        dataStoreId,
        accountId,
        "datastore",
        config.crossAccountRoleArn,
        crossAccountExternalId,
        datastoreTrust(config, existing.orgId as string | undefined),
      );
    }

    try {
      await adapter.connect(
        config,
        dispatchCreds(adapter, scopedCredentials, credentials),
      );
    } catch (error) {
      // CIT-298: roll back the IAM role on failed connect so it doesn't persist
      if (policies.length > 0) {
        try {
          await policyManager.deleteRole(dataStoreId, "datastore");
          emitRoleRolledBack();
        } catch (rollbackErr) {
          console.error(
            "connectDataStore: failed to roll back IAM role (best-effort)",
            { dataStoreId, rollbackErr },
          );
        }
      }
      await persistErrorState(dataStoreId, error, "Connect failed");
      throw error;
    }

    try {
      const result = await dynamodb.send(
        new UpdateCommand({
          TableName: DATASTORES_TABLE,
          Key: { dataStoreId },
          UpdateExpression:
            "SET #status = :status, updatedAt = :now, #version = :newVersion REMOVE errorMessage",
          ConditionExpression: "#version = :expectedVersion",
          ExpressionAttributeNames: {
            "#status": "status",
            "#version": "version",
          },
          ExpressionAttributeValues: {
            ":status": "CONNECTED",
            ":now": new Date().toISOString(),
            ":newVersion": currentVersion + 1,
            ":expectedVersion": currentVersion,
          },
          ReturnValues: "ALL_NEW",
        }),
      );

      // CIT-787: the read-only twin follows the connected store.
      await syncReadTwin({
        dataStoreId,
        orgId: existing.orgId as string | undefined,
        type: existing.type,
        config,
        accountId,
        tags: storedRoleTags(existing.tags, dataStoreId),
      });

      return result.Attributes;
    } catch (error: unknown) {
      if (
        error instanceof Error &&
        error.name === "ConditionalCheckFailedException"
      ) {
        throw new ConflictError(
          "Version conflict: data store was modified concurrently",
        );
      }
      throw error;
    }
  });
}

async function disconnectDataStore(dataStoreId: string, event: unknown) {
  return retryOptimisticLock(async () => {
    const existing = await getDataStore(dataStoreId);

    // Org scoping (finding ca76d041): reconcile BEFORE adapter.disconnect.
    await assertRowOrg(existing, event, "write");

    const currentVersion = existing.version;

    const adapter = getAdapter(existing.type);
    const config =
      typeof existing.config === "string"
        ? JSON.parse(existing.config)
        : existing.config;

    // Vend scoped credentials for disconnect (same as connect path). A
    // cross-account store takes the customer-role hop (CIT-652); under strict
    // the trust guard's refusal fails the disconnect before the adapter is
    // called and before the status changes. Any other failure stays a warning.
    let scopedCredentials: ScopedCredentials | undefined;
    try {
      const { accountId } = await policyManager.getAccountContext();
      scopedCredentials = await assumeStoreScopedRole(policyManager, {
        dataStoreId,
        accountId,
        config,
        org: existing.orgId as string | undefined,
      });
    } catch (error) {
      if (
        isTrustRefusal(error) ||
        (await isStrictConfigRefusal(
          error,
          existing.orgId as string | undefined,
        ))
      ) {
        throw error;
      }
      console.warn("Failed to assume scoped role for disconnect:", error);
    }

    try {
      await adapter.disconnect(config, scopedCredentials);
    } catch (error) {
      console.warn("Disconnect warning:", error);
    }

    try {
      const result = await dynamodb.send(
        new UpdateCommand({
          TableName: DATASTORES_TABLE,
          Key: { dataStoreId },
          UpdateExpression:
            "SET #status = :status, updatedAt = :now, #version = :newVersion",
          ConditionExpression: "#version = :expectedVersion",
          ExpressionAttributeNames: {
            "#status": "status",
            "#version": "version",
          },
          ExpressionAttributeValues: {
            ":status": "DISCONNECTED",
            ":now": new Date().toISOString(),
            ":newVersion": currentVersion + 1,
            ":expectedVersion": currentVersion,
          },
          ReturnValues: "ALL_NEW",
        }),
      );

      return result.Attributes;
    } catch (error: unknown) {
      if (
        error instanceof Error &&
        error.name === "ConditionalCheckFailedException"
      ) {
        throw new ConflictError(
          "Version conflict: data store was modified concurrently",
        );
      }
      throw error;
    }
  });
}

async function testDataStoreConnection(dataStoreId: string, event: unknown) {
  const existing = await getDataStore(dataStoreId);

  // Org scoping (finding ca76d041): reconcile BEFORE retrieving credentials
  // from Secrets Manager or calling adapter.testConnection.
  await assertRowOrg(existing, event, "write");

  const adapter = getAdapter(existing.type);
  const config =
    typeof existing.config === "string"
      ? JSON.parse(existing.config)
      : existing.config;

  // Retrieve credentials if available
  let credentials: Record<string, unknown> | undefined;
  if (existing.secretArn) {
    try {
      const secretResult = await secretsManager.send(
        new GetSecretValueCommand({ SecretId: existing.secretArn }),
      );
      credentials = JSON.parse(secretResult.SecretString || "{}");
    } catch (error) {
      console.warn("Failed to retrieve credentials:", error);
    }
  }

  // Set up scoped credentials if needed
  let scopedCredentials: ScopedCredentials | undefined;
  const { accountId, region } = await policyManager.getAccountContext();

  // CIT-456: the same ownership preflight connect runs, BEFORE any scoped role
  // is assumed. It also resolves identifiers (e.g. an OpenSearch collection
  // name to its id) that the grant is built from. A refusal is reported as a
  // failed test, not thrown: reads of the record (get/list/stats) never run
  // the preflight, so an existing datastore stays visible.
  if (adapter.preflight) {
    config.dataStoreId = dataStoreId;
    config.orgId = existing.orgId;
    try {
      await adapter.preflight(config, {
        dataStoreId,
        orgId: existing.orgId as string,
        // Same as connect: the resource exists, so the tags decide (see
        // updateDataStore). The recorded CREATE_NEW mode must not be used.
        provisionMode: "CONNECT_EXISTING",
        accountId,
        region,
      });
    } catch (error) {
      console.warn("testDataStoreConnection: preflight refused", {
        dataStoreId,
        type: existing.type,
        error: error instanceof Error ? error.name : "unknown",
      });
      return {
        success: false,
        message:
          error instanceof Error
            ? error.message
            : "Resource ownership verification failed",
        details: null,
      };
    }
  }

  const policies = adapter.requiredPolicies(config, accountId, region).connect;

  if (policies.length > 0) {
    try {
      const crossAccountExternalId = await validateCrossAccountConfig(
        config,
        policyManager,
        { org: existing.orgId as string | undefined, mode: "existing" },
      );
      scopedCredentials = await policyManager.assumeScopedRole(
        dataStoreId,
        accountId,
        "datastore",
        config.crossAccountRoleArn,
        crossAccountExternalId,
        datastoreTrust(config, existing.orgId as string | undefined),
      );
    } catch (error) {
      console.warn("Failed to assume scoped role for test:", error);
    }
  }

  const testResult = await adapter.testConnection(
    config,
    dispatchCreds(adapter, scopedCredentials, credentials),
  );

  return {
    success: testResult.success,
    message: testResult.message,
    details: testResult.details ? JSON.stringify(testResult.details) : null,
  };
}
