/**
 * Make the read-only twin role of each connected S3 data store that has none
 * (CIT-787, part 2).
 *
 * The data store resolver makes the twin `citadel-ds-ro-<id>` when a store is
 * created or connected. Stores that were connected before that code was
 * deployed have none, and the cap-docparse broker cannot read from them. This
 * script makes them. It never changes an existing role's trust, and it never
 * deletes a role.
 *
 * For each CONNECTED S3 store (or the one named by --data-store-id) with a
 * plain bucket name and no customer-account role:
 *   - no twin role              -> create it (PolicyManager.ensureRole): trust
 *                                  is the resolver role and the broker role,
 *                                  policy is s3:GetObject on the bucket;
 *   - twin with another policy  -> write the one-statement policy again;
 *   - twin with another trust   -> REPORT only (a trust change is an operator
 *                                  decision; the script does not make one).
 * Without --data-store-id it also LISTS twin roles that have no connected S3
 * store (orphans). It does not delete them.
 *
 * Dry-run by default: reads the table and IAM, writes nothing. Pass --apply to
 * write. Idempotent: a second run finds every twin as it should be and changes
 * nothing. Canary first: --data-store-id <id> --apply makes one.
 *
 * The operator who runs it is NOT put in any trust policy: the trusted
 * principals are exactly the two roles named on the command line.
 *
 * Usage:
 *   npx ts-node --project tsconfig.scripts.json \
 *     scripts/backfill-datastore-read-twins.ts \
 *     --table <datastores-table> \
 *     --resolver-role-arn <role arn of the datastore resolver function> \
 *     --broker-role-arn <role arn of the cap-docparse broker function> \
 *     [--data-store-id <id>] [--dry-run] [--apply]
 *
 * Env: with --apply, PERMISSIONS_BOUNDARY_ARN_DATASTORE (the
 *      citadel-boundary-ds-<environment> policy ARN): ensureRole sets it on
 *      every role it creates (CIT-557).
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, ScanCommand } from "@aws-sdk/lib-dynamodb";
import {
  GetRoleCommand,
  GetRolePolicyCommand,
  IAMClient,
  ListRolesCommand,
} from "@aws-sdk/client-iam";
import type { PolicyManager } from "../src/utils/policy-manager";
import { PolicyManager as PolicyManagerImpl } from "../src/utils/policy-manager";
import {
  READ_TWIN_ROLE_PREFIX,
  readTwinPolicies,
  readTwinResourceId,
  readTwinRoleName,
  readTwinTags,
  readTwinTarget,
} from "../src/utils/ds-read-twin";
import { requireBoundaryEnvOrExit } from "./lib/require-boundary-env";

// ---------------------------------------------------------------------------
// CLI args
// ---------------------------------------------------------------------------

const USAGE =
  "Usage: --table <datastores-table> --resolver-role-arn <arn> --broker-role-arn <arn> " +
  "[--data-store-id <id>] [--apply] [--dry-run]";
const KNOWN_FLAGS = new Set([
  "--table",
  "--resolver-role-arn",
  "--broker-role-arn",
  "--data-store-id",
  "--apply",
  "--dry-run",
]);
const ROLE_ARN_RE = /^arn:aws:iam::\d{12}:role\/[\w+=,.@/-]+$/;
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,39}$/;

export interface BackfillArgs {
  table: string;
  resolverRoleArn: string;
  brokerRoleArn: string;
  dataStoreId: string | undefined;
  apply: boolean;
}

function roleArnOrThrow(flag: string, value: string): string {
  if (!ROLE_ARN_RE.test(value)) {
    throw new Error(`${flag} must be an IAM role ARN.\n${USAGE}`);
  }
  if (/citadel-agent-/.test(value)) {
    throw new Error(`${flag} must not be a citadel-agent-* role.\n${USAGE}`);
  }
  return value;
}

/** Parses the command line; throws a usage message on anything unexpected. */
export function parseArgs(argv: string[]): BackfillArgs {
  const out: BackfillArgs = {
    table: "",
    resolverRoleArn: "",
    brokerRoleArn: "",
    dataStoreId: undefined,
    apply: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!KNOWN_FLAGS.has(arg)) {
      throw new Error(`Unknown flag: ${arg}\n${USAGE}`);
    }
    switch (arg) {
      case "--table":
        out.table = argv[++i] ?? "";
        break;
      case "--resolver-role-arn":
        out.resolverRoleArn = argv[++i] ?? "";
        break;
      case "--broker-role-arn":
        out.brokerRoleArn = argv[++i] ?? "";
        break;
      case "--data-store-id":
        out.dataStoreId = argv[++i] ?? "";
        break;
      case "--apply":
        out.apply = true;
        break;
      default:
        break; // --dry-run: the default
    }
  }
  if (!out.table) throw new Error(`--table is required.\n${USAGE}`);
  out.resolverRoleArn = roleArnOrThrow(
    "--resolver-role-arn",
    out.resolverRoleArn,
  );
  out.brokerRoleArn = roleArnOrThrow("--broker-role-arn", out.brokerRoleArn);
  if (out.dataStoreId !== undefined && !SAFE_ID_RE.test(out.dataStoreId)) {
    throw new Error(`--data-store-id is not a valid id.\n${USAGE}`);
  }
  return out;
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

