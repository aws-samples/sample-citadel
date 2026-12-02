/**
 * Reusable in-process IAM trust-path core.
 *
 * Extracted from `governance-ui-resolver.ts` (Wave 5.C.1 `getTrustPath`) so the
 * same pure IAM-fetch + hop/note projection can be reused at imported-agent
 * activation (US-IMP lazy trust-path attestation) WITHOUT going through the
 * AppSync resolver. The projection shape (`TrustPathRoleProjected`) and the
 * per-hop fetch semantics are identical to what `getTrustPath` returned before
 * the refactor — `getTrustPath` now delegates its per-hop IAM work here.
 *
 * Two layers:
 *   • {@link fetchTrustPathHop} — the pure primitive: given an injected IAM
 *     client + a role ARN, fetch the role's trust policy + its `DataStoreAccess`
 *     inline policy and project a single hop (+ contextual notes). Each IAM call
 *     is wrapped in its own try/catch so a missing role / absent inline policy
 *     yields an empty-field hop with a note rather than throwing.
 *   • {@link computeTrustPath} — the higher-level entry: builds the hop(s) for a
 *     role (and an optional cross-account role), then derives issue-level
 *     `findings` and a conservative `clean` flag for the activation gate.
 *
 * The IAM client is always injectable; `computeTrustPath` default-constructs a
 * real `IAMClient` only when no client is supplied.
 */
import {
  IAMClient,
  GetPolicyCommand,
  GetPolicyVersionCommand,
  GetRoleCommand,
  GetRolePolicyCommand,
  ListAttachedRolePoliciesCommand,
  ListRolePoliciesCommand,
  type GetRoleCommandOutput,
  type GetRolePolicyCommandOutput,
} from "@aws-sdk/client-iam";
import { STSClient, AssumeRoleCommand } from "@aws-sdk/client-sts";

/** Inline policy name the scoped citadel roles carry (PolicyManager convention). */
export const TRUST_PATH_INLINE_POLICY_NAME = "DataStoreAccess";

export interface TrustPathPolicyStatementProjected {
  effect: string;
  actions: string[];
  resources: string[];
  conditionsJson: string | null;
}

export interface TrustPathRoleProjected {
  arn: string;
  name: string;
  scope: string;
  trustPolicyPrincipals: string[];
  inlinePolicy: TrustPathPolicyStatementProjected[];
  inlinePolicyName: string | null;
  totalActions: number;
  totalResources: number;
}

// ---------------------------------------------------------------------------
// Pure projection helpers (moved verbatim from governance-ui-resolver)
// ---------------------------------------------------------------------------

/**
 * Parse the trust policy JSON and collect every `Principal.AWS` entry
 * as a flat string array. Tolerates both string and array shapes —
 * IAM allows either form.
 */
export function parseTrustPolicyPrincipals(
  trustPolicyJson: string | undefined,
): string[] {
  if (!trustPolicyJson) return [];
  try {
    const policy = JSON.parse(trustPolicyJson);
    const statements = Array.isArray(policy?.Statement)
      ? policy.Statement
      : policy?.Statement
        ? [policy.Statement]
        : [];
    const principals: string[] = [];
    for (const stmt of statements) {
      const aws = stmt?.Principal?.AWS;
      if (typeof aws === "string") {
        principals.push(aws);
      } else if (Array.isArray(aws)) {
        for (const entry of aws) {
          if (typeof entry === "string") principals.push(entry);
        }
      }
    }
    return principals;
  } catch {
    return [];
  }
}

/**
 * Project an IAM inline policy document JSON into the GraphQL shape.
 * Coerces `Action` and `Resource` to string arrays (IAM permits either
 * a single string or an array). `Condition` is preserved verbatim as
 * stringified JSON so the frontend can pretty-print without losing
 * shape detail.
 */
export function projectInlinePolicyDocument(
  documentJson: string | undefined,
): TrustPathPolicyStatementProjected[] {
  if (!documentJson) return [];
  try {
    const doc = JSON.parse(documentJson);
    const statements = Array.isArray(doc?.Statement)
      ? doc.Statement
      : doc?.Statement
        ? [doc.Statement]
        : [];
    const projected: TrustPathPolicyStatementProjected[] = [];
    for (const stmt of statements) {
      const actionsRaw = stmt?.Action;
      const resourcesRaw = stmt?.Resource;
      const actions =
        typeof actionsRaw === "string"
          ? [actionsRaw]
          : Array.isArray(actionsRaw)
            ? actionsRaw.filter((a): a is string => typeof a === "string")
            : [];
      const resources =
        typeof resourcesRaw === "string"
          ? [resourcesRaw]
          : Array.isArray(resourcesRaw)
            ? resourcesRaw.filter((r): r is string => typeof r === "string")
            : [];
      const condition = stmt?.Condition;
      const conditionsJson =
        condition !== undefined && condition !== null
          ? JSON.stringify(condition)
          : null;
      projected.push({
        effect: typeof stmt?.Effect === "string" ? stmt.Effect : "Allow",
        actions,
        resources,
        conditionsJson,
      });
    }
    return projected;
  } catch {
    return [];
  }
}

