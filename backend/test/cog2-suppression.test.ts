/**
 * cdk-nag — AwsSolutions-COG2 documented suppressions.
 *
 * The two Cognito User Pools in this project deliberately leave MFA off
 * the platform default:
 *
 *   - backend UserPool   — `mfa: cognito.Mfa.OPTIONAL` so customers can
 *                           enforce mandatory MFA per their own deployment
 *                           requirements rather than at platform default.
 *   - GatewayUserPool    — machine-to-machine (client_credentials) only;
 *                           MFA is inapplicable to a non-human OAuth issuer.
 *
 * These tests assert that:
 *   1. The synthesized template carries the documented `cdk_nag.rules_to_suppress`
 *      metadata block on each pool's `AWS::Cognito::UserPool` resource with
 *      `id: AwsSolutions-COG2` and a non-empty rationale that references the
 *      customer-deployment / M2M context.
 *   2. With the AwsSolutions pack run over the stack, no AwsSolutions-COG2
 *      violation remains on the UserPool/Resource path for either pool. The
 *      pack is run directly (`validateScope`), not registered as a synth
 *      plugin, so unrelated findings that bin/app.ts suppresses by path
 *      (CIT-571: IAM4/IAM5 now need `appliesTo`) do not stop the synth.
 */

import * as cdk from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as events from "aws-cdk-lib/aws-events";
import * as s3 from "aws-cdk-lib/aws-s3";
import { AwsSolutionsChecks } from "cdk-nag";
import { NagSuppressions } from "../lib/nag-suppressions-compat";
import {
  scaffoldBackendAssetDirs,
  scaffoldServiceDockerfiles,
} from "./helpers/scaffold-stub-assets";

// Ensure asset directories exist for CDK synthesis (mirror existing test setup).
scaffoldBackendAssetDirs([
  "src/schema",
  "dist/lambda",
  "src/lambda/seed-admin-user",
  "src/lambda/seed-organizations",
  "src/lambda/cognito-secret-handler",
]);
scaffoldServiceDockerfiles();

import { BackendStack } from "../lib/backend-stack";
import { ServicesStack } from "../lib/services-stack";

interface SuppressionEntry {
  id: string;
  reason: string;
}

function findCog2Suppression(
  template: Template,
  userPoolName: string,
): SuppressionEntry | undefined {
  const pools = template.findResources("AWS::Cognito::UserPool", {
    Properties: { UserPoolName: userPoolName },
  });
  const ids = Object.keys(pools);
  if (ids.length !== 1) {
    throw new Error(
      `Expected exactly 1 UserPool with UserPoolName=${userPoolName}, found ${ids.length}`,
    );
  }
  const rules: SuppressionEntry[] =
    pools[ids[0]].Metadata?.cdk_nag?.rules_to_suppress ?? [];
  return rules.find((r) => r.id === "AwsSolutions-COG2");
}

/**
 * What the AwsSolutions pack reports for the stack, run directly rather than
 * registered as a synth plugin: this file asserts on COG2 only, and a
 * registered plugin would also throw on every IAM finding bin/app.ts
 * suppresses by path (not mirrored here).
 */
function packViolations(
  app: cdk.App,
  stack: cdk.Stack,
): { ruleNames: string[]; cog2Paths: string[] } {
  const violations = new AwsSolutionsChecks(app, {
    verbose: false,
  }).validateScope(stack).violations;
  return {
    ruleNames: violations.map((v) => v.ruleName),
    cog2Paths: violations
      .filter((v) => v.ruleName === "AwsSolutions-COG2")
      .flatMap((v) => v.violatingResources.map((r) => r.constructPath ?? "")),
  };
}

/**
 * Mirrors the BackendStack-specific SMG4/COG8 suppressions bin/app.ts
 * applies by construct path (`AdminPasswordSecret`, `UserPool`).
 */
