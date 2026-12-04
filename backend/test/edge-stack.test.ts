/**
 * CIT-570: EdgeStack owns the CLOUDFRONT-scoped WAFv2 web ACL.
 *
 * CloudFront web ACLs can only live in us-east-1, while the rest of Citadel
 * deploys to the operator's region (ap-southeast-2 by default), so the ACL
 * sits in its own stack (`citadel-edge-<env>`). The frontend stack receives
 * the ACL ARN through CDK `crossRegionReferences` (an SSM-backed export
 * written in us-east-1 and read in the frontend's region); the edge stack
 * depends on nothing, so the reference cannot form a cycle.
 *
 * Verifies:
 *  1. The ACL is CLOUDFRONT-scoped, defaults to allow, and carries the three
 *     AWS managed rule groups plus a rate-based block rule.
 *  2. Every rule has a unique priority and emits metrics and samples.
 *  3. WAF logging goes to a `aws-waf-logs-` CloudWatch log group with
 *     retention, and the Authorization and Cookie headers are redacted.
 *  4. The stack refuses to synth outside us-east-1.
 *  5. FrontendStack in another region wires WebACLId to the ACL through the
 *     cross-region export, depends on the edge stack, and the app synthesises.
 */
import * as cdk from "aws-cdk-lib";
import { Template, Match } from "aws-cdk-lib/assertions";
import * as appsync from "aws-cdk-lib/aws-appsync";
import * as cognito from "aws-cdk-lib/aws-cognito";
import * as events from "aws-cdk-lib/aws-events";
import * as path from "path";
import * as fs from "fs";
import * as os from "os";

import { EdgeStack } from "../lib/edge-stack";
import { FrontendStack } from "../lib/frontend-stack";

const backendDir = path.resolve(__dirname, "..");
const ACCOUNT = "123456789012";

const tmpBuildDir = fs.mkdtempSync(path.join(os.tmpdir(), "fe-build-edge-"));
fs.mkdirSync(path.join(tmpBuildDir, "assets"), { recursive: true });
fs.writeFileSync(path.join(tmpBuildDir, "index.html"), "<html></html>");
fs.writeFileSync(path.join(tmpBuildDir, "assets", "index-abc123.js"), "//");

afterAll(() => {
  fs.rmSync(tmpBuildDir, { recursive: true, force: true });
});

function synthEdge(props: { rateLimit?: number } = {}): {
  stack: EdgeStack;
  template: Template;
} {
  const app = new cdk.App();
  const stack = new EdgeStack(app, "TestEdgeStack", {
    env: { account: ACCOUNT, region: "us-east-1" },
    environment: "test",
    ...props,
  });
  return { stack, template: Template.fromStack(stack) };
}

type Rule = {
  Name: string;
  Priority: number;
  Action?: Record<string, unknown>;
  OverrideAction?: Record<string, unknown>;
  Statement: {
    ManagedRuleGroupStatement?: { VendorName: string; Name: string };
    RateBasedStatement?: { Limit: number; AggregateKeyType: string };
  };
  VisibilityConfig: Record<string, unknown>;
};

function getRules(template: Template): Rule[] {
  const acls = Object.values(template.findResources("AWS::WAFv2::WebACL"));
  expect(acls).toHaveLength(1);
  return acls[0].Properties.Rules as Rule[];
}

