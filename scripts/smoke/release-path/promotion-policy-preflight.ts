/**
 * promotion-policy-preflight.ts — stops the harness, before it writes
 * anything, when the fixture organisation's promotion policy would make the
 * release quality gate refuse the fixture's first release (CIT-777).
 *
 * Why: the fixture's agent has no current pointer in DEV, so its first
 * promotion has no baseline. Under the default policy
 * (allowNoBaselineOnAbsoluteFloors=false, backend/src/lambda/utils/
 * release-gate.ts) the gate refuses that with NO_BASELINE and
 * NO_BASELINE_BOOTSTRAP_DISABLED. The documented first-release path
 * (docs/RELEASE_RUNBOOK.md, section 12) is to set the field to true. Setting
 * it needs setPromotionPolicy, which needs admin or org-admin, and the fixture
 * user is an architect and keeps that role. So an operator sets the policy
 * once (RUNBOOK.md, step 1e) and this check only reads it, in the same way
 * the harness only reads its project and its agent record (CIT-728).
 *
 * The harness never writes the policy and never loosens the gate.
 *
 * effectiveAllowNoBaseline repeats the field's merge from
 * backend/src/lambda/utils/promotion-policy-store.ts (resolvePromotionPolicy):
 * DEFAULT(false) <- row.policy <- perAgentPolicyOverrides[agent] <-
 * perEnvironmentPolicyOverrides[environment], the highest source that supplies
 * the field wins. It also repeats that resolver's row check (isReadableRow):
 * the whole row is unreadable when ANY PromotionPolicy field of the org
 * policy, of ANY per-agent override or of ANY per-environment override has the
 * wrong primitive type, whichever field it is, and the gate then refuses every
 * promotion. A row the real resolver cannot read is not accepted. The
 * harness is a separate package and cannot import the backend, so
 * backend/test/release-smoke-harness-record-id.test.ts compares this function
 * with the real resolver on the same rows.
 */
import { getPromotionPolicyRow } from "./promotion-policy-ddb";
import { readRequiredEnv } from "./env";

export const POLICY_FIELD = "allowNoBaselineOnAbsoluteFloors";

/**
 * The primitive type of every PromotionPolicy field, as the real resolver's
 * FIELD_TYPE_GUARDS check it (type only: a number out of range is dropped
 * field by field by the resolver and does not make the row unreadable).
 * A backend test pins this key set to the backend's PromotionPolicy.
 */
export const POLICY_FIELD_TYPES = {
  taskSuccessMin: "number",
  policyComplianceMin: "number",
  latencyP95TargetMs: "number",
  avgCostBudgetUsd: "number",
  minSampleCount: "number",
  requiredGateClasses: "string[]",
  maxEvidenceAgeDays: "number",
  allowNoBaselineOnAbsoluteFloors: "boolean",
  canaryMaxBasisPoints: "number",
} as const;

export type EffectiveFlag =
  { readable: true; value: boolean } | { readable: false; why: string };

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function hasType(value: unknown, type: string): boolean {
  if (type === "string[]") {
    return Array.isArray(value) && value.every((x) => typeof x === "string");
  }
  return typeof value === type;
}

/** The first PromotionPolicy field of `container` (when present) whose
 * primitive type is wrong, or undefined. */
function wrongTypedField(
  container: Record<string, unknown>,
): string | undefined {
  for (const [field, type] of Object.entries(POLICY_FIELD_TYPES)) {
    const value = container[field];
    if (value === undefined) continue;
    if (!hasType(value, type)) return field;
  }
  return undefined;
}

/**
 * The effective value of allowNoBaselineOnAbsoluteFloors for one agent in one
 * environment, from the stored row (undefined: the organisation has no row, so
 * the default, false, applies). A layer that is not an object, or any
 * PromotionPolicy field of the wrong type in any layer or any override, makes
 * the real resolver refuse the row (UNREADABLE), so it is `readable: false`
 * here too.
 */
