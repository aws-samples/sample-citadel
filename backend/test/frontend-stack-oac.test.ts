/**
 * CIT-570: the distribution reads its S3 origin through Origin Access
 * Control (OAC), not the legacy Origin Access Identity (OAI). This clears the
 * AwsSolutions-CFR7 finding that bin/app.ts used to suppress.
 *
 * Verifies:
 *  1. An OAC (sigv4, always sign, s3 origin type) exists and no OAI does.
 *  2. The origin references the OAC and clears the OAI field.
 *  3. The bucket policy lets only the CloudFront service principal read
 *     objects, and only for this distribution (aws:SourceArn).
 *  4. No bucket policy statement still names an OAI.
 */
import * as cdk from "aws-cdk-lib";
import { Template, Match } from "aws-cdk-lib/assertions";
import * as appsync from "aws-cdk-lib/aws-appsync";
import * as cognito from "aws-cdk-lib/aws-cognito";
import * as events from "aws-cdk-lib/aws-events";
import * as path from "path";
import * as fs from "fs";
import * as os from "os";

import { FrontendStack } from "../lib/frontend-stack";

const backendDir = path.resolve(__dirname, "..");
const tmpBuildDir = fs.mkdtempSync(path.join(os.tmpdir(), "fe-build-oac-"));
fs.mkdirSync(path.join(tmpBuildDir, "assets"), { recursive: true });
fs.writeFileSync(path.join(tmpBuildDir, "index.html"), "<html></html>");
fs.writeFileSync(path.join(tmpBuildDir, "assets", "index-abc123.js"), "//");

function synth(): Template {
  const app = new cdk.App();
  const env = { account: "123456789012", region: "us-east-1" };
  const stub = new cdk.Stack(app, "StubStackOAC", { env });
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
  const stack = new FrontendStack(app, "TestFrontendStackOAC", {
    env,
    appSyncApi: api,
    userPool,
    agentEventBus: bus,
    environment: "test",
    costApiUrl: "https://cost.example.com",
    webAclArn:
      "arn:aws:wafv2:us-east-1:123456789012:global/webacl/test/00000000-0000-0000-0000-000000000000",
  });
  return Template.fromStack(stack);
}

describe("FrontendStack — Origin Access Control (CIT-570)", () => {
  let template: Template;

  beforeAll(() => {
    template = synth();
  });

  afterAll(() => {
    delete process.env.FRONTEND_BUILD_PATH;
    fs.rmSync(tmpBuildDir, { recursive: true, force: true });
  });

  test("creates an S3 origin access control that always signs with sigv4", () => {
    template.hasResourceProperties("AWS::CloudFront::OriginAccessControl", {
      OriginAccessControlConfig: Match.objectLike({
        OriginAccessControlOriginType: "s3",
        SigningBehavior: "always",
        SigningProtocol: "sigv4",
      }),
    });
  });

  test("no origin access identity remains", () => {
    template.resourceCountIs(
      "AWS::CloudFront::CloudFrontOriginAccessIdentity",
      0,
    );
  });

  test("the S3 origin uses the OAC and an empty OAI field", () => {
    const [dist] = Object.values(
      template.findResources("AWS::CloudFront::Distribution"),
    );
    const [origin] = dist.Properties.DistributionConfig.Origins;
    expect(origin.OriginAccessControlId).toEqual({
      "Fn::GetAtt": ["OriginAccessControl", "Id"],
    });
    expect(origin.S3OriginConfig).toEqual({ OriginAccessIdentity: "" });
  });

  test("the bucket policy grants s3:GetObject to the CloudFront service principal for this distribution only", () => {
    template.hasResourceProperties("AWS::S3::BucketPolicy", {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Effect: "Allow",
            Principal: { Service: "cloudfront.amazonaws.com" },
            Action: "s3:GetObject",
            Condition: {
              StringEquals: {
                "AWS:SourceArn": Match.anyValue(),
              },
            },
          }),
        ]),
      },
    });
  });

  test("the SourceArn condition names the distribution, not a wildcard", () => {
    const policies = Object.values(
      template.findResources("AWS::S3::BucketPolicy"),
    );
    const text = JSON.stringify(policies);
    expect(text).toMatch(/cloudfront::/);
    expect(text).toMatch(/distribution\//);
    expect(text).toContain("FrontendDistribution");
  });

  test("no bucket policy statement still names an origin access identity", () => {
    const text = JSON.stringify(
      Object.values(template.findResources("AWS::S3::BucketPolicy")),
    );
    expect(text).not.toMatch(/CanonicalUser/);
    expect(text).not.toMatch(/OriginAccessIdentity/);
  });
});
