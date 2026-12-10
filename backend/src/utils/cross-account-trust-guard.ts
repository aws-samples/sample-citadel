/**
 * Cross-account trust guard (CIT-573, slice 1).
 *
 * A successful AssumeRole probe does not show that the target role is safe to
 * name. Citadel presents the organisation's external id, but a customer role
 * whose trust policy has no `sts:ExternalId` condition accepts ANY external id,
 * so any tenant who names that role reaches it (confused deputy). The same is
 * true of a role that trusts the platform account root: every role in the
 * platform account, not only the published hop roles, can assume it.
 *
 * Before a cross-account assume this guard reads the target role's trust policy
 * and looks for those two shapes (plus an unreadable policy):
 *
 *   - `no-externalid-condition`: a statement that lets the platform assume the
 *     role carries no `sts:ExternalId` condition.
 *   - `externalid-mismatch`: the condition exists but does not accept the id
 *     Citadel presents (the organisation's id).
 *   - `trusts-account-root`: a statement trusts the platform account root (or
 *     `*`) instead of the published hop roles (see utils/cross-account-hops.ts
 *     and `Query.organizationTrustPolicy`).
 *   - `analysis-role-missing`, `analysis-role-account-mismatch`,
 *     `role-not-found`, `role-arn-mismatch`, `trust-policy-unreadable`,
 *     `inspection-failed`: the policy could not be read, so it could not be
 *     shown safe. Fail closed.
 *
 * The policy is read through a READ-ONLY analysis role in the target account
 * (`iam:GetRole` runs there; the platform's own IAM cannot see another
 * account). The analysis role is itself assumed cross-account, so its own trust
 * policy is checked first with the same rules (a role assumed directly for
 * read-only work, such as a discovery role, is checked this way after its
 * assume and before its credentials are used for anything else).
 *
 * Enforcement follows the governance mode (permissive | shadow | strict, with
 * the per-organisation override that can only tighten): strict refuses with a
 * {@link CrossAccountTrustError}; permissive and shadow log and count the
 * would-be refusal (`CrossAccountTrustWouldBlock`) and proceed.
 *
 * An organisation administrator can register an exact target ROLE ARN for the
 * organisation (`setOrganizationTrustedRoleArns`, stored on the organisation
 * row as `trustedCrossAccountRoleArns`). A registered role skips the
 * inspection and is counted (`CrossAccountTrustAllowlisted`). Registering a
 * role proves nothing about its trust policy, so it is an explicit, audited
 * exception, never the default. It covers that one role only: another role in
 * the same account is still inspected, including one created later.
 *
 * Account ids stored by the earlier account-level allowlist (CIT-573 slice 1,
 * `trustedCrossAccountIds`) exempt nothing (CIT-651). Each evaluation for an
 * organisation that still stores some logs one warning with the organisation
 * and the count of ignored entries, never the ids.
 *
 * Not logged: the external id, credentials. Findings carry role ARNs only.
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import { GetCallerIdentityCommand, STSClient } from "@aws-sdk/client-sts";
import { GetRoleCommand, IAMClient } from "@aws-sdk/client-iam";
import { emitMetrics } from "./emf";
import {
  getGovernanceEnforce,
  resolveEnforcementModeForOrgName,
  type GovernanceEnforce,
} from "./governance-flag";
import {
  accountIdFromArn,
  assumeAnalysisRoleClient,
  assumeRoleCredentials,
  roleNameFromArn,
  type AssumedRoleCredentials,
} from "./trust-path";
import type {
  CrossAccountHop,
  CrossAccountTrustContext,
} from "./cross-account-hops";
import {
  TRUSTED_ACCOUNTS_ATTRIBUTE,
  TRUSTED_ROLE_ARNS_ATTRIBUTE,
  normalizeAccountIds,
  normalizeRoleArns,
} from "./trusted-accounts";

export {
  MAX_TRUSTED_ACCOUNTS,
  MAX_TRUSTED_ROLE_ARNS,
  TRUSTED_ACCOUNTS_ATTRIBUTE,
  TRUSTED_ROLE_ARNS_ATTRIBUTE,
  isRegistrableRoleArn,
  normalizeAccountIds,
  normalizeRoleArns,
} from "./trusted-accounts";

export const TRUST_GUARD_METRIC_NAMESPACE = "Citadel/Authz";
export const TRUST_GUARD_REFUSED_METRIC = "CrossAccountTrustRefused";
export const TRUST_GUARD_WOULD_BLOCK_METRIC = "CrossAccountTrustWouldBlock";
export const TRUST_GUARD_ALLOWLISTED_METRIC = "CrossAccountTrustAllowlisted";

/** How long an inspection verdict, or an allowlist read, is reused. */
export const TRUST_GUARD_CACHE_TTL_MS = 60_000;