export function effectiveAllowNoBaseline(
  row: Record<string, unknown> | undefined,
  agentTargetId: string,
  environment: string,
): EffectiveFlag {
  if (row === undefined) return { readable: true, value: false };
  if (!isPlainObject(row))
    return { readable: false, why: "the row is not an object" };
  if (typeof row.orgId !== "string" || !row.orgId) {
    return { readable: false, why: "the row has no orgId" };
  }

  // Lowest precedence first; a later source that supplies the field wins.
  const sources: (Record<string, unknown> | undefined)[] = [];

  if (row.policy !== undefined) {
    if (!isPlainObject(row.policy)) {
      return { readable: false, why: "policy is not an object" };
    }
    const bad = wrongTypedField(row.policy);
    if (bad)
      return { readable: false, why: `policy.${bad} has the wrong type` };
  }
  sources.push(isPlainObject(row.policy) ? row.policy : undefined);

  for (const [name, own] of [
    ["perAgentPolicyOverrides", agentTargetId],
    ["perEnvironmentPolicyOverrides", environment],
  ] as const) {
    const container = row[name];
    if (container === undefined) {
      sources.push(undefined);
      continue;
    }
    if (!isPlainObject(container)) {
      return { readable: false, why: `${name} is not an object` };
    }
    for (const [key, override] of Object.entries(container)) {
      if (!isPlainObject(override)) {
        return {
          readable: false,
          why: `${name} entry ${key} is not an object`,
        };
      }
      const bad = wrongTypedField(override);
      if (bad) {
        return {
          readable: false,
          why: `${name} entry ${key}: ${bad} has the wrong type`,
        };
      }
    }
    const mine = container[own];
    sources.push(isPlainObject(mine) ? mine : undefined);
  }

  let value = false;
  for (const source of sources) {
    const candidate = source?.[POLICY_FIELD];
    if (typeof candidate === "boolean") value = candidate;
  }
  return { readable: true, value };
}

/**
 * Reads the fixture organisation's policy row and throws, before any write,
 * unless a first release into `environment` may pass on the absolute floors.
 * The message names the missing step and never echoes the row.
 */
export async function assertFirstReleasePolicy(
  orgId: string,
  agentTargetId: string,
  environment: string,
): Promise<void> {
  let row: Record<string, unknown> | undefined;
  try {
    row = await getPromotionPolicyRow(
      readRequiredEnv("PROMOTION_POLICY_CONFIG_TABLE"),
      readRequiredEnv("AWS_REGION"),
      orgId,
    );
  } catch (err) {
    // The SDK message can hold the caller's ARN and account id: name only the
    // error class, never its text.
    throw new Error(
      `Prerequisite check failed: the promotion policy of ${orgId} could not ` +
        `be read from PROMOTION_POLICY_CONFIG_TABLE (${errorName(err)}). The ` +
        `AWS profile needs dynamodb:GetItem on that table. Nothing was written.`,
    );
  }
  const effective = effectiveAllowNoBaseline(row, agentTargetId, environment);

  if (effective.readable && effective.value) return;

  const state = effective.readable
    ? row === undefined
      ? `organisation ${orgId} has no promotion policy, so the default applies`
      : `${POLICY_FIELD} is not true for ${environment} in the promotion policy of ${orgId}`
    : `the promotion policy of ${orgId} is unreadable (${effective.why}), which the gate refuses too`;
  throw new Error(
    `Prerequisite missing: ${state}. The fixture agent has no baseline in ` +
      `${environment}, so the release quality gate would refuse its first ` +
      `promotion with NO_BASELINE and NO_BASELINE_BOOTSTRAP_DISABLED. This ` +
      `harness never writes the policy (setPromotionPolicy needs admin or ` +
      `org-admin; the fixture user is an architect and keeps that role). An ` +
      `operator sets it once: see scripts/smoke/release-path/RUNBOOK.md ` +
      `("One-time operator setup", step 1e). Nothing was written.`,
  );
}

function errorName(err: unknown): string {
  return err instanceof Error && err.name ? err.name : "unknown error";
}
