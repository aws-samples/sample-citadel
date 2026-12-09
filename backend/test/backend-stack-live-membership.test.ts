/**
 * Live-membership CDK wiring (CIT-463; utils/live-authz.ts,
 * utils/live-membership-mode.ts):
 *   - BackendStack owns a SEPARATE enforcement-mode SSM parameter
 *     (/citadel/authz/live-membership/<env>), seeded 'shadow' ONLY when absent
 *     (a create-only custom resource, CIT-558), distinct from the role-gate
 *     parameter so the two flip independently.
 *   - The user-management resolver gets LIVE_MEMBERSHIP_PARAMETER, a read of
 *     only that parameter, and read+write (GetItem and UpdateItem) on the
 *     UserOrgMembership table: the caller check reads the row and every
 *     revocation raises `revokedBefore` on it.
 *   - The organization resolver (admin organisation operations) gets the same
 *     parameter name, the same single-parameter SSM read and the same
 *     GetItem grant on the membership table, plus ENVIRONMENT for the metric
 *     dimension. Its write grants on the table are not widened.
 *   - Every BackendStack function that runs the role gate (tool config,
 *     workflow, execution, data store; CIT-551) names the parameter and the
 *     membership table, reads exactly that parameter, and may only GetItem on
 *     the membership table (the gate reads one row by `sub`).
 *
 * In-process synth, same pattern as backend-stack-role-gate.test.ts.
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

const PARAM_NAME = "/citadel/authz/live-membership/test";
const HANDLER = "user-management-resolver.handler";
const ORG_HANDLER = "organization-resolver.handler";

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

let resources: Record<string, { Type: string; Properties?: Json }>;

beforeAll(() => {
  const app = new cdk.App();
  const stack = new BackendStack(app, "LiveMembershipStack", {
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

function membershipTableLogicalId(): string {
  const hit = Object.entries(resources).find(
    ([, r]) =>
      r.Type === "AWS::DynamoDB::Table" &&
      r.Properties?.TableName === "citadel-user-org-membership-test",
  );
  if (!hit) throw new Error("no UserOrgMembership table");
  return hit[0];
}

describe("live-membership CDK wiring", () => {
  describe("the live-membership parameter is a create-only seed (CIT-558)", () => {
    function liveSeedCall(
      which: "Create" | "Update" | "Delete",
    ): Json | undefined {
      const hit = Object.values(resources).find(
        (r) =>
          r.Type === "Custom::AWS" &&
          JSON.stringify(r.Properties?.Create ?? "").includes(PARAM_NAME),
      );
      if (!hit)
        throw new Error("no custom resource seeds the live-membership param");
      const raw = hit.Properties?.[which];
      if (raw === undefined) return undefined;
      return JSON.parse(
        typeof raw === "string" ? raw : JSON.stringify(raw),
      ) as Json;
    }

    test("the template holds no CloudFormation-managed live-membership parameter", () => {
      const managed = Object.values(resources).filter(
        (r) =>
          r.Type === "AWS::SSM::Parameter" && r.Properties?.Name === PARAM_NAME,
      );
      expect(managed).toEqual([]);
    });

    test("a Create call puts the parameter at shadow with Overwrite=false", () => {
      expect(liveSeedCall("Create")).toMatchObject({
        service: "SSM",
        action: "putParameter",
        parameters: {
          Name: PARAM_NAME,
          Value: "shadow",
          Type: "String",
          Overwrite: false,
        },
        ignoreErrorCodesMatching: "ParameterAlreadyExists",
      });
    });

    test("the seed defines no Update or Delete call", () => {
      expect(liveSeedCall("Update")).toBeUndefined();
      expect(liveSeedCall("Delete")).toBeUndefined();
    });

    test("the seeding role can write only that one parameter", () => {
      const puts = Object.values(resources)
        .filter((r) => r.Type === "AWS::IAM::Policy")
        .flatMap((r) => r.Properties?.PolicyDocument.Statement as Json[])
        .filter(
          (st) =>
            actionsOf(st).includes("ssm:PutParameter") &&
            JSON.stringify(st.Resource ?? "").includes("authz/live-membership"),
        );
      expect(puts).toHaveLength(1);
      expect(JSON.stringify(puts[0].Resource)).toContain(
        "parameter/citadel/authz/live-membership/test",
      );
      expect(JSON.stringify(puts[0].Resource)).not.toContain("*");
    });
  });

  describe("the role-gate parameter is a separate create-only seed", () => {
    const ROLE_GATE_PARAM = "/citadel/authz/role-gate/test";

    function seedCall(which: "Create" | "Update" | "Delete"): Json | undefined {
      const hit = Object.values(resources).find(
        (r) =>
          r.Type === "Custom::AWS" &&
          JSON.stringify(r.Properties?.Create ?? "").includes(ROLE_GATE_PARAM),
      );
      if (!hit) throw new Error("no custom resource seeds the role-gate param");
      const raw = hit.Properties?.[which];
      if (raw === undefined) return undefined;
      return JSON.parse(
        typeof raw === "string" ? raw : JSON.stringify(raw),
      ) as Json;
    }

    test("the template holds no CloudFormation-managed role-gate parameter", () => {
      const names = Object.values(resources)
        .filter((r) => r.Type === "AWS::SSM::Parameter")
        .map((r) => r.Properties?.Name);
      expect(names).not.toContain(ROLE_GATE_PARAM);
      expect(names).not.toContain(PARAM_NAME);
    });

    test("a Create call puts the role-gate parameter with Overwrite=false", () => {
      expect(seedCall("Create")).toMatchObject({
        service: "SSM",
        action: "putParameter",
        parameters: { Name: ROLE_GATE_PARAM, Overwrite: false },
      });
    });

    test("the seed defines no Update or Delete call", () => {
      expect(seedCall("Update")).toBeUndefined();
      expect(seedCall("Delete")).toBeUndefined();
    });
  });

  test("the user-management resolver names the parameter and the membership table", () => {
    const env = functionByHandler(HANDLER).props.Environment.Variables;
    expect(env.LIVE_MEMBERSHIP_PARAMETER).toBe(PARAM_NAME);
    expect(env.USER_ORG_MEMBERSHIP_TABLE).toBeDefined();
    expect(env.ENVIRONMENT).toBe("test");
  });

  test("the user-management resolver can read only the live-membership parameter from SSM", () => {
    const ssm = roleStatements(functionByHandler(HANDLER)).filter((s) =>
      actionsOf(s).includes("ssm:GetParameter"),
    );
    expect(ssm).toHaveLength(1);
    const resource = JSON.stringify(ssm[0].Resource);
    expect(resource).toContain("parameter/citadel/authz/live-membership/test");
    expect(resource).not.toContain("*");
    expect(actionsOf(ssm[0])).toEqual(["ssm:GetParameter"]);
  });

  test.each(["dynamodb:GetItem", "dynamodb:UpdateItem", "dynamodb:PutItem"])(
    "the user-management resolver is granted %s on the membership table",
    (action) => {
      const tableId = membershipTableLogicalId();
      const granted = roleStatements(functionByHandler(HANDLER)).some(
        (s) =>
          actionsOf(s).includes(action) &&
          JSON.stringify(s.Resource ?? "").includes(tableId),
      );
      expect(granted).toBe(true);
    },
  );

  describe("the organization resolver (admin organisation operations)", () => {
    test("names the parameter, the membership table and the environment", () => {
      const env = functionByHandler(ORG_HANDLER).props.Environment.Variables;
      expect(env.LIVE_MEMBERSHIP_PARAMETER).toBe(PARAM_NAME);
      expect(env.USER_ORG_MEMBERSHIP_TABLE).toBeDefined();
      expect(env.ENVIRONMENT).toBe("test");
    });

    test("can read only the live-membership parameter with ssm:GetParameter", () => {
      const ssm = roleStatements(functionByHandler(ORG_HANDLER)).filter((s) =>
        actionsOf(s).includes("ssm:GetParameter"),
      );
      expect(ssm).toHaveLength(1);
      const resource = JSON.stringify(ssm[0].Resource);
      expect(resource).toContain(
        "parameter/citadel/authz/live-membership/test",
      );
      expect(resource).not.toContain("*");
      expect(actionsOf(ssm[0])).toEqual(["ssm:GetParameter"]);
    });

    test("keeps its ssm:GetParametersByPath grant scoped to the hop path", () => {
      const byPath = roleStatements(functionByHandler(ORG_HANDLER)).filter(
        (s) => actionsOf(s).includes("ssm:GetParametersByPath"),
      );
      expect(byPath).toHaveLength(1);
      expect(JSON.stringify(byPath[0].Resource)).not.toContain(
        "live-membership",
      );
    });

    test("is granted dynamodb:GetItem on the membership table", () => {
      const tableId = membershipTableLogicalId();
      const granted = roleStatements(functionByHandler(ORG_HANDLER)).some(
        (s) =>
          actionsOf(s).includes("dynamodb:GetItem") &&
          JSON.stringify(s.Resource ?? "").includes(tableId),
      );
      expect(granted).toBe(true);
    });
  });

  describe("the role gate reads the caller's live role (CIT-551)", () => {
    const GATE_HANDLERS = [
      "tool-config-resolver.handler",
      "workflow-resolver.handler",
      "execution-resolver.handler",
      "datastore-resolver.handler",
    ];

    test.each(GATE_HANDLERS)(
      "%s names the parameter, the membership table and the environment",
      (handler) => {
        const env = functionByHandler(handler).props.Environment.Variables;
        expect(env.LIVE_MEMBERSHIP_PARAMETER).toBe(PARAM_NAME);
        expect(JSON.stringify(env.USER_ORG_MEMBERSHIP_TABLE)).toContain(
          membershipTableLogicalId(),
        );
        expect(env.ENVIRONMENT).toBe("test");
      },
    );

    test.each(GATE_HANDLERS)(
      "%s can read exactly the live-membership parameter, besides the role-gate one",
      (handler) => {
        const reads = roleStatements(functionByHandler(handler)).filter(
          (s) =>
            actionsOf(s).includes("ssm:GetParameter") &&
            JSON.stringify(s.Resource ?? "").includes("live-membership"),
        );
        expect(reads).toHaveLength(1);
        expect(actionsOf(reads[0])).toEqual(["ssm:GetParameter"]);
        expect(JSON.stringify(reads[0].Resource)).not.toContain("*");
      },
    );

    test.each(GATE_HANDLERS)(
      "%s may only GetItem on the membership table",
      (handler) => {
        const tableId = membershipTableLogicalId();
        const onTable = roleStatements(functionByHandler(handler)).filter((s) =>
          JSON.stringify(s.Resource ?? "").includes(tableId),
        );
        expect(onTable.flatMap(actionsOf).sort()).toEqual(["dynamodb:GetItem"]);
      },
    );
  });
});
