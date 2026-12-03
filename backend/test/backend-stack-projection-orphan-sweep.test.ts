/**
 * The scheduled reconciler also sweeps agents-table and tools-table
 * projection rows whose registry record was deleted. The sweep is a dry run
 * unless the `projectionOrphanSweepApply` context is "true"; the function's
 * role gets Scan on both tables always, and DeleteItem only when it applies.
 */
import * as cdk from "aws-cdk-lib";
import * as path from "path";
import * as fs from "fs";

const assetDirs = [
  path.resolve(__dirname, "../src/schema"),
  path.resolve(__dirname, "../dist/lambda"),
  path.resolve(__dirname, "../src/lambda/seed-admin-user"),
  path.resolve(__dirname, "../src/lambda/seed-organizations"),
];
for (const dir of assetDirs) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

import { BackendStack } from "../lib/backend-stack";

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

function synth(context: Record<string, string> = {}, id = "T") {
  const app = new cdk.App({ context });
  const stack = new BackendStack(app, id, {
    environment: "test",
    env: { account: "123456789012", region: "us-east-1" },
  });
  const template = cdk.assertions.Template.fromStack(stack);
  const json = template.toJSON() as { Resources: Record<string, Json> };
  const fnEntry = Object.entries(json.Resources).find(
    ([logicalId, r]) =>
      r.Type === "AWS::Lambda::Function" &&
      logicalId.startsWith("ReconcileAppsMetaScheduledFunction") &&
      !logicalId.includes("ServiceRole"),
  );
  if (!fnEntry) throw new Error("reconciler function not found");
  const [fnId, fn] = fnEntry;
  const roleRef = (fn.Properties.Role["Fn::GetAtt"] as string[])[0];
  const statements: Json[] = [];
  for (const r of Object.values(json.Resources)) {
    if (r.Type !== "AWS::IAM::Policy") continue;
    const roles = (r.Properties.Roles ?? []) as Json[];
    if (!roles.some((x) => x.Ref === roleRef)) continue;
    statements.push(...r.Properties.PolicyDocument.Statement);
  }
  return {
    env: fn.Properties.Environment.Variables as Record<string, unknown>,
    statements,
    fnId,
  };
}

const asArray = (v: unknown): string[] =>
  Array.isArray(v) ? (v as string[]) : [v as string];

const toolsArnMatches = (resource: unknown): boolean =>
  JSON.stringify(resource).includes("table/citadel-tools-test");

const agentsGranted = (statements: Json[], action: string): boolean =>
  statements.some(
    (s) =>
      s.Effect === "Allow" &&
      asArray(s.Action).includes(action) &&
      JSON.stringify(s.Resource).includes("AgentConfigTable"),
  );

const toolsGranted = (statements: Json[], action: string): boolean =>
  statements.some(
    (s) =>
      s.Effect === "Allow" &&
      asArray(s.Action).includes(action) &&
      toolsArnMatches(s.Resource),
  );

describe("BackendStack — reconciler projection orphan sweep", () => {
  test("the function gets the table names and a registry id, and the sweep is a dry run by default", () => {
    const { env } = synth({}, "TDefault");

    expect(JSON.stringify(env.AGENT_CONFIG_TABLE)).toContain(
      "AgentConfigTable",
    );
    expect(env.TOOLS_CONFIG_TABLE).toBe("citadel-tools-test");
    expect(env.REGISTRY_ID).toBeDefined();
    expect(env.PROJECTION_ORPHAN_SWEEP_APPLY).toBe("false");
  });

  test("by default the role can Scan both tables and cannot delete from either", () => {
    const { statements } = synth({}, "TScan");

    expect(agentsGranted(statements, "dynamodb:Scan")).toBe(true);
    expect(toolsGranted(statements, "dynamodb:Scan")).toBe(true);
    expect(agentsGranted(statements, "dynamodb:DeleteItem")).toBe(false);
    expect(toolsGranted(statements, "dynamodb:DeleteItem")).toBe(false);
  });

  test("never grants write actions other than DeleteItem on the tools table", () => {
    const { statements } = synth(
      { projectionOrphanSweepApply: "true" },
      "TNoWrite",
    );

    for (const action of [
      "dynamodb:PutItem",
      "dynamodb:UpdateItem",
      "dynamodb:BatchWriteItem",
    ]) {
      expect(toolsGranted(statements, action)).toBe(false);
    }
  });

  test("projectionOrphanSweepApply=true switches the env var and grants DeleteItem on both tables", () => {
    const { env, statements } = synth(
      { projectionOrphanSweepApply: "true" },
      "TApply",
    );

    expect(env.PROJECTION_ORPHAN_SWEEP_APPLY).toBe("true");
    expect(agentsGranted(statements, "dynamodb:DeleteItem")).toBe(true);
    expect(toolsGranted(statements, "dynamodb:DeleteItem")).toBe(true);
  });

  test("any other context value stays a dry run", () => {
    const { env, statements } = synth(
      { projectionOrphanSweepApply: "yes" },
      "TOther",
    );

    expect(env.PROJECTION_ORPHAN_SWEEP_APPLY).toBe("false");
    expect(toolsGranted(statements, "dynamodb:DeleteItem")).toBe(false);
  });
});
