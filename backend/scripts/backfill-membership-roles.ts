/**
 * One-shot backfill of the platform role onto existing UserOrgMembership rows
 * (CIT-551, decision 9ebd57b4, option A).
 *
 * Why this exists: the role gate (src/utils/write-gate.ts) reads the caller's
 * LIVE role from the membership row instead of the token's `cognito:groups`
 * claim, which lives as long as the token. The row carries `role`, the name
 * of the Cognito group the member holds. assignUserRole and removeUserRole
 * write it from now on, but every member changed BEFORE that deploy has a row
 * without `role`, and the gate in strict mode refuses a member whose row has
 * none. This script stamps the role once, from the member's Cognito groups.
 *
 * Model: Cognito groups are the source of truth for the role (the row is a
 * stamp of them). The script only FILLS GAPS, like backfill-user-org-membership:
 *   - it never overwrites a role that is already on the row, even one that
 *     disagrees with the groups (that is reported, an admin reconciles it with
 *     assignUserRole);
 *   - it never creates a row (the UpdateItem is conditional on the row
 *     existing), so it cannot take the slot of the org backfill's
 *     attribute_not_exists Put. Run backfill:user-org-membership first.
 *
 * Per member:
 *   no `sub` attribute                  → NO_SUB             (finding)
 *   no membership row                   → NO_MEMBERSHIP_ROW  (finding; no
 *                                         Cognito call is spent on it)
 *   row role equals the group           → ALREADY_PRESENT    (idempotent)
 *   row role differs from the group     → SKIPPED_ROLE_MISMATCH (finding)
 *   no group, no stored role            → NO_GROUPS          (counted only:
 *                                         such a member has no platform role)
 *   group, no stored role               → WRITE: UpdateItem SET role,
 *                                         updatedAt, updatedBy:'backfill',
 *                                         conditional on the row existing and
 *                                         holding no role, so a concurrent
 *                                         assignUserRole always wins.
 *
 * The group rule is the one the admin user listing and assignUserRole use:
 * `admin` when the member holds it, otherwise the first group (the writers
 * leave a member in one group, so this only matters for a hand-edited pool).
 *
 * Usage:
 *   npm run backfill:membership-roles                 (dry-run, default)
 *   npm run backfill:membership-roles -- --dry-run    (same; explicit)
 *   npm run backfill:membership-roles -- --apply
 *
 * Required env:
 *   USER_POOL_ID               – Cognito user pool id
 *   USER_ORG_MEMBERSHIP_TABLE  – UserOrgMembership DynamoDB table name
 *   AWS_REGION                 – optional, defaults to us-west-2
 *
 * Exit codes:
 *   0  nothing left to do
 *   1  fatal error, or one or more Cognito/DynamoDB calls failed
 *   3  work remains: dry-run found rows to write, and/or findings
 *      (NO_SUB / NO_MEMBERSHIP_ROW / SKIPPED_ROLE_MISMATCH) need a human
 *
 * Pacing: one Cognito AdminListGroupsForUser per member with a row, plus one
 * DynamoDB read, with a pause (DEFAULT_SLEEP_MS) before each call and between
 * ListUsers pages, to stay under the Cognito per-API request quotas. A throttled
 * call is counted as an error and the run goes on; re-running is idempotent.
 *
 * Output hygiene: only `username` and `sub` are printed. ListUsers asks for
 * the `sub` attribute only.
 *
 * Runbook: docs/runbooks/membership-role-backfill.md.
 *
 * This file deliberately imports no local project module (it keeps its own
 * copy of the group rule, pinned to src/utils/membership-role.ts by a test)
 * so it also runs under Node's native TypeScript execution, whose ESM loader
 * cannot resolve extensionless relative imports.
 */
import {
  AdminListGroupsForUserCommand,
  CognitoIdentityProviderClient,
  ListUsersCommand,
  type AttributeType,
} from "@aws-sdk/client-cognito-identity-provider";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  GetCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";

