import * as ssm from "aws-cdk-lib/aws-ssm";
import type * as lambda from "aws-cdk-lib/aws-lambda";
import type { Construct } from "constructs";
import {
  crossAccountHopsParameterPath,
  type CrossAccountHop,
} from "../src/utils/cross-account-hops";

/**
 * Publish the execution role ARN of the Lambda that runs a cross-account hop
 * to `/citadel/<env>/cross-account-hops/<hop>`.
 *
 * The organisation trust policy (Query.organizationTrustPolicy) names these
 * roles as the principals that may assume a customer's role with the
 * organisation's external id. The value is derived from the function, so the
 * parameter is CloudFormation-managed: a recreated role changes the ARN and
 * the parameter follows on the same deploy.
 *
 * Call it in the stack that owns `fn`, once per hop that function runs.
 */
export function publishCrossAccountHop(
  scope: Construct,
  environment: string,
  hop: CrossAccountHop,
  fn: lambda.IFunction,
): ssm.StringParameter {
  if (!fn.role) {
    throw new Error(
      `cross-account hop "${hop}": the function has no execution role to publish`,
    );
  }
  const pascal = hop
    .split("-")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");
  return new ssm.StringParameter(scope, `CrossAccountHop${pascal}Param`, {
    parameterName: `${crossAccountHopsParameterPath(environment)}/${hop}`,
    stringValue: fn.role.roleArn,
    description: `Execution role ARN of the Lambda that runs the "${hop}" cross-account hop (organisation trust policy principal)`,
  });
}
