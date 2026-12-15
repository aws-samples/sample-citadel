/**
 * Attach the family permissions boundary to existing minted roles (CIT-557).
 *
 * PolicyManager sets the boundary on every role it creates from now on, and the
 * minting grants only let a Lambda write a role's policy while the role carries
 * its family's boundary. Roles minted before that have no boundary, so their
 * next policy write is refused until this script attaches it.
 *
 * It lists the citadel-agent-*, citadel-ds-*, citadel-int-* and citadel-imp-* roles, reads
 * each one's current boundary, and for a role with none attaches the boundary
 * of its family (citadel-boundary-<agent|ds|int|imp>-<environment>). It also lists
 * the allowed actions of each role's inline policy that the boundary will cut,
 * so an operator sees what a legacy wildcard role loses before applying.
 *
 * Dry-run by default. Pass --apply to write.
 *   --role-name <name>  one role only (canary).
 *   --check             read-only preflight (CIT-612), mutually exclusive with
 *                       --apply. deploy.sh runs it before the grant-bearing
 *                       stacks (gateway, arbiter) deploy.
 * Idempotent: a second run finds every role already attached.
 * A role that holds a different boundary is reported as a conflict and never
 * changed. citadel-eval-* roles have no family and are left alone.
 * Exit 0 clean, exit 1 on any error or conflict.
 * With --check: exit 0 when every minted role carries its family boundary,
 * exit 1 when a role lacks it (or on any error or conflict), exit 3 when the
 * boundary policies do not exist yet (deploy citadel-backend-<env> first). The
 * last report line is machine-readable:
 *   BOUNDARY_CHECK attached=<n> missing=<n> conflicts=<n> errors=<n>
 *
 * Rollout order (docs/POLICY_MANAGER.md, "Rolling out the boundaries"):
 *   1. deploy the backend stack (creates the four boundary policies);
 *   2. run this script with --apply;
 *   3. deploy the remaining stacks.
 *
 * Usage:
 *   npx ts-node --project tsconfig.scripts.json scripts/attach-permissions-boundaries.ts \
 *     --environment <env> [--region <region>] [--apply] [--role-name <name>]
 *
 * Env: AWS credentials (ambient) with iam:ListRoles, iam:GetRole,
 * iam:GetRolePolicy, iam:GetPolicy and (for --apply) iam:PutRolePermissionsBoundary.
 */
import {
  IAMClient,
  GetPolicyCommand,
  GetRoleCommand,
  GetRolePolicyCommand,
  ListRolesCommand,
  PutRolePermissionsBoundaryCommand,
} from "@aws-sdk/client-iam";
import { STSClient, GetCallerIdentityCommand } from "@aws-sdk/client-sts";
import {
  BOUNDARY_FAMILIES,
  BOUNDARY_ROLE_PREFIX,
  boundaryFamilyForRoleName,
  boundaryPolicyArn,
  buildBoundaryDocument,
  pairsOutsideBoundary,
  type BoundaryDocument,
  type BoundaryFamily,
  type InlinePolicyStatement,
} from "../src/utils/permissions-boundary";
import { resolveRegionOrExit } from "./lib/resolve-region";

// ---------------------------------------------------------------------------
// CLI args
// ---------------------------------------------------------------------------

const USAGE =
  "Usage: --environment <env> [--region <region>] [--apply | --check] [--role-name <name>]";
const KNOWN_FLAGS = new Set([
  "--environment",
  "--apply",
  "--check",
  "--dry-run",
  "--role-name",
]);

export interface AttachArgs {
  environment: string;
  apply: boolean;
  /** Read-only preflight: the exit code says whether any role lacks its boundary. */
  check: boolean;
  roleName: string | undefined;
}

export function parseArgs(argv: string[]): AttachArgs {
  let environment = "";
  let apply = false;
  let check = false;
  let roleName: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!KNOWN_FLAGS.has(arg)) {
      console.error(`Unknown flag: ${arg}\n${USAGE}`);
      process.exit(1);
    }
    if (arg === "--environment") environment = argv[++i] ?? "";
    else if (arg === "--apply") apply = true;
    else if (arg === "--check") check = true;
    else if (arg === "--dry-run") apply = false;
    else if (arg === "--role-name") roleName = argv[++i] ?? "";
  }

  if (!environment) {
    console.error(`--environment is required.\n${USAGE}`);
    process.exit(1);
  }
  if (check && apply) {
    console.error(
      `--check is read-only and cannot be combined with --apply.\n${USAGE}`,
    );
    process.exit(1);
  }
  return { environment, apply, check, roleName };
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type RoleStatus =
  "would-attach" | "attached" | "already-attached" | "conflict" | "error";

