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
import * as cdk from "aws-cdk-lib";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import type { IConstruct } from "constructs";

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

/**
 * The UserOrgMembership table's name, by the convention BackendStack names it
 * with (backend-stack.ts), so a stack that holds no reference to the table
 * can still name it (test/backend-stack-live-membership.test.ts pins the two).
 */
export function userOrgMembershipTableName(environment: string): string {
  return `citadel-user-org-membership-${environment}`;
}

/**
 * Handlers (CDK handler string without the trailing `.handler`) whose import
 * closure reaches the live-membership check of the shared tenancy and admin
 * primitives (CIT-801: utils/auth-event.ts -> utils/live-authz-event.ts).
 * Each gets the two environment variables the check reads, `ENVIRONMENT` for
 * its metric dimension, the mode parameter's read and GetItem on the one
 * membership row by `sub`. A handler that reaches the check without being
 * listed fails the env-contract guards (test/handler-env-contract.guard.test.ts,
 * test/all-stacks-env-contract.guard.test.ts), so a new handler cannot ship
 * unwired; test/live-membership-read-wiring.test.ts rejects a stale entry.
 */
export const LIVE_MEMBERSHIP_READ_HANDLERS: readonly string[] = [
  "adr-resolver",
  "agent-code-resolver",
  "agent-config-resolver",
  "agent-design-assessment-resolver",
  "agent-import-manifest-result-handler",
  "agent-import-resolver",
  "agent-message-handler",
  "approval-policy-resolver",
  "assessment-progress-resolver",
  "backend-subscription-authorizer",
  "chatter-subscription-authorizer",
  "cost-budget-handler",
  "cost-query-handler",
  "design-progress-subscription-authorizer",
  "document-resolver",
  "environment-release-pointer-resolver",
  "eval-comparison-resolver",
  "eval-conversation-worker",
  "eval-resolver",
  "eval-run-resolver",
  "eval-sampling-config-resolver",
  "execspec-resolver",
  "fabricator-queue-resolver",
  "fabricator-request-resolver",
  "generate-report-url",
  "governance-ui-resolver",
  "integration-resolver",
  "interrogation-round-resolver",
  "model-config-resolver",
  "platform-health-resolver",
  "program-review-resolver",
  "project-subscription-authorizer",
  "promotion-policy-resolver",
  "registry-sync",
  "release-diff-resolver",
  "release-resolver",
  "replay-package-handler",
  "seed-smoke-echo-tool/index",
  "task-runner-resolver",
  "tool-approval-resolver",
  "tool-run-resolver",
  "trace-query-handler",
];

export interface LiveMembershipReadWiringProps {
  environment: string;
  region: string;
  account: string;
}

/**
 * The environment keys a function already sets. A stack that gave a function
 * one of the keys (for example the membership table's name as a cross-stack
 * import) keeps its own value.
 */
function definedEnvironmentKeys(fn: lambda.Function): Set<string> {
  const cfn = fn.node.defaultChild as lambda.CfnFunction;
  const resolved = cdk.Stack.of(fn).resolve(cfn.environment) as
    { variables?: Record<string, unknown> } | undefined;
  return new Set(Object.keys(resolved?.variables ?? {}));
}

/** Wires one function for the check: environment plus the two reads. */
export function wireLiveMembershipRead(
  fn: lambda.Function,
  props: LiveMembershipReadWiringProps,
): void {
  const tableName = userOrgMembershipTableName(props.environment);
  const defined = definedEnvironmentKeys(fn);
  const wanted: Record<string, string> = {
    LIVE_MEMBERSHIP_PARAMETER: liveMembershipParameterName(props.environment),
    USER_ORG_MEMBERSHIP_TABLE: tableName,
    ENVIRONMENT: props.environment,
  };
  for (const [key, value] of Object.entries(wanted)) {
    if (!defined.has(key)) fn.addEnvironment(key, value);
  }
  grantLiveRoleRead(fn, {
    environment: props.environment,
    region: props.region,
    account: props.account,
    membershipTableArn: `arn:aws:dynamodb:${props.region}:${props.account}:table/${tableName}`,
  });
}

/** Wires every listed function in the scope it is added to. */
export class LiveMembershipReadAspect implements cdk.IAspect {
  constructor(private readonly props: LiveMembershipReadWiringProps) {}

  visit(node: IConstruct): void {
    if (!(node instanceof lambda.Function)) return;
    const handler = (node.node.defaultChild as lambda.CfnFunction | undefined)
      ?.handler;
    if (typeof handler !== "string") return;
    if (
      !LIVE_MEMBERSHIP_READ_HANDLERS.includes(handler.replace(/\.handler$/, ""))
    ) {
      return;
    }
    wireLiveMembershipRead(node, this.props);
  }
}

/** One line per stack that owns Node.js handlers. */
export function wireLiveMembershipReads(
  stack: cdk.Stack,
  environment: string,
): void {
  cdk.Aspects.of(stack).add(
    new LiveMembershipReadAspect({
      environment,
      region: stack.region,
      account: stack.account,
    }),
  );
}
