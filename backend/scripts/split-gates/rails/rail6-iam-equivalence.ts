/**
 * Rail 6 — IAM privilege-equivalence.
 *
 * For every moved resolver-Lambda (satellite construct), the normalized
 * policy statements of its execution role must be a subset-or-equal of the
 * same Lambda's baseline backend-role statements, OR match a per-Lambda
 * allowed-added statement (CIT-125 slice A: the new sqs:SendMessage grant
 * on that satellite's shared per-stack async DLQ, keyed by satellite
 * logical ID in move-manifest.ts's ALLOWED_SATELLITE_ADDED_STATEMENTS).
 * Prevents a hand-authored satellite role from silently broadening
 * privilege (new Action, widened Resource, a dropped or changed condition,
 * a NotAction/NotResource in place of Action/Resource) relative to what
 * backend granted, beyond what's explicitly allowlisted. Conditions are
 * compared by operator, key and value (CIT-692).
 *
 * The manifest is name-mapped (baseline Lambda logical ID -> satellite
 * Lambda logical ID) because recreate-in-satellite drops functionName
 * pinning, so logical IDs differ across stacks by design. In this no-move
 * stage the manifest is empty — the rail passes trivially, proven by the
 * "empty moved set" run recorded in the summary.
 */
import { NormalizedPolicyStatement, StackBaseline } from "../types";
import { RailResult, RailViolation } from "../types";

export interface MovedLambdaMapping {
  /** Logical ID of the Lambda in the (pre-split) backend baseline. */
  baselineLogicalId: string;
  /** Logical ID of the equivalent Lambda in the satellite stack. */
  satelliteLogicalId: string;
  /** Stack name the satellite Lambda lives in (for error messages). */
  satelliteStackName: string;
}

/**
 * The set of actions (or resources) a statement names: either the listed
 * items (`Action` / `Resource`) or everything except the listed items
 * (`NotAction` / `NotResource`).
 */
interface Scope {
  negated: boolean;
  items: string[];
}

/**
 * Read a statement's Action (or Resource) side. A statement that names both
 * the plain and the negated form is not valid IAM, so it has no scope and is
 * never covered. Committed baselines pre-date `notActions` / `notResources`;
 * a missing field reads as empty.
 */
function scopeOf(
  plain: string[] | undefined,
  negated: string[] | undefined,
): Scope | null {
  const plainItems = plain ?? [];
  const negatedItems = negated ?? [];
  if (plainItems.length > 0 && negatedItems.length > 0) return null;
  if (negatedItems.length > 0) return { negated: true, items: negatedItems };
  return { negated: false, items: plainItems };
}

/**
 * Whether every action (resource) in `inner` is also in `outer`. Literal
 * comparison, no wildcard expansion, so an answer of `false` can mean
 * "cannot show it", never the reverse. A listed set sits inside a negated
 * set only when it is empty, because a literal comparison cannot show that
 * a wildcard such as `iam:*` leaves the listed items out.
 */
function isWithin(inner: Scope, outer: Scope): boolean {
  if (!inner.negated && inner.items.length === 0) return true;
  if (!inner.negated && !outer.negated) {
    return inner.items.every((i) => outer.items.includes(i));
  }
  if (inner.negated && outer.negated) {
    // "everything except N_inner" sits inside "everything except N_outer"
    // when N_outer is part of N_inner
    return outer.items.every((i) => inner.items.includes(i));
  }
  return false;
}

/**
 * The condition strings of a statement, or null when they cannot be known:
 * a baseline statement captured before values were recorded that still
 * lists condition keys. Such a statement is never covered and never covers,
 * so the rail fails closed instead of reading it as unconditioned.
 */
function conditionsOf(s: NormalizedPolicyStatement): string[] | null {
  if (s.conditions) return s.conditions;
  return (s.conditionKeys ?? []).length === 0 ? [] : null;
}

/**
 * A satellite statement `s` is "covered by" a candidate statement `c` when
 * `s` grants no more than `c` (Allow) or takes away no less than `c`
 * (Deny), on all of: effect, actions (Action/NotAction), resources
 * (Resource/NotResource) and conditions (operator, key and values).
 *
 * Allow: s's actions and resources lie within c's, and s carries every
 * condition c carries (extra conditions only narrow the grant).
 * Deny: c's actions and resources lie within s's, and every condition s
 * carries is also on c (an extra condition on a Deny makes it apply less).
 *
 * This is deliberately conservative — it does not attempt semantic IAM
 * evaluation (wildcard expansion, condition operator semantics, set
 * operators such as ForAllValues), so equivalent statements written
 * differently can fail and must then be allowlisted with a reason.
 */
