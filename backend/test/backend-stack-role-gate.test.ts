/**
 * Role gate CDK wiring (utils/write-gate.ts, utils/role-gate-mode.ts):
 *   - BackendStack owns the enforcement-mode SSM parameter, seeded 'shadow'
 *     ONLY when absent (a Create-only custom resource, PutParameter with
 *     Overwrite=false). The template holds no AWS::SSM::Parameter for it, so a
 *     deploy can never rewrite an operator's value (decision 78894f36).
 *   - The workflow and tool-config resolver functions get ROLE_GATE_PARAMETER
 *     (ENVIRONMENT kept), and ssm:GetParameter scoped to that one parameter.
 *   - The workflow resolver also gets REGISTRY_ID and a registry record read
 *     for the app ACL.
 *   - The execution resolver (startExecution/cancelExecution/resumeExecution
 *     call the same gate) gets the same env and grants.
 *   - The datastore resolver (create/update/delete/connect, "datastore" kind)
 *     gets ROLE_GATE_PARAMETER and the same scoped read. It needs no
 *     REGISTRY_ID: only the workflow kind reads the app ACL.
 *   - The project resolver (ProjectsStack) references the parameter by name.
 *
 * In-process synth, same pattern as backend-stack-kb-ownership-grant.test.ts.
 */
import * as cdk from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import * as fs from "fs";
import * as path from "path";
import { scaffoldBackendAssetDirs } from "./helpers/scaffold-stub-assets";

scaffoldBackendAssetDirs(["dist/lambda", "src/schema"]);

const EXTRA_ASSET_DIRS = [
  path.resolve(__dirname, "../src/lambda/seed-admin-user"),
  path.resolve(__dirname, "../src/lambda/seed-organizations"),
];
for (const dir of EXTRA_ASSET_DIRS) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

import { BackendStack } from "../lib/backend-stack";

jest.setTimeout(60000);

const PARAM_NAME = "/citadel/authz/role-gate/test";

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

let resources: Record<string, { Type: string; Properties?: Json }>;

beforeAll(() => {
  const app = new cdk.App();
  const stack = new BackendStack(app, "RoleGateStack", {
    environment: "test",
    env: { account: "123456789012", region: "us-east-1" },
  });
  resources = Template.fromStack(stack).toJSON().Resources;
});

function functionByHandler(handler: string): {
  logicalId: string;
  props: Json;
} {
  const hit = Object.entries(resources).find(
    ([, r]) =>
      r.Type === "AWS::Lambda::Function" && r.Properties?.Handler === handler,
  );
  if (!hit) throw new Error(`no function with handler ${handler}`);
  return { logicalId: hit[0], props: hit[1].Properties as Json };
}

function roleStatements(fn: { props: Json }): Json[] {
  const roleRef = fn.props.Role["Fn::GetAtt"][0] as string;
  const out: Json[] = [];
  for (const r of Object.values(resources)) {
    if (r.Type !== "AWS::IAM::Policy") continue;
    const roles = (r.Properties?.Roles ?? []) as Array<{ Ref?: string }>;
    if (!roles.some((x) => x.Ref === roleRef)) continue;
    out.push(...(r.Properties?.PolicyDocument.Statement as Json[]));
  }
  return out;
}

function actionsOf(stmt: Json): string[] {
  return Array.isArray(stmt.Action) ? stmt.Action : [stmt.Action];
}

function grantsRoleGateParameter(stmts: Json[]): boolean {
  return stmts.some(
    (s) =>
      actionsOf(s).includes("ssm:GetParameter") &&
      JSON.stringify(s.Resource).includes(
        "parameter/citadel/authz/role-gate/test",
      ) &&
      !JSON.stringify(s.Resource).includes("*"),
  );
}

