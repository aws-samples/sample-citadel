/**
 * Pure helpers for loading and normalizing CDK-synthesized CloudFormation
 * templates. No AWS calls, no filesystem side effects beyond simple reads —
 * kept pure so every gate can be unit-tested with doctored in-memory
 * templates (see rail*.test.ts).
 */
import * as fs from "fs";
import * as crypto from "crypto";
import {
  CfnTemplate,
  CfnResource,
  NormalizedPolicyStatement,
  STATEFUL_TYPES,
} from "./types";

export function loadTemplate(templatePath: string): CfnTemplate {
  const raw = fs.readFileSync(templatePath, "utf-8");
  const parsed = JSON.parse(raw) as CfnTemplate;
  if (!parsed.Resources || typeof parsed.Resources !== "object") {
    throw new Error(
      `Template at ${templatePath} has no Resources section — not a valid CFN template.`,
    );
  }
  return parsed;
}

export function isStatefulType(type: string): boolean {
  return STATEFUL_TYPES.includes(type);
}

export function stableStringify(value: unknown): string {
  return JSON.stringify(sortKeysDeep(value));
}

function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeysDeep);
  }
  if (value !== null && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(obj).sort()) {
      sorted[key] = sortKeysDeep(obj[key]);
    }
    return sorted;
  }
  return value;
}

export function sha256Hex(input: string): string {
  return crypto.createHash("sha256").update(input, "utf-8").digest("hex");
}

/** Hash a VTL mapping template string (or return null if absent — some resolvers use no mapping template). */
export function hashMappingTemplate(template: unknown): {
  hash: string | null;
  bytes: number;
} {
  if (typeof template !== "string") {
    return { hash: null, bytes: 0 };
  }
  return {
    hash: sha256Hex(template),
    bytes: Buffer.byteLength(template, "utf-8"),
  };
}

/**
 * Extract typeName.fieldName resolvers from a template's Resources.
 * Returns a map keyed by "TypeName.fieldName" -> logical ID list (normally
 * length 1; length > 1 signals a same-stack duplicate, which rail 3 also
 * treats as a violation when merging across stacks).
 */
export function extractResolverKeys(
  template: CfnTemplate,
): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const [logicalId, res] of Object.entries(template.Resources)) {
    if (res.Type !== "AWS::AppSync::Resolver") continue;
    const props = res.Properties ?? {};
    const typeName = String(props.TypeName ?? "");
    const fieldName = String(props.FieldName ?? "");
    if (!typeName || !fieldName) continue;
    const key = `${typeName}.${fieldName}`;
    const existing = out.get(key) ?? [];
    existing.push(logicalId);
    out.set(key, existing);
  }
  return out;
}

/**
 * Normalize an IAM policy document's statements into a flat, comparable
 * shape. Handles the common CFN forms: string|string[] for Action/Resource,
 * and Allow/Deny effect. `Resource: "*"` is preserved as a literal entry (no
 * attempt to expand wildcards) — equality comparison in rail 6 is
 * deliberately conservative (exact-or-subset), not semantic IAM evaluation.
 *
 * `NotAction` and `NotResource` are kept in their own fields. They are not
 * folded into `actions` / `resources`: a statement that allows everything
 * except X is not a statement that allows X (CIT-692).
 *
 * `conditions` records every condition as `<operator>:<key>=<sorted values
 * as JSON>`, so rail 6 can tell a dropped condition, a changed operator and a
 * changed value from an unchanged statement. `conditionKeys` keeps the
 * `<operator>:<key>` form the committed baselines were captured with.
 */
export function normalizePolicyStatements(
  policyDocument: unknown,
  knownLogicalIds?: ReadonlySet<string>,
): NormalizedPolicyStatement[] {
  if (
    policyDocument === null ||
    typeof policyDocument !== "object" ||
    !("Statement" in (policyDocument as Record<string, unknown>))
  ) {
    return [];
  }
  const statements = (policyDocument as { Statement: unknown }).Statement;
  const list = Array.isArray(statements) ? statements : [statements];
  const out: NormalizedPolicyStatement[] = [];
  for (const stmt of list) {
    if (stmt === null || typeof stmt !== "object") continue;
    const s = stmt as Record<string, unknown>;
    const effect = typeof s.Effect === "string" ? s.Effect : "Allow";
    const actions = toStringArray(s.Action, knownLogicalIds);
    const notActions = toStringArray(s.NotAction, knownLogicalIds);
    const resources = toStringArray(s.Resource, knownLogicalIds);
    const notResources = toStringArray(s.NotResource, knownLogicalIds);
    const condition = s.Condition as Record<string, unknown> | undefined;
    const conditionKeys = condition ? flattenConditionKeys(condition) : [];
    const conditions = condition
      ? flattenConditions(condition, knownLogicalIds)
      : [];
    out.push({
      effect,
      actions: actions.sort(),
      resources: resources.sort(),
      notActions: notActions.sort(),
      notResources: notResources.sort(),
      conditionKeys: conditionKeys.sort(),
      conditions: conditions.sort(),
    });
  }
  return out;
}

