/**
 * CIT-815 synth guard: the platform check function is read-only, invocable
 * with IAM only, and reachable from nothing else (decision D15, option A).
 *
 * The function (backend/src/lambda/platform-check.ts) lets an operator without
 * a live membership row run the deploy verification's two query checks. Its
 * safety rests on the template, not on the handler alone:
 *   1. its role can only Scan the agents table and read record-scoped code
 *      objects (plus the bucket-level ListBucket that turns a missing key into
 *      a 404), and holds nothing that writes;
 *   2. nothing invokes it: no function URL, no resource policy (so no
 *      principal outside IAM identity policies), no event source, no AppSync
 *      data source, no EventBridge target, no subscription;
 *   3. it is named and exported so the runbook's invoke command has a target.
 *
 * Derived from the synthesized templates of every stack, wired as bin/app.ts
 * wires them (test/helpers/synth-all-stacks.ts).
 */
import {
  scaffoldArbiterStubs,
  scaffoldBackendAssetDirs,
  scaffoldServiceDockerfiles,
} from "./helpers/scaffold-stub-assets";

scaffoldBackendAssetDirs([
  "dist/lambda",
  "src/schema",
  "src/lambda/cognito-secret-handler",
  "src/lambda/seed-admin-user",
  "src/lambda/seed-organizations",
]);
scaffoldServiceDockerfiles();
scaffoldArbiterStubs();

import { ENV, synthAllStacks } from "./helpers/synth-all-stacks";

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type CfnTemplate = { Resources?: Record<string, Json>; Outputs?: Json };

const HANDLER = "platform-check.handler";
const BUCKET = `citadel-code-test-${ENV.account}-${ENV.region}`;

const toArray = (v: unknown): unknown[] =>
  v === undefined ? [] : Array.isArray(v) ? v : [v];

/** Everything that may reach the function through a trigger or a policy. */
const REACHING_TYPES = new Set([
  "AWS::Lambda::Permission",
  "AWS::Lambda::Url",
  "AWS::Lambda::EventSourceMapping",
  "AWS::AppSync::DataSource",
  "AWS::AppSync::FunctionConfiguration",
  "AWS::Events::Rule",
  "AWS::SNS::Subscription",
  "AWS::SQS::QueuePolicy",
  "AWS::S3::Bucket",
  "AWS::Scheduler::Schedule",
  "AWS::StepFunctions::StateMachine",
  "AWS::ApiGatewayV2::Integration",
  "AWS::ApiGateway::Method",
  "AWS::Logs::SubscriptionFilter",
]);

/** Write, grant or pass-through actions the role must never hold. */
const FORBIDDEN_ACTION =
  /(^|:)(put|delete|update|create|write|batch|transact|attach|pass|assume|invoke|start|send|publish|tag|untag|restore|import)/i;

/** The only actions the function's own role may hold, with their resources. */
const ALLOWED_ACTIONS = new Set([
  "dynamodb:Scan",
  "s3:GetObject",
  "s3:ListBucket",
  // X-Ray tracing, added to every function by the tracing aspect.
  "xray:PutTraceSegments",
  "xray:PutTelemetryRecords",
]);

