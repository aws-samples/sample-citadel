/**
 * Organisation-minted STS external id (confused-deputy guard).
 *
 * Citadel, not the tenant, chooses the external id it presents when it assumes
 * a customer's role, and when it conditions the trust policy of the
 * `citadel-ds-*` roles. One id per organisation, stored as an
 * `EXTERNAL_ID#<org name>` sibling row in the organisations table. The org
 * NAME is the tenancy key (the caller's claim and every record's `orgId`
 * carry the name), the same keying `TAG_POLICY#<name>` uses, so a hop reads
 * the id with the key it already holds.
 *
 * Minting is write-once (`attribute_not_exists(orgId)`), so concurrent mints
 * converge on the first writer's value. The id is not a secret, but it is
 * never logged.
 *
 * Legacy rule: a record created before this existed may carry a tenant-chosen
 * id. {@link resolveHopExternalId} keeps honouring it, with an
 * `ExternalIdLegacyUsed` metric, until `EXTERNAL_ID_LEGACY_CUTOFF` (ISO date)
 * has passed; after that it refuses and points at re-attestation.
 */
import { randomBytes } from "crypto";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
} from "@aws-sdk/lib-dynamodb";
import { emitMetrics } from "./emf";
import type { CrossAccountHop } from "./cross-account-hops";

export const EXTERNAL_ID_MINTED_MESSAGE =
  "external id is minted by the platform";
export const EXTERNAL_ID_METRIC_NAMESPACE = "Citadel/Authz";
export const EXTERNAL_ID_LEGACY_USED_METRIC = "ExternalIdLegacyUsed";
export const EXTERNAL_ID_CACHE_TTL_MS = 60_000;

/**
 * Which cross-account role hop is resolving an id (metric dimension). The
 * catalogue lives in ./cross-account-hops so the stacks can publish the role
 * ARN of every hop (the organisation trust policy names them).
 */
export type ExternalIdHop = CrossAccountHop;

/** Thrown, fail closed, when no usable organisation id can be produced. */
export class OrgExternalIdError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OrgExternalIdError";
  }
}

export function orgExternalIdKey(orgName: string): string {
  return `EXTERNAL_ID#${orgName}`;
}

let _doc: DynamoDBDocumentClient | null = null;
function doc(): DynamoDBDocumentClient {
  if (!_doc) _doc = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  return _doc;
}

function table(): string {
  const t = process.env.ORGANIZATIONS_TABLE;
  if (!t) {
    throw new OrgExternalIdError(
      "organization external id unavailable: ORGANIZATIONS_TABLE is not configured",
    );
  }
  return t;
}

const cache = new Map<string, { id: string; at: number }>();

/** Test hook: drop the 60 s cache. */
export function __resetExternalIdCacheForTests(): void {
  cache.clear();
}

async function getRow(
  key: string,
): Promise<Record<string, unknown> | undefined> {
  const out = await doc().send(
    new GetCommand({
      TableName: table(),
      Key: { orgId: key },
      ConsistentRead: true,
    }),
  );
  return out.Item as Record<string, unknown> | undefined;
}

/** 192 bits from the CSPRNG, base64url (32 characters). */
function mintExternalId(): string {
  return randomBytes(24).toString("base64url");
}

/**
 * Map the caller's org reference (name, or the organisation UUID) to a live
 * org NAME. Returns undefined when the org does not exist or its name was
 * tombstoned (deleted).
 */
async function liveOrgName(org: string): Promise<string | undefined> {
  const reservation = await getRow(`NAME#${org}`);
  if (reservation) {
    return reservation.itemType === "name_reservation" ? org : undefined;
  }
  const byId = await getRow(org);
  const name = byId?.name;
  if (
    byId &&
    byId.itemType === undefined &&
    typeof name === "string" &&
    name !== ""
  ) {
    return name;
  }
  return undefined;
}

/**
 * Write-once issue of the id row for a KNOWN-live organisation name (used by
 * organisation creation, which just reserved the name). Returns the stored id,
 * which is the winner's value when a concurrent writer got there first.
 */
export async function issueOrgExternalId(orgName: string): Promise<string> {
  const key = orgExternalIdKey(orgName);
  const candidate = mintExternalId();
  try {
    await doc().send(
      new PutCommand({
        TableName: table(),
        Item: {
          orgId: key,
          itemType: "org_external_id",
          externalId: candidate,
          createdAt: new Date().toISOString(),
        },
        ConditionExpression: "attribute_not_exists(orgId)",
      }),
    );
    return candidate;
  } catch (err) {
    if (
      !(err instanceof Error) ||
      err.name !== "ConditionalCheckFailedException"
    ) {
      throw err;
    }
    const stored = (await getRow(key))?.externalId;
    if (typeof stored !== "string" || stored === "") throw err;
    return stored;
  }
}