export type TrustFindingCode =
  | "no-externalid-condition"
  | "externalid-mismatch"
  | "trusts-account-root"
  | "trust-policy-unreadable"
  | "analysis-role-missing"
  | "analysis-role-account-mismatch"
  | "role-not-found"
  | "role-arn-mismatch"
  | "inspection-failed";

/** Who is about to assume which role, and how its trust policy can be read. */
export type TrustGuardContext = CrossAccountTrustContext;

/** Thrown, under strict, when a cross-account role is not shown safe. */
export class CrossAccountTrustError extends Error {
  readonly findings: string[];
  readonly targetRoleArn: string;
  constructor(targetRoleArn: string, findings: string[]) {
    super(refusalMessage(targetRoleArn, findings));
    this.name = "CrossAccountTrustError";
    this.targetRoleArn = targetRoleArn;
    this.findings = findings;
  }
}

function refusalMessage(targetRoleArn: string, findings: string[]): string {
  return (
    `Cross-account role ${targetRoleArn} was refused (${findings.join("; ")}). ` +
    "Its trust policy must trust only the Citadel hop roles, with an " +
    "sts:ExternalId condition equal to the organization's external id " +
    "(see Query.organizationTrustPolicy), and Citadel must be able to read it " +
    "through a read-only analysis role in the same account. " +
    `An administrator can instead register the role ARN ${targetRoleArn} for this organization.`
  );
}

// ---------------------------------------------------------------------------
// Pure trust-policy evaluation
// ---------------------------------------------------------------------------

function asList(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) {
    return value.filter((v): v is string => typeof v === "string");
  }
  return [];
}

const ASSUME_ROLE_ACTION = "sts:assumerole";

/**
 * IAM action pattern match: case-insensitive, `*` matches any run of
 * characters and `?` any single character, anchored at both ends.
 *
 * The pattern comes from a customer's trust policy, so it is untrusted. A
 * regex built from it backtracks exponentially on a run of stars, so this is a
 * two-pointer glob matcher: O(pattern x action) worst case, no backtracking
 * blow-up.
 */
function actionPatternMatches(pattern: string, action: string): boolean {
  const p = pattern.toLowerCase();
  const a = action.toLowerCase();
  let pi = 0;
  let ai = 0;
  let starPi = -1;
  let starAi = 0;
  while (ai < a.length) {
    if (pi < p.length && p[pi] === "*") {
      starPi = pi++;
      starAi = ai;
    } else if (pi < p.length && (p[pi] === "?" || p[pi] === a[ai])) {
      pi++;
      ai++;
    } else if (starPi >= 0) {
      pi = starPi + 1;
      ai = ++starAi;
    } else {
      return false;
    }
  }
  while (pi < p.length && p[pi] === "*") pi++;
  return pi === p.length;
}

/**
 * Whether a statement's `Action` / `NotAction` grants `sts:AssumeRole`, the way
 * IAM reads them. `Action` grants when any pattern matches; `NotAction` grants
 * when no pattern matches (every action except the listed ones).
 */