describe("role gate CDK wiring", () => {
  describe("seed-if-absent", () => {
    function seedResource(): { logicalId: string; props: Json } {
      const hit = Object.entries(resources).find(
        ([, r]) =>
          r.Type === "Custom::AWS" &&
          JSON.stringify(r.Properties?.Create ?? "").includes(PARAM_NAME),
      );
      if (!hit) throw new Error("no custom resource seeds the role-gate param");
      return { logicalId: hit[0], props: hit[1].Properties as Json };
    }

    function call(which: "Create" | "Update" | "Delete"): Json | undefined {
      const raw = seedResource().props[which];
      if (raw === undefined) return undefined;
      return JSON.parse(
        typeof raw === "string" ? raw : JSON.stringify(raw),
      ) as Json;
    }

    test("the template has no CloudFormation-managed parameter that holds the value", () => {
      const managed = Object.values(resources).filter(
        (r) =>
          r.Type === "AWS::SSM::Parameter" && r.Properties?.Name === PARAM_NAME,
      );
      expect(managed).toEqual([]);
    });

    test("a Create-only custom resource seeds shadow with Overwrite=false", () => {
      const create = call("Create");
      expect(create).toMatchObject({
        service: "SSM",
        action: "putParameter",
        parameters: {
          Name: PARAM_NAME,
          Value: "shadow",
          Type: "String",
          Overwrite: false,
        },
      });
    });

    test("an existing parameter is tolerated, not an error and not overwritten", () => {
      expect(call("Create")?.ignoreErrorCodesMatching).toBe(
        "ParameterAlreadyExists",
      );
    });

    test("updates and deletes never touch the parameter", () => {
      expect(call("Update")).toBeUndefined();
      expect(call("Delete")).toBeUndefined();
    });

    test("no seed call anywhere can overwrite the parameter", () => {
      const calls = [call("Create"), call("Update"), call("Delete")].filter(
        Boolean,
      );
      for (const c of calls) {
        expect(c?.parameters?.Overwrite).not.toBe(true);
      }
    });

    test("the seeding role can write only that one parameter", () => {
      const puts = Object.values(resources)
        .filter((r) => r.Type === "AWS::IAM::Policy")
        .flatMap((r) => r.Properties?.PolicyDocument.Statement as Json[])
        .filter(
          (st) =>
            actionsOf(st).includes("ssm:PutParameter") &&
            JSON.stringify(st.Resource).includes("authz/role-gate"),
        );
      expect(puts).toHaveLength(1);
      const resource = JSON.stringify(puts[0].Resource);
      expect(resource).toContain("parameter/citadel/authz/role-gate/test");
      expect(resource).not.toContain("*");
      expect(actionsOf(puts[0])).toEqual(["ssm:PutParameter"]);
    });

    test("no resolver function can write the parameter", () => {
      for (const handler of [
        "workflow-resolver.handler",
        "tool-config-resolver.handler",
        "execution-resolver.handler",
        "datastore-resolver.handler",
      ]) {
        const writes = roleStatements(functionByHandler(handler)).some((st) =>
          actionsOf(st).includes("ssm:PutParameter"),
        );
        expect(writes).toBe(false);
      }
    });
  });

  test.each([
    "workflow-resolver.handler",
    "tool-config-resolver.handler",
    "execution-resolver.handler",
    "datastore-resolver.handler",
  ])("%s has ROLE_GATE_PARAMETER and ENVIRONMENT", (handler) => {
    const env = functionByHandler(handler).props.Environment.Variables;
    expect(env.ROLE_GATE_PARAMETER).toBe(PARAM_NAME);
    expect(env.ENVIRONMENT).toBe("test");
  });

  test.each([
    "workflow-resolver.handler",
    "tool-config-resolver.handler",
    "execution-resolver.handler",
    "datastore-resolver.handler",
  ])("%s can read only the role-gate parameter from SSM", (handler) => {
    expect(
      grantsRoleGateParameter(roleStatements(functionByHandler(handler))),
    ).toBe(true);
  });

  test.each(["workflow-resolver.handler", "execution-resolver.handler"])(
    "%s has REGISTRY_ID and a registry record read for the app ACL",
    (handler) => {
      const fn = functionByHandler(handler);
      expect(fn.props.Environment.Variables.REGISTRY_ID).toBeDefined();
      const readsRecord = roleStatements(fn).some((s) =>
        actionsOf(s).includes("agent-registry:GetRegistryRecord"),
      );
      expect(readsRecord).toBe(true);
    },
  );

  test.each(["workflow-resolver.handler", "execution-resolver.handler"])(
    "%s is not granted registry writes",
    (handler) => {
      const writes = roleStatements(functionByHandler(handler)).some((s) =>
        actionsOf(s).some((a) =>
          /^agent-registry:(Create|Update|Delete|Submit)/.test(a),
        ),
      );
      expect(writes).toBe(false);
    },
  );

  test("the project resolver in ProjectsStack names the parameter and grants a scoped read", () => {
    const src = fs.readFileSync(
      path.resolve(__dirname, "../lib/projects-stack.ts"),
      "utf-8",
    );
    expect(src).toContain(
      "ROLE_GATE_PARAMETER: `/citadel/authz/role-gate/${props.environment}`",
    );
    expect(src).toContain(
      "parameter/citadel/authz/role-gate/${props.environment}",
    );
  });
});