export interface RoleOutcome {
  roleName: string;
  family: BoundaryFamily;
  status: RoleStatus;
  /** The boundary the role holds today, when it holds one. */
  currentBoundary?: string;
  /** `action on resource` pairs of the inline policy the boundary will cut. */
  cut: string[];
  detail?: string;
}

export interface AttachSummary {
  roles: RoleOutcome[];
  attached: number;
  wouldAttach: number;
  alreadyAttached: number;
  conflicts: number;
  errors: number;
  evalRolesLeftAlone: string[];
}

export interface AttachDeps {
  iam: Pick<IAMClient, "send">;
  accountId: string;
  /** The stack region: the boundary documents pin their ARNs to it. */
  region: string;
  /** Receives progress lines; defaults to console.log. */
  log?: (line: string) => void;
}

export interface AttachOptions {
  environment: string;
  apply: boolean;
  roleName?: string;
}

/** The name of the inline policy PolicyManager.ensureRole writes. */
const INLINE_POLICY_NAME = "DataStoreAccess";

/** Exit code of --check when the boundary policies do not exist yet. */
export const EXIT_BOUNDARY_POLICIES_MISSING = 3;

/**
 * Thrown when a family's boundary policy does not exist, which means
 * citadel-backend-<env> has not been deployed yet.
 */
export class BoundaryPoliciesMissingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BoundaryPoliciesMissingError";
  }
}

// ---------------------------------------------------------------------------
// Reading roles
// ---------------------------------------------------------------------------

async function assertBoundaryPoliciesExist(
  iam: AttachDeps["iam"],
  arns: Record<BoundaryFamily, string>,
  environment: string,
): Promise<void> {
  for (const family of BOUNDARY_FAMILIES) {
    try {
      await iam.send(new GetPolicyCommand({ PolicyArn: arns[family] }));
    } catch (error) {
      if ((error as Error).name === "NoSuchEntityException") {
        throw new BoundaryPoliciesMissingError(
          `The ${family} boundary policy ${arns[family]} does not exist. ` +
            `Deploy the citadel-backend-${environment} stack first (it creates the boundary policies), then re-run.`,
        );
      }
      throw error;
    }
  }
}

async function listRoleNames(iam: AttachDeps["iam"]): Promise<string[]> {
  const names: string[] = [];
  let marker: string | undefined;
  do {
    const page = await iam.send(new ListRolesCommand({ Marker: marker }));
    for (const role of page.Roles ?? []) {
      if (role.RoleName) names.push(role.RoleName);
    }
    marker = page.IsTruncated ? page.Marker : undefined;
  } while (marker);
  return names;
}