function allowsAssumeRole(stmt: {
  Action?: unknown;
  NotAction?: unknown;
}): boolean {
  if (stmt.Action !== undefined) {
    return asList(stmt.Action).some((a) =>
      actionPatternMatches(a, ASSUME_ROLE_ACTION),
    );
  }
  if (stmt.NotAction !== undefined) {
    return !asList(stmt.NotAction).some((a) =>
      actionPatternMatches(a, ASSUME_ROLE_ACTION),
    );
  }
  return false;
}

type PrincipalKind = "root" | "role" | "other";

/** Classify one `Principal.AWS` entry against the platform account. */
function classifyPrincipal(
  principal: string,
  platformAccountId: string,
): PrincipalKind {
  if (principal === "*") return "root";
  if (principal === platformAccountId) return "root";
  const account = accountIdFromArn(principal);
  if (account !== platformAccountId) return "other";
  return /:root$/.test(principal) ? "root" : "role";
}

function conditionAcceptsExternalId(
  condition: unknown,
  externalId: string,
): "present-ok" | "present-bad" | "absent" {
  if (condition === null || typeof condition !== "object") return "absent";
  let found = false;
  for (const [operator, body] of Object.entries(
    condition as Record<string, unknown>,
  )) {
    if (body === null || typeof body !== "object") continue;
    const op = operator.toLowerCase();
    const exact = op === "stringequals" || op === "foranyvalue:stringequals";
    const like = op === "stringlike" || op === "foranyvalue:stringlike";
    if (!exact && !like) continue;
    for (const [key, raw] of Object.entries(body as Record<string, unknown>)) {
      if (key.toLowerCase() !== "sts:externalid") continue;
      found = true;
      const values = asList(raw);
      // A wildcard in StringLike accepts other ids, so it is not a match.
      if (values.includes(externalId) && !/[*?]/.test(externalId)) {
        return "present-ok";
      }
    }
  }
  return found ? "present-bad" : "absent";
}

/**
 * Findings for one role trust policy document.
 *
 * Only statements that let the PLATFORM account (its root, `*`, or a role in
 * it) assume the role are judged; a statement for the customer's own principals
 * is theirs. Pure: no I/O.
 *
 * @param externalId the id Citadel presents on this hop (the organisation's id,
 *   or the stored legacy id during the legacy grace period).
 */
export function evaluateTrustPolicy(
  trustPolicyJson: string | undefined,
  opts: { platformAccountId: string; externalId: string },
): TrustFindingCode[] {
  if (typeof trustPolicyJson !== "string" || trustPolicyJson.trim() === "") {
    return ["trust-policy-unreadable"];
  }
  let doc: unknown;
  try {
    doc = JSON.parse(trustPolicyJson);
  } catch {
    return ["trust-policy-unreadable"];
  }
  const rawStatements = (doc as { Statement?: unknown } | null)?.Statement;
  const statements: unknown[] = Array.isArray(rawStatements)
    ? rawStatements
    : rawStatements
      ? [rawStatements]
      : [];
  if (statements.length === 0) return ["trust-policy-unreadable"];

  const findings = new Set<TrustFindingCode>();
  for (const raw of statements) {
    const stmt = raw as {
      Effect?: unknown;
      Action?: unknown;
      NotAction?: unknown;
      Principal?: unknown;
      Condition?: unknown;
    } | null;
    if (!stmt || stmt.Effect !== "Allow" || !allowsAssumeRole(stmt)) {
      continue;
    }
    const principalField = stmt.Principal;
    const principals =
      principalField === "*"
        ? ["*"]
        : principalField && typeof principalField === "object"
          ? asList((principalField as { AWS?: unknown }).AWS)
          : [];
    const kinds = principals.map((p) =>
      classifyPrincipal(p, opts.platformAccountId),
    );
    if (!kinds.some((k) => k === "root" || k === "role")) continue;
    if (kinds.includes("root")) findings.add("trusts-account-root");
    const verdict = conditionAcceptsExternalId(stmt.Condition, opts.externalId);
    if (verdict === "absent") findings.add("no-externalid-condition");
    if (verdict === "present-bad") findings.add("externalid-mismatch");
  }
  return [...findings];
}

