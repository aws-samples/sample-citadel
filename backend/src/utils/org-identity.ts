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
 * The same-organisation compare of a manifest orgId and an agent orgId must
 * go through this module everywhere it appears (the bind guard, the binding
 * name resolution, the cross-organisation binding scan).
 */
import { DynamoDBDocumentClient, ScanCommand } from "@aws-sdk/lib-dynamodb";

/** Letter-case folding used for every organisation-name comparison. */
export function normaliseOrgName(name: string): string {
  return name.toLowerCase();
}

/**
 * The live organisation name that `name` denotes: the exact name when it is
 * live, else the one live name that differs only by case. `undefined` when
 * no live name matches or several do, so an ambiguous name never resolves.
 */
export function canonicalOrgName(
  name: string,
  liveNames: readonly string[],
): string | undefined {
  if (liveNames.includes(name)) return name;
  const key = normaliseOrgName(name);
  const matches = new Set(liveNames.filter((n) => normaliseOrgName(n) === key));
  return matches.size === 1 ? [...matches][0] : undefined;
}

/**
 * Whether `a` and `b` are the same organisation. Requires two non-empty
 * strings that differ only by case and that both resolve to the same live
 * organisation. Callers handle exact equality themselves.
 */
export function sameOrganisation(
  a: string | undefined,
  b: string | undefined,
  liveNames: readonly string[],
): boolean {
  if (!a || !b) return false;
  if (normaliseOrgName(a) !== normaliseOrgName(b)) return false;
  const canonicalA = canonicalOrgName(a, liveNames);
  return (
    canonicalA !== undefined && canonicalA === canonicalOrgName(b, liveNames)
  );
}

/**
 * The names of the live organisations: every row of the organisations table
 * that is not a `NAME#` reservation or tombstone row (those carry
 * `itemType`; organisation rows do not). A scan, because the table has no
 * index on name; it holds one row per organisation.
 */
export async function listLiveOrganisationNames(
  doc: DynamoDBDocumentClient,
  tableName: string,
): Promise<string[]> {
  const names: string[] = [];
  let lastKey: Record<string, unknown> | undefined;
  do {
    const resp = await doc.send(
      new ScanCommand({
        TableName: tableName,
        FilterExpression: "attribute_not_exists(itemType)",
        ProjectionExpression: "#name",
        ExpressionAttributeNames: { "#name": "name" },
        ...(lastKey ? { ExclusiveStartKey: lastKey } : {}),
      }),
    );
    for (const item of resp.Items ?? []) {
      if (typeof item.name === "string" && item.name.length > 0) {
        names.push(item.name);
      }
    }
    lastKey = resp.LastEvaluatedKey;
  } while (lastKey);
  return names;
}

/**
 * Builds a comparison for one request. It answers exact equality and
 * names that are not case variants without a lookup, and loads the live
 * organisation list at most once, on the first case-only difference. A
 * failed load is logged and compares as "not the same organisation".
 */
export function createOrgMatcher(
  load: () => Promise<readonly string[]>,
): (a: string | undefined, b: string | undefined) => Promise<boolean> {
  let names: Promise<readonly string[]> | undefined;
  return async (a, b) => {
    if (!a || !b) return false;
    if (a === b) return true;
    if (normaliseOrgName(a) !== normaliseOrgName(b)) return false;
    names ??= load().catch((err: unknown) => {
      console.error("org-identity: could not load the organisation list", {
        error: err instanceof Error ? err.message : String(err),
      });
      return [] as readonly string[];
    });
    return sameOrganisation(a, b, await names);
  };
}
