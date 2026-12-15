/**
 * nag-applies-to.test.ts — CIT-571.
 *
 * The cdk-nag v3 shim (lib/nag-suppressions-compat.ts) used to acknowledge the
 * bare rule id and drop `appliesTo`, and bin/app.ts applied the IAM4/IAM5
 * appLambdaSuppressions stack-wide. Together they silenced EVERY IAM5 finding
 * in the stack, so a new `Resource: "*"` grant no longer failed synth.
 *
 * Now:
 *   - an IAM4 or IAM5 suppression without a non-empty `appliesTo` is refused
 *     when it is added, so a blanket acknowledgement cannot be written;
 *   - a suppression that carries `appliesTo` silences only the findings it
 *     names (exact string or regex), through AppliesToAwareChecks, which
 *     filters the AwsSolutions report;
 *   - the real stack-wide set (lib/nag-app-suppressions.ts) still flags a
 *     `Resource: "*"` grant.
 *
 * In-process synth of a tiny stack, with the plugin registered the way
 * bin/app.ts registers it.
 */
import * as cdk from "aws-cdk-lib";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as fs from "fs";
import * as path from "path";
import { AwsSolutionsChecks } from "cdk-nag";
import {
  AppliesToAwareChecks,
  NagSuppressions,
} from "../lib/nag-suppressions-compat";
import { appLambdaSuppressions } from "../lib/nag-app-suppressions";
import { NODE_RUNTIME } from "../lib/runtime-constants";

type Env = { app: cdk.App; stack: cdk.Stack };

function env(): Env {
  const app = new cdk.App();
  cdk.Validations.of(app).addPlugins(
    new AppliesToAwareChecks(new AwsSolutionsChecks(app, { verbose: false })),
  );
  const stack = new cdk.Stack(app, "NagStack");
  return { app, stack };
}

/** A role whose inline policy grants `actions` on `resources`. */
function roleWith(
  stack: cdk.Stack,
  id: string,
  actions: string[],
  resources: string[],
): iam.Role {
  const role = new iam.Role(stack, id, {
    assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com"),
  });
  role.addToPolicy(new iam.PolicyStatement({ actions, resources }));
  return role;
}

const REASON = "Documented reason for the test.";

describe("IAM4 and IAM5 suppressions require appliesTo", () => {
  test.each(["AwsSolutions-IAM4", "AwsSolutions-IAM5"])(
    "%s without appliesTo is refused by addStackSuppressions",
    (id) => {
      const { stack } = env();
      expect(() =>
        NagSuppressions.addStackSuppressions(stack, [{ id, reason: REASON }]),
      ).toThrow(/appliesTo/);
    },
  );

  test.each(["AwsSolutions-IAM4", "AwsSolutions-IAM5"])(
    "%s without appliesTo is refused by addResourceSuppressions",
    (id) => {
      const { stack } = env();
      const role = roleWith(stack, "R", ["s3:GetObject"], ["*"]);
      expect(() =>
        NagSuppressions.addResourceSuppressions(role, [{ id, reason: REASON }]),
      ).toThrow(/appliesTo/);
    },
  );

  test("IAM5 without appliesTo is refused by addResourceSuppressionsByPath", () => {
    const { stack } = env();
    roleWith(stack, "R", ["s3:GetObject"], ["*"]);
    expect(() =>
      NagSuppressions.addResourceSuppressionsByPath(stack, "/NagStack/R", [
        { id: "AwsSolutions-IAM5", reason: REASON },
      ]),
    ).toThrow(/appliesTo/);
  });

  test("an empty appliesTo list is refused", () => {
    const { stack } = env();
    expect(() =>
      NagSuppressions.addStackSuppressions(stack, [
        { id: "AwsSolutions-IAM5", reason: REASON, appliesTo: [] },
      ]),
    ).toThrow(/appliesTo/);
  });

  test("the refusal names the rule and the target so the caller can find it", () => {
    const { stack } = env();
    expect(() =>
      NagSuppressions.addStackSuppressions(stack, [
        { id: "AwsSolutions-IAM5", reason: REASON },
      ]),
    ).toThrow(/AwsSolutions-IAM5.*NagStack|NagStack.*AwsSolutions-IAM5/);
  });

  test("other rules keep working without appliesTo", () => {
    const { stack } = env();
    expect(() =>
      NagSuppressions.addStackSuppressions(stack, [
        { id: "AwsSolutions-L1", reason: REASON },
      ]),
    ).not.toThrow();
  });
});