// ---------------------------------------------------------------------------
// Dependencies (injectable) and caches
// ---------------------------------------------------------------------------

/**
 * What an organisation's row says about exemptions: the registered role ARNs,
 * and how many account entries from the earlier allowlist are still stored
 * (they exempt nothing).
 */
export interface TrustedRoleAllowlist {
  roleArns: string[];
  ignoredAccountEntries: number;
}

export interface TrustGuardDeps {
  /** Account the platform runs in. Default: STS GetCallerIdentity, once. */
  getPlatformAccountId?: () => Promise<string>;
  /** Enforcement mode for the organisation. Default: governance-flag. */
  getMode?: (org: string | undefined) => Promise<GovernanceEnforce>;
  /** Registered target role ARNs. Default: the organisation row. */
  getTrustedRoles?: (org: string) => Promise<TrustedRoleAllowlist>;
  /** IAM client acting as the analysis role. Default: assume it via STS. */
  assumeAnalysisClient?: (
    analysisRoleArn: string,
    externalId: string,
  ) => Promise<IAMClient>;
  now?: () => number;
}

let _platformAccount: Promise<string> | undefined;
let _sts: STSClient | undefined;

async function defaultPlatformAccountId(): Promise<string> {
  if (!_platformAccount) {
    _sts ??= new STSClient({});
    _platformAccount = _sts
      .send(new GetCallerIdentityCommand({}))
      .then((identity) => {
        if (!identity?.Account) {
          throw new Error("STS GetCallerIdentity returned no account");
        }
        return identity.Account;
      })
      .catch((err: unknown) => {
        _platformAccount = undefined;
        throw err;
      });
  }
  return _platformAccount;
}

async function defaultMode(
  org: string | undefined,
): Promise<GovernanceEnforce> {
  return org
    ? resolveEnforcementModeForOrgName(org)
    : getGovernanceEnforce(process.env.ENVIRONMENT || "unknown");
}

/**
 * True when the organisation's enforcement mode is strict. An unreadable mode
 * counts as strict, as it does for the guard's own decision: it never weakens
 * a check. Used by paths that must treat a cross-account configuration they
 * cannot validate the way a strict refusal is treated (CIT-731).
 */
export async function isStrictForOrg(
  org: string | undefined,
): Promise<boolean> {
  try {
    return (await defaultMode(org)) === "strict";
  } catch {
    return true;
  }
}

let _doc: DynamoDBDocumentClient | undefined;
function doc(): DynamoDBDocumentClient {
  _doc ??= DynamoDBDocumentClient.from(new DynamoDBClient({}));
  return _doc;
}

async function getOrgRow(
  key: string,
): Promise<Record<string, unknown> | undefined> {
  const table = process.env.ORGANIZATIONS_TABLE;
  if (!table) throw new Error("ORGANIZATIONS_TABLE is not set");
  const out = await doc().send(
    new GetCommand({ TableName: table, Key: { orgId: key } }),
  );
  return out.Item as Record<string, unknown> | undefined;
}

const NO_ALLOWLIST: TrustedRoleAllowlist = {
  roleArns: [],
  ignoredAccountEntries: 0,
};

async function defaultTrustedRoles(org: string): Promise<TrustedRoleAllowlist> {
  const reservation = await getOrgRow(`NAME#${org}`);
  const orgUuid = reservation?.reservedOrgId;
  if (
    reservation?.itemType !== "name_reservation" ||
    typeof orgUuid !== "string" ||
    orgUuid === ""
  ) {
    return NO_ALLOWLIST;
  }
  const row = await getOrgRow(orgUuid);
  if (!row || row.itemType !== undefined) return NO_ALLOWLIST;
  return {
    roleArns: normalizeRoleArns(row[TRUSTED_ROLE_ARNS_ATTRIBUTE]),
    // Stored account entries are counted, never used.
    ignoredAccountEntries: normalizeAccountIds(row[TRUSTED_ACCOUNTS_ATTRIBUTE])
      .length,
  };
}