/** Remove an organisation's id row (organisation deletion). */
export async function revokeOrgExternalId(orgName: string): Promise<void> {
  await doc().send(
    new DeleteCommand({
      TableName: table(),
      Key: { orgId: orgExternalIdKey(orgName) },
    }),
  );
  cache.delete(orgName);
}

/**
 * The organisation's external id.
 *
 * - Returns the stored id when one was issued.
 * - With `mint: true`, issues one (write-once, concurrent mints converge).
 * - Fails closed (throws {@link OrgExternalIdError}) when the organisation
 *   does not exist, and, without `mint`, when no id has been issued yet.
 *
 * Cached for 60 s per org.
 */
export async function resolveOrgExternalId(
  org: string,
  opts: { mint?: boolean } = {},
): Promise<string> {
  if (typeof org !== "string" || org.trim() === "") {
    throw new OrgExternalIdError(
      "organization external id unavailable: organization is unknown",
    );
  }
  const hit = cache.get(org);
  if (hit && Date.now() - hit.at < EXTERNAL_ID_CACHE_TTL_MS) return hit.id;

  const name = await liveOrgName(org);
  if (!name) {
    throw new OrgExternalIdError(
      "organization external id unavailable: organization does not exist",
    );
  }

  const key = orgExternalIdKey(name);
  let id = (await getRow(key))?.externalId;
  if (typeof id !== "string" || id === "") {
    if (!opts.mint) {
      throw new OrgExternalIdError(
        "organization external id has not been issued yet; an administrator must open the organization's external id first",
      );
    }
    id = await issueOrgExternalId(name);
  }
  if (typeof id !== "string" || id === "") {
    throw new OrgExternalIdError(
      "organization external id unavailable: stored value is unreadable",
    );
  }
  const issued: string = id;
  cache.set(org, { id: issued, at: Date.now() });
  cache.set(name, { id: issued, at: Date.now() });
  return issued;
}

/** Reject a tenant-supplied external id on a new record. */
export function rejectClientExternalId(
  value: unknown,
  makeError: (message: string) => Error = (m) => new Error(m),
): void {
  if (typeof value === "string" && value.trim() !== "") {
    throw makeError(EXTERNAL_ID_MINTED_MESSAGE);
  }
}

/**
 * Whether the legacy (tenant-chosen) external id is still accepted.
 *
 * Refused by default: an unset, blank or unparseable
 * `EXTERNAL_ID_LEGACY_CUTOFF`, or one that is in the past, refuses. Only a
 * valid future ISO date opens a grace period, ending at that date. An
 * unparseable value refuses (a typo must not widen access) and logs one
 * warning so the operator sees why.
 */
type CutoffState = "refused" | "grace";

function legacyCutoffState(now: number = Date.now()): CutoffState {
  const raw = process.env.EXTERNAL_ID_LEGACY_CUTOFF;
  if (!raw || raw.trim() === "") return "refused";
  const at = Date.parse(raw);
  if (Number.isNaN(at)) {
    console.warn(
      "EXTERNAL_ID_LEGACY_CUTOFF is not a valid ISO date; legacy external ids are refused",
    );
    return "refused";
  }
  return now >= at ? "refused" : "grace";
}

/**
 * The external id to present on one cross-account hop.
 *
 * `legacyId` is the id stored on a record created before org-minted ids. When
 * present it is refused unless `EXTERNAL_ID_LEGACY_CUTOFF` names a future
 * date (an opt-in grace period); during that period it is used and counted by
 * the `ExternalIdLegacyUsed` metric. Otherwise the organisation's id is used.
 */
export async function resolveHopExternalId(args: {
  org: string;
  hop: ExternalIdHop;
  legacyId?: string;
}): Promise<string> {
  const legacy =
    typeof args.legacyId === "string" && args.legacyId.trim() !== ""
      ? args.legacyId
      : undefined;
  if (legacy) {
    if (legacyCutoffState() === "refused") {
      throw new OrgExternalIdError(
        "This record uses a tenant-chosen external id, which is no longer accepted. Re-attest the record so it uses the organization's external id.",
      );
    }
    emitMetrics({
      namespace: EXTERNAL_ID_METRIC_NAMESPACE,
      metrics: [
        { name: EXTERNAL_ID_LEGACY_USED_METRIC, value: 1, unit: "Count" },
      ],
      dimensions: { Hop: args.hop },
    });
    return legacy;
  }
  return resolveOrgExternalId(args.org);
}