function applyBackendStackSpecificSuppressions(stack: cdk.Stack): void {
  NagSuppressions.addResourceSuppressionsByPath(
    stack,
    `/${stack.stackName}/AdminPasswordSecret/Resource`,
    [
      {
        id: "AwsSolutions-SMG4",
        reason:
          "Holds only the temporary password for the seeded admin; Cognito forces a change at first sign-in, so the stored value is spent after that and rotating the secret would change no Cognito password. The operator overwrites the spent value with a tombstone after first sign-in (docs/DEPLOYMENT.md, After the first sign-in, tombstone the spent value). Tracked: AAF-NAG-SMG4-rotation. reviewBy: 2027-03-31.",
      },
    ],
  );
  NagSuppressions.addResourceSuppressionsByPath(
    stack,
    `/${stack.stackName}/UserPool/Resource`,
    [
      {
        id: "AwsSolutions-COG8",
        reason:
          "Owner decision 2026-12-08: both pools stay on the Essentials feature plan (FeaturePlan.ESSENTIALS) because threat protection needs FeaturePlan.PLUS (per-MAU cost). The WAF on the CloudFront distribution does not cover Cognito endpoints, so this is an accepted gap recorded in docs/DEPLOYMENT.md (Edge hardening decisions, Cognito Plus (not enabled)). Review before self sign-up opens. Tracked: AAF-NAG-COG8-plus. reviewBy: 2027-03-31.",
      },
    ],
  );
}

/**
 * Mirrors the ServicesStack-specific SMG4/COG8 suppressions bin/app.ts
 * applies by construct path (`GatewayOAuthSecret`, `GatewayUserPool`). Only
 * needed for the GatewayUserPool (M2M) describe block below — see the same
 * rationale as applyBackendStackSpecificSuppressions above.
 */
function applyServicesStackSpecificSuppressions(stack: cdk.Stack): void {
  NagSuppressions.addResourceSuppressionsByPath(
    stack,
    `/${stack.stackName}/GatewayOAuthSecret/Resource`,
    [
      {
        id: "AwsSolutions-SMG4",
        reason:
          "Mirrors the Cognito app client secret that CognitoSecretSync copies in at create time. The Confluence path that reads it is Disabled (CfnOutput ConfluenceIntegrationStatus), and Cognito cannot regenerate an app client secret, so rotation means creating a new app client and updating its consumers together; no rotation Lambda for that exists. Tracked: AAF-NAG-SMG4-rotation. reviewBy: 2027-03-31.",
      },
    ],
  );
  NagSuppressions.addResourceSuppressionsByPath(
    stack,
    `/${stack.stackName}/GatewayUserPool/Resource`,
    [
      {
        id: "AwsSolutions-COG8",
        reason:
          "Owner decision 2026-12-08: both pools stay on the Essentials feature plan (FeaturePlan.ESSENTIALS) because threat protection needs FeaturePlan.PLUS (per-MAU cost). The WAF on the CloudFront distribution does not cover Cognito endpoints, so this is an accepted gap recorded in docs/DEPLOYMENT.md (Edge hardening decisions, Cognito Plus (not enabled)). Review before self sign-up opens. Tracked: AAF-NAG-COG8-plus. reviewBy: 2027-03-31.",
      },
    ],
  );
}

/**
 * S1/S10 suppression for the test-only prereq `TestDocBucket` scaffolded in
 * this file (not a production resource bin/app.ts has any suppression
 * for — it stands in for ServicesStack's real documentBucket dependency,
 * which the owning stack suppresses elsewhere).
 */
function suppressTestOnlyBucketFindings(bucket: s3.Bucket): void {
  NagSuppressions.addResourceSuppressions(bucket, [
    {
      id: "AwsSolutions-S1",
      reason: "Test-only scaffolding bucket; not a deployed resource.",
    },
    {
      id: "AwsSolutions-S10",
      reason: "Test-only scaffolding bucket; not a deployed resource.",
    },
  ]);
}