// ---------------------------------------------------------------------------
// Pure logic (exported for unit tests — no AWS involvement)
// ---------------------------------------------------------------------------

export interface MembershipRow {
  sub?: string;
  role?: unknown;
}

export type Outcome =
  "WRITE" | "ALREADY_PRESENT" | "SKIPPED_ROLE_MISMATCH" | "NO_GROUPS";

export type FindingKind =
  "NO_SUB" | "NO_MEMBERSHIP_ROW" | "SKIPPED_ROLE_MISMATCH";

export interface Finding {
  username: string;
  sub?: string;
  kind: FindingKind;
  detail: string;
}

/** Copy of src/utils/membership-role.ts selectMembershipRole (see header). */
export function selectRole(groups: readonly string[]): string | undefined {
  const names = groups.filter((g) => typeof g === "string" && g.length > 0);
  return (
    names.find((n) => n === "admin") ??
    names.find((n) => n === "org-admin") ??
    names[0]
  );
}

function storedRole(row: MembershipRow): string | undefined {
  return typeof row.role === "string" && row.role.length > 0
    ? row.role
    : undefined;
}

/**
 * Decides what to do for one member that has a row. `groupRole` is the role
 * selected from the member's Cognito groups (undefined when none). Pure.
 */
export function classifyMember(
  groupRole: string | undefined,
  row: MembershipRow,
): Outcome {
  const stored = storedRole(row);
  if (groupRole === undefined) {
    return stored === undefined ? "NO_GROUPS" : "SKIPPED_ROLE_MISMATCH";
  }
  if (stored === undefined) return "WRITE";
  return stored === groupRole ? "ALREADY_PRESENT" : "SKIPPED_ROLE_MISMATCH";
}

export interface CliFlags {
  apply: boolean;
}

/**
 * `--dry-run` is an explicit no-op alias for the default; combining it
 * with `--apply` is rejected rather than resolved by precedence.
 */
export function parseFlags(argv: string[]): CliFlags {
  const apply = argv.includes("--apply");
  const dryRun = argv.includes("--dry-run");
  if (apply && dryRun) {
    throw new Error("--dry-run and --apply are mutually exclusive");
  }
  return { apply };
}

// ---------------------------------------------------------------------------
// Infrastructure helpers
// ---------------------------------------------------------------------------

/** Default pause before each Cognito/DynamoDB call, to stay under the quotas. */
const DEFAULT_SLEEP_MS = 100;

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

type LogLevel = "info" | "warn" | "error";

function log(level: LogLevel, msg: string): void {
  const ts = new Date().toISOString();
  const prefix =
    level === "error" ? "ERROR" : level === "warn" ? "WARN" : "INFO";
  const line = `${ts} [${prefix}] ${msg}`;
  if (level === "error") {
    // eslint-disable-next-line no-console
    console.error(line);
  } else {
    // eslint-disable-next-line no-console
    console.log(line);
  }
}

interface PoolUser {
  username: string;
  sub?: string;
}

function attr(attrs: AttributeType[] | undefined, name: string): string | null {
  return attrs?.find((a) => a.Name === name)?.Value ?? null;
}

/** Streams every user in the pool, projected to {username, sub}. */
async function* iterateUsers(
  cognito: CognitoIdentityProviderClient,
  userPoolId: string,
  sleepMs: number,
): AsyncGenerator<PoolUser> {
  let paginationToken: string | undefined;
  do {
    const page = await cognito.send(
      new ListUsersCommand({
        UserPoolId: userPoolId,
        AttributesToGet: ["sub"],
        PaginationToken: paginationToken,
      }),
    );
    for (const u of page.Users ?? []) {
      if (!u.Username) continue;
      yield {
        username: u.Username,
        sub: attr(u.Attributes, "sub") ?? undefined,
      };
    }
    paginationToken = page.PaginationToken;
    if (paginationToken) await sleep(sleepMs);
  } while (paginationToken);
}

