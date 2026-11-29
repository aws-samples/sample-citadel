/**
 * Re-keys stored tag policies from `TAG_POLICY#<org UUID>` to
 * `TAG_POLICY#<org name>`.
 *
 * Context: enforcement (src/lambda/tag-policy-check.ts) looks a policy up by
 * the caller's organisation NAME (the tenancy key carried in the
 * `custom:organization` claim), but updateTagPolicy used to store it under
 * the org UUID, so enforcement never found it and silently passed. The
 * resolver and the enforcement path now both use the name key and still read
 * the UUID key as a deprecated fallback (with a warning log). This script
 * moves existing rows to the canonical key so the fallback can be removed.
 *
 * Behaviour:
 *   1. Scans the organisations table for `itemType = "tag_policy"` rows and
 *      prints their COUNT and a sample of up to 100 keys (read-only recon).
 *   2. For each `TAG_POLICY#<x>` row where `<x>` is the orgId of a real org
 *      row, plans a copy to `TAG_POLICY#<org name>`.
 *   3. Rows whose `<x>` is not an org UUID (already name-keyed, or the org
 *      no longer exists) are skipped. Two legacy rows that resolve to the
 *      same name are reported as a CONFLICT and not written.
 *   4. In --apply mode, writes the canonical row with
 *      ConditionExpression attribute_not_exists(orgId): an existing canonical
 *      row is never overwritten. The legacy row is KEPT (not deleted), so the
 *      change is reversible and the deprecated fallback still works until a
 *      later clean-up.
 *
 * Enforcement note: once a policy is readable by enforcement, the governance
 * enforcement mode applies (shadow logs, strict blocks) to every create,
 * import and publish call of that org. Check the mode before --apply.
 *
 * Usage:
 *   ts-node backend/scripts/migrate-tag-policy-keys.ts            (dry-run, default)
 *   ts-node backend/scripts/migrate-tag-policy-keys.ts --apply
 *
 * Required env:
 *   ORGANIZATIONS_TABLE  – organisations DynamoDB table name
 *   AWS_REGION           – optional, defaults to us-west-2
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  ScanCommand,
  type NativeAttributeValue,
} from "@aws-sdk/lib-dynamodb";

export const TAG_POLICY_PREFIX = "TAG_POLICY#";
const SAMPLE_LIMIT = 100;

export type PlanAction =
  "rewrite" | "skip-not-uuid-keyed" | "conflict-same-name";

export interface PlannedRow {
  legacyKey: string;
  /** Org UUID parsed from the legacy key. */
  suffix: string;
  /** Org name, when the suffix resolved to a real org row. */
  orgName?: string;
  canonicalKey?: string;
  action: PlanAction;
  /** The whole stored row, copied verbatim under the canonical key. */
  item: Record<string, NativeAttributeValue>;
}

export interface MigrationSummary {
  /** itemType=tag_policy rows found by the scan. */
  found: number;
  /** Sample (up to 100) of the keys found, for recon. */
  sampleKeys: string[];
  planned: PlannedRow[];
  rewritten: number;
  /** Canonical row already existed; left untouched. */
  alreadyPresent: number;
  conflicts: number;
  skipped: number;
  errors: number;
}

function log(level: "info" | "error", msg: string): void {
  const line = `${new Date().toISOString()} [${level.toUpperCase()}] ${msg}`;
  if (level === "error") {
    // eslint-disable-next-line no-console
    console.error(line);
  } else {
    // eslint-disable-next-line no-console
    console.log(line);
  }
}

export async function scanTagPolicyRows(
  docClient: DynamoDBDocumentClient,
  tableName: string,
): Promise<Array<Record<string, NativeAttributeValue>>> {
  const rows: Array<Record<string, NativeAttributeValue>> = [];
  let exclusiveStartKey: Record<string, NativeAttributeValue> | undefined;
  do {
    const page = await docClient.send(
      new ScanCommand({
        TableName: tableName,
        FilterExpression: "itemType = :t",
        ExpressionAttributeValues: { ":t": "tag_policy" },
        ExclusiveStartKey: exclusiveStartKey,
      }),
    );
    for (const item of page.Items ?? []) {
      if (
        typeof item.orgId === "string" &&
        item.orgId.startsWith(TAG_POLICY_PREFIX)
      ) {
        rows.push(item);
      }
    }
    exclusiveStartKey = page.LastEvaluatedKey as
      Record<string, NativeAttributeValue> | undefined;
  } while (exclusiveStartKey);
  return rows;
}

/** Name of the org row stored under `orgId = uuid`, if there is one. */
async function lookupOrgName(
  docClient: DynamoDBDocumentClient,
  tableName: string,
  uuid: string,
): Promise<string | undefined> {
  const res = await docClient.send(
    new GetCommand({ TableName: tableName, Key: { orgId: uuid } }),
  );
  const item = res.Item as { name?: unknown; itemType?: unknown } | undefined;
  // Real org rows carry no itemType (NAME#/TAG_POLICY# rows do).
  if (!item || item.itemType !== undefined) return undefined;
  return typeof item.name === "string" && item.name !== ""
    ? item.name
    : undefined;
}