function toStringArray(
  value: unknown,
  knownLogicalIds?: ReadonlySet<string>,
): string[] {
  if (value === undefined || value === null) return [];
  if (Array.isArray(value)) {
    return value.map((v) => resourceToComparableString(v, knownLogicalIds));
  }
  return [resourceToComparableString(value, knownLogicalIds)];
}

/**
 * Convert a Resource/Action entry (which may be a literal string or an
 * intrinsic function object like Fn::GetAtt / Fn::Join) into a stable,
 * comparable string. Intrinsics are serialized via stableStringify rather
 * than resolved, since we compare synthesized templates to each other, not
 * to deployed ARNs — EXCEPT for `Fn::GetAtt` and the CDK-auto-generated
 * `Fn::ImportValue` form of the same reference, which are normalized to an
 * identical canonical string. This matters for rail 6 (IAM equivalence):
 * a satellite stack's cross-stack grant on a BackendStack table renders as
 * `Fn::ImportValue "citadel-backend-dev:ExportsOutputFnGetAtt<LogicalId><Attr><hash>"`,
 * while the pre-split baseline (same-stack) grant on the identical table
 * renders as `Fn::GetAtt [LogicalId, Attr]`. Without normalization these
 * look like different resources and every recreate-in-satellite Lambda
 * fails rail 6 on every table/bus/bucket grant it legitimately still needs
 * — a false positive, not a real privilege broadening. CDK's auto-export
 * naming (`ExportsOutputFnGetAtt<LogicalId><Attr><hash8>` /
 * `ExportsOutputRef<LogicalId><hash8>`) is stable across CDK versions used
 * in this repo; the regex below parses it back into the same
 * `GETATT:<LogicalId>:<Attr>` / `REF:<LogicalId>` canonical form
 * `Fn::GetAtt`/`Fn::Ref` produce directly.
 */
/**
 * Normalize the account-id segment of an ARN-shaped string to a fixed
 * placeholder, leaving every other segment (partition, service, region,
 * resource) untouched. Scoped to two specific shapes rather than a blanket
 * 12-digit-run replace, so a resource name that happens to contain 12
 * digits (unlikely but not impossible) is never silently rewritten:
 *
 *   1. The ARN's own account FIELD —
 *      `arn:PARTITION:SERVICE:REGION:ACCOUNT:RESOURCE`. SERVICE/REGION may
 *      themselves be `*` (a wildcard resource ARN, e.g.
 *      `arn:aws:lambda:*:<account>:function:*`) or empty (S3/IAM ARNs have
 *      no region field), so the field-boundary regex must tolerate `*` and
 *      the empty string in those positions — NOT just alphanumerics.
 *   2. The account id EMBEDDED IN THE RESOURCE NAME segment for the
 *      project's `<base>-<env>-<account>-<region>` bucket-naming
 *      convention (see `backend/lib/backend-stack.ts`'s `AccessLogsBucket`
 *      / `DocumentBucket` / `CodeBucket`, and rail 2's identical
 *      `BucketName` coupling, finding 389a16a) — this shows up in S3 ARNs
 *      as `arn:aws:s3:::citadel-code-dev-<account>-<region>` where the
 *      ARN's own account FIELD is empty and the account instead sits
 *      inside the resource path, immediately followed by `-<region>`.
 *      Matched by requiring the digit run to be bounded by `-` on both
 *      sides and immediately followed by a known region literal, so this
 *      narrow case can't accidentally consume an unrelated 12-digit
 *      substring elsewhere in a resource name.
 *
 * Rail 6 (IAM privilege-equivalence, finding 9f09e845) compares Action /
 * Resource strings verbatim between the committed baseline (captured with
 * real credentials, so account-scoped ARNs carry the real account id) and
 * a fresh satellite synth (which may run credential-less in CI with the
 * fixed sandbox account `000000000000`). Without normalizing the account
 * on both sides, every account-scoped ARN in every statement fails to
 * match — a spurious rail-6 violation, not real IAM drift (same root cause
 * class as finding 389a16a's rail-2 BucketName coupling). The REGION
 * segment is deliberately left alone in both shapes — a genuine region
 * misconfiguration must still be distinguishable; `run-rails.ts` asserts
 * baseline/fresh region equality up front and aborts with a clear
 * diagnostic before rails run, rather than masking it inside this
 * per-string normalizer.
 */
