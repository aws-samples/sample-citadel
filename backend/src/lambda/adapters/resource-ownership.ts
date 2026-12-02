/**
 * Shared ownership checks for adapters that provision, connect to, or delete
 * AWS resources named in tenant-controlled datastore config (DynamoDB tables,
 * RDS instances).
 *
 * Why this exists: the datastore-resolver Lambda role may only delete/describe
 * resources that carry *some* `citadel:dataStoreId` tag (backend-stack.ts).
 * IAM cannot compare that tag's value to the caller's datastore, so the
 * binding control is this code: before any destructive call, read the
 * resource's tags and require them to match the trusted datastore record.
 */
import { ProvisioningError } from "./errors";

/** Tag keys applied at create time and verified before delete/connect. */
export const OWNERSHIP_TAG_DATASTORE_ID = "citadel:dataStoreId";
export const OWNERSHIP_TAG_ORG_ID = "citadel:orgId";

/** Platform-owned resources are named with this prefix (citadel-<thing>-<env>). */
export const PLATFORM_RESOURCE_PREFIX = "citadel-";

/**
 * Characters allowed in a DynamoDB table name or RDS instance identifier.
 * Anything else (wildcards, ARNs, path separators, whitespace) is refused so
 * a tenant-supplied value can never widen an IAM resource pattern or select a
 * different resource than the one named.
 */
const SAFE_RESOURCE_NAME = /^[A-Za-z0-9_.-]{1,255}$/;

/** Opaque refusal: the message deliberately leaks nothing about the target. */
export class ResourceOwnershipError extends ProvisioningError {
  constructor(resource: "table" | "instance" | "resource") {
    super(`Resource ownership verification failed (${resource})`);
    this.name = "ResourceOwnershipError";
  }
}

export interface OwnershipTag {
  Key?: string;
  Value?: string;
}

export function isSafeResourceName(name: unknown): name is string {
  return typeof name === "string" && SAFE_RESOURCE_NAME.test(name);
}

export function isPlatformResourceName(name: string): boolean {
  return name.toLowerCase().startsWith(PLATFORM_RESOURCE_PREFIX);
}

/**
 * Extract the resource name from a recorded ARN. `marker` is the segment that
 * precedes the name (`table/` for DynamoDB, `:db:` for RDS).
 */
export function resourceNameFromArn(
  arn: unknown,
  marker: string,
): string | undefined {
  if (typeof arn !== "string") return undefined;
  const at = arn.lastIndexOf(marker);
  if (at < 0) return undefined;
  const name = arn.slice(at + marker.length);
  return isSafeResourceName(name) ? name : undefined;
}

export function tagValue(
  tags: OwnershipTag[] | undefined,
  key: string,
): string | undefined {
  return tags?.find((t) => t.Key === key)?.Value;
}

/** True when the tags name exactly this datastore AND organisation. */
export function tagsMatchDatastore(
  tags: OwnershipTag[] | undefined,
  dataStoreId: string,
  orgId: string,
): boolean {
  return (
    tagValue(tags, OWNERSHIP_TAG_DATASTORE_ID) === dataStoreId &&
    tagValue(tags, OWNERSHIP_TAG_ORG_ID) === orgId
  );
}

/** True when the tags carry this organisation's ownership tag (connect opt-in). */
export function tagsMatchOrg(
  tags: OwnershipTag[] | undefined,
  orgId: string,
): boolean {
  return tagValue(tags, OWNERSHIP_TAG_ORG_ID) === orgId;
}

/** Structured metric (EMF) so refusals are visible without leaking details. */
export function emitOwnershipRefused(adapter: string, operation: string): void {
  try {
    console.log(
      JSON.stringify({
        _aws: {
          Timestamp: Date.now(),
          CloudWatchMetrics: [
            {
              Namespace: "Citadel/Adapters",
              Dimensions: [["Adapter", "Operation"]],
              Metrics: [{ Name: "ResourceOwnershipRefused", Unit: "Count" }],
            },
          ],
        },
        Adapter: adapter,
        Operation: operation,
        ResourceOwnershipRefused: 1,
      }),
    );
  } catch (err) {
    console.error("emitOwnershipRefused failed", err);
  }
}
