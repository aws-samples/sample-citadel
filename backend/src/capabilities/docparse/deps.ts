/**
 * deps.ts — what the cap-docparse broker takes from the account (CIT-787):
 * the data store table, the parser Lambda, Textract and the daily page
 * counter. Tests replace each one (see handler.ts); only this file touches
 * these clients.
 *
 * The object reader (reader.ts) assumes the read-only twin role of the data
 * store, in the account named by DOCPARSE_ACCOUNT_ID. Without a valid value
 * `reader` stays undefined and the handler answers 503 `not_configured` to
 * every request that gets that far.
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  QueryCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import {
  DetectDocumentTextCommand,
  TextractClient,
} from "@aws-sdk/client-textract";
import { CapabilityError } from "../broker";
import {
  COUNTER_COUNT_ATTRIBUTE,
  COUNTER_KEY_ATTRIBUTE,
  COUNTER_TTL_ATTRIBUTE,
} from "../constants";
import { DOCPARSE_CAPABILITY } from "./constants";
import type { DataStoreRef, DocparseDeps } from "./handler";
import { OCR_TIMEOUT_MS, PARSE_LIMITS } from "./limits";
import { defaultTwinObjectReader } from "./reader";

const ORG_INDEX = "OrgIndex";
/** An organisation's data stores fit in a few pages; more is refused, not walked. */
const MAX_QUERY_PAGES = 20;
const DAY_MS = 86_400_000;
const TTL_GRACE_SECONDS = 2 * 60 * 60;
/** The parser's own time cap plus the invoke round trip. */
const PARSE_INVOKE_TIMEOUT_MS = PARSE_LIMITS.timeoutSeconds * 1000 + 5_000;

const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const lambdaClient = new LambdaClient({});
const textract = new TextractClient({});

function requiredEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not configured`);
  return v;
}

/** A data store row's `config` (a JSON string, or already an object) as an object. */
function configOf(config: unknown): Record<string, unknown> | undefined {
  let parsed: unknown = config;
  if (typeof config === "string") {
    try {
      parsed = JSON.parse(config);
    } catch {
      return undefined;
    }
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return undefined;
  }
  return parsed as Record<string, unknown>;
}

/** The bucket of a data store row's `config`, lower-cased. */
function bucketOf(config: unknown): string | undefined {
  const name = configOf(config)?.bucketName;
  return typeof name === "string" && name.trim() !== ""
    ? name.trim().toLowerCase()
    : undefined;
}

/** True when the row's `config` names a customer-account role (no twin role exists for it). */
function crossAccountOf(config: unknown): boolean {
  const role = configOf(config)?.crossAccountRoleArn;
  return role !== undefined && role !== null && role !== "";
}

/**
 * The S3 data stores of ONE organisation that name `bucket`: a query on the
 * organisation index, so a row of another organisation cannot be returned.
 */
export async function findDataStores(
  orgId: string,
  bucket: string,
): Promise<DataStoreRef[]> {
  const table = requiredEnv("DATASTORES_TABLE");
  const found: DataStoreRef[] = [];
  let startKey: Record<string, unknown> | undefined;
  for (let page = 0; page < MAX_QUERY_PAGES; page++) {
    const out = await docClient.send(
      new QueryCommand({
        TableName: table,
        IndexName: ORG_INDEX,
        KeyConditionExpression: "orgId = :org",
        ExpressionAttributeValues: { ":org": orgId },
        ProjectionExpression: "dataStoreId, orgId, #type, #status, config",
        ExpressionAttributeNames: { "#type": "type", "#status": "status" },
        ExclusiveStartKey: startKey,
      }),
    );
    for (const item of out.Items ?? []) {
      const itemBucket = bucketOf(item.config);
      if (
        typeof item.dataStoreId === "string" &&
        typeof item.orgId === "string" &&
        typeof item.type === "string" &&
        typeof item.status === "string" &&
        itemBucket === bucket
      ) {
        found.push({
          dataStoreId: item.dataStoreId,
          orgId: item.orgId,
          type: item.type,
          status: item.status,
          bucket: itemBucket,
          crossAccount: crossAccountOf(item.config),
        });
      }
    }
    startKey = out.LastEvaluatedKey;
    if (!startKey) return found;
  }
  throw new Error("data store listing did not end");
}

/** The parser Lambda's answer, unchecked. Any failure is a short code, never its text. */
export async function parseDocument(
  kind: "xlsx" | "pdf",
  bytes: Buffer,
): Promise<unknown> {
  const functionName = requiredEnv("DOCPARSE_PARSER_FUNCTION");
  let out;
  try {
    out = await lambdaClient.send(
      new InvokeCommand({
        FunctionName: functionName,
        InvocationType: "RequestResponse",
        Payload: Buffer.from(
          JSON.stringify({
            kind,
            data: bytes.toString("base64"),
            limits: PARSE_LIMITS,
          }),
        ),
      }),
      { abortSignal: AbortSignal.timeout(PARSE_INVOKE_TIMEOUT_MS) },
    );
  } catch (err) {
    if (err instanceof Error && err.name === "TimeoutError") {
      throw new CapabilityError(504, "parse_timeout");
    }
    throw new CapabilityError(502, "parse_failed");
  }
  if (out.FunctionError || !out.Payload) {
    throw new CapabilityError(502, "parse_failed");
  }
  try {
    return JSON.parse(Buffer.from(out.Payload).toString("utf8"));
  } catch {
    throw new CapabilityError(502, "parse_failed");
  }
}

export function ocrPageKey(integrationId: string, nowMs: number): string {
  const day = new Date(nowMs).toISOString().slice(0, 10).replace(/-/g, "");
  return `CAP#${DOCPARSE_CAPABILITY}#INT#${integrationId}#TEXTRACT#${day}`;
}

