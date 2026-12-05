/**
 * CIT-602: the orphan sweeper for transient citadel-ds-prov-* provisioner
 * roles. It is a small scheduled function in the backend stack (the stack of
 * the datastore resolver that mints the role) with an hourly schedule, an
 * async DLQ, IAM scoped to the provisioner role family, a namespace-bound
 * PutMetricData grant and an alarm that links to a runbook section.
 */
import * as cdk from "aws-cdk-lib";
import * as fs from "fs";
import * as path from "path";
import {
  scaffoldBackendAssetDirs,
  scaffoldArbiterStubs,
} from "./helpers/scaffold-stub-assets";

scaffoldBackendAssetDirs(["dist/lambda", "src/schema"]);
scaffoldArbiterStubs();

import { BackendStack } from "../lib/backend-stack";

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const ACCOUNT = "123456789012";

let resources: Record<string, Json>;

beforeAll(() => {
  const app = new cdk.App();
  const stack = new BackendStack(app, "SweeperT", {
    environment: "test",
    env: { account: ACCOUNT, region: "us-east-1" },
  });
  resources = (
    cdk.assertions.Template.fromStack(stack).toJSON() as {
      Resources: Record<string, Json>;
    }
  ).Resources;
});

const entries = (type: string) =>
  Object.entries(resources).filter(([, r]) => r.Type === type);

function sweeperFunction(): [string, Json] {
  const found = entries("AWS::Lambda::Function").find(
    ([, r]) =>
      r.Properties.Handler === "provisioner-role-sweeper-handler.handler",
  );
  if (!found) throw new Error("sweeper function not found");
  return found;
}

function sweeperStatements(): Json[] {
  const [, fn] = sweeperFunction();
  const roleId = fn.Properties.Role["Fn::GetAtt"][0] as string;
  return entries("AWS::IAM::Policy")
    .filter(([, p]) =>
      (p.Properties.Roles as Json[]).some((r) => r.Ref === roleId),
    )
    .flatMap(([, p]) => p.Properties.PolicyDocument.Statement as Json[]);
}

const actionsOf = (s: Json): string[] =>
  Array.isArray(s.Action) ? s.Action : [s.Action];

describe("provisioner role sweeper (CIT-602)", () => {
  test("runs on an hourly schedule", () => {
    const [fnId] = sweeperFunction();
    const rule = entries("AWS::Events::Rule").find(([, r]) =>
      JSON.stringify(r.Properties.Targets).includes(fnId),
    );
    expect(rule).toBeDefined();
    expect(rule![1].Properties.ScheduleExpression).toBe("rate(1 hour)");
  });

  test("a failed invocation lands in the backend async DLQ", () => {
    const [, fn] = sweeperFunction();
    expect(JSON.stringify(fn.Properties.DeadLetterConfig)).toContain(
      "BackendAsyncDlq",
    );
  });

  test("times out after five minutes, far inside the two hour minimum role age", () => {
    const [, fn] = sweeperFunction();
    expect(fn.Properties.Timeout).toBe(300);
  });

  test("the sweep is live by default with a cap of 25 roles", () => {
    const [, fn] = sweeperFunction();
    const env = fn.Properties.Environment.Variables;
    expect(env.PROVISIONER_SWEEP_DRY_RUN).toBe("false");
    expect(env.PROVISIONER_SWEEP_MAX_ROLES).toBe("25");
    expect(env.ENVIRONMENT).toBe("test");
  });

  test("lists roles on * and scopes every other IAM action to citadel-ds-prov-*", () => {
    const iamStatements = sweeperStatements().filter((s) =>
      actionsOf(s).some((a) => a.startsWith("iam:")),
    );
    const list = iamStatements.filter((s) =>
      actionsOf(s).includes("iam:ListRoles"),
    );
    expect(list).toHaveLength(1);
    expect(actionsOf(list[0])).toEqual(["iam:ListRoles"]);
    expect(list[0].Resource).toBe("*");

    const scoped = iamStatements.filter(
      (s) => !actionsOf(s).includes("iam:ListRoles"),
    );
    expect(scoped).toHaveLength(1);
    expect([...actionsOf(scoped[0])].sort()).toEqual(
      [
        "iam:DeleteRole",
        "iam:DeleteRolePolicy",
        "iam:DetachRolePolicy",
        "iam:GetRole",
        "iam:ListAttachedRolePolicies",
        "iam:ListRolePolicies",
      ].sort(),
    );
    expect(scoped[0].Resource).toBe(
      `arn:aws:iam::${ACCOUNT}:role/citadel-ds-prov-*`,
    );
  });

  test("holds no role-minting or boundary-tampering action", () => {
    const forbidden = [
      "iam:CreateRole",
      "iam:AttachRolePolicy",
      "iam:PutRolePolicy",
      "iam:PutRolePermissionsBoundary",
      "iam:DeleteRolePermissionsBoundary",
      "iam:PassRole",
      "iam:UpdateAssumeRolePolicy",
      "sts:AssumeRole",
    ];
    const actions = sweeperStatements().flatMap(actionsOf);
    for (const a of forbidden) expect(actions).not.toContain(a);
    expect(actions).not.toContain("*");
    expect(actions).not.toContain("iam:*");
  });

  test("PutMetricData is bound to the Citadel/Reconciler namespace", () => {
    const put = sweeperStatements().filter((s) =>
      actionsOf(s).includes("cloudwatch:PutMetricData"),
    );
    expect(put).toHaveLength(1);
    expect(put[0].Condition).toEqual({
      StringEquals: { "cloudwatch:namespace": "Citadel/Reconciler" },
    });
  });

  describe("alarm", () => {
    const alarm = () => {
      const found = entries("AWS::CloudWatch::Alarm").find(
        ([, r]) =>
          r.Properties.AlarmName === "citadel-provisioner-role-sweeper-test",
      );
      if (!found) throw new Error("sweeper alarm not found");
      return found[1].Properties;
    };

    test("fires on one or more sweep errors in an hour, and missing data is not breaching", () => {
      const a = alarm();
      expect(a.Namespace).toBe("Citadel/Reconciler");
      expect(a.MetricName).toBe("ProvisionerRoleSweepErrors");
      expect(a.Dimensions).toEqual([{ Name: "Environment", Value: "test" }]);
      expect(a.Statistic).toBe("Sum");
      expect(a.Period).toBe(3600);
      expect(a.Threshold).toBe(1);
      expect(a.ComparisonOperator).toBe("GreaterThanOrEqualToThreshold");
      expect(a.TreatMissingData).toBe("notBreaching");
    });

    test("notifies the alarm topic", () => {
      expect(alarm().AlarmActions.length).toBeGreaterThan(0);
    });

    test("links to a runbook section that exists", () => {
      const m = String(alarm().AlarmDescription).match(
        /RUNBOOKS\.md#([a-z0-9-]+)/,
      );
      expect(m?.[1]).toBe("citadel-provisioner-role-sweeper");
      const doc = fs.readFileSync(
        path.join(__dirname, "..", "..", "docs", "RUNBOOKS.md"),
        "utf8",
      );
      expect(doc).toContain('<a id="citadel-provisioner-role-sweeper"></a>');
    });
  });
});