/**
 * Extract a role name from an IAM role ARN. Returns the substring after
 * the final `/`. Handles both `arn:aws:iam::<acct>:role/<name>` and
 * paths like `arn:aws:iam::<acct>:role/path/to/<name>`.
 */
export function roleNameFromArn(arn: string): string {
  const slashIdx = arn.lastIndexOf("/");
  if (slashIdx < 0 || slashIdx === arn.length - 1) return arn;
  return arn.substring(slashIdx + 1);
}

/**
 * Parse the account-id segment from an AWS ARN
 * (`arn:partition:service:region:ACCOUNT:resource…`). Returns `null` when the
 * input is not a string, is not an ARN, or carries an empty account segment
 * (IAM/S3 ARNs legitimately omit it). Pure — never issues an IAM call.
 */
export function accountIdFromArn(
  arn: string | null | undefined,
): string | null {
  if (typeof arn !== "string") return null;
  const segments = arn.split(":");
  // arn : partition : service : region : account : resource…
  if (segments.length < 6 || segments[0] !== "arn") return null;
  const account = segments[4];
  return account.length > 0 ? account : null;
}

/**
 * True when `roleArn` resolves to an AWS account that differs from
 * `deploymentAccountId` — the account whose IAM the in-process
 * {@link computeTrustPath} can introspect (its `GetRole` runs in the home
 * account). Used by the imported-agent activation path to skip a same-account
 * trust-path check that could only fail for a cross-account role.
 *
 * Conservative by design: returns `false` whenever the comparison cannot be
 * made with confidence — a missing/blank `deploymentAccountId` or an
 * unparseable role-ARN account — so the caller stays on the unchanged
 * same-account path. Pure — never issues an IAM call.
 */
export function isCrossAccountRoleArn(
  roleArn: string | null | undefined,
  deploymentAccountId: string | null | undefined,
): boolean {
  if (
    typeof deploymentAccountId !== "string" ||
    deploymentAccountId.length === 0
  ) {
    return false;
  }
  const roleAccount = accountIdFromArn(roleArn);
  if (roleAccount === null) return false;
  return roleAccount !== deploymentAccountId;
}

/**
 * Best-effort extraction of the optional `crossAccountRoleArn` field
 * from a resource record. Datastores and integrations store
 * configuration in a `config` blob; agents may surface it via
 * `customDescriptorContent` JSON. Returns `null` when absent or
 * malformed.
 */
