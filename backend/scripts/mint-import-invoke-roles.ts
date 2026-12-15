/**
 * Make the invoke role of each imported agent that already exists (CIT-218).
 *
 * New imports of a platform-account target get their `citadel-imp-<recordId>`
 * role when the import resolver writes the record. Records imported before
 * that code was deployed have none, and the account-wide invoke grants they
 * relied on are gone, so each fails to invoke until it has its role. This
 * script makes them. It never changes an existing role's trust, and it never
 * deletes a role.
 *
 * For each agent record in the Registry (or the one named by --record-id) that
 * carries a valid administrator approval of a platform-account target (the
 * server-stamped `invocation.platformTargetApproval`, bound to its target):
 *   - no role                 -> create it (PolicyManager.ensureRole): trust is
 *                                the import resolver role and the message
 *                                handler role, the policy is the one invoke
 *                                action on the one target;
 *   - role, other policy      -> write the one-statement policy again;
 *   - role, other trust       -> REPORT only (a trust change is an operator
 *                                decision; the script does not make one).
 * A record without the approval (a cross-account role, an HTTP or MCP target,
 * a record imported before the approval existed) gets no role and is counted.
 * Without --record-id it also LISTS `citadel-imp-*` roles that no record needs
 * (orphans, and short-lived test roles that a failed delete left behind). It
 * does not delete them.
 *
 * Dry-run by default: reads the Registry and IAM, writes nothing. Pass --apply
 * to write. Idempotent: a second run finds every role as it should be and
 * changes nothing. Canary first: --record-id <id> --apply makes one.
 *
 * The operator who runs it is NOT put in any trust policy: the trusted
 * principals are exactly the two roles named on the command line.
 *
 * Usage:
 *   npx ts-node --project tsconfig.scripts.json \
 *     scripts/mint-import-invoke-roles.ts \
 *     --registry-id <registry id> \
 *     --resolver-role-arn <role arn of the import resolver function> \
 *     --handler-role-arn <role arn of the agent message handler function> \
 *     [--record-id <id>] [--dry-run] [--apply] [--delay-ms 250]
 *
 * The Registry is read one record at a time (scripts/lib/registry-sequential-reader.ts:
 * a pause of --delay-ms between reads, a backoff on throttling). A record that
 * cannot be read stops the run before any IAM call, with exit code 1.
 *
 * Env: AWS_REGION (or AWS_DEFAULT_REGION), the region of the Registry and of
 *      the deployment. With --apply, PERMISSIONS_BOUNDARY_ARN_IMPORT (the
 *      citadel-boundary-imp-<environment> policy ARN): ensureRole sets it on
 *      every role it creates (CIT-557).
 */
import {
  GetRoleCommand,
  GetRolePolicyCommand,
  IAMClient,
  ListRolesCommand,
} from "@aws-sdk/client-iam";
import {
  RegistryService,
  type AgentInvocationBlock,
  type RegistryRecord,
} from "../src/services/registry-service";
import {
  computeImportInvokePolicies,
  mintImportInvokeRole,
  usesPlatformInvokeRole,
  type ImportRoleContext,
} from "../src/utils/import-invoke-role";
import { resolveKindFromParsed } from "../src/utils/citadel-kind";
import { PolicyManager } from "../src/utils/policy-manager";
import { BOUNDARY_ROLE_PREFIX } from "../src/utils/permissions-boundary";
import { readRegistrySequentially } from "./lib/registry-sequential-reader";
import { requireBoundaryEnvOrExit } from "./lib/require-boundary-env";

// ---------------------------------------------------------------------------
// CLI args
// ---------------------------------------------------------------------------

const USAGE =
  "Usage: --registry-id <id> --resolver-role-arn <arn> --handler-role-arn <arn> " +
  "[--record-id <id>] [--apply] [--dry-run] [--delay-ms <n>]";
const KNOWN_FLAGS = new Set([
  "--registry-id",
  "--resolver-role-arn",
  "--handler-role-arn",
  "--record-id",
  "--apply",
  "--dry-run",
  "--delay-ms",
]);
const DEFAULT_DELAY_MS = 250;
const ROLE_ARN_RE = /^arn:aws:iam::\d{12}:role\/[\w+=,.@/-]+$/;
const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,48}$/;
const ROLE_PREFIX = BOUNDARY_ROLE_PREFIX.import;
const POLICY_NAME = "DataStoreAccess";