interface Timed<T> {
  value: T;
  at: number;
}
const verdictCache = new Map<string, Timed<string[]>>();
const allowlistCache = new Map<string, Timed<TrustedRoleAllowlist>>();

/** Test hook: drop the verdict, allowlist and platform-account caches. */
export function __resetTrustGuardForTests(): void {
  verdictCache.clear();
  allowlistCache.clear();
  _platformAccount = undefined;
  _sts = undefined;
  _doc = undefined;
}

// ---------------------------------------------------------------------------
// Inspection
// ---------------------------------------------------------------------------

function decodeDocument(raw: string | undefined): string | undefined {
  if (typeof raw !== "string" || raw.length === 0) return undefined;
  if (raw.trim().startsWith("{")) return raw;
  try {
    return decodeURIComponent(raw);
  } catch {
    return undefined;
  }
}

function describeFailure(err: unknown): string {
  const name = (err as { name?: string } | null)?.name;
  return typeof name === "string" && name !== "" && name !== "Error"
    ? name
    : "error";
}

/**
 * Read `roleArn`'s trust policy through `iam` and judge it. The ARN IAM returns
 * must equal `roleArn` (IAM looks a role up by name inside the account the
 * client runs in).
 */
async function inspectRoleTrust(
  iam: IAMClient,
  roleArn: string,
  platformAccountId: string,
  externalId: string,
): Promise<string[]> {
  let role;
  try {
    role = (
      await iam.send(new GetRoleCommand({ RoleName: roleNameFromArn(roleArn) }))
    ).Role;
  } catch (err) {
    const name = (err as { name?: string } | null)?.name;
    return [
      name === "NoSuchEntityException"
        ? `role-not-found: ${roleArn}`
        : `inspection-failed: ${roleArn} (${describeFailure(err)})`,
    ];
  }
  if (!role || role.Arn !== roleArn) {
    return [`role-arn-mismatch: ${roleArn}`];
  }
  return evaluateTrustPolicy(decodeDocument(role.AssumeRolePolicyDocument), {
    platformAccountId,
    externalId,
  }).map((code) => `${code}: ${roleArn}`);
}

/**
 * Judge the target role through the analysis role, after judging the analysis
 * role itself. Returns findings (empty: shown safe).
 */
async function inspectViaAnalysisRole(
  ctx: TrustGuardContext,
  targetRoleArn: string,
  externalId: string,
  platformAccountId: string,
  deps: TrustGuardDeps,
): Promise<string[]> {
  const analysisRoleArn = ctx.analysisRoleArn;
  if (!analysisRoleArn) {
    return [`analysis-role-missing: ${targetRoleArn}`];
  }
  const targetAccount = accountIdFromArn(targetRoleArn);
  if (accountIdFromArn(analysisRoleArn) !== targetAccount) {
    // IAM answers by name inside the account the analysis client runs in, so
    // an analysis role elsewhere could answer for a same-named decoy.
    return [`analysis-role-account-mismatch: ${analysisRoleArn}`];
  }
  let iam: IAMClient;
  try {
    iam = await (deps.assumeAnalysisClient ?? assumeAnalysisRoleClient)(
      analysisRoleArn,
      externalId,
    );
  } catch (err) {
    return [`inspection-failed: ${analysisRoleArn} (${describeFailure(err)})`];
  }
  const own = await inspectRoleTrust(
    iam,
    analysisRoleArn,
    platformAccountId,
    externalId,
  );
  if (own.length > 0) return own;
  return inspectRoleTrust(iam, targetRoleArn, platformAccountId, externalId);
}

// ---------------------------------------------------------------------------
// Decision
// ---------------------------------------------------------------------------

function emitGuardMetric(
  name: string,
  hop: CrossAccountHop,
  properties: Record<string, unknown>,
): void {
  emitMetrics({
    namespace: TRUST_GUARD_METRIC_NAMESPACE,
    metrics: [{ name, value: 1, unit: "Count" }],
    dimensions: { Hop: hop },
    properties,
  });
}