async function getMembershipRow(
  doc: DynamoDBDocumentClient,
  tableName: string,
  sub: string,
): Promise<MembershipRow | null> {
  const result = await doc.send(
    new GetCommand({
      TableName: tableName,
      Key: { sub },
      // The row may have been written moments ago by assignUserRole.
      ConsistentRead: true,
    }),
  );
  return (result.Item as MembershipRow | undefined) ?? null;
}

async function listGroupNames(
  cognito: CognitoIdentityProviderClient,
  userPoolId: string,
  username: string,
  sleepMs: number,
): Promise<string[]> {
  const names: string[] = [];
  let nextToken: string | undefined;
  do {
    await sleep(sleepMs);
    const page = await cognito.send(
      new AdminListGroupsForUserCommand({
        UserPoolId: userPoolId,
        Username: username,
        NextToken: nextToken,
      }),
    );
    for (const g of page.Groups ?? []) {
      if (g.GroupName) names.push(g.GroupName);
    }
    nextToken = page.NextToken;
  } while (nextToken);
  return names;
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

export interface BackfillSummary {
  mode: "dry-run" | "apply";
  scanned: number;
  plannedWrites: number;
  written: number;
  alreadyPresent: number;
  roleMismatch: number;
  noGroups: number;
  noMembershipRow: number;
  noSub: number;
  errors: number;
}

export interface BackfillResult {
  exitCode: 0 | 1 | 3;
  summary: BackfillSummary;
  findings: Finding[];
}

export interface RunBackfillOptions {
  cognito: CognitoIdentityProviderClient;
  doc: DynamoDBDocumentClient;
  userPoolId: string;
  membershipTable: string;
  apply: boolean;
  sleepMs?: number;
}

export async function runBackfill(
  opts: RunBackfillOptions,
): Promise<BackfillResult> {
  const { cognito, doc, userPoolId, membershipTable, apply } = opts;
  const sleepMs = opts.sleepMs ?? DEFAULT_SLEEP_MS;

  const summary: BackfillSummary = {
    mode: apply ? "apply" : "dry-run",
    scanned: 0,
    plannedWrites: 0,
    written: 0,
    alreadyPresent: 0,
    roleMismatch: 0,
    noGroups: 0,
    noMembershipRow: 0,
    noSub: 0,
    errors: 0,
  };
  const findings: Finding[] = [];

  for await (const user of iterateUsers(cognito, userPoolId, sleepMs)) {
    summary.scanned++;
    const who = `username=${user.username} sub=${user.sub ?? "-"}`;

    if (!user.sub) {
      summary.noSub++;
      findings.push({
        username: user.username,
        kind: "NO_SUB",
        detail: "user record has no sub attribute; cannot key a membership row",
      });
      log("warn", `${who} NO_SUB`);
      continue;
    }
    const sub = user.sub;

    let row: MembershipRow | null;
    try {
      await sleep(sleepMs);
      row = await getMembershipRow(doc, membershipTable, sub);
    } catch (err) {
      summary.errors++;
      log("error", `${who} membership GetItem failed: ${String(err)}`);
      continue;
    }
    if (!row) {
      summary.noMembershipRow++;
      findings.push({
        username: user.username,
        sub,
        kind: "NO_MEMBERSHIP_ROW",
        detail:
          "no membership row; run backfill:user-org-membership, or assign the member's organisation with assignUserRole, then re-run",
      });
      log("warn", `${who} NO_MEMBERSHIP_ROW`);
      continue;
    }

    let groupRole: string | undefined;
    try {
      groupRole = selectRole(
        await listGroupNames(cognito, userPoolId, user.username, sleepMs),
      );
    } catch (err) {
      summary.errors++;
      log("error", `${who} AdminListGroupsForUser failed: ${String(err)}`);
      continue;
    }

    const outcome = classifyMember(groupRole, row);
    if (outcome === "NO_GROUPS") {
      summary.noGroups++;
      log("info", `${who} NO_GROUPS`);
      continue;
    }
    if (outcome === "ALREADY_PRESENT") {
      summary.alreadyPresent++;
      log("info", `${who} ALREADY_PRESENT role=${groupRole}`);
      continue;
    }
    if (outcome === "SKIPPED_ROLE_MISMATCH") {
      summary.roleMismatch++;
      findings.push({
        username: user.username,
        sub,
        kind: "SKIPPED_ROLE_MISMATCH",
        detail: `membership row role=${String(row.role)} differs from the Cognito group ${groupRole ?? "(none)"}; row left untouched`,
      });
      log(
        "warn",
        `${who} SKIPPED_ROLE_MISMATCH row=${String(row.role)} group=${groupRole ?? "-"}`,
      );
      continue;
    }

    // outcome === "WRITE"
    summary.plannedWrites++;
    if (!apply) {
      log("info", `${who} WOULD WRITE role=${groupRole}`);
      continue;
    }
    try {
      await sleep(sleepMs);
      await doc.send(
        new UpdateCommand({
          TableName: membershipTable,
          Key: { sub },
          UpdateExpression:
            "SET #role = :role, updatedAt = :at, updatedBy = :by",
          // Fill gaps only, on a row that exists: a role written between our
          // read and this write (assignUserRole) wins, and no row is created.
          ConditionExpression:
            "attribute_exists(#sub) AND attribute_not_exists(#role)",
          ExpressionAttributeNames: { "#role": "role", "#sub": "sub" },
          ExpressionAttributeValues: {
            ":role": groupRole,
            ":at": new Date().toISOString(),
            ":by": "backfill",
          },
        }),
      );
      summary.written++;
      log("info", `${who} WRITTEN role=${groupRole}`);
    } catch (err) {
      if (
        err instanceof Error &&
        err.name === "ConditionalCheckFailedException"
      ) {
        summary.plannedWrites--;
        summary.alreadyPresent++;
        log("info", `${who} row changed concurrently; left untouched`);
        continue;
      }
      summary.errors++;
      log("error", `${who} membership UpdateItem failed: ${String(err)}`);
    }
  }

  const pendingWrites = apply ? 0 : summary.plannedWrites;
  let exitCode: 0 | 1 | 3 = 0;
  if (summary.errors > 0) exitCode = 1;
  else if (findings.length > 0 || pendingWrites > 0) exitCode = 3;

  log("info", "--- Backfill summary ---");
  // eslint-disable-next-line no-console
  console.log(JSON.stringify({ summary, findings }, null, 2));

  return { exitCode, summary, findings };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

export async function main(
  argv: string[] = process.argv.slice(2),
): Promise<number> {
  const { apply } = parseFlags(argv);

  const userPoolId = process.env.USER_POOL_ID;
  const membershipTable = process.env.USER_ORG_MEMBERSHIP_TABLE;
  const region = process.env.AWS_REGION || "us-west-2";

  if (!userPoolId) throw new Error("USER_POOL_ID env var required");
  if (!membershipTable)
    throw new Error("USER_ORG_MEMBERSHIP_TABLE env var required");

  log("info", `Mode: ${apply ? "APPLY" : "DRY-RUN"}`);
  log(
    "info",
    `USER_POOL_ID=${userPoolId} USER_ORG_MEMBERSHIP_TABLE=${membershipTable} REGION=${region}`,
  );

  const cognito = new CognitoIdentityProviderClient({ region });
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region }));

  const result = await runBackfill({
    cognito,
    doc,
    userPoolId,
    membershipTable,
    apply,
  });
  return result.exitCode;
}

/**
 * Entry-point guard that works under BOTH module systems this script is
 * invoked with (see backfill-org-ids.ts for the full rationale):
 *   - ts-node / ts-jest (CommonJS): `require.main === module`.
 *   - Node native TypeScript execution (ESM): `require` is undefined.
 */
const isCjsEntrypoint =
  typeof require !== "undefined" && require.main === module;
const isEsmEntrypoint = typeof require === "undefined";

if (isCjsEntrypoint || isEsmEntrypoint) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      log("error", `Fatal: ${String(err)}`);
      process.exitCode = 1;
    });
}
