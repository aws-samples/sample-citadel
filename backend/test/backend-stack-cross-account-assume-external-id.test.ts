/**
 * Cross-account sts:AssumeRole grants must require an ExternalId at the IAM
 * layer, defence-in-depth behind the runtime validation in trust-path.ts /
 * agent-discovery.ts / agent-import-resolver.ts.
 *
 * Asserts, on the synthesized BackendStack:
 *  - AgentConfigResolver and AgentMessageHandler each carry an
 *    `arn:aws:iam::*:role/*` sts:AssumeRole statement with
 *    `Null: { "sts:ExternalId": "false" }` (an assume without an ExternalId is
 *    denied by IAM).
 *  - DataStoreResolver (CIT-652) carries an sts:AssumeRole statement with the
 *    same Null condition whose NotResource is `role/*` of the stack's own
 *    account, so it matches a role in every other account and no role of the
 *    platform account.
 *  - The in-account prefixed assume grant (citadel-ds-*) carries NO Condition:
 *    those roles are Citadel-owned, same-account, and are assumed without an
 *    ExternalId by PolicyManager.
 *  - No function holds an Allow for sts:AssumeRole on role/citadel-int-*
 *    (CIT-643): nothing mints such a role.
 *  - No other unprefixed role/* assume statement exists without the condition.
 */
import * as cdk from "aws-cdk-lib";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import { Template } from "aws-cdk-lib/assertions";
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

const ACCOUNT = "123456789012";
const WILDCARD_ROLE_ARN = "arn:aws:iam::*:role/*";

interface CfnStatement {
  Effect?: string;
  Action: string | string[];
  Resource?: unknown;
  NotResource?: unknown;
  Condition?: Record<string, unknown>;
}

interface CfnResource {
  Type: string;
  Properties?: {
    Handler?: string;
    Role?: { "Fn::GetAtt"?: [string, string] };
    Roles?: Array<{ Ref?: string }>;
    ManagedPolicyArns?: unknown[];
    Policies?: Array<{ PolicyDocument?: { Statement?: CfnStatement[] } }>;
    PolicyDocument?: { Statement?: CfnStatement[] };
  };
}

function actionsOf(stmt: CfnStatement): string[] {
  return Array.isArray(stmt.Action) ? stmt.Action : [stmt.Action];
}