export function normalizeArnAccount(value: string): string {
  const withArnFieldNormalized = value.replace(
    /^(arn:[a-zA-Z0-9-]+:[a-zA-Z0-9*-]*:[a-zA-Z0-9*-]*:)\d{12}(:.*)$/,
    "$1000000000000$2",
  );
  // Same region-literal set as REGION_RE below, kept local since exporting
  // a shared constant isn't worth the coupling for this one use site.
  return withArnFieldNormalized.replace(
    /-\d{12}-(?=(us|eu|ap|sa|ca|me|af|il)-(north|south|east|west|central|northeast|northwest|southeast|southwest)-\d\b)/,
    "-000000000000-",
  );
}

/**
 * Extract every distinct region literal from the account-scoped ARN strings
 * embedded in a stack's captured Lambda-role IAM policies. Used by
 * `run-rails.ts`'s region-consistency guard (finding 9f09e845) to compare
 * the baseline's region against a fresh synth's region BEFORE running the
 * rails, so a genuine region misconfiguration surfaces as one clear
 * "region mismatch" abort rather than a wall of unrelated-looking rail
 * violations (that misdiagnosis previously cost hours — see finding
 * history). Region-less ARNs (e.g. `arn:aws:s3:::bucket-name`, IAM ARNs)
 * are ignored; only ARNs with a non-empty, non-wildcard region field
 * contribute.
 */
export function extractArnRegions(
  lambdaRolePolicies: Record<string, NormalizedPolicyStatement[]>,
): Set<string> {
  const regions = new Set<string>();
  const arnRe = /^arn:[a-zA-Z0-9-]+:[a-zA-Z0-9-]*:([a-zA-Z0-9-]+):\d{12}:/;
  for (const statements of Object.values(lambdaRolePolicies)) {
    for (const stmt of statements) {
      for (const resource of stmt.resources) {
        const match = arnRe.exec(resource);
        if (match && match[1]) {
          regions.add(match[1]);
        }
      }
    }
  }
  return regions;
}

function resourceToComparableString(
  value: unknown,
  knownLogicalIds?: ReadonlySet<string>,
): string {
  if (typeof value === "string") return normalizeArnAccount(value);
  if (
    value !== null &&
    typeof value === "object" &&
    "Fn::GetAtt" in (value as Record<string, unknown>)
  ) {
    const getAtt = (value as Record<string, unknown>)["Fn::GetAtt"];
    if (Array.isArray(getAtt) && typeof getAtt[0] === "string") {
      const attr = typeof getAtt[1] === "string" ? getAtt[1] : "Ref";
      return `GETATT:${getAtt[0]}:${attr}`;
    }
  }
  if (
    value !== null &&
    typeof value === "object" &&
    "Ref" in (value as Record<string, unknown>) &&
    Object.keys(value as Record<string, unknown>).length === 1
  ) {
    const ref = (value as Record<string, unknown>)["Ref"];
    if (typeof ref === "string") {
      return `GETATT:${ref}:Ref`;
    }
  }
  if (
    value !== null &&
    typeof value === "object" &&
    "Fn::ImportValue" in (value as Record<string, unknown>)
  ) {
    const importName = (value as Record<string, unknown>)["Fn::ImportValue"];
    if (typeof importName === "string") {
      const canonical = canonicalizeImportValue(importName, knownLogicalIds);
      if (canonical) return canonical;
    }
  }
  if (
    value !== null &&
    typeof value === "object" &&
    "Fn::Join" in (value as Record<string, unknown>)
  ) {
    const join = (value as Record<string, unknown>)["Fn::Join"];
    if (
      Array.isArray(join) &&
      typeof join[0] === "string" &&
      Array.isArray(join[1])
    ) {
      const parts = (join[1] as unknown[]).map((p) =>
        resourceToComparableString(p, knownLogicalIds),
      );
      return `JOIN:${join[0]}:${parts.join(join[0])}`;
    }
  }
  return stableStringify(value);
}