/**
 * Takes one page of the day's Textract pages with one conditional update, so
 * two calls cannot both take the last page. False when the day is full.
 */
export async function takeOcrPage(
  integrationId: string,
  limit: number,
  nowMs: number,
): Promise<boolean> {
  const ttl =
    (Math.floor(nowMs / DAY_MS) + 1) * (DAY_MS / 1000) + TTL_GRACE_SECONDS;
  try {
    await docClient.send(
      new UpdateCommand({
        TableName: requiredEnv("CAPABILITY_COUNTERS_TABLE"),
        Key: { [COUNTER_KEY_ATTRIBUTE]: ocrPageKey(integrationId, nowMs) },
        UpdateExpression: "ADD #count :one SET #ttl = :ttl",
        ConditionExpression: "attribute_not_exists(#count) OR #count < :limit",
        ExpressionAttributeNames: {
          "#count": COUNTER_COUNT_ATTRIBUTE,
          "#ttl": COUNTER_TTL_ATTRIBUTE,
        },
        ExpressionAttributeValues: { ":one": 1, ":limit": limit, ":ttl": ttl },
      }),
    );
    return true;
  } catch (err) {
    if (
      err instanceof Error &&
      err.name === "ConditionalCheckFailedException"
    ) {
      return false;
    }
    throw err;
  }
}

const UNSUPPORTED_DOCUMENT_ERRORS: ReadonlySet<string> = new Set([
  "UnsupportedDocumentException",
  "BadDocumentException",
  "DocumentTooLargeException",
  "InvalidParameterException",
]);
const BUSY_ERRORS: ReadonlySet<string> = new Set([
  "ProvisionedThroughputExceededException",
  "ThrottlingException",
]);

/** The lines Textract finds in one image or one single-page PDF. */
export async function ocr(bytes: Buffer): Promise<string> {
  let out;
  try {
    out = await textract.send(
      new DetectDocumentTextCommand({
        Document: { Bytes: new Uint8Array(bytes) },
      }),
      { abortSignal: AbortSignal.timeout(OCR_TIMEOUT_MS) },
    );
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    if (name === "TimeoutError") throw new CapabilityError(504, "ocr_timeout");
    if (UNSUPPORTED_DOCUMENT_ERRORS.has(name)) {
      throw new CapabilityError(422, "unsupported_document");
    }
    if (BUSY_ERRORS.has(name)) throw new CapabilityError(503, "ocr_busy");
    throw new CapabilityError(502, "ocr_failed");
  }
  return (out.Blocks ?? [])
    .filter((b) => b.BlockType === "LINE" && typeof b.Text === "string")
    .map((b) => b.Text as string)
    .join("\n");
}

/** The reader, once the broker is told the 12-digit account of the twin roles. */
function configuredReader(): DocparseDeps["reader"] {
  const account = process.env.DOCPARSE_ACCOUNT_ID;
  return account !== undefined && /^\d{12}$/.test(account)
    ? defaultTwinObjectReader(account)
    : undefined;
}

export function defaultDocparseDeps(): DocparseDeps {
  return {
    reader: configuredReader(),
    findDataStores,
    parse: parseDocument,
    takeOcrPage,
    ocr,
  };
}