export interface BackfillDeps {
  ddb: Pick<DynamoDBDocumentClient, "send">;
  iam: Pick<IAMClient, "send">;
  pm: Pick<PolicyManager, "ensureRole">;
  accountId: string;
}

export interface BackfillSummary {
  scanned: number;
  created: number;
  wouldCreate: number;
  updated: number;
  wouldUpdate: number;
  unchanged: number;
  skipped: number;
  trustDiffers: number;
  errors: number;
  orphans: string[];
}

function isNoSuchEntity(err: unknown): boolean {
  return (err as { name?: string })?.name === "NoSuchEntityException";
}

function decodeDocument(raw: string | undefined): unknown {
  return JSON.parse(decodeURIComponent(raw ?? "{}"));
}

/** The principals of a trust document, sorted, as a comparable list. */
function trustPrincipals(doc: unknown): string[] {
  const statements = (doc as { Statement?: unknown[] })?.Statement ?? [];
  const out: string[] = [];
  for (const s of statements) {
    const aws = (s as { Principal?: { AWS?: string | string[] } }).Principal
      ?.AWS;
    out.push(...([] as string[]).concat(aws ?? []));
  }
  return out.sort();
}

/** The resources of the statements of a policy document, sorted. */
function policyShape(doc: unknown): string {
  const statements = (doc as { Statement?: unknown[] })?.Statement ?? [];
  return JSON.stringify(
    statements
      .map((s) => {
        const st = s as {
          Effect?: string;
          Action?: string | string[];
          Resource?: string | string[];
        };
        return {
          Effect: st.Effect,
          Action: ([] as string[]).concat(st.Action ?? []).sort(),
          Resource: ([] as string[]).concat(st.Resource ?? []).sort(),
        };
      })
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
  );
}

