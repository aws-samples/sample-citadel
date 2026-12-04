import * as iam from "aws-cdk-lib/aws-iam";
import * as cr from "aws-cdk-lib/custom-resources";
import { Stack } from "aws-cdk-lib";
import type { Construct } from "constructs";

/**
 * A create-only SSM parameter seed (CIT-558; the RoleGateModeSeed pattern of
 * decision 78894f36).
 *
 * An enforcement mode that an operator flips (`aws ssm put-parameter
 * --overwrite`, or `setGovernanceMode`) must not be an AWS::SSM::Parameter in a
 * template: CloudFormation reapplies a managed parameter's full property set,
 * Value included, whenever any property changes, and the GitSha tag changes on
 * every commit. A routine deploy would then revert an operator's `strict`.
 *
 * The seed is a Create-only custom resource that calls ssm:PutParameter with
 * Overwrite=false and tolerates ParameterAlreadyExists. It defines no Update
 * and no Delete call, so a redeploy, a changed seed value or removing the seed
 * from the template never writes or deletes the parameter. The seed value only
 * matters for a new environment.
 *
 * Migrating a parameter that CloudFormation manages today: on the first deploy
 * that carries the seed, the seed finds the parameter and skips, and then
 * CloudFormation deletes the managed parameter in its cleanup phase, because
 * the resource left the template. The parameter is absent after that deploy.
 * The operator restores it with the value recorded before the deploy;
 * deploy.sh warns (warn_if_governance_mode_parameters_missing) and prints the
 * command. Record the value first (docs/RUNBOOKS.md, "Mode parameters after a
 * deploy").
 */
export interface CreateOnlySsmSeedProps {
  /** Full parameter name, for example `/citadel/governance/enforce/prod`. */
  readonly parameterName: string;
  /** The value a NEW environment starts with. Never written over an existing one. */
  readonly value: string;
  readonly description: string;
  /** Optional SSM AllowedPattern, kept so a typo is rejected on every later write. */
  readonly allowedPattern?: string;
}

export function createOnlySsmSeed(
  scope: Construct,
  id: string,
  props: CreateOnlySsmSeedProps,
): cr.AwsCustomResource {
  const stack = Stack.of(scope);
  const parameterArn = `arn:aws:ssm:${stack.region}:${stack.account}:parameter${props.parameterName}`;
  return new cr.AwsCustomResource(scope, id, {
    onCreate: {
      service: "SSM",
      action: "putParameter",
      parameters: {
        Name: props.parameterName,
        Value: props.value,
        Type: "String",
        Overwrite: false,
        Description: props.description,
        ...(props.allowedPattern
          ? { AllowedPattern: props.allowedPattern }
          : {}),
      },
      physicalResourceId: cr.PhysicalResourceId.of(props.parameterName),
      ignoreErrorCodesMatching: "ParameterAlreadyExists",
    },
    policy: cr.AwsCustomResourcePolicy.fromStatements([
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["ssm:PutParameter"],
        resources: [parameterArn],
      }),
    ]),
    installLatestAwsSdk: false,
  });
}