describe("EdgeStack — CloudFront web ACL (CIT-570)", () => {
  let template: Template;
  let stack: EdgeStack;

  beforeAll(() => {
    ({ stack, template } = synthEdge());
  });

  test("creates one CLOUDFRONT-scoped web ACL that allows by default", () => {
    template.resourceCountIs("AWS::WAFv2::WebACL", 1);
    template.hasResourceProperties("AWS::WAFv2::WebACL", {
      Scope: "CLOUDFRONT",
      DefaultAction: { Allow: {} },
      VisibilityConfig: Match.objectLike({
        CloudWatchMetricsEnabled: true,
        SampledRequestsEnabled: true,
      }),
    });
  });

  test.each([
    "AWSManagedRulesCommonRuleSet",
    "AWSManagedRulesKnownBadInputsRuleSet",
    "AWSManagedRulesAmazonIpReputationList",
  ])("attaches the AWS managed rule group %s without override", (name) => {
    const rule = getRules(template).find(
      (r) => r.Statement.ManagedRuleGroupStatement?.Name === name,
    );
    expect(rule).toBeDefined();
    expect(rule!.Statement.ManagedRuleGroupStatement.VendorName).toBe("AWS");
    expect(rule!.OverrideAction).toEqual({ None: {} });
  });

  test("adds a rate-based rule that blocks by source IP at the default limit", () => {
    const rule = getRules(template).find(
      (r) => r.Statement.RateBasedStatement !== undefined,
    );
    expect(rule).toBeDefined();
    expect(rule!.Statement.RateBasedStatement).toEqual({
      Limit: 2000,
      AggregateKeyType: "IP",
    });
    expect(rule!.Action).toEqual({ Block: {} });
  });

  test("honours a rateLimit override", () => {
    const { template: t } = synthEdge({ rateLimit: 500 });
    const rule = getRules(t).find(
      (r) => r.Statement.RateBasedStatement !== undefined,
    );
    expect(rule!.Statement.RateBasedStatement.Limit).toBe(500);
  });

  test("rejects a rateLimit below the WAF minimum of 10", () => {
    expect(() => synthEdge({ rateLimit: 5 })).toThrow(/rateLimit/);
  });

  test("has exactly four rules with unique priorities", () => {
    const rules = getRules(template);
    expect(rules).toHaveLength(4);
    const priorities = rules.map((r) => r.Priority);
    expect(new Set(priorities).size).toBe(priorities.length);
  });

  test("every rule emits CloudWatch metrics and samples requests", () => {
    for (const rule of getRules(template)) {
      expect(rule.VisibilityConfig).toMatchObject({
        CloudWatchMetricsEnabled: true,
        SampledRequestsEnabled: true,
      });
    }
  });

  test("logs to an aws-waf-logs- CloudWatch log group with bounded retention", () => {
    template.hasResourceProperties("AWS::Logs::LogGroup", {
      LogGroupName: "aws-waf-logs-citadel-test",
      RetentionInDays: 90,
    });
  });

  test("the logging configuration targets the log group and the web ACL", () => {
    template.hasResourceProperties("AWS::WAFv2::LoggingConfiguration", {
      ResourceArn: Match.objectLike({
        "Fn::GetAtt": [Match.stringLikeRegexp("WebAcl"), "Arn"],
      }),
      LogDestinationConfigs: [
        Match.objectLike({
          "Fn::GetAtt": [Match.stringLikeRegexp("WafLogGroup"), "Arn"],
        }),
      ],
    });
  });

  test("redacts the Authorization and Cookie headers from the logs", () => {
    const [logging] = Object.values(
      template.findResources("AWS::WAFv2::LoggingConfiguration"),
    );
    const redacted = logging.Properties.RedactedFields as Array<{
      SingleHeader?: { Name: string };
    }>;
    const names = redacted.map((f) => f.SingleHeader?.Name);
    expect(names).toEqual(expect.arrayContaining(["authorization", "cookie"]));
  });

  test("exposes the web ACL ARN and outputs it", () => {
    expect(stack.webAclArn).toBeDefined();
    template.hasOutput("WebAclArn", {});
  });

  test("refuses to synthesise outside us-east-1", () => {
    const app = new cdk.App();
    expect(
      () =>
        new EdgeStack(app, "WrongRegion", {
          env: { account: ACCOUNT, region: "ap-southeast-2" },
          environment: "test",
        }),
    ).toThrow(/us-east-1/);
  });
});