export interface MintArgs {
  registryId: string;
  resolverRoleArn: string;
  handlerRoleArn: string;
  recordId: string | undefined;
  apply: boolean;
  /** Pause between two registry reads (ms). */
  delayMs: number;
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
export function parseArgs(argv: string[]): MintArgs {
  const out: MintArgs = {
    registryId: "",
    resolverRoleArn: "",
    handlerRoleArn: "",
    recordId: undefined,
    apply: false,
    delayMs: DEFAULT_DELAY_MS,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!KNOWN_FLAGS.has(arg)) {
      throw new Error(`Unknown flag: ${arg}\n${USAGE}`);
    }
    switch (arg) {
      case "--registry-id":
        out.registryId = argv[++i] ?? "";
        break;
      case "--resolver-role-arn":
        out.resolverRoleArn = argv[++i] ?? "";
        break;
      case "--handler-role-arn":
        out.handlerRoleArn = argv[++i] ?? "";
        break;
      case "--record-id":
        out.recordId = argv[++i] ?? "";
        break;
      case "--apply":
        out.apply = true;
        break;
      case "--delay-ms": {
        const raw = argv[++i] ?? "";
        if (!/^\d+$/.test(raw)) {
          throw new Error(
            `--delay-ms must be a non-negative integer.\n${USAGE}`,
          );
        }
        out.delayMs = Number(raw);
        break;
      }
      default:
        break; // --dry-run: the default
    }
  }
  if (!out.registryId) throw new Error(`--registry-id is required.\n${USAGE}`);
  out.resolverRoleArn = roleArnOrThrow(
    "--resolver-role-arn",
    out.resolverRoleArn,
  );
  out.handlerRoleArn = roleArnOrThrow("--handler-role-arn", out.handlerRoleArn);
  if (out.resolverRoleArn === out.handlerRoleArn) {
    throw new Error(
      `--resolver-role-arn and --handler-role-arn name two different roles.\n${USAGE}`,
    );
  }
  if (out.recordId !== undefined && !SAFE_ID_RE.test(out.recordId)) {
    throw new Error(`--record-id is not a valid id.\n${USAGE}`);
  }
  return out;
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

export interface MintDeps {
  registry: Pick<
    RegistryService,
    | "listResourceSummaries"
    | "getClient"
    | "getRegistryId"
    | "deserializeCustomMetadata"
  >;
  /** Pause between registry reads; defaults to the value of the arguments. */
  delayMs?: number;
  /** Injectable sleep for tests. */
  sleepFn?: (ms: number) => Promise<void>;
  iam: Pick<IAMClient, "send">;
  pm: Pick<PolicyManager, "ensureRole">;
  accountId: string;
  region: string;
}

export interface MintSummary {
  scanned: number;
  created: number;
  wouldCreate: number;
  updated: number;
  wouldUpdate: number;
  unchanged: number;
  /** Records that are not an approved platform-account target: no role. */
  noRole: number;
  /** Approved records whose target cannot be named by one concrete ARN. */
  unmintable: string[];
  trustDiffers: string[];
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

/** The statements of a policy document as a comparable string. */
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

interface StoredImportMeta {
  invocation?: AgentInvocationBlock;
  orgId?: string;
}

export async function runMint(
  args: MintArgs,
  deps: MintDeps,
): Promise<MintSummary> {
  const { registry, iam, pm, accountId, region } = deps;
  const mode = args.apply ? "APPLY" : "DRY RUN";
  const summary: MintSummary = {
    scanned: 0,
    created: 0,
    wouldCreate: 0,
    updated: 0,
    wouldUpdate: 0,
    unchanged: 0,
    noRole: 0,
    unmintable: [],
    trustDiffers: [],
    errors: 0,
    orphans: [],
  };
  const ctx: ImportRoleContext = {
    accountId,
    region,
    trustedPrincipals: [args.handlerRoleArn],
    trustedCallerRoleArn: args.resolverRoleArn,
  };
  const expectedTrust = [args.resolverRoleArn, args.handlerRoleArn].sort();
  const eligible = new Set<string>();
  console.log(
    `[${mode}] Reading the agent records of registry ${args.registryId}` +
      (args.recordId ? ` (only ${args.recordId})` : "") +
      "…",
  );

  // One detail read at a time, with a pause and a backoff on throttling: the
  // concurrent listing of RegistryService stopped on throttling in dev (CIT-824).
  const read = await readRegistrySequentially(registry as RegistryService, {
    delayMs: deps.delayMs ?? args.delayMs,
    limit: 0,
    sleepFn: deps.sleepFn,
  });
  // The reader sorts by the shape of the descriptor only; the script keeps the
  // records that RegistryService.listResources("agent") kept: the server's
  // `citadelKind` stamp, else the shape, says agent or app.
  let unreadable = read.errors;
  const records: RegistryRecord[] = [];
  for (const record of [...read.agents, ...read.tools]) {
    try {
      const meta = record.customDescriptorContent
        ? JSON.parse(record.customDescriptorContent)
        : {};
      const kind = resolveKindFromParsed(meta);
      if (kind === "agent" || kind === "app") records.push(record);
    } catch {
      unreadable++;
    }
  }
  // Acting on a partial list would report records as having no role (and
  // roles as orphans) that merely were not read: refuse, like the import path.
  if (unreadable > 0) {
    throw new Error(
      `The registry listing is incomplete (${unreadable} record(s) not read). Nothing was changed; run again.`,
    );
  }

  for (const record of records) {
    const id = record.recordId;
    if (args.recordId && id !== args.recordId) continue;
    summary.scanned++;
    try {
      const meta = registry.deserializeCustomMetadata<StoredImportMeta>(
        record.customDescriptorContent ?? null,
        {},
      );
      const invocation = meta.invocation;
      if (!invocation || !usesPlatformInvokeRole(invocation, ctx)) {
        summary.noRole++;
        continue;
      }
      const policies = computeImportInvokePolicies(invocation, ctx);
      if (!policies || !SAFE_ID_RE.test(id) || !meta.orgId) {
        console.log(
          `  SKIP ${id}: the approved target is not one concrete resource of this account, or the record has no organisation`,
        );
        summary.unmintable.push(id);
        continue;
      }
      const roleName = `${ROLE_PREFIX}${id}`;
      eligible.add(roleName);
      const wanted = policyShape({
        Statement: policies.map((p) => ({
          Effect: "Allow",
          Action: p.actions,
          Resource: p.resources,
        })),
      });

      let action: "create" | "update" | "unchanged" = "create";
      let trustDiffers = false;
      try {
        const role = await iam.send(new GetRoleCommand({ RoleName: roleName }));
        // The role exists from here on: a stale policy is written, not a role created.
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
            PolicyName: POLICY_NAME,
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
          `  TRUST ${roleName}: its trust is not [resolver role, handler role]; left as it is`,
        );
        summary.trustDiffers.push(roleName);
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
          `  would ${action} ${roleName} (${invocation.protocol} ${policies[0].resources[0]}, org ${meta.orgId})`,
        );
        if (action === "create") summary.wouldCreate++;
        else summary.wouldUpdate++;
        continue;
      }
      await mintImportInvokeRole(
        pm,
        { roleId: id, orgId: meta.orgId, invocation },
        ctx,
      );
      console.log(`  ✓ ${action}d ${roleName}`);
      if (action === "create") summary.created++;
      else summary.updated++;
    } catch (err) {
      summary.errors++;
      console.error(`  ERROR ${id}:`, err);
    }
  }

  if (!args.recordId) {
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
        if (name.startsWith(ROLE_PREFIX) && !eligible.has(name)) {
          summary.orphans.push(name);
          console.log(
            `  ORPHAN ${name}: no approved platform-account import needs it; not deleted`,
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
      `unchanged ${summary.unchanged}, no role needed ${summary.noRole}, ` +
      `unmintable ${summary.unmintable.length}, ` +
      `trust differs ${summary.trustDiffers.length}, errors ${summary.errors}, ` +
      `orphans ${summary.orphans.length}.`,
  );
  return summary;
}

// ---------------------------------------------------------------------------
// Entrypoint
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  let args: MintArgs;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error((err as Error).message);
    process.exit(1);
  }
  requireBoundaryEnvOrExit("import", args.apply);

  const region = process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION;
  if (!region) {
    console.error(
      "AWS_REGION or AWS_DEFAULT_REGION must be set (no hardcoded default)",
    );
    process.exit(1);
  }
  const pm = new PolicyManager();
  const { accountId } = await pm.getAccountContext();
  const summary = await runMint(args, {
    registry: new RegistryService({ registryId: args.registryId, region }),
    iam: new IAMClient({}),
    pm,
    accountId,
    region,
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