export async function planRekey(
  docClient: DynamoDBDocumentClient,
  tableName: string,
  rows: Array<Record<string, NativeAttributeValue>>,
): Promise<PlannedRow[]> {
  const planned: PlannedRow[] = [];
  for (const item of rows) {
    const legacyKey = item.orgId as string;
    const suffix = legacyKey.slice(TAG_POLICY_PREFIX.length);
    const orgName = await lookupOrgName(docClient, tableName, suffix);
    if (!orgName) {
      planned.push({ legacyKey, suffix, action: "skip-not-uuid-keyed", item });
      continue;
    }
    planned.push({
      legacyKey,
      suffix,
      orgName,
      canonicalKey: `${TAG_POLICY_PREFIX}${orgName}`,
      action: "rewrite",
      item,
    });
  }

  // Two orgs sharing a name resolve to one canonical key: never pick a winner.
  const byCanonical = new Map<string, PlannedRow[]>();
  for (const p of planned) {
    if (p.action !== "rewrite" || !p.canonicalKey) continue;
    byCanonical.set(p.canonicalKey, [
      ...(byCanonical.get(p.canonicalKey) ?? []),
      p,
    ]);
  }
  for (const group of byCanonical.values()) {
    if (group.length > 1) {
      for (const p of group) p.action = "conflict-same-name";
    }
  }
  return planned;
}

export async function runMigration(
  docClient: DynamoDBDocumentClient,
  tableName: string,
  apply: boolean,
): Promise<MigrationSummary> {
  const rows = await scanTagPolicyRows(docClient, tableName);
  const summary: MigrationSummary = {
    found: rows.length,
    sampleKeys: rows.slice(0, SAMPLE_LIMIT).map((r) => r.orgId as string),
    planned: [],
    rewritten: 0,
    alreadyPresent: 0,
    conflicts: 0,
    skipped: 0,
    errors: 0,
  };

  log("info", `tag_policy rows found: ${summary.found}`);
  for (const key of summary.sampleKeys) log("info", `  sample: ${key}`);

  summary.planned = await planRekey(docClient, tableName, rows);

  for (const p of summary.planned) {
    if (p.action === "skip-not-uuid-keyed") {
      summary.skipped++;
      log(
        "info",
        `skip ${p.legacyKey}: "${p.suffix}" is not the orgId of an organisation row (already name-keyed, or the org was deleted)`,
      );
      continue;
    }
    if (p.action === "conflict-same-name") {
      summary.conflicts++;
      log(
        "error",
        `CONFLICT ${p.legacyKey} -> ${p.canonicalKey}: another legacy row resolves to the same org name; not written`,
      );
      continue;
    }

    if (!apply) {
      log(
        "info",
        `[DRY-RUN] would write ${p.canonicalKey} (copy of ${p.legacyKey}); legacy row is kept`,
      );
      summary.rewritten++;
      continue;
    }

    try {
      await docClient.send(
        new PutCommand({
          TableName: tableName,
          Item: { ...p.item, orgId: p.canonicalKey },
          ConditionExpression: "attribute_not_exists(orgId)",
        }),
      );
      log("info", `wrote ${p.canonicalKey} (copy of ${p.legacyKey})`);
      summary.rewritten++;
    } catch (err: unknown) {
      if (
        err instanceof Error &&
        err.name === "ConditionalCheckFailedException"
      ) {
        log("info", `${p.canonicalKey} already exists; left untouched`);
        summary.alreadyPresent++;
      } else {
        log("error", `failed to write ${p.canonicalKey}: ${String(err)}`);
        summary.errors++;
      }
    }
  }
  return summary;
}

export async function main(): Promise<void> {
  const apply = process.argv.slice(2).includes("--apply");
  const tableName = process.env.ORGANIZATIONS_TABLE;
  const region = process.env.AWS_REGION || "us-west-2";
  if (!tableName) throw new Error("ORGANIZATIONS_TABLE env var required");

  log("info", `Mode: ${apply ? "APPLY" : "DRY-RUN"}`);
  log("info", `ORGANIZATIONS_TABLE=${tableName} REGION=${region}`);

  const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({ region }));
  const s = await runMigration(docClient, tableName, apply);

  log("info", "--- Tag policy re-key summary ---");
  log("info", `mode:            ${apply ? "apply" : "dry-run"}`);
  log("info", `found:           ${s.found}`);
  log(
    "info",
    `rewritten:       ${s.rewritten}${apply ? "" : " (would write)"}`,
  );
  log("info", `already present: ${s.alreadyPresent}`);
  log("info", `skipped:         ${s.skipped}`);
  log("info", `conflicts:       ${s.conflicts}`);
  log("info", `errors:          ${s.errors}`);
  if (s.conflicts > 0 || s.errors > 0) process.exitCode = 1;
}

const isCjsEntrypoint =
  typeof require !== "undefined" && require.main === module;
const isEsmEntrypoint = typeof require === "undefined";

if (isCjsEntrypoint || isEsmEntrypoint) {
  main().catch((err) => {
    log("error", `Fatal: ${String(err)}`);
    process.exit(1);
  });
}
