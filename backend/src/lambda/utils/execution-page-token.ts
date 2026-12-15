/**
 * Page token for listExecutions (CIT-704).
 *
 * The token is opaque to the client: base64url of a small JSON envelope that
 * carries the DynamoDB LastEvaluatedKey of the WorkflowIndex query together
 * with the workflow and the caller's organisation it was minted for. A token
 * presented for a different workflow or organisation is refused, so a cursor
 * cannot be replayed across workflows or tenants. The tenancy check on the
 * workflow row still runs on every call; the binding is an extra guard, not a
 * replacement for it.
 */

export const LIST_EXECUTIONS_MAX_LIMIT = 100;

const TOKEN_VERSION = 1;

/** Sorted attribute names of a WorkflowIndex LastEvaluatedKey. */
const EXPECTED_KEY_ATTRIBUTES = ["executionId", "startedAt", "workflowId"];

type Key = Record<string, unknown>;

interface TokenEnvelope {
  v: number;
  w: string;
  o: string;
  k: Key;
}

function validation(message: string): Error {
  return new Error(`ValidationError: ${message}`);
}

function isKey(value: unknown): value is Key {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/**
 * The page size for the Query. `undefined` means the caller passed none: the
 * query runs without a Limit, exactly as before this change. A value that is
 * not a positive integer is refused; a larger one is capped.
 */
export function resolveListExecutionsLimit(
  limit: number | null | undefined,
): number | undefined {
  if (limit === undefined || limit === null) {
    return undefined;
  }
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1) {
    throw validation("limit must be a positive integer");
  }
  return Math.min(limit, LIST_EXECUTIONS_MAX_LIMIT);
}

export function encodeExecutionPageToken(
  workflowId: string,
  orgId: string | null,
  lastEvaluatedKey: Key,
): string {
  const envelope: TokenEnvelope = {
    v: TOKEN_VERSION,
    w: workflowId,
    o: orgId ?? "",
    k: lastEvaluatedKey,
  };
  return Buffer.from(JSON.stringify(envelope), "utf8").toString("base64url");
}

/** The ExclusiveStartKey for a token, or a validation error. */
export function decodeExecutionPageToken(
  token: string,
  workflowId: string,
  orgId: string | null,
): Key {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(token, "base64url").toString("utf8"));
  } catch {
    throw validation("Invalid nextToken");
  }
  if (
    !isKey(parsed) ||
    parsed.v !== TOKEN_VERSION ||
    typeof parsed.w !== "string" ||
    typeof parsed.o !== "string" ||
    !isKey(parsed.k)
  ) {
    throw validation("Invalid nextToken");
  }
  if (parsed.w !== workflowId || parsed.o !== (orgId ?? "")) {
    throw validation("nextToken was not issued for this workflow");
  }
  // The key is the WorkflowIndex key of one of this workflow's rows: exactly
  // the three key attributes, each a non-empty string. Anything else would
  // reach DynamoDB and come back as a raw ValidationException.
  const keyNames = Object.keys(parsed.k).sort();
  if (
    keyNames.length !== EXPECTED_KEY_ATTRIBUTES.length ||
    keyNames.some((name, i) => name !== EXPECTED_KEY_ATTRIBUTES[i]) ||
    keyNames.some((name) => {
      const value = (parsed.k as Key)[name];
      return typeof value !== "string" || value === "";
    }) ||
    parsed.k.workflowId !== workflowId
  ) {
    throw validation("Invalid nextToken");
  }
  return parsed.k;
}
