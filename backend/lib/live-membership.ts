/**
 * Wiring shared by every function that runs the role gate (utils/write-gate.ts,
 * CIT-551): the live-membership mode parameter and the caller's membership row.
 *
 * The parameter is owned by BackendStack (LiveMembershipModeParam); the stacks
 * that hold a gate consumer refer to it by its deterministic name, as they do
 * for the role-gate parameter. A consumer needs three things, and nothing more:
 * LIVE_MEMBERSHIP_PARAMETER and USER_ORG_MEMBERSHIP_TABLE in its environment,
 * a read of that one parameter, and GetItem on the membership table (the gate
 * reads one row by `sub`; a Scan or Query grant would expose every member's
 * role).
 */
import * as iam from "aws-cdk-lib/aws-iam";
import type * as lambda from "aws-cdk-lib/aws-lambda";

export function liveMembershipParameterName(environment: string): string {
  return `/citadel/authz/live-membership/${environment}`;
}

export interface LiveRoleReadProps {
  /** The environment name, as in the parameter's path. */
  environment: string;
  region: string;
  account: string;
  /** ARN of the UserOrgMembership table. */
  membershipTableArn: string;
  /**
   * The function already holds GetItem on the table (for example through
   * grantReadData), so the table statement would only repeat it.
   */
  membershipReadGranted?: boolean;
}

/** Grants the gate's two reads on a function's role. */
export function grantLiveRoleRead(
  fn: lambda.Function,
  props: LiveRoleReadProps,
): void {
  fn.addToRolePolicy(
    new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: ["ssm:GetParameter"],
      resources: [
        `arn:aws:ssm:${props.region}:${props.account}:parameter${liveMembershipParameterName(props.environment)}`,
      ],
    }),
  );
  if (props.membershipReadGranted) return;
  fn.addToRolePolicy(
    new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: ["dynamodb:GetItem"],
      resources: [props.membershipTableArn],
    }),
  );
}