/**
 * Core decision. `inspect` returns the findings for `targetRoleArn` (it may
 * itself perform the assume it protects, see {@link assumeInspectedCredentials}).
 * It is not called for a same-account target, a registered role ARN, or a
 * verdict still in the cache.
 *
 * @returns true when `inspect` ran (its side effects happened).
 */
async function decide(
  ctx: TrustGuardContext,
  targetRoleArn: string,
  externalId: string | undefined,
  inspect: (platformAccountId: string) => Promise<string[]>,
  deps: TrustGuardDeps,
): Promise<boolean> {
  const targetAccount = accountIdFromArn(targetRoleArn);
  let platformAccountId: string;
  try {
    platformAccountId = await (
      deps.getPlatformAccountId ?? defaultPlatformAccountId
    )();
  } catch {
    // The platform account is unknown, so "same account" cannot be shown:
    // treat the target as cross-account and let the mode decide.
    platformAccountId = "";
  }
  if (platformAccountId !== "" && targetAccount === platformAccountId) {
    return false; // same account: nothing cross-account to inspect
  }

  const now = (deps.now ?? Date.now)();
  const org = ctx.org;

  if (org) {
    let trusted: TrustedRoleAllowlist;
    const cachedList = allowlistCache.get(org);
    if (cachedList && now - cachedList.at < TRUST_GUARD_CACHE_TTL_MS) {
      trusted = cachedList.value;
    } else {
      try {
        trusted = await (deps.getTrustedRoles ?? defaultTrustedRoles)(org);
      } catch (err) {
        // An unreadable allowlist grants no exemption.
        console.warn("cross-account-trust-guard: allowlist read failed", {
          org,
          error: (err as Error)?.message,
        });
        trusted = NO_ALLOWLIST;
      }
      allowlistCache.set(org, { value: trusted, at: now });
    }
    if (trusted.ignoredAccountEntries > 0) {
      // Account entries from the earlier allowlist exempt nothing. Counted,
      // never listed: the ids stay out of the log.
      console.warn(
        "cross-account-trust-guard: stored account entries ignored",
        {
          org,
          ignoredAccountEntries: trusted.ignoredAccountEntries,
        },
      );
    }
    if (trusted.roleArns.includes(targetRoleArn)) {
      emitGuardMetric(TRUST_GUARD_ALLOWLISTED_METRIC, ctx.hop, {
        org,
        targetAccount,
        targetRoleArn,
      });
      return false;
    }
  }

  const cacheKey = [
    org ?? "",
    ctx.hop,
    targetRoleArn,
    ctx.analysisRoleArn ?? "",
    externalId ?? "",
  ].join("|");
  const cached = verdictCache.get(cacheKey);
  let findings: string[];
  let ran = false;
  if (cached && now - cached.at < TRUST_GUARD_CACHE_TTL_MS) {
    findings = cached.value;
  } else {
    if (platformAccountId === "") {
      findings = [`inspection-failed: ${targetRoleArn} (platform-account)`];
    } else {
      try {
        findings = await inspect(platformAccountId);
      } catch (err) {
        findings = [
          `inspection-failed: ${targetRoleArn} (${describeFailure(err)})`,
        ];
      }
      ran = true;
    }
    verdictCache.set(cacheKey, { value: findings, at: now });
  }
  if (findings.length === 0) return ran;

  let mode: GovernanceEnforce;
  try {
    mode = await (deps.getMode ?? defaultMode)(org);
  } catch {
    mode = "strict"; // an unreadable mode never weakens the check
  }
  const properties = { org, targetRoleArn, findings };
  if (mode === "strict") {
    emitGuardMetric(TRUST_GUARD_REFUSED_METRIC, ctx.hop, properties);
    console.warn("cross-account-trust-guard: refused", {
      hop: ctx.hop,
      ...properties,
    });
    throw new CrossAccountTrustError(targetRoleArn, findings);
  }
  emitGuardMetric(TRUST_GUARD_WOULD_BLOCK_METRIC, ctx.hop, {
    ...properties,
    mode,
  });
  console.warn("cross-account-trust-guard: would refuse under strict", {
    hop: ctx.hop,
    mode,
    ...properties,
  });
  return ran;
}

