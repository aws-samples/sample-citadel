/**
 * org-identity.ts: the single comparison for organisation names that differ
 * only by letter case.
 *
 * Tenancy compares organisation NAMES (see utils/auth-event.ts, decision
 * 228b3cc8), and names are stored verbatim. Some app manifests carry
 * "default" while the agents they bind carry "Default", so a plain `===`
 * refuses a bind that is within one organisation.
 *
 * A bare case-insensitive compare is NOT safe: names are reserved by exact
 * case (`NAME#<name>`, utils/org-name.ts), so "Acme" and "acme" can be two
 * different organisations. `sameOrganisation` therefore treats two strings
 * as one organisation only when the live organisation list proves it, and
 * fails closed on every other outcome (no match, several matches, empty
 * list, failed lookup). Exact equality stays the caller's fast path and is
 * never weakened. The stored manifests are not rewritten.
 *
 * CIT-589: organisations are compared by their canonical id, the `orgId` of
 * the organisation row, not by the name string. A name whose `NAME#` row is a
 * tombstone belonged to a DELETED organisation: it is stale, it resolves to
 * no organisation, and so it is never mapped onto a live organisation whose
 * name differs from it only by case (names are reserved by exact case, so
 * "acme" can be created after "Acme" is deleted). A mis-cased name of a LIVE
 * organisation, the case that motivated this module, still resolves. A
 * deleted organisation that has no tombstone (one created before the
 * reservation rows existed) cannot be told from a mis-cased live name.
 *
 * The same-organisation compare of a manifest orgId and an agent orgId must
 * go through this module everywhere it appears (the bind guard, the binding
 * name resolution, the cross-organisation binding scan).
 */
import { DynamoDBDocumentClient, ScanCommand } from "@aws-sdk/lib-dynamodb";

/** `itemType` of the row `deleteOrganization` leaves in place of a name reservation. */
const TOMBSTONE_ITEM_TYPE = "name_tombstone";

/** Letter-case folding used for every organisation-name comparison. */
export function normaliseOrgName(name: string): string {
  return name.toLowerCase();
}

/** A live organisation row: its canonical id and its name. */
export interface LiveOrganisation {
  /** The organisation row's `orgId`. Falls back to the name when a row has none. */
  orgId?: string;
  name: string;
}

/**
 * The organisations table as the matcher needs it: the live organisations and
 * the names of deleted ones (tombstoned `NAME#` rows).
 */
export interface OrgDirectory {
  live: readonly LiveOrganisation[];
  deletedNames: readonly string[];
}

const idOf = (org: LiveOrganisation): string => org.orgId ?? org.name;

/**
 * The canonical id of the live organisation that `name` denotes: the exact
 * live name, else the one live organisation whose name differs only by case.
 * `undefined` when the name is a deleted organisation's name, when no live
 * name matches, or when several do, so a stale or ambiguous name never
 * resolves.
 */
export function canonicalOrgId(
  name: string,
  directory: OrgDirectory,
): string | undefined {
  const exact = directory.live.find((org) => org.name === name);
  if (exact) return idOf(exact);
  if (directory.deletedNames.includes(name)) return undefined;
  const key = normaliseOrgName(name);
  const ids = new Set(
    directory.live
      .filter((org) => normaliseOrgName(org.name) === key)
      .map(idOf),
  );
  return ids.size === 1 ? [...ids][0] : undefined;
}

/**
 * Whether `a` and `b` are the same organisation. Requires two non-empty
 * strings that differ only by case and that both resolve to the same live
 * organisation id. Callers handle exact equality themselves.
 */
export function sameOrganisation(
  a: string | undefined,
  b: string | undefined,
  directory: OrgDirectory,
): boolean {
  if (!a || !b) return false;
  if (normaliseOrgName(a) !== normaliseOrgName(b)) return false;
  const idA = canonicalOrgId(a, directory);
  return idA !== undefined && idA === canonicalOrgId(b, directory);
}

/**
 * The organisations table as an OrgDirectory: every organisation row (no
 * `itemType`) and the name of every tombstoned `NAME#` row. Live reservation
 * rows are neither. A scan, because the table has no index on name; it holds
 * one row per organisation plus one reservation row per name. Request
 * handlers read eventually consistent; an owner-run script that acts on the
 * list passes `consistentRead: true`.
 */
export async function listOrganisationDirectory(
  doc: DynamoDBDocumentClient,
  tableName: string,
  options: { consistentRead?: boolean } = {},
): Promise<OrgDirectory> {
  const live: LiveOrganisation[] = [];
  const deletedNames: string[] = [];
  let lastKey: Record<string, unknown> | undefined;
  do {
    const resp = await doc.send(
      new ScanCommand({
        TableName: tableName,
        FilterExpression:
          "attribute_not_exists(itemType) OR itemType = :tombstone",
        ProjectionExpression: "orgId, #name, itemType",
        ExpressionAttributeNames: { "#name": "name" },
        ExpressionAttributeValues: { ":tombstone": TOMBSTONE_ITEM_TYPE },
        ...(options.consistentRead ? { ConsistentRead: true } : {}),
        ...(lastKey ? { ExclusiveStartKey: lastKey } : {}),
      }),
    );
    for (const item of resp.Items ?? []) {
      if (typeof item.name !== "string" || item.name.length === 0) continue;
      if (item.itemType === undefined) {
        live.push(
          typeof item.orgId === "string" && item.orgId.length > 0
            ? { orgId: item.orgId, name: item.name }
            : { name: item.name },
        );
      } else if (item.itemType === TOMBSTONE_ITEM_TYPE) {
        deletedNames.push(item.name);
      }
    }
    lastKey = resp.LastEvaluatedKey;
  } while (lastKey);
  return { live, deletedNames };
}

/**
 * Builds a comparison for one request. It answers exact equality and
 * names that are not case variants without a lookup, and loads the live
 * organisation list at most once, on the first case-only difference. A
 * failed load is logged and compares as "not the same organisation".
 */
export function createOrgMatcher(
  load: () => Promise<OrgDirectory>,
): (a: string | undefined, b: string | undefined) => Promise<boolean> {
  let directory: Promise<OrgDirectory> | undefined;
  return async (a, b) => {
    if (!a || !b) return false;
    if (a === b) return true;
    if (normaliseOrgName(a) !== normaliseOrgName(b)) return false;
    directory ??= load().catch((err: unknown): OrgDirectory => {
      console.error("org-identity: could not load the organisation list", {
        error: err instanceof Error ? err.message : String(err),
      });
      return { live: [], deletedNames: [] };
    });
    return sameOrganisation(a, b, await directory);
  };
}