describe("CIT-815 platform check function (synth guard)", () => {
  let templates: Record<string, CfnTemplate>;
  let registry: CfnTemplate;
  let fnId: string;
  let fn: Json;

  beforeAll(() => {
    const synth = synthAllStacks();
    templates = { backend: synth.backend.toJSON() as CfnTemplate };
    for (const [key, t] of Object.entries(synth.templates)) {
      templates[key] = t.toJSON() as CfnTemplate;
    }
    registry = templates.registry;
    const found = Object.entries(registry.Resources ?? {}).filter(
      ([, r]) =>
        r.Type === "AWS::Lambda::Function" && r.Properties?.Handler === HANDLER,
    );
    expect(found).toHaveLength(1);
    [fnId, fn] = found[0];
  });

  function roleStatements(): Json[] {
    const roleId = fn.Properties.Role["Fn::GetAtt"][0] as string;
    return Object.values(registry.Resources ?? {})
      .filter(
        (r) =>
          r.Type === "AWS::IAM::Policy" &&
          toArray(r.Properties.Roles).some((x) => (x as Json).Ref === roleId),
      )
      .flatMap((r) => toArray(r.Properties.PolicyDocument.Statement) as Json[]);
  }

  const actionsOf = (st: Json): string[] =>
    toArray(st.Action).filter((a): a is string => typeof a === "string");

  it("has a short, fixed configuration", () => {
    const env = fn.Properties.Environment.Variables;
    expect(env.ENVIRONMENT).toBe("test");
    expect(env.AGENT_BUCKET_NAME).toBe(BUCKET);
    expect(env.PLATFORM_CHECK_MAX_OBJECTS).toBe("2000");
    expect(JSON.stringify(env.AGENT_CONFIG_TABLE)).toMatch(
      /Ref|citadel-agents/,
    );
    expect(fn.Properties.Timeout).toBeLessThanOrEqual(300);
    expect(fn.Properties.VpcConfig).toBeUndefined();
  });

  it("exports its generated name for the runbook's invoke command", () => {
    const out = registry.Outputs?.PlatformCheckFunctionName;
    expect(out).toBeDefined();
    expect(out?.Value).toEqual({ Ref: fnId });
  });

  it("holds exactly the read actions: Scan, GetObject, ListBucket and tracing", () => {
    const actions = roleStatements().flatMap(actionsOf);
    expect(actions.length).toBeGreaterThan(0);
    for (const a of actions) {
      expect({ a, ok: ALLOWED_ACTIONS.has(a) }).toEqual({ a, ok: true });
    }
    // X-Ray is optional here (the tracing aspect may or may not be applied in
    // this synth); the three data actions are required.
    expect(new Set(actions.filter((x) => !x.startsWith("xray:")))).toEqual(
      new Set(["dynamodb:Scan", "s3:GetObject", "s3:ListBucket"]),
    );
  });

  it("holds no action that writes, grants, passes a role or invokes", () => {
    for (const a of roleStatements()
      .flatMap(actionsOf)
      .filter((x) => !x.startsWith("xray:"))) {
      expect({ a, forbidden: FORBIDDEN_ACTION.test(a) }).toEqual({
        a,
        forbidden: false,
      });
    }
  });

  it("scans the agents table only, with no index and no wildcard", () => {
    const scan = roleStatements().filter((s) =>
      actionsOf(s).includes("dynamodb:Scan"),
    );
    expect(scan).toHaveLength(1);
    expect(actionsOf(scan[0])).toEqual(["dynamodb:Scan"]);
    const resources = toArray(scan[0].Resource) as Json[];
    expect(resources).toHaveLength(1);
    expect(JSON.stringify(resources[0])).not.toContain("/index/");
    expect(JSON.stringify(resources[0])).not.toContain("*");
  });

  it("reads record-scoped code objects only, and lists nothing but the bucket", () => {
    const get = roleStatements().filter((s) =>
      actionsOf(s).includes("s3:GetObject"),
    );
    expect(get).toHaveLength(1);
    expect(actionsOf(get[0])).toEqual(["s3:GetObject"]);
    expect(toArray(get[0].Resource)).toEqual([
      `arn:aws:s3:::${BUCKET}/agents/*/*`,
    ]);
    const list = roleStatements().filter((s) =>
      actionsOf(s).includes("s3:ListBucket"),
    );
    expect(list).toHaveLength(1);
    expect(toArray(list[0].Resource)).toEqual([`arn:aws:s3:::${BUCKET}`]);
  });

  it("has only the basic execution managed policy", () => {
    const roleId = fn.Properties.Role["Fn::GetAtt"][0] as string;
    const role = registry.Resources?.[roleId] as Json;
    const managed = JSON.stringify(role.Properties.ManagedPolicyArns);
    expect(managed).toContain("AWSLambdaBasicExecutionRole");
    expect(managed).not.toContain("AdministratorAccess");
    expect(toArray(role.Properties.ManagedPolicyArns)).toHaveLength(1);
    expect(role.Properties.Policies).toBeUndefined();
  });

  it("is reachable from nothing: no URL, no permission, no trigger, no data source, no target", () => {
    expect(reachingResources(templates, [fnId])).toEqual([]);
  });
});

/** Resources of a reaching type that mention one of the needles. */
function reachingResources(
  all: Record<string, CfnTemplate>,
  needles: string[],
): string[] {
  const offenders: string[] = [];
  for (const [stackKey, t] of Object.entries(all)) {
    for (const [id, res] of Object.entries(t.Resources ?? {})) {
      if (!REACHING_TYPES.has(res.Type as string)) continue;
      const text = JSON.stringify(res);
      if (needles.some((n) => text.includes(n))) {
        offenders.push(`${stackKey}/${id} (${res.Type})`);
      }
    }
  }
  return offenders;
}

describe("CIT-815 bite proofs: the scanners catch what they are meant to catch", () => {
  it("flags a write action", () => {
    for (const a of [
      "dynamodb:PutItem",
      "dynamodb:UpdateItem",
      "dynamodb:DeleteItem",
      "dynamodb:BatchWriteItem",
      "s3:PutObject",
      "s3:DeleteObject",
      "iam:PassRole",
      "lambda:InvokeFunction",
      "sts:AssumeRole",
      "ssm:PutParameter",
    ]) {
      expect({ a, forbidden: FORBIDDEN_ACTION.test(a) }).toEqual({
        a,
        forbidden: true,
      });
    }
  });

  it("flags a function URL, a resource policy, a trigger and a data source that name the function", () => {
    const hand: Record<string, CfnTemplate> = {
      s: {
        Resources: {
          Url: {
            Type: "AWS::Lambda::Url",
            Properties: { TargetFunctionArn: { Ref: "Fn" } },
          },
          Perm: {
            Type: "AWS::Lambda::Permission",
            Properties: { FunctionName: { Ref: "Fn" } },
          },
          Map: {
            Type: "AWS::Lambda::EventSourceMapping",
            Properties: { FunctionName: { Ref: "Fn" } },
          },
          Ds: {
            Type: "AWS::AppSync::DataSource",
            Properties: {
              LambdaConfig: {
                LambdaFunctionArn: { "Fn::GetAtt": ["Fn", "Arn"] },
              },
            },
          },
          Rule: {
            Type: "AWS::Events::Rule",
            Properties: { Targets: [{ Arn: { "Fn::GetAtt": ["Fn", "Arn"] } }] },
          },
          Other: {
            Type: "AWS::Lambda::Permission",
            Properties: { FunctionName: { Ref: "Else" } },
          },
        },
      },
    };
    expect(reachingResources(hand, ["Fn"]).map((x) => x.split(" ")[0])).toEqual(
      ["s/Url", "s/Perm", "s/Map", "s/Ds", "s/Rule"],
    );
  });

  it("does not flag the three read actions", () => {
    for (const a of ["dynamodb:Scan", "s3:GetObject", "s3:ListBucket"]) {
      expect(FORBIDDEN_ACTION.test(a)).toBe(false);
    }
  });
});
