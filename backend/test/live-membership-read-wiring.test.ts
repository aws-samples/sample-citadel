/**
 * CIT-801 wiring: the shared tenancy and admin primitives
 * (utils/auth-event.ts, project-access.ts, project-org-access.ts,
 * row-org-access.ts) read the live membership row, so every handler that
 * reaches them gets the two environment variables, the mode parameter's read
 * and GetItem on the one membership row (lib/live-membership.ts).
 *
 * The env-contract guards fail a handler that reaches the check unwired; this
 * file checks the wiring itself and that the primitives call the check.
 */
import * as cdk from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as fs from "fs";
import * as path from "path";
import {
  LIVE_MEMBERSHIP_READ_HANDLERS,
  userOrgMembershipTableName,
  wireLiveMembershipReads,
} from "../lib/live-membership";

const SRC = path.resolve(__dirname, "../src");

function synth(
  handlers: string[],
  environment?: Record<string, string>,
): Template {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "WiringStack", {
    env: { account: "123456789012", region: "us-east-1" },
  });
  handlers.forEach((handler, i) => {
    new lambda.Function(stack, `Fn${i}`, {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler,
      environment,
      code: lambda.Code.fromInline("exports.handler = async () => ({});"),
    });
  });
  wireLiveMembershipReads(stack, "test");
  return Template.fromStack(stack);
}

describe("wireLiveMembershipReads", () => {
  const template = synth(["adr-resolver.handler", "unrelated-job.handler"]);
  const fns = Object.values(
    template.findResources("AWS::Lambda::Function") as Record<
      string,
      { Properties: { Handler: string; Environment?: { Variables: object } } }
    >,
  );
  const listed = fns.find((f) => f.Properties.Handler.startsWith("adr-"));
  const unlisted = fns.find((f) => f.Properties.Handler.startsWith("unrel"));

  test("a listed handler names the parameter, the membership table and the environment", () => {
    expect(listed?.Properties.Environment?.Variables).toMatchObject({
      LIVE_MEMBERSHIP_PARAMETER: "/citadel/authz/live-membership/test",
      USER_ORG_MEMBERSHIP_TABLE: "citadel-user-org-membership-test",
      ENVIRONMENT: "test",
    });
  });

  test("a value the stack already set is kept", () => {
    const own = synth(["adr-resolver.handler"], {
      USER_ORG_MEMBERSHIP_TABLE: "own-table",
    });
    const [fn] = Object.values(own.findResources("AWS::Lambda::Function"));
    expect(
      (fn as { Properties: { Environment: { Variables: object } } }).Properties
        .Environment.Variables,
    ).toMatchObject({
      USER_ORG_MEMBERSHIP_TABLE: "own-table",
      LIVE_MEMBERSHIP_PARAMETER: "/citadel/authz/live-membership/test",
    });
  });

  test("a handler that is not listed is left alone", () => {
    expect(unlisted?.Properties.Environment).toBeUndefined();
  });

  test("the grants are one parameter read and GetItem on one table, nothing wider", () => {
    const statements = Object.values(
      template.findResources("AWS::IAM::Policy"),
    ).flatMap(
      (p) =>
        (p as { Properties: { PolicyDocument: { Statement: object[] } } })
          .Properties.PolicyDocument.Statement,
    ) as Array<{ Action: string; Resource: string }>;
    const byAction = Object.fromEntries(
      statements.map((s) => [s.Action, s.Resource]),
    );
    expect(Object.keys(byAction).sort()).toEqual([
      "dynamodb:GetItem",
      "ssm:GetParameter",
    ]);
    expect(byAction["ssm:GetParameter"]).toMatch(
      /parameter\/citadel\/authz\/live-membership\/test$/,
    );
    expect(byAction["dynamodb:GetItem"]).toMatch(
      /table\/citadel-user-org-membership-test$/,
    );
  });
});

describe("LIVE_MEMBERSHIP_READ_HANDLERS", () => {
  test("every entry is a handler source under src/lambda (no stale entry)", () => {
    const missing = LIVE_MEMBERSHIP_READ_HANDLERS.filter((h) => {
      const base = path.join(SRC, "lambda", h);
      return !fs.existsSync(`${base}.ts`) && !fs.existsSync(`${base}/index.ts`);
    });
    expect(missing).toEqual([]);
  });

  test("the table name matches the one BackendStack gives the table", () => {
    const src = fs.readFileSync(
      path.resolve(__dirname, "../lib/backend-stack.ts"),
      "utf8",
    );
    expect(userOrgMembershipTableName("X")).toBe(
      "citadel-user-org-membership-X",
    );
    expect(src).toContain(
      "tableName: `citadel-user-org-membership-${props.environment}`",
    );
  });
});

describe("the primitives call the live check", () => {
  const read = (rel: string): string =>
    fs.readFileSync(path.join(SRC, rel), "utf8");

  /** The body text of `export async function <name>` up to the next export. */
  function bodyOf(src: string, name: string): string {
    const start = src.indexOf(`export async function ${name}`);
    expect(start).toBeGreaterThanOrEqual(0);
    const next = src.indexOf("\nexport ", start + 1);
    return src.slice(start, next === -1 ? undefined : next);
  }

  test.each([
    ["utils/auth-event.ts", "extractOrgFromEvent"],
    ["utils/auth-event.ts", "resolveScopedOrgFromEvent"],
    ["utils/auth-event.ts", "canCallerSeeRow"],
    ["utils/row-org-access.ts", "assertRowOrg"],
    ["utils/project-access.ts", "assertProjectAccess"],
    ["utils/project-org-access.ts", "assertProjectOrgAccess"],
  ])("%s %s runs assertLiveAuthorityOnce before it decides", (file, fn) => {
    const body = bodyOf(read(file), fn);
    expect(body).toContain("assertLiveAuthorityOnce(event)");
    const check = body.indexOf("assertLiveAuthorityOnce(event)");
    // Ahead of the first thing that acts on the claim.
    const acts = [
      "auditCrossOrg(",
      "adminWriteRefused(",
      "projectAccessAllowed(",
      "return callerOrgClaim",
    ]
      .map((marker) => body.indexOf(marker))
      .filter((i) => i !== -1);
    for (const at of acts) expect(check).toBeLessThan(at);
  });

  test("a primitive without the check is caught (negative control)", () => {
    const body = bodyOf(read("utils/auth-event.ts"), "requireCallerOrg");
    expect(body).not.toContain("assertLiveAuthorityOnce(event)");
  });
});