describe("FrontendStack association with the edge web ACL (CIT-570)", () => {
  function synthPair(frontendRegion: string) {
    const app = new cdk.App();
    const edge = new EdgeStack(app, "TestEdge", {
      env: { account: ACCOUNT, region: "us-east-1" },
      environment: "test",
      crossRegionReferences: true,
    });
    const feEnv = { account: ACCOUNT, region: frontendRegion };
    const stub = new cdk.Stack(app, "StubStack", { env: feEnv });
    const userPool = new cognito.UserPool(stub, "TestUserPool");
    const api = new appsync.GraphqlApi(stub, "TestApi", {
      name: "TestApi",
      definition: appsync.Definition.fromSchema(
        appsync.SchemaFile.fromAsset(
          path.join(backendDir, "src/schema/schema.graphql"),
        ),
      ),
    });
    const bus = new events.EventBus(stub, "TestBus");
    process.env.FRONTEND_BUILD_PATH = tmpBuildDir;
    process.env.CITADEL_SKIP_BUNDLING = "1";
    const frontend = new FrontendStack(app, "TestFrontend", {
      env: feEnv,
      crossRegionReferences: true,
      appSyncApi: api,
      userPool,
      agentEventBus: bus,
      environment: "test",
      costApiUrl: "https://cost.example.com",
      webAclArn: edge.webAclArn,
    });
    frontend.addStackDependency(edge);
    return { app, edge, frontend };
  }

  afterAll(() => {
    delete process.env.FRONTEND_BUILD_PATH;
  });

  test("the distribution carries a WebACLId when the frontend is in another region", () => {
    const { frontend } = synthPair("ap-southeast-2");
    const t = Template.fromStack(frontend);
    const [dist] = Object.values(
      t.findResources("AWS::CloudFront::Distribution"),
    );
    const webAclId = dist.Properties.DistributionConfig.WebACLId;
    expect(webAclId).toBeDefined();
    // The ARN is read from the cross-region export, never a literal.
    expect(typeof webAclId).not.toBe("string");
  });

  test("the frontend stack depends on the edge stack, not the reverse", () => {
    const { edge, frontend } = synthPair("ap-southeast-2");
    expect(frontend.dependencies).toContain(edge);
    expect(edge.dependencies).not.toContain(frontend);
  });

  test("the app synthesises with the two stacks in different regions", () => {
    const { app } = synthPair("ap-southeast-2");
    expect(() => app.synth()).not.toThrow();
  });

  test("the frontend stack no longer creates a web ACL of its own", () => {
    const { frontend } = synthPair("us-east-1");
    Template.fromStack(frontend).resourceCountIs("AWS::WAFv2::WebACL", 0);
  });

  test("the app synthesises when both stacks share us-east-1", () => {
    const { app } = synthPair("us-east-1");
    expect(() => app.synth()).not.toThrow();
  });
});

describe("bin/app.ts wiring of the edge stack (CIT-570)", () => {
  const appSource = fs.readFileSync(
    path.join(backendDir, "bin", "app.ts"),
    "utf-8",
  );

  test("the edge stack is pinned to us-east-1 and named citadel-edge-<env>", () => {
    expect(appSource).toMatch(
      /new EdgeStack\(app, `citadel-edge-\$\{environment\}`, \{\s*env: \{ account: env\.account, region: "us-east-1" \}/,
    );
  });

  test("both stacks opt in to crossRegionReferences", () => {
    const edgeBlock = appSource.slice(
      appSource.indexOf("new EdgeStack("),
      appSource.indexOf("// Frontend hosting stack"),
    );
    expect(edgeBlock).toMatch(/crossRegionReferences: true/);
    const frontendBlock = appSource.slice(
      appSource.indexOf("const frontendStack = new FrontendStack("),
      appSource.indexOf("frontendStack.addStackDependency(telemetryStack)"),
    );
    expect(frontendBlock).toMatch(/crossRegionReferences: true/);
    expect(frontendBlock).toMatch(/webAclArn: edgeStack\.webAclArn/);
  });

  test("the frontend stack depends on the edge stack", () => {
    expect(appSource).toMatch(/frontendStack\.addStackDependency\(edgeStack\)/);
  });

  test("the edge stack depends on no other stack", () => {
    expect(appSource).not.toMatch(/edgeStack\.addStackDependency\(/);
  });
});
