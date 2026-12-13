/**
 * identity.ts — who is calling a capability broker (CIT-783).
 *
 * The caller is the SigV4 identity that the Lambda function URL (auth type
 * AWS_IAM) verified before it invoked the function. It arrives in
 * `requestContext.authorizer.iam.userArn`, which the platform sets and the
 * caller cannot write. The payload, the headers, the query string and the
 * session name (chosen by the caller when it assumes the role) are never read
 * as identity.
 *
 * Only an assumed `citadel-int-<integrationId>` role of this broker's own
 * account and partition resolves. Anything else (no signature, a user, another
 * role family, another account, a near-miss name) is refused. The refusal
 * carries a reason for the log; the caller is told nothing about it.
 */

/** Role-name prefix PolicyManager gives integration roles (`policy-manager.ts`). */
export const INTEGRATION_ROLE_PREFIX = "citadel-int-";

/** An integration id is a lowercase v4 uuid (`uuidv4()` in integration-resolver). */
const UUID_SOURCE =
  "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

const ASSUMED_INTEGRATION_ROLE_RE = new RegExp(
  `^arn:(aws[a-z-]*):sts::(\\d{12}):assumed-role/${INTEGRATION_ROLE_PREFIX}(${UUID_SOURCE})/[\\w+=,.@-]{2,64}$`,
);

const FUNCTION_ARN_RE =
  /^arn:(aws[a-z-]*):lambda:[a-z0-9-]+:(\d{12}):function:([\w-]{1,64})(?::[\w$-]+)?$/;

/** What a broker knows about itself, from its own invoked function ARN. */
export interface BrokerSelf {
  partition: string;
  accountId: string;
  functionName: string;
}

export function selfFromFunctionArn(arn: unknown): BrokerSelf | undefined {
  if (typeof arn !== "string") return undefined;
  const m = FUNCTION_ARN_RE.exec(arn);
  if (!m) return undefined;
  return { partition: m[1], accountId: m[2], functionName: m[3] };
}

export type CallerRefusal =
  "unsigned" | "not_integration_role" | "other_account";

export type CallerResult =
  | { ok: true; integrationId: string; roleName: string }
  | { ok: false; reason: CallerRefusal };

function signedIdentity(
  event: unknown,
): { userArn: string; accountId: unknown } | undefined {
  if (event === null || typeof event !== "object") return undefined;
  const requestContext = (event as { requestContext?: unknown }).requestContext;
  if (requestContext === null || typeof requestContext !== "object") {
    return undefined;
  }
  const authorizer = (requestContext as { authorizer?: unknown }).authorizer;
  if (authorizer === null || typeof authorizer !== "object") return undefined;
  const iam = (authorizer as { iam?: unknown }).iam;
  if (iam === null || typeof iam !== "object") return undefined;
  const { userArn, accountId } = iam as {
    userArn?: unknown;
    accountId?: unknown;
  };
  if (typeof userArn !== "string" || userArn.length === 0) return undefined;
  return { userArn, accountId };
}

/**
 * Maps the signed caller of a function URL request to its integration id.
 * Never throws.
 */
export function resolveCaller(event: unknown, self: BrokerSelf): CallerResult {
  const identity = signedIdentity(event);
  if (!identity) return { ok: false, reason: "unsigned" };

  const m = ASSUMED_INTEGRATION_ROLE_RE.exec(identity.userArn);
  if (!m) return { ok: false, reason: "not_integration_role" };
  const [, partition, accountId, integrationId] = m;

  if (partition !== self.partition || accountId !== self.accountId) {
    return { ok: false, reason: "other_account" };
  }
  // The request context names the account separately; the two must agree.
  if (identity.accountId !== undefined && identity.accountId !== accountId) {
    return { ok: false, reason: "other_account" };
  }
  return {
    ok: true,
    integrationId,
    roleName: `${INTEGRATION_ROLE_PREFIX}${integrationId}`,
  };
}
