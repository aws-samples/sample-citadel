/**
 * The read-only twin of an S3 data store's role (CIT-787, part 2).
 *
 * A data store has a tenant-assumable role `citadel-ds-<id>` that can list,
 * read and write its bucket, and that only the platform's own functions can
 * assume. The cap-docparse broker has to read one object of such a bucket for
 * an agent. It does that through a second role, `citadel-ds-ro-<id>`: it sits
 * in the same `citadel-ds-` family (so the datastore permissions boundary and
 * the data store resolver's existing IAM grants cover it), grants
 * `s3:GetObject` on the objects of that one bucket and nothing else, and
 * trusts the resolver role and the broker role. No existing role is changed.
 *
 * This module is pure data and string building (no AWS SDK, no CDK), so the
 * resolver that keeps the twin with its store, the operator script that
 * backfills twins for older stores and the broker's reader share one
 * definition of the names, the policy and the rule for which stores get one.
 */
import type { PolicyStatement } from "../adapters/base";

/** Role-name prefix of every twin: PolicyManager's `citadel-ds-` + `ro-<id>`. */
export const READ_TWIN_ROLE_PREFIX = "citadel-ds-ro-";

/** Tag that marks a role as the read-only twin of a data store. */
export const READ_TWIN_TAG_KEY = "citadel:read-twin";
export const READ_TWIN_TAG_VALUE = "true";

/** A data store id as it may appear in a role name: the platform's UUIDs fit. */
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,39}$/;

/** 3 to 63 characters: lower-case letters, digits, hyphens and periods. */
const BUCKET_RE = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const IPV4_LIKE_RE = /^\d{1,3}(\.\d{1,3}){3}$/;

function assertSafeId(dataStoreId: string): void {
  if (typeof dataStoreId !== "string" || !SAFE_ID_RE.test(dataStoreId)) {
    throw new Error("Refusing a data store id that is not safe in a role name");
  }
}

/** PolicyManager resource id of the twin (its scope adds `citadel-ds-`). */
export function readTwinResourceId(dataStoreId: string): string {
  assertSafeId(dataStoreId);
  return `ro-${dataStoreId}`;
}

/** Name of the twin role of a data store. */
export function readTwinRoleName(dataStoreId: string): string {
  assertSafeId(dataStoreId);
  return `${READ_TWIN_ROLE_PREFIX}${dataStoreId}`;
}

/** ARN of the twin role of a data store in an account. */
export function readTwinRoleArn(
  accountId: string,
  dataStoreId: string,
): string {
  return `arn:aws:iam::${accountId}:role/${readTwinRoleName(dataStoreId)}`;
}

/**
 * The bucket of a data store's config, normalised the way the S3 adapter
 * normalises it (trimmed, lower-cased), or undefined when it is not a plain
 * bucket name. A name with a wildcard, a slash or a policy variable is never
 * put into a policy.
 */
export function readTwinBucket(config: unknown): string | undefined {
  if (config === null || typeof config !== "object" || Array.isArray(config)) {
    return undefined;
  }
  const raw = (config as { bucketName?: unknown }).bucketName;
  if (typeof raw !== "string") return undefined;
  const name = raw.trim().toLowerCase();
  if (!BUCKET_RE.test(name) || name.includes("..") || IPV4_LIKE_RE.test(name)) {
    return undefined;
  }
  return name;
}

/**
 * The policy of a twin: `s3:GetObject` on the objects of one bucket. No list,
 * no write, no bucket-level action.
 */
export function readTwinPolicies(bucket: string): PolicyStatement[] {
  if (readTwinBucket({ bucketName: bucket }) !== bucket) {
    throw new Error("Refusing a bucket name that is not a plain bucket name");
  }
  return [
    {
      actions: ["s3:GetObject"],
      resources: [`arn:aws:s3:::${bucket}/*`],
    },
  ];
}

/**
 * Which stores get a twin: an S3 store whose bucket is a plain name and that
 * names no customer-account role. A store behind a customer role lives in
 * another account, where a platform role cannot be created.
 */
export function readTwinTarget(
  type: unknown,
  config: unknown,
): { bucket: string } | undefined {
  if (type !== "S3") return undefined;
  const bucket = readTwinBucket(config);
  if (bucket === undefined) return undefined;
  const cross = (config as { crossAccountRoleArn?: unknown })
    .crossAccountRoleArn;
  if (cross !== undefined && cross !== null && cross !== "") return undefined;
  return { bucket };
}

/** Tags of a twin: the tenant's tags plus the marker, which always wins. */
export function readTwinTags(
  tenantTags: Record<string, string> | undefined,
): Record<string, string> {
  return { ...(tenantTags ?? {}), [READ_TWIN_TAG_KEY]: READ_TWIN_TAG_VALUE };
}