/** The Allow statements of a role's inline policy; empty when it has none. */
async function readInlineStatements(
  iam: AttachDeps["iam"],
  roleName: string,
): Promise<InlinePolicyStatement[]> {
  try {
    const out = await iam.send(
      new GetRolePolicyCommand({
        RoleName: roleName,
        PolicyName: INLINE_POLICY_NAME,
      }),
    );
    if (!out.PolicyDocument) return [];
    const doc = JSON.parse(decodeURIComponent(out.PolicyDocument)) as {
      Statement?: InlinePolicyStatement | InlinePolicyStatement[];
    };
    return ([] as InlinePolicyStatement[]).concat(doc.Statement ?? []);
  } catch (error) {
    if ((error as Error).name === "NoSuchEntityException") return [];
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------

export async function runAttach(
  opts: AttachOptions,
  deps: AttachDeps,
): Promise<AttachSummary> {
  const { iam, accountId, region } = deps;
  const log = deps.log ?? ((line: string) => console.log(line));

  const arns = Object.fromEntries(
    BOUNDARY_FAMILIES.map((f) => [
      f,
      boundaryPolicyArn(f, accountId, opts.environment),
    ]),
  ) as Record<BoundaryFamily, string>;
  await assertBoundaryPoliciesExist(iam, arns, opts.environment);

  // The boundary documents are only used to list what a boundary will cut.
  const documents = Object.fromEntries(
    BOUNDARY_FAMILIES.map((f) => [
      f,
      buildBoundaryDocument(f, { accountId, region }),
    ]),
  ) as Record<BoundaryFamily, BoundaryDocument>;

  const summary: AttachSummary = {
    roles: [],
    attached: 0,
    wouldAttach: 0,
    alreadyAttached: 0,
    conflicts: 0,
    errors: 0,
    evalRolesLeftAlone: [],
  };

  const names = (await listRoleNames(iam)).sort();
  for (const roleName of names) {
    if (opts.roleName !== undefined && roleName !== opts.roleName) continue;
    if (roleName.startsWith("citadel-eval-")) {
      summary.evalRolesLeftAlone.push(roleName);
      continue;
    }
    const family = boundaryFamilyForRoleName(roleName);
    if (!family) continue;

    const outcome: RoleOutcome = {
      roleName,
      family,
      status: "would-attach",
      cut: [],
    };
    try {
      const { Role } = await iam.send(
        new GetRoleCommand({ RoleName: roleName }),
      );
      const current = Role?.PermissionsBoundary?.PermissionsBoundaryArn;
      outcome.currentBoundary = current;

      if (current === arns[family]) {
        outcome.status = "already-attached";
        summary.alreadyAttached += 1;
      } else if (current) {
        outcome.status = "conflict";
        outcome.detail = `holds ${current}, not the ${family} boundary ${arns[family]}; left unchanged`;
        summary.conflicts += 1;
      } else {
        outcome.cut = pairsOutsideBoundary(
          documents[family],
          await readInlineStatements(iam, roleName),
        );
        if (opts.apply) {
          await iam.send(
            new PutRolePermissionsBoundaryCommand({
              RoleName: roleName,
              PermissionsBoundary: arns[family],
            }),
          );
          outcome.status = "attached";
          summary.attached += 1;
        } else {
          summary.wouldAttach += 1;
        }
      }
    } catch (error) {
      outcome.status = "error";
      outcome.detail = (error as Error).message;
      summary.errors += 1;
      log(`ERROR ${roleName}: ${(error as Error).message}`);
    }
    summary.roles.push(outcome);
  }
  return summary;
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

export function formatReport(summary: AttachSummary, apply: boolean): string {
  const lines: string[] = [];
  lines.push(
    apply
      ? "Attach permissions boundaries (applied)"
      : "Attach permissions boundaries (DRY RUN: nothing written; re-run with --apply)",
  );
  for (const family of BOUNDARY_FAMILIES) {
    const inFamily = summary.roles.filter((r) => r.family === family);
    lines.push(
      `\n${BOUNDARY_ROLE_PREFIX[family]}*: ${inFamily.length} role(s)`,
    );
    for (const role of inFamily) {
      lines.push(
        `  ${role.status.padEnd(16)} ${role.roleName}${role.detail ? `  (${role.detail})` : ""}`,
      );
      for (const cut of role.cut) {
        lines.push(`      boundary will cut: ${cut}`);
      }
    }
  }
  if (summary.evalRolesLeftAlone.length > 0) {
    lines.push(
      `\nLeft alone (citadel-eval-* has no boundary family): ${summary.evalRolesLeftAlone.join(", ")}`,
    );
  }
  lines.push(
    `\nattached ${summary.attached}, would attach ${summary.wouldAttach}, already attached ${summary.alreadyAttached}, conflicts ${summary.conflicts}, errors ${summary.errors}`,
  );
  return lines.join("\n");
}

/** The one-line summary deploy.sh and other tooling can parse. */
export function formatCheckLine(summary: AttachSummary): string {
  return `BOUNDARY_CHECK attached=${summary.alreadyAttached} missing=${summary.wouldAttach} conflicts=${summary.conflicts} errors=${summary.errors}`;
}

/**
 * The exit code of a run. Without --check a dry run exits 0 even when roles
 * lack a boundary (only an error or a conflict fails it); with --check any
 * role that lacks its boundary fails too.
 */
export function exitCodeFor(summary: AttachSummary, check: boolean): number {
  if (summary.errors > 0 || summary.conflicts > 0) return 1;
  if (check && summary.wouldAttach > 0) return 1;
  return 0;
}

/**
 * Run the script's logic and return its exit code. Prints the report through
 * `deps.log`. Under --check a missing boundary policy returns exit 3 with the
 * rollout hint instead of throwing.
 */
export async function runCli(
  args: AttachArgs,
  deps: AttachDeps,
): Promise<number> {
  const log = deps.log ?? ((line: string) => console.log(line));
  let summary: AttachSummary;
  try {
    summary = await runAttach(args, deps);
  } catch (error) {
    if (args.check && error instanceof BoundaryPoliciesMissingError) {
      log(error.message);
      log("BOUNDARY_CHECK policies=missing");
      return EXIT_BOUNDARY_POLICIES_MISSING;
    }
    throw error;
  }
  log(formatReport(summary, args.apply));
  if (args.check) log(formatCheckLine(summary));
  return exitCodeFor(summary, args.check);
}

// ---------------------------------------------------------------------------
// Entrypoint
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const { region, rest } = resolveRegionOrExit(process.argv.slice(2));
  const args = parseArgs(rest);

  const sts = new STSClient({ region });
  const { Account } = await sts.send(new GetCallerIdentityCommand({}));
  if (!Account) throw new Error("Could not resolve the AWS account id");

  const code = await runCli(args, {
    iam: new IAMClient({ region }),
    accountId: Account,
    region,
  });
  process.exit(code);
}

/**
 * Run `main()` only when this file is the entrypoint, not when a test imports
 * it. Handles both module systems the way migrate-datastore-roles.ts does.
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