/**
 * Parse a CDK-auto-generated cross-stack export name back into the same
 * canonical form `Fn::GetAtt`/`Ref` produce, e.g.
 * `citadel-backend-dev:ExportsOutputFnGetAttAgentStatusTable5F3D8429ArnB509A2EC`
 * -> `GETATT:AgentStatusTable5F3D8429:Arn`, or
 * `citadel-backend-dev:ExportsOutputRefAgentStatusTable5F3D842936E7D685`
 * -> `GETATT:AgentStatusTable5F3D8429:Ref`.
 *
 * A bare regex split is ambiguous: CDK logical IDs themselves end in an
 * 8-hex-char hash (e.g. `AgentEventBusB8B466DF`), which looks identical in
 * shape to the export name's own trailing hash suffix, so a naive
 * "logicalId + attr + hash8" pattern can split at the wrong boundary (e.g.
 * mis-parsing `AgentEventBusB8B466DFArn03EB6E49` as logicalId=
 * `AgentEventBusB8B466`, attr=`DFArn` instead of logicalId=
 * `AgentEventBusB8B466DF`, attr=`Arn`). Disambiguate by matching against
 * the KNOWN logical ID set from the source stack's own baseline (passed by
 * the caller) and picking the longest logical ID that is a valid prefix —
 * this is unambiguous because logical IDs are unique per stack.
 */
function canonicalizeImportValue(
  importName: string,
  knownLogicalIds?: ReadonlySet<string>,
): string | null {
  const colonIdx = importName.indexOf(":");
  const localName = colonIdx >= 0 ? importName.slice(colonIdx + 1) : importName;

  if (knownLogicalIds && knownLogicalIds.size > 0) {
    const getAttPrefix = "ExportsOutputFnGetAtt";
    const refPrefix = "ExportsOutputRef";
    if (localName.startsWith(getAttPrefix)) {
      const rest = localName.slice(getAttPrefix.length);
      const match = findLongestLogicalIdPrefix(rest, knownLogicalIds);
      if (match) {
        const remainder = rest.slice(match.length);
        const attr = remainder.replace(/[0-9A-F]{8}$/, "");
        if (attr) return `GETATT:${match}:${attr}`;
      }
    } else if (localName.startsWith(refPrefix)) {
      const rest = localName.slice(refPrefix.length);
      const match = findLongestLogicalIdPrefix(rest, knownLogicalIds);
      if (match) return `GETATT:${match}:Ref`;
    }
  }

  // Fallback (no known-logical-ID set supplied): best-effort regex parse.
  // May mis-split when the logical ID's own hash collides with the export
  // hash shape, but is still better than treating the whole string opaque.
  const getAttMatch = /^ExportsOutputFnGetAtt(.+?)([A-Za-z]+)[0-9A-F]{8}$/.exec(
    localName,
  );
  if (getAttMatch) {
    return `GETATT:${getAttMatch[1]}:${getAttMatch[2]}`;
  }
  const refMatch = /^ExportsOutputRef(.+?)[0-9A-F]{8}$/.exec(localName);
  if (refMatch) {
    return `GETATT:${refMatch[1]}:Ref`;
  }
  return null;
}

function findLongestLogicalIdPrefix(
  rest: string,
  knownLogicalIds: ReadonlySet<string>,
): string | null {
  let best: string | null = null;
  for (const id of knownLogicalIds) {
    if (rest.startsWith(id) && (best === null || id.length > best.length)) {
      best = id;
    }
  }
  return best;
}

/**
 * One string per condition: `<operator>:<key>=<values>`, where values are the
 * condition's value list, sorted and JSON-encoded (IAM treats the values of
 * one key as a set, and a bare string equals a one-element list).
 */
function flattenConditions(
  condition: Record<string, unknown>,
  knownLogicalIds?: ReadonlySet<string>,
): string[] {
  const entries: string[] = [];
  for (const [operator, body] of Object.entries(condition)) {
    if (body !== null && typeof body === "object") {
      for (const [conditionKey, value] of Object.entries(
        body as Record<string, unknown>,
      )) {
        const values = toStringArray(value, knownLogicalIds).sort();
        entries.push(`${operator}:${conditionKey}=${JSON.stringify(values)}`);
      }
    }
  }
  return entries;
}