export function extractCrossAccountRoleArn(
  record: Record<string, unknown> | null,
): string | null {
  if (!record) return null;
  // Top-level fast path.
  const direct = record.crossAccountRoleArn;
  if (typeof direct === "string" && direct.length > 0) return direct;
  // `config` may be a nested object on datastore / integration rows.
  const cfg = record.config;
  if (cfg && typeof cfg === "object") {
    const fromCfg = (cfg as Record<string, unknown>).crossAccountRoleArn;
    if (typeof fromCfg === "string" && fromCfg.length > 0) return fromCfg;
  }
  // Agent custom metadata path — try to parse customDescriptorContent.
  const metaRaw = record.customDescriptorContent;
  if (typeof metaRaw === "string" && metaRaw.length > 0) {
    try {
      const parsed = JSON.parse(metaRaw);
      const fromMeta = parsed?.crossAccountRoleArn;
      if (typeof fromMeta === "string" && fromMeta.length > 0) return fromMeta;
    } catch {
      /* swallow — malformed metadata is not a fatal error */
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Per-hop IAM fetch (the pure core that getTrustPath delegates to)
// ---------------------------------------------------------------------------

export interface FetchTrustPathHopResult {
  hop: TrustPathRoleProjected;
  /** False when GetRole threw (role absent / unreadable). */
  roleFound: boolean;
  /** True when the inline policy was found and projected. */
  inlinePolicyFound: boolean;
  /** Contextual notes accumulated during the fetch (non-fatal conditions). */
  notes: string[];
  /**
   * True when `requireArnMatch` was set and the role IAM resolved by name is
   * not the role named by the caller's ARN. Always false without the option.
   */
  arnMismatch: boolean;
  /**
   * The ARN IAM returned for the role (`null` when GetRole failed or returned
   * none). Only populated when `requireArnMatch` was set.
   */
  resolvedRoleArn: string | null;
}

export interface FetchTrustPathHopOptions {
  /**
   * IAM looks a role up by NAME inside the account the client runs in, so a
   * same-named role in another account answers the call just as well. When set,
   * the ARN IAM returns must equal `arn` exactly (account, path and name);
   * otherwise the hop is refused (`roleFound:false`, `arnMismatch:true`) and
   * nothing about the resolved role is projected or read further.
   */
  requireArnMatch?: boolean;
}

/**
 * Fetch a single hop's role + inline policy using the injected IAM client.
 * Each IAM call is wrapped in its own try/catch — a missing role or absent
 * inline policy produces a hop with empty fields and a contextual note rather
 * than cratering the caller. Behaviour is identical to the private `buildHop`
 * that previously lived in governance-ui-resolver.
 */
export async function fetchTrustPathHop(
  iamClient: IAMClient,
  arn: string,
  scope: string,
  inlinePolicyName: string = TRUST_PATH_INLINE_POLICY_NAME,
  options: FetchTrustPathHopOptions = {},
): Promise<FetchTrustPathHopResult> {
  const notes: string[] = [];
  const name = roleNameFromArn(arn);

  let trustPolicyPrincipals: string[] = [];
  let roleFound = true;
  let arnMismatch = false;
  let resolvedRoleArn: string | null = null;
  try {
    const roleOut: GetRoleCommandOutput = await iamClient.send(
      new GetRoleCommand({ RoleName: name }),
    );
    if (options.requireArnMatch) {
      resolvedRoleArn = roleOut.Role?.Arn ?? null;
      if (resolvedRoleArn !== arn) {
        // A same-named role in another account (or another path) answered.
        // Refuse it: none of its trust policy or policies describe the role the
        // import record names. Fail closed when IAM returned no ARN.
        arnMismatch = true;
        roleFound = false;
        notes.push(
          `Role resolved as ${resolvedRoleArn ?? "<none>"}, not the recorded ${arn}`,
        );
        console.warn("getTrustPath: resolved role ARN differs from recorded", {
          recordedArn: arn,
          resolvedArn: resolvedRoleArn,
        });
      }
    }
    if (!arnMismatch) {
      const trustPolicyEncoded = roleOut.Role?.AssumeRolePolicyDocument;
      // IAM may URL-encode the trust policy — decode if it doesn't already
      // look like raw JSON.
      const trustPolicyJson =
        typeof trustPolicyEncoded === "string" && trustPolicyEncoded.length > 0
          ? trustPolicyEncoded.trim().startsWith("{")
            ? trustPolicyEncoded
            : decodeURIComponent(trustPolicyEncoded)
          : undefined;
      trustPolicyPrincipals = parseTrustPolicyPrincipals(trustPolicyJson);
    }
  } catch (err) {
    roleFound = false;
    notes.push(`Role ${arn} not found`);
    console.warn("getTrustPath: GetRole failed", {
      arn,
      error: (err as Error)?.message,
    });
  }

  let inlinePolicy: TrustPathPolicyStatementProjected[] = [];
  let inlinePolicyNameOut: string | null = null;
  let inlinePolicyFound = false;
  if (roleFound) {
    try {
      const policyOut: GetRolePolicyCommandOutput = await iamClient.send(
        new GetRolePolicyCommand({
          RoleName: name,
          PolicyName: inlinePolicyName,
        }),
      );
      const documentEncoded = policyOut.PolicyDocument;
      const documentJson =
        typeof documentEncoded === "string" && documentEncoded.length > 0
          ? documentEncoded.trim().startsWith("{")
            ? documentEncoded
            : decodeURIComponent(documentEncoded)
          : undefined;
      inlinePolicy = projectInlinePolicyDocument(documentJson);
      inlinePolicyNameOut = inlinePolicyName;
      inlinePolicyFound = true;
    } catch (err) {
      notes.push(`Inline policy not present on ${arn}`);
      console.warn("getTrustPath: GetRolePolicy failed", {
        arn,
        error: (err as Error)?.message,
      });
    }
  }

  let totalActions = 0;
  let totalResources = 0;
  for (const stmt of inlinePolicy) {
    totalActions += stmt.actions.length;
    totalResources += stmt.resources.length;
  }

  return {
    hop: {
      arn,
      name,
      scope,
      trustPolicyPrincipals,
      inlinePolicy,
      inlinePolicyName: inlinePolicyNameOut,
      totalActions,
      totalResources,
    },
    roleFound,
    inlinePolicyFound,
    notes,
    arnMismatch,
    resolvedRoleArn,
  };
}

// ---------------------------------------------------------------------------
// Effective-permission inspection (IAM-backed attestation)
// ---------------------------------------------------------------------------
//
// The named `DataStoreAccess` inline policy that fetchTrustPathHop reads is a
// convention of Citadel-vended roles. An imported agent's execution role is
// operator-owned and normally has neither that policy nor any single place its
// permissions live: they are spread over inline policies and attached managed
// policies. The functions below read ALL of them (read-only IAM calls) and
// summarise what the role can really do, so the activation auto-attest rests on
// IAM rather than on the absence of a policy Citadel never expected to find.
//
// IAM calls issued (the identity running them needs all of these):
//   iam:ListRolePolicies, iam:GetRolePolicy,
//   iam:ListAttachedRolePolicies, iam:GetPolicy, iam:GetPolicyVersion
// (iam:GetRole is already issued by fetchTrustPathHop.)

/** What a role can do, derived from its inline and attached managed policies. */
export interface EffectivePermissionsSummary {
  roleArn: string;
  /** Inline policy names, in the order IAM returned them. */
  inlinePolicyNames: string[];
  /** Attached managed policy ARNs, in the order IAM returned them. */
  attachedPolicyArns: string[];
  /** Sorted, de-duplicated actions granted by Allow statements. */
  allowedActions: string[];
  /** Sorted, de-duplicated resources granted by Allow statements. */
  allowedResources: string[];
  /** Sorted, de-duplicated actions named by Deny statements (never subtracted). */
  deniedActions: string[];
  /** Subset of allowedActions that is `*` or a service-wide `<svc>:*`. */
  wildcardActions: string[];
  /** True when an Allow statement grants on Resource `*`. */
  wildcardResources: boolean;
}

export type TrustPathInspectionErrorKind = "access-denied" | "failed";

/**
 * Raised when the role's policies cannot be read. `access-denied` means the
 * identity doing the inspection lacks an IAM read permission (the message names
 * it); `failed` is any other IAM failure (throttling, network).
 */
export class TrustPathInspectionError extends Error {
  readonly kind: TrustPathInspectionErrorKind;
  readonly missingAction?: string;

  constructor(
    message: string,
    kind: TrustPathInspectionErrorKind,
    missingAction?: string,
  ) {
    super(message);
    this.name = "TrustPathInspectionError";
    this.kind = kind;
    this.missingAction = missingAction;
  }
}

const ACCESS_DENIED_NAMES = new Set([
  "AccessDenied",
  "AccessDeniedException",
  "UnauthorizedOperation",
  "UnauthorizedAccess",
]);

function isAccessDeniedError(err: unknown): boolean {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
  return (
    (typeof e?.name === "string" && ACCESS_DENIED_NAMES.has(e.name)) ||
    e?.$metadata?.httpStatusCode === 403
  );
}

/** Runs one IAM read, translating failures into {@link TrustPathInspectionError}. */
async function inspectCall<T>(
  action: string,
  roleArn: string,
  call: () => Promise<T>,
): Promise<T> {
  try {
    return await call();
  } catch (err) {
    if (err instanceof TrustPathInspectionError) throw err;
    if (isAccessDeniedError(err)) {
      throw new TrustPathInspectionError(
        `Cannot inspect ${roleArn}: the role used for IAM inspection is not allowed ${action}. ` +
          `Grant it (see docs/AGENT_IMPORT.md, "IAM permissions for trust-path inspection") ` +
          `or attest the import manually.`,
        "access-denied",
        action,
      );
    }
    throw new TrustPathInspectionError(
      `${action} failed while inspecting ${roleArn}: ${(err as Error)?.message ?? String(err)}`,
      "failed",
    );
  }
}

/** IAM may URL-encode policy documents; decode only when not already JSON. */
function decodePolicyDocument(raw: string | undefined): string | undefined {
  if (typeof raw !== "string" || raw.length === 0) return undefined;
  return raw.trim().startsWith("{") ? raw : decodeURIComponent(raw);
}

function asStringList(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) {
    return value.filter((v): v is string => typeof v === "string");
  }
  return [];
}

interface PolicyAccumulator {
  allowedActions: Set<string>;
  allowedResources: Set<string>;
  deniedActions: Set<string>;
}

/**
 * Fold one policy document into the accumulator. Conservative: an Allow with
 * `NotAction` / `NotResource` grants "everything but X", which is treated as
 * `*`; Deny statements are recorded but never subtracted from the allowed set.
 */
function accumulatePolicyDocument(
  documentJson: string | undefined,
  acc: PolicyAccumulator,
): void {
  if (!documentJson) return;
  let doc: unknown;
  try {
    doc = JSON.parse(documentJson);
  } catch {
    // A policy we cannot parse is a policy we cannot reason about: fail the
    // inspection rather than silently treating it as granting nothing.
    throw new TrustPathInspectionError(
      "A role policy document is not valid JSON",
      "failed",
    );
  }
  const raw = (doc as { Statement?: unknown })?.Statement;
  const statements = Array.isArray(raw) ? raw : raw ? [raw] : [];
  for (const stmt of statements as Array<Record<string, unknown>>) {
    const effect = typeof stmt?.Effect === "string" ? stmt.Effect : "Allow";
    if (effect === "Deny") {
      for (const a of asStringList(stmt.Action)) acc.deniedActions.add(a);
      continue;
    }
    const actions = asStringList(stmt.Action);
    if (stmt.NotAction !== undefined) actions.push("*");
    for (const a of actions) acc.allowedActions.add(a);
    const resources = asStringList(stmt.Resource);
    if (stmt.NotResource !== undefined) resources.push("*");
    for (const r of resources) acc.allowedResources.add(r);
  }
}

const MAX_INSPECTION_PAGES = 20;

/**
 * Read every inline and attached managed policy of `roleArn` with the injected
 * IAM client and summarise the effective permissions. Read-only. Throws
 * {@link TrustPathInspectionError} when any read fails; callers must treat that
 * as "could not verify" and never attest.
 */
export async function inspectRoleEffectivePermissions(
  iamClient: IAMClient,
  roleArn: string,
): Promise<EffectivePermissionsSummary> {
  const roleName = roleNameFromArn(roleArn);
  const acc: PolicyAccumulator = {
    allowedActions: new Set(),
    allowedResources: new Set(),
    deniedActions: new Set(),
  };

  // Inline policies.
  const inlinePolicyNames: string[] = [];
  let marker: string | undefined;
  for (let page = 0; page < MAX_INSPECTION_PAGES; page++) {
    const out = await inspectCall("iam:ListRolePolicies", roleArn, () =>
      iamClient.send(
        new ListRolePoliciesCommand({ RoleName: roleName, Marker: marker }),
      ),
    );
    inlinePolicyNames.push(...(out.PolicyNames ?? []));
    if (!out.IsTruncated || !out.Marker) break;
    marker = out.Marker;
  }
  for (const policyName of inlinePolicyNames) {
    const out = await inspectCall("iam:GetRolePolicy", roleArn, () =>
      iamClient.send(
        new GetRolePolicyCommand({
          RoleName: roleName,
          PolicyName: policyName,
        }),
      ),
    );
    accumulatePolicyDocument(decodePolicyDocument(out.PolicyDocument), acc);
  }

  // Attached managed policies (default version of each).
  const attachedPolicyArns: string[] = [];
  marker = undefined;
  for (let page = 0; page < MAX_INSPECTION_PAGES; page++) {
    const out = await inspectCall("iam:ListAttachedRolePolicies", roleArn, () =>
      iamClient.send(
        new ListAttachedRolePoliciesCommand({
          RoleName: roleName,
          Marker: marker,
        }),
      ),
    );
    for (const p of out.AttachedPolicies ?? []) {
      if (p.PolicyArn) attachedPolicyArns.push(p.PolicyArn);
    }
    if (!out.IsTruncated || !out.Marker) break;
    marker = out.Marker;
  }
  for (const policyArn of attachedPolicyArns) {
    const policy = await inspectCall("iam:GetPolicy", roleArn, () =>
      iamClient.send(new GetPolicyCommand({ PolicyArn: policyArn })),
    );
    const versionId = policy.Policy?.DefaultVersionId;
    if (!versionId) {
      throw new TrustPathInspectionError(
        `iam:GetPolicy returned no default version for ${policyArn} while inspecting ${roleArn}`,
        "failed",
      );
    }
    const version = await inspectCall("iam:GetPolicyVersion", roleArn, () =>
      iamClient.send(
        new GetPolicyVersionCommand({
          PolicyArn: policyArn,
          VersionId: versionId,
        }),
      ),
    );
    accumulatePolicyDocument(
      decodePolicyDocument(version.PolicyVersion?.Document),
      acc,
    );
  }

  const allowedActions = [...acc.allowedActions].sort();
  const allowedResources = [...acc.allowedResources].sort();
  return {
    roleArn,
    inlinePolicyNames,
    attachedPolicyArns,
    allowedActions,
    allowedResources,
    deniedActions: [...acc.deniedActions].sort(),
    wildcardActions: allowedActions.filter(isWildcardAction),
    wildcardResources: allowedResources.includes("*"),
  };
}

/**
 * What the import manifest says the role may do (`manifest.iamPermissions`:
 * `{ actions?: string[], resources?: string[] }`, IAM-style wildcards allowed).
 * `declared:false` means the manifest made no claim, which is read as the
 * implied claim "least privilege, nothing over-broad".
 */
export interface ManifestPermissionClaims {
  declared: boolean;
  actions: string[];
  resources: string[];
}

export function extractManifestPermissionClaims(
  manifest: unknown,
): ManifestPermissionClaims {
  const block =
    manifest && typeof manifest === "object"
      ? (manifest as Record<string, unknown>).iamPermissions
      : undefined;
  if (!block || typeof block !== "object" || Array.isArray(block)) {
    return { declared: false, actions: [], resources: [] };
  }
  const actions = asStringList((block as Record<string, unknown>).actions);
  const resources = asStringList((block as Record<string, unknown>).resources);
  return {
    declared: actions.length > 0 || resources.length > 0,
    actions,
    resources,
  };
}

/**
 * Iterative `*` / `?` glob match (no regex, so operator-supplied patterns
 * cannot trigger catastrophic backtracking).
 */
function globMatches(
  pattern: string,
  value: string,
  ignoreCase: boolean,
): boolean {
  const p = ignoreCase ? pattern.toLowerCase() : pattern;
  const v = ignoreCase ? value.toLowerCase() : value;
  let pi = 0;
  let vi = 0;
  let star = -1;
  let mark = 0;
  while (vi < v.length) {
    if (pi < p.length && (p[pi] === "?" || p[pi] === v[vi])) {
      pi++;
      vi++;
    } else if (pi < p.length && p[pi] === "*") {
      star = pi++;
      mark = vi;
    } else if (star !== -1) {
      pi = star + 1;
      vi = ++mark;
    } else {
      return false;
    }
  }
  while (pi < p.length && p[pi] === "*") pi++;
  return pi === p.length;
}

const MAX_DISCREPANCIES = 50;

/**
 * Compare the manifest's permission claims with the role's effective
 * permissions. Returns human-readable discrepancy strings (empty = match).
 *
 *   - claims declared: every effective Allow action / resource must be covered
 *     by a claim pattern, else `undeclared-action|resource: <x>`;
 *   - claims absent for a dimension: any over-broad effective grant (`*`,
 *     `<svc>:*`, Resource `*`) contradicts the implied least-privilege claim,
 *     else `over-broad-action|resource: <x>`.
 */
export function compareClaimsToEffective(
  claims: ManifestPermissionClaims,
  effective: EffectivePermissionsSummary,
): string[] {
  const out: string[] = [];

  if (claims.actions.length > 0) {
    for (const action of effective.allowedActions) {
      if (!claims.actions.some((c) => globMatches(c, action, true))) {
        out.push(`undeclared-action: ${action}`);
      }
    }
  } else {
    for (const action of effective.wildcardActions) {
      out.push(`over-broad-action: ${action}`);
    }
  }

  if (claims.resources.length > 0) {
    for (const resource of effective.allowedResources) {
      if (!claims.resources.some((c) => globMatches(c, resource, false))) {
        out.push(`undeclared-resource: ${resource}`);
      }
    }
  } else if (effective.wildcardResources) {
    out.push("over-broad-resource: *");
  }

  if (out.length > MAX_DISCREPANCIES) {
    const extra = out.length - MAX_DISCREPANCIES;
    return [
      ...out.slice(0, MAX_DISCREPANCIES),
      `truncated: ${extra} more discrepancies`,
    ];
  }
  return out;
}

// ---------------------------------------------------------------------------
// computeTrustPath — hops + notes + issue-level findings + clean flag
// ---------------------------------------------------------------------------

/** Outcome of the IAM-backed effective-permission inspection. */
export interface IamInspectionResult {
  /** ok: policies read; denied: an IAM read permission is missing; error: other failure. */
  status: "ok" | "denied" | "error";
  effective?: EffectivePermissionsSummary;
  /** Differences between the manifest claims and the effective permissions. */
  discrepancies: string[];
  error?: string;
}

/** Summary returned by {@link computeTrustPath}. */
export interface TrustPathResult {
  hops: TrustPathRoleProjected[];
  notes: string[];
  /** Issue-level findings: role-not-found, missing-trust, over-broad-*. */
  findings: string[];
  /** True iff there are zero issue-level findings (conservative). */
  clean: boolean;
  /** Present only when {@link ComputeTrustPathDeps.attestFromIam} was requested. */
  iam?: IamInspectionResult;
  /** Present only when {@link ComputeTrustPathDeps.bindRoleArn} was requested. */
  roleArnBinding?: RoleArnBinding;
}

/** The pair of role ARNs a bound trust-path check compared. */
export interface RoleArnBinding {
  /** The ARN recorded on the import record. */
  recordedRoleArn: string;
  /** The ARN IAM returned for the role it resolved by name (`null`: none). */
  resolvedRoleArn: string | null;
  matched: boolean;
}

export interface ComputeTrustPathDeps {
  /** Injected IAM client. A real `IAMClient` is constructed when omitted. */
  iamClient?: IAMClient;
  /** Optional second hop following the primary role (cross-account assume). */
  crossAccountRoleArn?: string | null;
  /** Scope label applied to the primary hop (default `'role'`). */
  scope?: string;
  /** Inline policy name to inspect (defaults to the citadel convention). */
  inlinePolicyName?: string;
  /**
   * Opt in to the IAM-backed attestation: also read every inline and attached
   * managed policy of the role and compare the effective permissions with the
   * manifest claims. Off by default so existing callers (datastore roles) issue
   * no extra IAM calls.
   */
  attestFromIam?: { claims?: ManifestPermissionClaims };
  /**
   * Bind the check to `roleArn`: IAM resolves a role by name inside the
   * account the client runs in, so the ARN of the role it returns must equal
   * `roleArn` exactly. A different ARN (a same-named decoy in another account)
   * is refused with a `role-arn-mismatch` finding and none of its policies are
   * read. Off by default so existing callers behave unchanged.
   */
  bindRoleArn?: boolean;
}

/** An action is over-broad when it is `*` or a service-wide `<svc>:*`. */
function isWildcardAction(action: string): boolean {
  return action === "*" || action.endsWith(":*");
}

/**
 * Derive issue-level findings for one fetched hop. Conservative by design —
 * any drift / over-broad / missing-trust signal contributes a finding, which
 * forces `clean:false` so the activation auto-attest never fires on a role we
 * could not positively verify as scoped.
 */
function collectHopFindings(
  result: FetchTrustPathHopResult,
  findings: string[],
): void {
  const { hop, roleFound } = result;
  if (result.arnMismatch) {
    findings.push(
      `role-arn-mismatch: recorded ${hop.arn}, resolved ${result.resolvedRoleArn ?? "<none>"}`,
    );
    return;
  }
  if (!roleFound) {
    // The expected role does not exist / is unreadable — treat as drift.
    findings.push(`role-not-found: ${hop.arn}`);
    return;
  }
  if (hop.trustPolicyPrincipals.length === 0) {
    // No AWS principal can assume the role — the trust edge is unverifiable.
    findings.push(`missing-trust: ${hop.arn} has no assumable AWS principals`);
  }
  for (const stmt of hop.inlinePolicy) {
    if (stmt.effect === "Deny") continue;
    if (stmt.actions.some(isWildcardAction)) {
      findings.push(`over-broad-action: ${hop.arn}`);
      break;
    }
  }
  for (const stmt of hop.inlinePolicy) {
    if (stmt.effect === "Deny") continue;
    if (stmt.resources.includes("*")) {
      findings.push(`over-broad-resource: ${hop.arn}`);
      break;
    }
  }
}

/**
 * Build the trust path for `roleArn` (plus an optional cross-account hop) and
 * derive `findings` + a conservative `clean` flag. Used by the imported-agent
 * activation path to decide whether to auto-attest. Never reaches live AWS when
 * an `iamClient` is injected.
 *
 * An empty / non-string `roleArn` short-circuits to a single `invalid-role-arn`
 * finding (clean:false) without issuing any IAM call.
 */
export async function computeTrustPath(
  roleArn: string,
  deps: ComputeTrustPathDeps = {},
): Promise<TrustPathResult> {
  const hops: TrustPathRoleProjected[] = [];
  const notes: string[] = [];
  const findings: string[] = [];

  if (typeof roleArn !== "string" || roleArn.trim().length === 0) {
    findings.push("invalid-role-arn: roleArn must be a non-empty string");
    return { hops, notes, findings, clean: false };
  }

  const iamClient = deps.iamClient ?? new IAMClient({});

  const primary = await fetchTrustPathHop(
    iamClient,
    roleArn,
    deps.scope ?? "role",
    deps.inlinePolicyName,
    { requireArnMatch: deps.bindRoleArn === true },
  );
  hops.push(primary.hop);
  notes.push(...primary.notes);
  collectHopFindings(primary, findings);

  if (
    typeof deps.crossAccountRoleArn === "string" &&
    deps.crossAccountRoleArn.length > 0
  ) {
    const cross = await fetchTrustPathHop(
      iamClient,
      deps.crossAccountRoleArn,
      "cross-account",
      deps.inlinePolicyName,
    );
    hops.push(cross.hop);
    notes.push(...cross.notes);
    collectHopFindings(cross, findings);
  }

  const roleArnBinding: RoleArnBinding | undefined = deps.bindRoleArn
    ? {
        recordedRoleArn: roleArn,
        resolvedRoleArn: primary.resolvedRoleArn,
        matched: primary.roleFound && !primary.arnMismatch,
      }
    : undefined;

  let iam: IamInspectionResult | undefined;
  if (deps.attestFromIam) {
    iam = await inspectForAttestation(
      iamClient,
      roleArn,
      primary.roleFound,
      primary.arnMismatch,
      deps.attestFromIam.claims ?? {
        declared: false,
        actions: [],
        resources: [],
      },
      findings,
    );
  }

  return {
    hops,
    notes,
    findings,
    clean: findings.length === 0,
    ...(iam ? { iam } : {}),
    ...(roleArnBinding ? { roleArnBinding } : {}),
  };
}

/**
 * Run the effective-permission inspection and fold an unreadable role into
 * `findings` (which forces `clean:false`, so nothing is attested).
 */
async function inspectForAttestation(
  iamClient: IAMClient,
  roleArn: string,
  roleFound: boolean,
  arnMismatch: boolean,
  claims: ManifestPermissionClaims,
  findings: string[],
): Promise<IamInspectionResult> {
  if (!roleFound) {
    // role-not-found (or role-arn-mismatch) is already a finding; there is
    // nothing to read, and a refused role's policies are never read.
    return {
      status: "error",
      discrepancies: [],
      error: arnMismatch ? "role-arn-mismatch" : "role-not-found",
    };
  }
  try {
    const effective = await inspectRoleEffectivePermissions(iamClient, roleArn);
    return {
      status: "ok",
      effective,
      discrepancies: compareClaimsToEffective(claims, effective),
    };
  } catch (err) {
    const message = (err as Error)?.message ?? String(err);
    const denied =
      err instanceof TrustPathInspectionError && err.kind === "access-denied";
    findings.push(
      denied
        ? `iam-inspection-denied: ${message}`
        : `iam-inspection-failed: ${message}`,
    );
    return {
      status: denied ? "denied" : "error",
      discrepancies: [],
      error: message,
    };
  }
}

// ---------------------------------------------------------------------------
// assumeRoleCredentials — cross-account RAW temporary-credentials primitive
// ---------------------------------------------------------------------------

/**
 * Raw, short-lived AWS credentials returned by {@link assumeRoleCredentials}.
 * Structurally a subset of the AWS SDK v3 `AwsCredentialIdentity`, so it is
 * accepted verbatim by any v3 client's `credentials` config (IAM, STS, the
 * ResourceGroupsTaggingAPI client, …). The secret material is NEVER logged by
 * this module, and callers are expected to keep it out of logs too.
 */
export interface AssumedRoleCredentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken: string;
  readonly expiration?: Date;
}

/** Injectable dependencies for {@link assumeRoleCredentials}. */
export interface AssumeRoleCredentialsDeps {
  /** Injected STS client. A real `STSClient` is constructed when omitted. */
  stsClient?: STSClient;
  /**
   * CloudTrail-friendly `RoleSessionName` prefix (a random suffix is appended).
   * Defaults to `import-assume`; callers pick a context-specific prefix
   * (e.g. `import-tagscan` for a cross-account tag scan, `import-trustpath` for
   * the analysis-role assume).
   */
  sessionNamePrefix?: string;
}

/**
 * Confused-deputy guard shared by every cross-account assume path. Throws the
 * same validation error the import resolver raises when a cross-account role
 * is supplied without an ExternalId (undefined, empty and whitespace-only all
 * count as missing). Narrows `externalId` to a non-blank string.
 */
export function assertCrossAccountExternalId(
  externalId: string | undefined,
): asserts externalId is string {
  if (typeof externalId !== "string" || externalId.trim() === "") {
    throw new Error(
      "Cross-account imports require an externalId: supply an externalId when the role to assume is in a different account",
    );
  }
}

/**
 * Assume an operator-supplied role (cross-account, externalId-gated) via STS
 * and return the RAW temporary credentials. Sibling of
 * {@link assumeAnalysisRoleClient}: that helper wraps the result in an
 * `IAMClient`; this one hands back the credentials so a caller can wire ANY
 * cross-account SDK client — e.g. a `ResourceGroupsTaggingAPIClient` for a
 * cross-account tag scan — with the assumed identity.
 *
 * The `externalId` is REQUIRED and threaded into the `AssumeRoleCommand` (the
 * cross-account confused-deputy control); a missing or blank value throws
 * before any STS call. The STS client is injectable for
 * testing; production callers omit `deps`.
 *
 * Security: the returned credentials are NEVER logged here. They are intended
 * only to be wired into an SDK client's `credentials` config.
 *
 * @throws when STS returns no usable credentials. The caller treats a throw as
 *   a failed assume (e.g. an empty scan) and must NEVER silently fall back to
 *   its own identity (which would act in the wrong account).
 */
export async function assumeRoleCredentials(
  roleArn: string,
  externalId: string | undefined,
  deps: AssumeRoleCredentialsDeps = {},
): Promise<AssumedRoleCredentials> {
  // Reject BEFORE any STS call: a cross-account assume without an ExternalId
  // is the confused-deputy gap (the IAM grant also denies it).
  assertCrossAccountExternalId(externalId);
  const stsClient = deps.stsClient ?? new STSClient({});
  const prefix = deps.sessionNamePrefix ?? "import-assume";

  // Short, CloudTrail-friendly session suffix (RoleSessionName ≤ 64 chars,
  // [\w+=,.@-]). Random so concurrent assumes don't collide.
  const sessionSuffix = Math.random().toString(36).slice(2, 10);

  const result = await stsClient.send(
    new AssumeRoleCommand({
      RoleArn: roleArn,
      RoleSessionName: `${prefix}-${sessionSuffix}`,
      ExternalId: externalId,
    }),
  );

  const creds = result.Credentials;
  if (
    !creds ||
    !creds.AccessKeyId ||
    !creds.SecretAccessKey ||
    !creds.SessionToken
  ) {
    throw new Error(
      "assumeRoleCredentials: STS AssumeRole returned no usable credentials",
    );
  }

  return {
    accessKeyId: creds.AccessKeyId,
    secretAccessKey: creds.SecretAccessKey,
    sessionToken: creds.SessionToken,
    ...(creds.Expiration ? { expiration: creds.Expiration } : {}),
  };
}

// ---------------------------------------------------------------------------
// assumeAnalysisRoleClient — cross-account read-only analysis-role assume
// ---------------------------------------------------------------------------

/** Injectable dependencies for {@link assumeAnalysisRoleClient}. */
export interface AssumeAnalysisRoleDeps {
  /** Injected STS client. A real `STSClient` is constructed when omitted. */
  stsClient?: STSClient;
}

/**
 * Assume an operator-supplied READ-ONLY analysis role in the TARGET account of
 * a cross-account imported-agent `roleArn`, and return an {@link IAMClient}
 * wired with the returned temporary credentials. The returned client can then
 * be handed to {@link computeTrustPath} via `{ iamClient }` so its
 * `iam:GetRole`/`GetRolePolicy` reads run in the target account.
 *
 * The cross-account confused-deputy control is the caller-supplied
 * `externalId`, which is REQUIRED and threaded into the `AssumeRoleCommand`; a
 * missing or blank value throws before any STS call. The session name is prefixed
 * `import-trustpath-` for CloudTrail attribution.
 *
 * Security:
 *   - Read-only: the assumed role is expected to grant only IAM read actions;
 *     this helper itself never writes.
 *   - The raw temporary credentials never leave this function except wired into
 *     the IAM client config — they are NEVER logged or returned to the caller.
 *
 * Throws if STS returns no usable credentials; the caller (activation path)
 * treats any throw as best-effort and leaves the attestation 'pending'.
 */
export async function assumeAnalysisRoleClient(
  analysisRoleArn: string,
  externalId: string | undefined,
  deps: AssumeAnalysisRoleDeps = {},
): Promise<IAMClient> {
  // Delegate to the shared RAW-credentials primitive (single source of truth
  // for the STS assume + externalId gating), preserving the `import-trustpath-`
  // session-name prefix for CloudTrail attribution.
  const creds = await assumeRoleCredentials(analysisRoleArn, externalId, {
    stsClient: deps.stsClient,
    sessionNamePrefix: "import-trustpath",
  });

  return new IAMClient({
    credentials: {
      accessKeyId: creds.accessKeyId,
      secretAccessKey: creds.secretAccessKey,
      sessionToken: creds.sessionToken,
    },
  });
}