function isCoveredByAny(
  statement: NormalizedPolicyStatement,
  candidates: NormalizedPolicyStatement[],
): boolean {
  const sActions = scopeOf(statement.actions, statement.notActions);
  const sResources = scopeOf(statement.resources, statement.notResources);
  const sConditions = conditionsOf(statement);
  if (!sActions || !sResources || !sConditions) return false;
  const isDeny = statement.effect === "Deny";

  return candidates.some((c) => {
    if (c.effect !== statement.effect) return false;
    const cActions = scopeOf(c.actions, c.notActions);
    const cResources = scopeOf(c.resources, c.notResources);
    const cConditions = conditionsOf(c);
    if (!cActions || !cResources || !cConditions) return false;
    if (isDeny) {
      return (
        isWithin(cActions, sActions) &&
        isWithin(cResources, sResources) &&
        sConditions.every((x) => cConditions.includes(x))
      );
    }
    return (
      isWithin(sActions, cActions) &&
      isWithin(sResources, cResources) &&
      cConditions.every((x) => sConditions.includes(x))
    );
  });
}

function describeStatement(s: NormalizedPolicyStatement): string {
  const parts = [`effect=${s.effect}`];
  if ((s.actions ?? []).length > 0)
    parts.push(`actions=[${s.actions.join(",")}]`);
  if ((s.notActions ?? []).length > 0)
    parts.push(`notActions=[${s.notActions.join(",")}]`);
  if ((s.resources ?? []).length > 0)
    parts.push(`resources=[${s.resources.join(",")}]`);
  if ((s.notResources ?? []).length > 0)
    parts.push(`notResources=[${s.notResources.join(",")}]`);
  const conditions = s.conditions ?? s.conditionKeys ?? [];
  parts.push(`conditions=[${conditions.join(",")}]`);
  return parts.join(" ");
}

export function runIamEquivalence(
  baseline: StackBaseline,
  satelliteLambdaPolicies: Record<
    string /* satelliteLogicalId */,
    NormalizedPolicyStatement[]
  >,
  manifest: MovedLambdaMapping[],
  allowedAddedStatements: Record<
    string /* satelliteLogicalId */,
    NormalizedPolicyStatement[]
  > = {},
): RailResult {
  const violations: RailViolation[] = [];

  for (const mapping of manifest) {
    const baselineStatements =
      baseline.lambdaRolePolicies[mapping.baselineLogicalId];
    if (!baselineStatements) {
      violations.push({
        rail: "rail6",
        logicalId: mapping.baselineLogicalId,
        message: `No baseline policy recorded for Lambda "${mapping.baselineLogicalId}" — cannot verify equivalence for satellite Lambda "${mapping.satelliteLogicalId}" in ${mapping.satelliteStackName}.`,
      });
      continue;
    }
    // Manifest-completeness guard (finding ef02d366): a manifest entry
    // whose satelliteLogicalId is simply ABSENT from
    // satelliteLambdaPolicies must FAIL LOUD, never be treated as "zero
    // statements, therefore trivially covered". An absent entry means the
    // satellite template didn't contain the moved Lambda's role at all —
    // most likely because it was synthesized from a stale dist/cdk.out, or
    // because the move never actually happened — and either way the rail
    // must say so instead of silently passing.
    if (!(mapping.satelliteLogicalId in satelliteLambdaPolicies)) {
      violations.push({
        rail: "rail6",
        logicalId: mapping.satelliteLogicalId,
        message:
          `Satellite Lambda "${mapping.satelliteLogicalId}" (moved from baseline "${mapping.baselineLogicalId}") ` +
          `was NOT FOUND in the synthesized ${mapping.satelliteStackName} template. This manifest entry could not ` +
          `be located — the rail cannot verify IAM equivalence and treats this as a failure, not a pass. ` +
          `Check for a stale synth/dist or a manifest logical-ID mismatch.`,
      });
      continue;
    }
    const satelliteStatements =
      satelliteLambdaPolicies[mapping.satelliteLogicalId];
    // CIT-125 slice A: a moved consumer's new sqs:SendMessage grant on its
    // stack's shared async DLQ is a deliberate, justified broadening —
    // covered here per satellite logical ID (move-manifest.ts's
    // ALLOWED_SATELLITE_ADDED_STATEMENTS), not against the baseline. Any
    // OTHER broadening still violates (guarantee preserved).
    const allowedForThisLambda =
      allowedAddedStatements[mapping.satelliteLogicalId] ?? [];

    for (const stmt of satelliteStatements) {
      const covered =
        isCoveredByAny(stmt, baselineStatements) ||
        isCoveredByAny(stmt, allowedForThisLambda);
      if (!covered) {
        violations.push({
          rail: "rail6",
          logicalId: mapping.satelliteLogicalId,
          message:
            `Satellite Lambda "${mapping.satelliteLogicalId}" in ${mapping.satelliteStackName} ` +
            `has a policy statement not covered by the baseline role for "${mapping.baselineLogicalId}": ` +
            `${describeStatement(stmt)}.`,
        });
      }
    }
  }

  return {
    rail: "rail6",
    name: "IAM privilege-equivalence",
    passed: violations.length === 0,
    violations,
  };
}