describe("appliesTo narrows the suppression (the synth gate bites)", () => {
  test("bite-proof: a Resource * grant fails synth under the real stack-wide set", () => {
    const { app, stack } = env();
    roleWith(stack, "Wide", ["s3:GetObject"], ["*"]);
    NagSuppressions.addStackSuppressions(stack, appLambdaSuppressions, true);
    expect(() => app.synth()).toThrow(/AwsSolutions-IAM5\[Resource::\*\]/);
  });

  test("a grant that matches one of the stack-wide patterns passes synth", () => {
    const { app, stack } = env();
    roleWith(stack, "Scoped", ["s3:GetObject"], ["arn:aws:s3:::a-bucket/*"]);
    NagSuppressions.addStackSuppressions(stack, appLambdaSuppressions, true);
    expect(() => app.synth()).not.toThrow();
  });

  test("an exact-string appliesTo suppresses that finding and no other", () => {
    const { app, stack } = env();
    const role = roleWith(stack, "Two", ["s3:GetObject"], ["*"]);
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ["sns:Publish"],
        resources: ["arn:aws:sns:us-east-1:123456789012:t*"],
      }),
    );
    NagSuppressions.addResourceSuppressions(
      role,
      [{ id: "AwsSolutions-IAM5", reason: REASON, appliesTo: ["Resource::*"] }],
      true,
    );
    // The sns wildcard is not named, so it still fails and `Resource::*` does not.
    let message = "";
    try {
      app.synth();
    } catch (e) {
      message = String((e as Error).message);
    }
    expect(message).toMatch(/AwsSolutions-IAM5\[Resource::arn:aws:sns:/);
    expect(message).not.toMatch(/AwsSolutions-IAM5\[Resource::\*\]/);
  });

  test("naming both findings passes synth", () => {
    const { app, stack } = env();
    const role = roleWith(stack, "Both", ["s3:GetObject"], ["*"]);
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ["sns:Publish"],
        resources: ["arn:aws:sns:us-east-1:123456789012:t*"],
      }),
    );
    NagSuppressions.addResourceSuppressions(
      role,
      [
        {
          id: "AwsSolutions-IAM5",
          reason: REASON,
          appliesTo: [
            "Resource::*",
            { regex: "/^Resource::arn:aws:sns:.*:t\\*$/g" },
          ],
        },
      ],
      true,
    );
    expect(() => app.synth()).not.toThrow();
  });

  test("a regex with the g flag matches every resource, not only the first", () => {
    const { app, stack } = env();
    roleWith(stack, "A", ["s3:GetObject"], ["arn:aws:s3:::one/*"]);
    roleWith(stack, "B", ["s3:GetObject"], ["arn:aws:s3:::two/*"]);
    NagSuppressions.addStackSuppressions(stack, [
      {
        id: "AwsSolutions-IAM5",
        reason: REASON,
        appliesTo: [{ regex: "/^Resource::arn:aws:s3:::.+\\/\\*$/g" }],
      },
    ]);
    expect(() => app.synth()).not.toThrow();
  });

  test("a suppression on one resource does not cover its sibling", () => {
    const { app, stack } = env();
    const a = roleWith(stack, "Covered", ["s3:GetObject"], ["*"]);
    roleWith(stack, "Bare", ["s3:GetObject"], ["*"]);
    NagSuppressions.addResourceSuppressions(
      a,
      [{ id: "AwsSolutions-IAM5", reason: REASON, appliesTo: ["Resource::*"] }],
      true,
    );
    expect(() => app.synth()).toThrow(/NagStack\/Bare/);
  });

  test("an IAM4 managed-policy suppression names the policy it allows", () => {
    const { app, stack } = env();
    new iam.Role(stack, "Managed", {
      assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com"),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName(
          "service-role/AWSLambdaBasicExecutionRole",
        ),
        iam.ManagedPolicy.fromAwsManagedPolicyName("AdministratorAccess"),
      ],
    });
    NagSuppressions.addStackSuppressions(stack, [
      {
        id: "AwsSolutions-IAM4",
        reason: REASON,
        appliesTo: [
          "Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole",
        ],
      },
    ]);
    expect(() => app.synth()).toThrow(
      /AwsSolutions-IAM4\[Policy::arn:<AWS::Partition>:iam::aws:policy\/AdministratorAccess\]/,
    );
  });

  test("a bare suppression of another rule still silences it (unchanged)", () => {
    const { app, stack } = env();
    new lambda.Function(stack, "Fn", {
      runtime: NODE_RUNTIME,
      handler: "index.handler",
      code: lambda.Code.fromInline("exports.handler = async () => ({});"),
    });
    NagSuppressions.addResourceSuppressions(
      stack.node.findChild("Fn"),
      [
        { id: "AwsSolutions-L1", reason: REASON },
        {
          id: "AwsSolutions-IAM4",
          reason: REASON,
          appliesTo: [
            "Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole",
          ],
        },
      ],
      true,
    );
    expect(() => app.synth()).not.toThrow();
  });
});