describe("cdk-nag — AwsSolutions-COG2 documented suppressions", () => {
  // ---------------------------------------------------------------------------
  // backend UserPool (citadel-backend-${env}/UserPool/Resource)
  // ---------------------------------------------------------------------------

  describe("backend UserPool", () => {
    let backendApp: cdk.App;
    let backendStack: BackendStack;
    let backendTemplate: Template;

    beforeAll(() => {
      const app = new cdk.App();
      backendStack = new BackendStack(app, "citadel-backend-test", {
        environment: "test",
        env: { account: "123456789012", region: "us-east-1" },
      });
      applyBackendStackSpecificSuppressions(backendStack);
      backendApp = app;
      backendTemplate = Template.fromStack(backendStack);
    });

    it("carries an AwsSolutions-COG2 suppression with a customer-deployment rationale", () => {
      const cog2 = findCog2Suppression(backendTemplate, "citadel-users-test");
      expect(cog2).toBeDefined();
      expect(cog2!.reason).toMatch(/customer.*deployment|MFA.*OPTIONAL/i);
      // Reason must be substantive, not a one-liner placeholder.
      expect(cog2!.reason.length).toBeGreaterThanOrEqual(80);
    });

    it("suppresses AwsSolutions-COG2 on UserPool with documented rationale", () => {
      // The pack reports no AwsSolutions-COG2 violation on the UserPool path,
      // and it did run: unmirrored IAM findings show up in the same report.
      const { ruleNames, cog2Paths } = packViolations(backendApp, backendStack);
      expect(ruleNames.length).toBeGreaterThan(0);
      expect(cog2Paths).not.toContain("citadel-backend-test/UserPool/Resource");
    });
  });

  // ---------------------------------------------------------------------------
  // GatewayUserPool (citadel-services-${env}/GatewayUserPool/Resource)
  // ---------------------------------------------------------------------------

  describe("GatewayUserPool (M2M)", () => {
    let servicesApp: cdk.App;
    let servicesStack: ServicesStack;
    let servicesTemplate: Template;

    beforeAll(() => {
      const app = new cdk.App();
      const prereq = new cdk.Stack(app, "PrereqStack", {
        env: { account: "123456789012", region: "us-east-1" },
      });
      const agentEventBus = new events.EventBus(prereq, "TestEventBus", {
        eventBusName: "test-bus",
      });
      const documentBucket = new s3.Bucket(prereq, "TestDocBucket");
      suppressTestOnlyBucketFindings(documentBucket);

      servicesStack = new ServicesStack(app, "citadel-services-test", {
        environment: "test",
        agentEventBus,
        documentBucket,
        userOrgMembershipTable: dynamodb.Table.fromTableName(
          prereq,
          "UserOrgMembership",
          "citadel-user-org-membership-test",
        ),
        env: { account: "123456789012", region: "us-east-1" },
      });
      applyServicesStackSpecificSuppressions(servicesStack);
      servicesApp = app;
      servicesTemplate = Template.fromStack(servicesStack);
    });

    it("carries an AwsSolutions-COG2 suppression with an M2M rationale", () => {
      const cog2 = findCog2Suppression(
        servicesTemplate,
        "citadel-gateway-test",
      );
      expect(cog2).toBeDefined();
      expect(cog2!.reason).toMatch(
        /machine-to-machine|client_credentials|M2M/i,
      );
      expect(cog2!.reason.length).toBeGreaterThanOrEqual(80);
    });

    it("suppresses AwsSolutions-COG2 on GatewayUserPool with documented rationale", () => {
      const { ruleNames, cog2Paths } = packViolations(
        servicesApp,
        servicesStack,
      );
      expect(ruleNames.length).toBeGreaterThan(0);
      expect(cog2Paths).not.toContain(
        "citadel-services-test/GatewayUserPool/Resource",
      );
    });
  });
});