/**
 * Refuse (under strict) a cross-account assume of `targetRoleArn` whose trust
 * policy is not shown safe. Run it BEFORE the assume. The target's trust policy
 * is read through `ctx.analysisRoleArn`.
 *
 * @throws {CrossAccountTrustError} under strict mode only.
 */
export async function assertCrossAccountTrust(
  ctx: TrustGuardContext,
  targetRoleArn: string,
  externalId: string | undefined,
  deps: TrustGuardDeps = {},
): Promise<void> {
  await decide(
    ctx,
    targetRoleArn,
    externalId,
    (platform) =>
      typeof externalId === "string" && externalId.trim() !== ""
        ? inspectViaAnalysisRole(ctx, targetRoleArn, externalId, platform, deps)
        : Promise.resolve([`no-externalid-condition: ${targetRoleArn}`]),
    deps,
  );
}

/**
 * Assume a read-only role (a discovery or analysis role) in another account and
 * return its raw credentials, after checking the role's OWN trust policy with
 * the credentials the assume returned. Nothing else uses the credentials until
 * the check has passed (or been waved through by the mode or allowlist).
 *
 * The role must be able to read itself (`iam:GetRole` on its own ARN); when it
 * cannot, the check finds `inspection-failed` and strict refuses.
 *
 * @throws {CrossAccountTrustError} under strict mode only.
 */
export async function assumeInspectedCredentials(
  ctx: TrustGuardContext,
  roleArn: string,
  externalId: string | undefined,
  deps: TrustGuardDeps & {
    assume?: (
      roleArn: string,
      externalId: string | undefined,
    ) => Promise<AssumedRoleCredentials>;
    iamFromCredentials?: (creds: AssumedRoleCredentials) => IAMClient;
  } = {},
): Promise<AssumedRoleCredentials> {
  const assume =
    deps.assume ??
    ((arn, id) =>
      assumeRoleCredentials(arn, id, { sessionNamePrefix: "import-inspect" }));
  let creds: AssumedRoleCredentials | undefined;
  await decide(
    ctx,
    roleArn,
    externalId,
    async (platform) => {
      creds = await assume(roleArn, externalId);
      const iam = (deps.iamFromCredentials ?? defaultIamFromCredentials)(creds);
      return inspectRoleTrust(iam, roleArn, platform, externalId as string);
    },
    deps,
  );
  return creds ?? assume(roleArn, externalId);
}

/**
 * {@link assumeInspectedCredentials} wired into an IAM client: the analysis
 * role of the trust-path attestation (`import-attest` hop).
 */
export async function assumeInspectedAnalysisClient(
  ctx: TrustGuardContext,
  analysisRoleArn: string,
  externalId: string | undefined,
  deps: Parameters<typeof assumeInspectedCredentials>[3] = {},
): Promise<IAMClient> {
  const creds = await assumeInspectedCredentials(
    ctx,
    analysisRoleArn,
    externalId,
    {
      // CloudTrail attribution, as assumeAnalysisRoleClient does.
      assume: (arn, id) =>
        assumeRoleCredentials(arn, id, {
          sessionNamePrefix: "import-trustpath",
        }),
      ...deps,
    },
  );
  return (deps.iamFromCredentials ?? defaultIamFromCredentials)(creds);
}

function defaultIamFromCredentials(creds: AssumedRoleCredentials): IAMClient {
  return new IAMClient({
    credentials: {
      accessKeyId: creds.accessKeyId,
      secretAccessKey: creds.secretAccessKey,
      sessionToken: creds.sessionToken,
    },
  });
}
