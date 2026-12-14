/**
 * The separation-of-duties mode parameter (CIT-697, consensus option C).
 *
 * `/citadel/governance/separation-of-duties/<env>` stages the rule that the
 * requester of an execution specification, and the author of a release
 * promoted under strict governance, may not approve it
 * (src/utils/separation-of-duties.ts). It has its own parameter because
 * `/citadel/governance/enforce/<env>` is already strict in dev, so reusing it
 * would refuse at once. The parameter is operator-owned, so it is a create-only
 * seed (lib/create-only-ssm-seed.ts) hosted in GovernanceStack, next to the
 * release-gate seed, and GovernanceStack names it in the
 * `SEPARATION_OF_DUTIES_PARAMETER` variable of the two functions that apply
 * the rule and grants them `ssm:GetParameter` on that one parameter. Name and
 * seed value live here so the stack and the tests cannot disagree.
 */
import * as iam from "aws-cdk-lib/aws-iam";
import type * as lambda from "aws-cdk-lib/aws-lambda";
import { releaseGateSeedValue } from "./release-gate-mode";

/** SSM name of the separation-of-duties mode parameter in `environment`. */
export function separationOfDutiesParameterName(environment: string): string {
  return `/citadel/governance/separation-of-duties/${environment}`;
}

/**
 * The value a NEW environment starts with: `strict` when the name starts with
 * `prod`, `shadow` otherwise. This is the release gate's rule
 * (`releaseGateSeedValue`), so the gates cannot disagree on what a production
 * environment is. A new production environment refuses self-approval from its
 * first deploy; every other environment counts what strict would refuse
 * (`SeparationOfDutiesWouldBlock`) and refuses nothing until an operator
 * flips it. An existing parameter is never rewritten.
 */
export function separationOfDutiesSeedValue(
  environment: string,
): "strict" | "shadow" {
  return releaseGateSeedValue(environment);
}

/** Environment of a Lambda that applies the rule. Unset, the mode reads strict. */
export function separationOfDutiesModeEnvironment(environment: string): {
  SEPARATION_OF_DUTIES_PARAMETER: string;
} {
  return {
    SEPARATION_OF_DUTIES_PARAMETER:
      separationOfDutiesParameterName(environment),
  };
}

/**
 * Lets `fn` read the mode parameter and nothing else of SSM. The parameter is
 * owned by GovernanceStack and referenced by its deterministic name.
 */
export function grantSeparationOfDutiesModeRead(
  fn: lambda.IFunction,
  scope: { environment: string; region: string; account: string },
): void {
  fn.addToRolePolicy(
    new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: ["ssm:GetParameter"],
      resources: [
        `arn:aws:ssm:${scope.region}:${scope.account}:parameter${separationOfDutiesParameterName(scope.environment)}`,
      ],
    }),
  );
}