/** IAM action pattern match, case-insensitive, `*` and `?` wildcards. */
function actionCovers(pattern: string, action: string): boolean {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  const re = escaped.replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${re}$`, "i").test(action);
}

function mentionsIntRole(resource: unknown): boolean {
  return JSON.stringify(resource ?? null).includes("role/citadel-int-");
}

/**
 * Logical ids of the statements' owners that hold an Allow covering
 * sts:AssumeRole (the literal action or a glob such as `sts:Assume*`, `sts:*`,
 * `*`) on a role/citadel-int-* resource. Reads standalone policies, managed
 * policies that are attached to a role (a non-empty `Roles`, or a reference
 * from a role's `ManagedPolicyArns`) and inline role policies. An unattached
 * managed policy grants nothing, so it is skipped: the agent permissions
 * boundary allows this assume by design and is attached to no role.
 */
function findIntAssumeOffenders(
  resources: Record<string, CfnResource>,
): string[] {
  const referencedByRole = new Set<string>();
  for (const r of Object.values(resources)) {
    if (r.Type !== "AWS::IAM::Role") continue;
    for (const arn of r.Properties?.ManagedPolicyArns ?? []) {
      const ref = (arn as { Ref?: string } | null)?.Ref;
      if (ref) referencedByRole.add(ref);
    }
  }
  const holdsGrant = (stmts: CfnStatement[] | undefined): boolean =>
    (stmts ?? []).some(
      (stmt) =>
        stmt.Effect === "Allow" &&
        actionsOf(stmt).some((a) => actionCovers(a, "sts:AssumeRole")) &&
        mentionsIntRole(stmt.Resource),
    );
  const offenders: string[] = [];
  for (const [id, r] of Object.entries(resources)) {
    if (r.Type === "AWS::IAM::Policy") {
      if (holdsGrant(r.Properties?.PolicyDocument?.Statement)) {
        offenders.push(id);
      }
    } else if (r.Type === "AWS::IAM::ManagedPolicy") {
      const attached =
        (r.Properties?.Roles?.length ?? 0) > 0 || referencedByRole.has(id);
      if (attached && holdsGrant(r.Properties?.PolicyDocument?.Statement)) {
        offenders.push(id);
      }
    } else if (r.Type === "AWS::IAM::Role") {
      if (
        (r.Properties?.Policies ?? []).some((p) =>
          holdsGrant(p.PolicyDocument?.Statement),
        )
      ) {
        offenders.push(id);
      }
    }
  }
  return offenders;
}

describe("BackendStack — cross-account sts:AssumeRole requires ExternalId", () => {
  let resources: Record<string, CfnResource>;

  beforeAll(() => {
    const app = new cdk.App();
    const stack = new BackendStack(app, "TestBackendStackAssumeExtId", {
      environment: "test",
      env: { account: ACCOUNT, region: "us-east-1" },
    });
    resources = Template.fromStack(stack).toJSON().Resources as Record<
      string,
      CfnResource
    >;
  });

  /** sts:AssumeRole statements attached to the role of the given handler. */
  function assumeStatementsFor(handler: string): CfnStatement[] {
    const fn = Object.values(resources).find(
      (r) =>
        r.Type === "AWS::Lambda::Function" && r.Properties?.Handler === handler,
    );
    expect(fn).toBeDefined();
    const roleLogicalId = fn!.Properties?.Role?.["Fn::GetAtt"]?.[0];
    expect(roleLogicalId).toBeDefined();

    const statements: CfnStatement[] = [];
    for (const r of Object.values(resources)) {
      if (r.Type !== "AWS::IAM::Policy") continue;
      if (!r.Properties?.Roles?.some((role) => role.Ref === roleLogicalId)) {
        continue;
      }
      for (const stmt of r.Properties.PolicyDocument?.Statement ?? []) {
        if (actionsOf(stmt).includes("sts:AssumeRole")) statements.push(stmt);
      }
    }
    return statements;
  }

  describe.each([
    ["AgentConfigResolver", "agent-config-resolver.handler"],
    ["AgentMessageHandler", "agent-message-handler.handler"],
  ])("%s", (_name, handler) => {
    test("has an arn:aws:iam::*:role/* AssumeRole statement carrying Null sts:ExternalId=false", () => {
      const wildcard = assumeStatementsFor(handler).filter(
        (s) => s.Resource === WILDCARD_ROLE_ARN,
      );
      expect(wildcard).toHaveLength(1);
      expect(wildcard[0].Effect).toBe("Allow");
      expect(wildcard[0].Condition).toEqual({
        Null: { "sts:ExternalId": "false" },
      });
    });

    test("has no unconditioned AssumeRole statement on a wildcard-account role", () => {
      const unconditioned = assumeStatementsFor(handler).filter(
        (s) =>
          JSON.stringify(s.Resource ?? "").includes("iam::*:") && !s.Condition,
      );
      expect(unconditioned).toEqual([]);
    });
  });

  describe("DataStoreResolver customer-role grant (CIT-652)", () => {
    const handler = "datastore-resolver.handler";

    test("has one ExternalId-conditioned AssumeRole statement that excludes the platform account's roles", () => {
      const external = assumeStatementsFor(handler).filter(
        (s) => s.Condition !== undefined,
      );
      expect(external).toHaveLength(1);
      expect(external[0].Effect).toBe("Allow");
      expect(external[0].Condition).toEqual({
        Null: { "sts:ExternalId": "false" },
      });
      expect(external[0].Resource).toBeUndefined();
      expect(external[0].NotResource).toEqual(`arn:aws:iam::${ACCOUNT}:role/*`);
    });

    test("no AssumeRole statement names a wildcard-account role as its Resource", () => {
      const wildcard = assumeStatementsFor(handler).filter((s) =>
        JSON.stringify(s.Resource ?? "").includes("iam::*:"),
      );
      expect(wildcard).toEqual([]);
    });

    test("keeps the unconditioned citadel-ds-* grant for the same-account path", () => {
      const prefixed = assumeStatementsFor(handler).filter(
        (s) => s.Resource === `arn:aws:iam::${ACCOUNT}:role/citadel-ds-*`,
      );
      expect(prefixed).toHaveLength(1);
      expect(prefixed[0].Condition).toBeUndefined();
    });
  });

  describe("DataStoreResolver prefixed in-account grant", () => {
    test("stays unconditioned (no ExternalId requirement)", () => {
      const prefixed = assumeStatementsFor("datastore-resolver.handler").filter(
        (s) => s.Resource === `arn:aws:iam::${ACCOUNT}:role/citadel-ds-*`,
      );
      expect(prefixed).toHaveLength(1);
      expect(prefixed[0].Condition).toBeUndefined();
    });
  });

  // CIT-643: no code mints a citadel-int-* role and the integration resolver
  // never calls PolicyManager, so no function may hold an Allow for
  // sts:AssumeRole on role/citadel-int-*.
  describe("citadel-int-* assume grant", () => {
    test("no function in the template holds an Allow for sts:AssumeRole on role/citadel-int-*", () => {
      expect(findIntAssumeOffenders(resources)).toEqual([]);
    });

    test("the integration resolver holds no sts:AssumeRole statement on a citadel-int-* role", () => {
      const onIntRole = assumeStatementsFor(
        "integration-resolver.handler",
      ).filter((s) => mentionsIntRole(s.Resource));
      expect(onIntRole).toEqual([]);
    });

    test("the integration resolver still holds sts:GetCallerIdentity", () => {
      const fn = Object.values(resources).find(
        (r) =>
          r.Type === "AWS::Lambda::Function" &&
          r.Properties?.Handler === "integration-resolver.handler",
      );
      const roleLogicalId = fn!.Properties?.Role?.["Fn::GetAtt"]?.[0];
      const actions = Object.values(resources)
        .filter(
          (r) =>
            r.Type === "AWS::IAM::Policy" &&
            r.Properties?.Roles?.some((role) => role.Ref === roleLogicalId),
        )
        .flatMap((r) => r.Properties?.PolicyDocument?.Statement ?? [])
        .flatMap(actionsOf);
      expect(actions).toContain("sts:GetCallerIdentity");
    });
  });

  // The predicate must see the shapes a future grant could take, and must not
  // flag the unattached agent boundary.
  describe("citadel-int-* assume predicate (bite)", () => {
    const INT_ROLE = "arn:aws:iam::123456789012:role/citadel-int-*";
    const intStatement = (action: string) =>
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [action],
        resources: [INT_ROLE],
      });

    function synth(
      build: (stack: cdk.Stack, fn: lambda.Function) => void,
    ): Record<string, CfnResource> {
      const app = new cdk.App();
      const stack = new cdk.Stack(app, "BiteStack", {
        env: { account: ACCOUNT, region: "us-east-1" },
      });
      const fn = new lambda.Function(stack, "Fn", {
        runtime: lambda.Runtime.NODEJS_22_X,
        handler: "index.handler",
        code: lambda.Code.fromInline("exports.handler = async () => ({});"),
      });
      build(stack, fn);
      return Template.fromStack(stack).toJSON().Resources as Record<
        string,
        CfnResource
      >;
    }

    test.each([
      ["sts:AssumeRole"],
      ["sts:Assume*"],
      ["sts:*"],
      ["*"],
      ["STS:assumerole"],
    ])(
      "reports %s on role/citadel-int-* added to a function role",
      (action) => {
        const res = synth((_s, fn) => fn.addToRolePolicy(intStatement(action)));
        expect(findIntAssumeOffenders(res)).not.toEqual([]);
      },
    );

    test("reports a managed policy attached to a function role", () => {
      const res = synth((stack, fn) => {
        new iam.ManagedPolicy(stack, "X", {
          roles: [fn.role!],
          statements: [intStatement("sts:AssumeRole")],
        });
      });
      expect(findIntAssumeOffenders(res)).not.toEqual([]);
    });

    test("reports an inline policy on an IAM role", () => {
      const res = synth((stack) => {
        new iam.Role(stack, "InlineRole", {
          assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com"),
          inlinePolicies: {
            p: new iam.PolicyDocument({
              statements: [intStatement("sts:AssumeRole")],
            }),
          },
        });
      });
      expect(findIntAssumeOffenders(res)).not.toEqual([]);
    });

    test("ignores an unattached managed policy with the same statement", () => {
      const res = synth((stack) => {
        new iam.ManagedPolicy(stack, "Boundary", {
          statements: [intStatement("sts:AssumeRole")],
        });
      });
      expect(findIntAssumeOffenders(res)).toEqual([]);
    });

    test("ignores sts:AssumeRole on a different role family", () => {
      const res = synth((_s, fn) =>
        fn.addToRolePolicy(
          new iam.PolicyStatement({
            actions: ["sts:AssumeRole"],
            resources: [`arn:aws:iam::${ACCOUNT}:role/citadel-ds-*`],
          }),
        ),
      );
      expect(findIntAssumeOffenders(res)).toEqual([]);
    });
  });
});