function flattenConditionKeys(condition: Record<string, unknown>): string[] {
  const keys: string[] = [];
  for (const [operator, body] of Object.entries(condition)) {
    if (body !== null && typeof body === "object") {
      for (const conditionKey of Object.keys(body as Record<string, unknown>)) {
        keys.push(`${operator}:${conditionKey}`);
      }
    }
  }
  return keys;
}

/**
 * Environment-derived tokens that legitimately differ between the host that
 * captured a committed split-gates baseline and the CI runner that later
 * re-synthesizes against it (finding: rail 2 red on every PR touching S3
 * buckets, root cause 389a16a). This project's CDK app constructs bucket
 * physical names as `<base>-<env>-<account>-<region>` (see
 * `backend/lib/backend-stack.ts`, e.g. `AccessLogsBucket`,
 * `DocumentBucket`, `CodeBucket`) — CloudFormation requires bucket names to
 * be globally unique, so embedding account+region is the standard CDK
 * pattern, not a project bug. `ci.yml` synthesizes with a fixed sandbox
 * `CDK_DEFAULT_ACCOUNT=000000000000` / `CDK_DEFAULT_REGION=us-east-1` (no
 * real AWS credentials in CI), while `split-baseline/citadel-backend-test.json`
 * was captured on a host with real credentials — the real account id is
 * replaced with the same `000000000000` placeholder before this baseline is
 * committed (finding 9f09e845; see the guard test asserting no committed
 * baseline carries a real 12-digit account id) — region us-west-2. No
 * committed baseline can ever byte-match CI for this prop; the mismatch is
 * structural, not a regression.
 *
 * A 12-digit run of digits is normalized to a placeholder (covers any AWS
 * account id, real or the `000000000000` sandbox value) and each known AWS
 * region literal is normalized to a placeholder. This intentionally only
 * touches the account/region segments — a genuine rename of the *base*
 * bucket name (e.g. `citadel-documents` -> `citadel-docs`) still differs
 * after normalization and rail 2 correctly goes red (see the "genuine
 * rename still fails" bite-proof test in
 * `backend/test/split-gates-rail2-stateful-pin.test.ts`).
 */
const ACCOUNT_ID_RE = /\b\d{12}\b/g;
// Historically stable AWS region literals. New regions are added here as
// the project adopts them — this is not a general-purpose region parser.
const REGION_RE =
  /\b(us|eu|ap|sa|ca|me|af|il)-(north|south|east|west|central|northeast|northwest|southeast|southwest)-\d\b/g;

function normalizeEnvTokens(value: unknown): unknown {
  if (typeof value === "string") {
    return value
      .replace(ACCOUNT_ID_RE, "<ACCOUNT>")
      .replace(REGION_RE, "<REGION>");
  }
  if (Array.isArray(value)) {
    return value.map(normalizeEnvTokens);
  }
  if (value !== null && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(obj)) {
      out[k] = normalizeEnvTokens(obj[k]);
    }
    return out;
  }
  return value;
}

/**
 * Top-level property keys whose value legitimately embeds environment
 * tokens (account id / region) and must be normalized before comparison.
 * Every other key in `STATEFUL_KEY_PROPS` is compared byte-identically —
 * this list must stay narrow (see comment above `normalizeEnvTokens`).
 */
const ENV_DERIVED_KEYS: ReadonlySet<string> = new Set(["BucketName"]);

/** Deep-equal check restricted to a whitelist of top-level property keys. */
export function keyPropsEqual(
  a: Record<string, unknown> | undefined,
  b: Record<string, unknown> | undefined,
  keys: readonly string[],
): { equal: boolean; diffs: string[] } {
  const diffs: string[] = [];
  for (const key of keys) {
    const av = a?.[key];
    const bv = b?.[key];
    const [avCmp, bvCmp] = ENV_DERIVED_KEYS.has(key)
      ? [normalizeEnvTokens(av), normalizeEnvTokens(bv)]
      : [av, bv];
    if (stableStringify(avCmp) !== stableStringify(bvCmp)) {
      diffs.push(key);
    }
  }
  return { equal: diffs.length === 0, diffs };
}

export function resourcesOfType(
  template: CfnTemplate,
  type: string,
): Array<[string, CfnResource]> {
  return Object.entries(template.Resources).filter(
    ([, res]) => res.Type === type,
  );
}