export async function runBackfill(
  args: BackfillArgs,
  deps: BackfillDeps,
): Promise<BackfillSummary> {
  const { ddb, iam, pm, accountId } = deps;
  const mode = args.apply ? "APPLY" : "DRY RUN";
  const summary: BackfillSummary = {
    scanned: 0,
    created: 0,
    wouldCreate: 0,
    updated: 0,
    wouldUpdate: 0,
    unchanged: 0,
    skipped: 0,
    trustDiffers: 0,
    errors: 0,
    orphans: [],
  };
  const expectedTrust = [args.resolverRoleArn, args.brokerRoleArn].sort();
  const eligible = new Set<string>();
  console.log(
    `[${mode}] Scanning ${args.table} for connected S3 data stores` +
      (args.dataStoreId ? ` (only ${args.dataStoreId})` : "") +
      "…",
  );

  let lastKey: Record<string, unknown> | undefined;
  do {
    const values: Record<string, unknown> = {
      ":s3": "S3",
      ":connected": "CONNECTED",
    };
    let filter = "#t = :s3 AND #st = :connected";
    if (args.dataStoreId) {
      values[":id"] = args.dataStoreId;
      filter += " AND dataStoreId = :id";
    }
    const page = (await ddb.send(
      new ScanCommand({
        TableName: args.table,
        FilterExpression: filter,
        ExpressionAttributeNames: { "#t": "type", "#st": "status" },
        ExpressionAttributeValues: values,
        ExclusiveStartKey: lastKey,
      }),
    )) as {
      Items?: Array<Record<string, unknown>>;
      LastEvaluatedKey?: Record<string, unknown>;
    };

    for (const item of page.Items ?? []) {
      summary.scanned++;
      const id = String(item.dataStoreId);
      try {
        let config: unknown = item.config;
        if (typeof config === "string") {
          try {
            config = JSON.parse(config);
          } catch {
            console.log(`  SKIP ${id}: its config is not readable JSON`);
            summary.skipped++;
            continue;
          }
        }
        const target = readTwinTarget(item.type, config);
        if (!target || !SAFE_ID_RE.test(id)) {
          console.log(`  SKIP ${id}: no twin for this store (bucket or role)`);
          summary.skipped++;
          continue;
        }
        eligible.add(readTwinRoleName(id));
        const roleName = readTwinRoleName(id);
        const wanted = policyShape({
          Statement: readTwinPolicies(target.bucket).map((p) => ({
            Effect: "Allow",
            Action: p.actions,
            Resource: p.resources,
          })),
        });

        let action: "create" | "update" | "unchanged" = "create";
        let trustDiffers = false;
        try {
          const role = await iam.send(
            new GetRoleCommand({ RoleName: roleName }),
          );
          // The role exists from here on: a missing policy is written, not a role created.
          action = "update";
          trustDiffers =
            JSON.stringify(
              trustPrincipals(
                decodeDocument(role.Role?.AssumeRolePolicyDocument),
              ),
            ) !== JSON.stringify(expectedTrust);
          const policy = await iam.send(
            new GetRolePolicyCommand({
              RoleName: roleName,
              PolicyName: "DataStoreAccess",
            }),
          );
          if (policyShape(decodeDocument(policy.PolicyDocument)) === wanted) {
            action = "unchanged";
          }
        } catch (err) {
          if (!isNoSuchEntity(err)) throw err;
        }

        if (trustDiffers) {
          console.log(
            `  TRUST ${roleName}: its trust is not [resolver role, broker role]; left as it is`,
          );
          summary.trustDiffers++;
          // The policy of such a role is not touched either: it is a role
          // someone has changed by hand.
          continue;
        }
        if (action === "unchanged") {
          summary.unchanged++;
          continue;
        }
        if (!args.apply) {
          console.log(
            `  would ${action} ${roleName} (bucket ${target.bucket}, org ${String(item.orgId)})`,
          );
          if (action === "create") summary.wouldCreate++;
          else summary.wouldUpdate++;
          continue;
        }
        await pm.ensureRole(
          readTwinResourceId(id),
          readTwinPolicies(target.bucket),
          accountId,
          "datastore",
          undefined,
          [args.brokerRoleArn],
          undefined,
          {
            orgId: typeof item.orgId === "string" ? item.orgId : undefined,
            agentId: id,
            tags: readTwinTags(undefined),
          },
          { trustedCallerRoleArn: args.resolverRoleArn },
        );
        console.log(`  ✓ ${action}d ${roleName} (bucket ${target.bucket})`);
        if (action === "create") summary.created++;
        else summary.updated++;
      } catch (err) {
        summary.errors++;
        console.error(`  ERROR ${id}:`, err);
      }
    }
    lastKey = page.LastEvaluatedKey;
  } while (lastKey);

  if (!args.dataStoreId) {
    let marker: string | undefined;
    do {
      const page = (await iam.send(
        new ListRolesCommand({ Marker: marker }),
      )) as {
        Roles?: Array<{ RoleName?: string }>;
        IsTruncated?: boolean;
        Marker?: string;
      };
      for (const r of page.Roles ?? []) {
        const name = r.RoleName ?? "";
        if (name.startsWith(READ_TWIN_ROLE_PREFIX) && !eligible.has(name)) {
          summary.orphans.push(name);
          console.log(
            `  ORPHAN ${name}: no connected S3 store names it; not deleted`,
          );
        }
      }
      marker = page.IsTruncated ? page.Marker : undefined;
    } while (marker);
  }

  console.log(
    `\n[${mode}] Done. Scanned ${summary.scanned}: ` +
      `${args.apply ? "created" : "would create"} ${args.apply ? summary.created : summary.wouldCreate}, ` +
      `${args.apply ? "updated" : "would update"} ${args.apply ? summary.updated : summary.wouldUpdate}, ` +
      `unchanged ${summary.unchanged}, skipped ${summary.skipped}, ` +
      `trust differs ${summary.trustDiffers}, errors ${summary.errors}, ` +
      `orphans ${summary.orphans.length}.`,
  );
  return summary;
}

// ---------------------------------------------------------------------------
// Entrypoint
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  let args: BackfillArgs;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error((err as Error).message);
    process.exit(1);
  }
  requireBoundaryEnvOrExit("datastore", args.apply);

  const pm = new PolicyManagerImpl();
  const { accountId } = await pm.getAccountContext();
  const summary = await runBackfill(args, {
    ddb: DynamoDBDocumentClient.from(new DynamoDBClient({})),
    iam: new IAMClient({}),
    pm,
    accountId,
  });
  if (summary.errors > 0) process.exit(1);
}

/**
 * Entry-point guard that works under BOTH module systems:
 *   - ts-node / ts-jest (CommonJS): checked via `require.main === module`.
 *   - Node's native TypeScript execution (ESM): `require` is undefined.
 */
const isCjsEntrypoint =
  typeof require !== "undefined" && require.main === module;
const isEsmEntrypoint = typeof require === "undefined";

if (isCjsEntrypoint || isEsmEntrypoint) {
  main().catch((err) => {
    console.error("Fatal:", err);
    process.exit(1);
  });
}
