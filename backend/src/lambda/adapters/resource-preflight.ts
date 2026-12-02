/**
 * Shared ownership preflight for AWS datastore adapters that name an existing
 * resource (cluster, keyspace, collection, feature group, ...) in
 * tenant-controlled config.
 *
 * Why this exists: the tenant-assumable `citadel-ds-<id>` role is built from
 * the identifier the tenant typed. Unless the platform first proves the named
 * resource is this organisation's, a tenant can point the grant at someone
 * else's resource (or, when the identifier is absent, at every resource of
 * that type). DynamoDB, RDS, S3 and knowledge bases already do this in their
 * own `preflight`; this helper gives every other AWS type the same contract:
 *
 *   1. the identifier must be present and well-formed (never widened to `*`),
 *   2. the resource must exist in this account and region (the tag read runs
 *      with the platform role against an ARN built from the platform's own
 *      account and region, never one taken from tenant input), and
 *   3. it must carry this organisation's `citadel:orgId` tag.
 *
 * Every refusal is the same opaque `ResourceOwnershipError`.
 */
import {
  OwnershipTag,
  ResourceOwnershipError,
  emitOwnershipRefused,
  isPlatformResourceName,
  tagsMatchDatastore,
  tagsMatchOrg,
} from "./resource-ownership";

export interface PreflightContext {
  dataStoreId: string;
  orgId: string;
  provisionMode?: string;
  /** Platform account. Required by adapters that build a resource ARN. */
  accountId?: string;
  /** Platform region. Required by adapters that build a resource ARN. */
  region?: string;
}

/** Build a type guard that accepts only strings matching `pattern`. */
export function identifierGuard(
  pattern: RegExp,
): (value: unknown) => value is string {
  return (value: unknown): value is string =>
    typeof value === "string" && pattern.test(value);
}

/** Identifier shapes, mirroring each AWS service's own naming rules. */
export const RDS_CLUSTER_ID = identifierGuard(/^[A-Za-z][A-Za-z0-9-]{0,62}$/);
export const REDSHIFT_CLUSTER_ID = identifierGuard(/^[a-z][a-z0-9-]{0,62}$/);
export const ELASTICACHE_CLUSTER_ID = identifierGuard(
  /^[A-Za-z][A-Za-z0-9-]{0,49}$/,
);
export const TIMESTREAM_DATABASE_NAME = identifierGuard(
  /^[A-Za-z0-9_.-]{3,256}$/,
);
export const KEYSPACE_NAME = identifierGuard(/^[A-Za-z][A-Za-z0-9_]{0,47}$/);
export const AOSS_COLLECTION_NAME = identifierGuard(/^[a-z][a-z0-9-]{2,31}$/);
export const AOSS_COLLECTION_ID = identifierGuard(/^[a-z0-9]{3,40}$/);
export const SAGEMAKER_FEATURE_GROUP_NAME = identifierGuard(
  /^[A-Za-z0-9]([-_]*[A-Za-z0-9]){0,63}$/,
);
export const S3_TABLE_BUCKET_NAME = identifierGuard(
  /^[a-z0-9][a-z0-9-]{2,62}$/,
);

/**
 * Read the identifier a connect grant is built from. A missing or malformed
 * value yields `undefined`, and the adapter then returns an EMPTY connect
 * policy list: no tenant-assumable role is minted and the data-plane client
 * fails closed on missing scoped credentials. A grant is never widened to `*`.
 */
export function validIdentifier(
  config: Record<string, unknown>,
  key: string,
  isValid: (value: unknown) => value is string,
): string | undefined {
  const value = config[key];
  return isValid(value) ? value : undefined;
}

/**
 * Run the ownership preflight for one named resource.
 *
 * - CREATE_NEW with no identifier: allowed (provision() generates one).
 * - Any other missing or malformed identifier: refused.
 * - CREATE_NEW with an identifier: must be well formed and outside the
 *   platform namespace (`citadel-*`); the resource does not exist yet.
 * - CONNECT_EXISTING: `readTags` must succeed (the resource exists and the
 *   platform role may read it) and the tags must carry this organisation's
 *   `citadel:orgId`. A platform-namespace name is refused unless the tags name
 *   this very datastore (a resource Citadel provisioned for it).
 *
 * @returns the verified identifier, or undefined when CREATE_NEW omitted it.
 */
export async function preflightOwnedResource(opts: {
  /** Metric label, e.g. "Aurora". */
  label: string;
  identifier: unknown;
  isValid: (value: unknown) => value is string;
  ctx: PreflightContext;
  readTags: (identifier: string) => Promise<OwnershipTag[]>;
  /**
   * True when `citadel-*` is an ordinary tenant namespace for this resource
   * (S3 buckets are all named `citadel-*`), so the platform-name rule does not
   * apply and the organisation tag alone decides.
   */
  platformNamesAreTenantNames?: boolean;
}): Promise<string | undefined> {
  const { label, identifier, isValid, ctx, readTags } = opts;
  const isPlatformName = (name: string): boolean =>
    opts.platformNamesAreTenantNames ? false : isPlatformResourceName(name);
  const refuse = (): never => {
    emitOwnershipRefused(label, "preflight");
    throw new ResourceOwnershipError("resource");
  };
  const isCreate = ctx.provisionMode === "CREATE_NEW";

  if (identifier === undefined && isCreate) return undefined;
  if (!isValid(identifier)) return refuse();

  if (isCreate) {
    if (isPlatformName(identifier)) refuse();
    return identifier;
  }

  let tags: OwnershipTag[];
  try {
    tags = await readTags(identifier);
  } catch {
    return refuse();
  }
  const provisionedForThisDatastore = tagsMatchDatastore(
    tags,
    ctx.dataStoreId,
    ctx.orgId,
  );
  if (!provisionedForThisDatastore) {
    if (isPlatformName(identifier)) refuse();
    if (!tagsMatchOrg(tags, ctx.orgId)) refuse();
  }
  return identifier;
}

/** Account and region from the preflight context, or refuse (fail closed). */
export function requirePlatformScope(
  label: string,
  ctx: PreflightContext,
): { accountId: string; region: string } {
  if (!ctx.accountId || !ctx.region) {
    emitOwnershipRefused(label, "preflight");
    throw new ResourceOwnershipError("resource");
  }
  return { accountId: ctx.accountId, region: ctx.region };
}

/** Normalise `{key,value}` or `{Key,Value}` tag lists to OwnershipTag[]. */
export function toOwnershipTags(
  tags:
    | Array<{ Key?: string; Value?: string; key?: string; value?: string }>
    | undefined,
): OwnershipTag[] {
  return (tags ?? []).map((t) => ({
    Key: t.Key ?? t.key,
    Value: t.Value ?? t.value,
  }));
}
