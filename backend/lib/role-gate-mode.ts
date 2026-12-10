/**
 * The shared role gate's mode parameter (CIT-657 PR 4).
 *
 * `/citadel/authz/role-gate/<env>` stages the project, workflow, tool and
 * data-store write gates and the platform-admin write confinement of
 * `assertRowOrg`. It is operator-owned, so BackendStack seeds it create-only
 * (an existing parameter is never rewritten). Name and seed value live here.
 */
import * as iam from "aws-cdk-lib/aws-iam";
import type * as lambda from "aws-cdk-lib/aws-lambda";
import { releaseGateSeedValue } from "./release-gate-mode";

/** SSM name of the role gate's mode parameter in `environment`. */
export function roleGateParameterName(environment: string): string {
  return `/citadel/authz/role-gate/${environment}`;
}

/**
 * The value a NEW environment starts with: `strict` when the name starts with
 * `prod`, `shadow` otherwise. This is the release gate's rule
 * (`releaseGateSeedValue`), so the two gates cannot disagree on what a
 * production environment is. A new production environment therefore enforces
 * the role gate from its first deploy; every other environment records
 * would-block evidence and refuses nothing until an operator flips it.
 */
export function roleGateSeedValue(environment: string): "strict" | "shadow" {
  return releaseGateSeedValue(environment);
}

/**
 * Environment of a Lambda whose code can reach the platform-admin write
 * confinement (`utils/platform-admin-confinement.ts`, CIT-657 PR 4 and 5): the
 * mode parameter's name, and the environment name that labels the metric
 * dimension in `utils/emf.ts`. Unset, the mode resolves to strict.
 */
export function roleGateModeEnvironment(environment: string): {
  ROLE_GATE_PARAMETER: string;
  ENVIRONMENT: string;
} {
  return {
    ROLE_GATE_PARAMETER: roleGateParameterName(environment),
    ENVIRONMENT: environment,
  };
}

/**
 * Lets `fn` read the role gate's mode parameter and nothing else of SSM. The
 * parameter is owned by BackendStack and referenced by its deterministic name.
 */
export function grantRoleGateModeRead(
  fn: lambda.IFunction,
  scope: { environment: string; region: string; account: string },
): void {
  fn.addToRolePolicy(
    new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: ["ssm:GetParameter"],
      resources: [
        `arn:aws:ssm:${scope.region}:${scope.account}:parameter${roleGateParameterName(scope.environment)}`,
      ],
    }),
  );
}
