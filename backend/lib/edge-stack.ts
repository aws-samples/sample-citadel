import * as cdk from "aws-cdk-lib";
import * as logs from "aws-cdk-lib/aws-logs";
import * as wafv2 from "aws-cdk-lib/aws-wafv2";
import { Construct } from "constructs";

/** AWS WAF accepts rate-based limits from 10 upward. */
const MIN_RATE_LIMIT = 10;

/** Requests per 5 minutes from one IP before the rate rule blocks it. */
export const DEFAULT_EDGE_RATE_LIMIT = 2000;

export interface EdgeStackProps extends cdk.StackProps {
  environment: string;
  /**
   * Requests per five-minute window from a single source IP before the
   * rate-based rule blocks it. Defaults to DEFAULT_EDGE_RATE_LIMIT.
   */
  rateLimit?: number;
}

/**
 * Edge protection for the CloudFront distribution (CIT-570, decision f73e9c30
 * Q3 option A).
 *
 * A CLOUDFRONT-scoped WAFv2 web ACL can only be created in us-east-1, while
 * the rest of Citadel deploys to the operator's region. The ACL therefore has
 * its own stack, `citadel-edge-<env>`, pinned to us-east-1.
 *
 * The stack depends on nothing, so FrontendStack can read `webAclArn` through
 * CDK `crossRegionReferences` (an SSM-backed export written here and read in
 * the frontend's region) without a cyclic stack dependency. Both stacks must
 * set `crossRegionReferences: true`.
 *
 * Per-app HTTP APIs cannot take a web ACL (AWS WAF does not support API
 * Gateway HTTP APIs); GatewayStack throttles their routes instead.
 */
export class EdgeStack extends cdk.Stack {
  /** ARN of the CLOUDFRONT-scoped web ACL; pass to FrontendStack. */
  public readonly webAclArn: string;
  public readonly webAcl: wafv2.CfnWebACL;

  constructor(scope: Construct, id: string, props: EdgeStackProps) {
    super(scope, id, props);

    if (!cdk.Token.isUnresolved(this.region) && this.region !== "us-east-1") {
      throw new Error(
        `EdgeStack must be deployed to us-east-1 (got ${this.region}): ` +
          "CLOUDFRONT-scoped WAFv2 web ACLs exist only in us-east-1.",
      );
    }

    const rateLimit = props.rateLimit ?? DEFAULT_EDGE_RATE_LIMIT;
    if (!Number.isInteger(rateLimit) || rateLimit < MIN_RATE_LIMIT) {
      throw new Error(
        `EdgeStack rateLimit must be an integer of at least ${MIN_RATE_LIMIT} ` +
          `(got ${rateLimit}).`,
      );
    }

    const metricPrefix = `citadel-edge-${props.environment}`;
    const visibility = (
      metricName: string,
    ): wafv2.CfnWebACL.VisibilityConfigProperty => ({
      cloudWatchMetricsEnabled: true,
      metricName,
      sampledRequestsEnabled: true,
    });
    const managedGroup = (
      name: string,
      priority: number,
    ): wafv2.CfnWebACL.RuleProperty => ({
      name,
      priority,
      overrideAction: { none: {} },
      statement: {
        managedRuleGroupStatement: { vendorName: "AWS", name },
      },
      visibilityConfig: visibility(`${metricPrefix}-${name}`),
    });

    this.webAcl = new wafv2.CfnWebACL(this, "WebAcl", {
      name: metricPrefix,
      description: `Citadel CloudFront web ACL - ${props.environment}`,
      scope: "CLOUDFRONT",
      defaultAction: { allow: {} },
      visibilityConfig: visibility(metricPrefix),
      rules: [
        // Cheapest, widest first: known-bad source addresses.
        managedGroup("AWSManagedRulesAmazonIpReputationList", 10),
        {
          name: "RateLimitPerIp",
          priority: 20,
          action: { block: {} },
          statement: {
            rateBasedStatement: {
              limit: rateLimit,
              aggregateKeyType: "IP",
            },
          },
          visibilityConfig: visibility(`${metricPrefix}-RateLimitPerIp`),
        },
        managedGroup("AWSManagedRulesCommonRuleSet", 30),
        managedGroup("AWSManagedRulesKnownBadInputsRuleSet", 40),
      ],
    });
    this.webAclArn = this.webAcl.attrArn;

    // WAF logging to CloudWatch Logs requires the group name to start with
    // `aws-waf-logs-`. AWS WAF creates the delivery resource policy itself
    // when the logging configuration is applied; the deploying role needs
    // logs:CreateLogDelivery, logs:PutResourcePolicy and
    // logs:DescribeResourcePolicies (see docs/DEPLOYMENT.md).
    const logGroup = new logs.LogGroup(this, "WafLogGroup", {
      logGroupName: `aws-waf-logs-citadel-${props.environment}`,
      retention: logs.RetentionDays.THREE_MONTHS,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const loggingConfiguration = new wafv2.CfnLoggingConfiguration(
      this,
      "WafLogging",
      {
        resourceArn: this.webAcl.attrArn,
        logDestinationConfigs: [logGroup.logGroupArn],
        // The SPA's API calls carry Cognito tokens; never write them to logs.
        redactedFields: [
          // The L1 property is untyped (`any`): CloudFormation wants `Name`.
          { singleHeader: { Name: "authorization" } },
          { singleHeader: { Name: "cookie" } },
        ],
      },
    );
    loggingConfiguration.node.addDependency(logGroup);

    new cdk.CfnOutput(this, "WebAclArn", {
      value: this.webAcl.attrArn,
      description:
        "CLOUDFRONT-scoped web ACL attached to the frontend distribution",
    });
  }
}