describe("AppliesToAwareChecks", () => {
  test("keeps the wrapped pack's name", () => {
    const app = new cdk.App();
    const inner = new AwsSolutionsChecks(app);
    expect(new AppliesToAwareChecks(inner).name).toBe(inner.name);
  });

  test("a violation survives when only some of its resources are suppressed", () => {
    const { app, stack } = env();
    const covered = roleWith(stack, "Covered", ["s3:GetObject"], ["*"]);
    roleWith(stack, "Open", ["s3:GetObject"], ["*"]);
    NagSuppressions.addResourceSuppressions(
      covered,
      [{ id: "AwsSolutions-IAM5", reason: REASON, appliesTo: ["Resource::*"] }],
      true,
    );
    let message = "";
    try {
      app.synth();
    } catch (e) {
      message = String((e as Error).message);
    }
    expect(message).toMatch(/NagStack\/Open/);
    expect(message).not.toMatch(/NagStack\/Covered/);
  });
});

describe("the stack-wide set and its registration", () => {
  const appSource = fs.readFileSync(
    path.join(__dirname, "..", "bin", "app.ts"),
    "utf8",
  );

  /** Does any appliesTo entry of the IAM5 suppression match this finding? */
  function allowedByStackWideSet(finding: string): boolean {
    return appLambdaSuppressions
      .filter((s) => s.id === "AwsSolutions-IAM5")
      .flatMap((s) => s.appliesTo ?? [])
      .some((a) => {
        if (typeof a === "string") return a === finding;
        const m = /^\/([\s\S]*)\/([a-z]*)$/.exec(a.regex);
        return new RegExp(m ? m[1] : a.regex).test(finding);
      });
  }

  test("every IAM4 and IAM5 entry names its findings", () => {
    for (const s of appLambdaSuppressions) {
      if (/^AwsSolutions-IAM[45]$/.test(s.id)) {
        expect(s.appliesTo?.length ?? 0).toBeGreaterThan(0);
      }
    }
  });

  test("the set does not allow a bare Resource::*", () => {
    expect(allowedByStackWideSet("Resource::*")).toBe(false);
  });

  test.each(["agent", "ds", "int"])(
    "the set does not allow a citadel-%s-* role-name wildcard (bin/app.ts names each function that may hold one)",
    (family) => {
      expect(
        allowedByStackWideSet(
          `Resource::arn:aws:iam::123456789012:role/citadel-${family}-*`,
        ),
      ).toBe(false);
    },
  );

  test("the set still allows the patterns it exists for", () => {
    expect(allowedByStackWideSet("Resource::arn:aws:s3:::a-bucket/*")).toBe(
      true,
    );
    expect(
      allowedByStackWideSet(
        "Resource::citadel-backend-dev:ExportsOutputFnGetAttXTableAA0A2089ArnA2260F04/index/*",
      ),
    ).toBe(true);
  });

  test("the set allows the record-scoped agent code key of an imported bucket and no deeper or other prefix (CIT-759)", () => {
    const bucket =
      "Resource::citadel-backend-dev:ExportsOutputFnGetAttCodeBucketFF4C7AD6ArnE8FAACAF";
    expect(allowedByStackWideSet(`${bucket}/agents/*/*`)).toBe(true);
    expect(allowedByStackWideSet(`${bucket}/agents/*/x/*`)).toBe(false);
    expect(allowedByStackWideSet(`${bucket}/tools/*/*`)).toBe(false);
  });

  test("bin/app.ts registers AwsSolutionsChecks through AppliesToAwareChecks", () => {
    expect(appSource).toMatch(
      /new AppliesToAwareChecks\(\s*new AwsSolutionsChecks\(/,
    );
    expect(appSource).not.toMatch(/addPlugins\(\s*new AwsSolutionsChecks\(/);
  });

  test("bin/app.ts takes the stack-wide set from lib/nag-app-suppressions.ts", () => {
    expect(appSource).toMatch(/from "\.\.\/lib\/nag-app-suppressions"/);
    expect(appSource).not.toMatch(/const appLambdaSuppressions\s*=/);
  });
});
