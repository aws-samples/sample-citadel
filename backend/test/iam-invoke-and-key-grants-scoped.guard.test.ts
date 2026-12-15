/**
 * CIT-689 synth guard.
 *
 * Two rules, derived from the synthesized templates (not from a list of known
 * statements), so a new grant that breaks either rule fails here:
 *
 *   1. No Allow statement for a `bedrock:Invoke*` or `bedrock-agentcore:Invoke*`
 *      action (or a `bedrock:*` / `bedrock-agentcore:*` action that covers
 *      them) may name Resource "*". The resource must be an ARN scoped to the
 *      account, a model family, or a runtime.
 *   2. No KMS key policy statement for a service principal may omit
 *      `aws:SourceAccount` or `aws:SourceArn`. Without one, any account's
 *      CloudWatch alarm or SNS topic can use the key through the service
 *      principal (confused deputy).
 *
 * Scope: BackendStack, RegistryStack, ServicesStack, GovernanceStack,
 * GatewayStack, TelemetryStack and ArbiterStack, wired as bin/app.ts wires them
 * (test/helpers/synth-all-stacks.ts). The frontend and edge stacks hold no
 * Bedrock grant and no service-principal key statement.
 *
 * The bite proofs at the bottom run the same scanners against hand-built
 * templates, so a green run against an unbitten scanner cannot pass unnoticed.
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

type Json = Record<string, unknown>;
type CfnTemplate = { Resources?: Record<string, Json> };

const toArray = (v: unknown): unknown[] =>
  v === undefined ? [] : Array.isArray(v) ? v : [v];

const INVOKE_ACTION = /^(bedrock|bedrock-agentcore):(\*|invoke[a-z0-9*]*)$/i;

interface Finding {
  where: string;
  detail: string;
}

/** Every IAM policy document in a template, with the resource it came from. */
function policyDocuments(
  template: CfnTemplate,
): Array<{ where: string; doc: Json }> {
  const out: Array<{ where: string; doc: Json }> = [];
  for (const [id, res] of Object.entries(template.Resources ?? {})) {
    const props = (res.Properties ?? {}) as Json;
    if (
      res.Type === "AWS::IAM::Policy" ||
      res.Type === "AWS::IAM::ManagedPolicy"
    ) {
      if (props.PolicyDocument) {
        out.push({ where: id, doc: props.PolicyDocument as Json });
      }
    }
    if (res.Type === "AWS::IAM::Role") {
      for (const p of toArray(props.Policies) as Json[]) {
        if (p.PolicyDocument) {
          out.push({ where: id, doc: p.PolicyDocument as Json });
        }
      }
    }
  }
  return out;
}

function findWildcardInvokeGrants(template: CfnTemplate): Finding[] {
  const findings: Finding[] = [];
  for (const { where, doc } of policyDocuments(template)) {
    for (const st of toArray(doc.Statement) as Json[]) {
      if (st.Effect !== "Allow") continue;
      const actions = toArray(st.Action).filter(
        (a): a is string => typeof a === "string" && INVOKE_ACTION.test(a),
      );
      if (actions.length === 0) continue;
      if (toArray(st.Resource).includes("*")) {
        findings.push({
          where,
          detail: `${actions.join(",")} on Resource "*"`,
        });
      }
    }
  }
  return findings;
}

const SOURCE_KEYS = ["aws:sourceaccount", "aws:sourcearn"];

function conditionNamesSourceKey(condition: unknown): boolean {
  if (!condition || typeof condition !== "object") return false;
  return Object.values(condition as Json).some(
    (operand) =>
      operand &&
      typeof operand === "object" &&
      Object.keys(operand as Json).some((k) =>
        SOURCE_KEYS.includes(k.toLowerCase()),
      ),
  );
}

function findUnconditionedServiceKeyStatements(
  template: CfnTemplate,
): Finding[] {
  const findings: Finding[] = [];
  for (const [id, res] of Object.entries(template.Resources ?? {})) {
    if (res.Type !== "AWS::KMS::Key") continue;
    const policy = ((res.Properties ?? {}) as Json).KeyPolicy as
      Json | undefined;
    for (const st of toArray(policy?.Statement) as Json[]) {
      const principal = st.Principal as Json | undefined;
      const services = toArray(principal?.Service);
      if (services.length === 0) continue;
      if (!conditionNamesSourceKey(st.Condition)) {
        findings.push({
          where: id,
          detail: `${services.join(",")} has no aws:SourceAccount or aws:SourceArn`,
        });
      }
    }
  }
  return findings;
}

describe("CIT-689 synth guard: Bedrock invoke grants and service-principal key statements", () => {
  let all: Record<string, CfnTemplate>;

  beforeAll(() => {
    const synthesized = synthAllStacks();
    all = {
      backend: synthesized.backend.toJSON() as CfnTemplate,
      ...Object.fromEntries(
        Object.entries(synthesized.templates).map(([k, t]) => [
          k,
          t.toJSON() as CfnTemplate,
        ]),
      ),
    };
  }, 240_000);

  test('no bedrock:Invoke* or bedrock-agentcore:Invoke* Allow statement names Resource "*"', () => {
    const findings = Object.entries(all).flatMap(([stack, t]) =>
      findWildcardInvokeGrants(t).map(
        (f) => `${stack}/${f.where}: ${f.detail}`,
      ),
    );
    expect(findings).toEqual([]);
  });

  test("every KMS key policy statement for a service principal carries aws:SourceAccount or aws:SourceArn", () => {
    const findings = Object.entries(all).flatMap(([stack, t]) =>
      findUnconditionedServiceKeyStatements(t).map(
        (f) => `${stack}/${f.where}: ${f.detail}`,
      ),
    );
    expect(findings).toEqual([]);
  });

  test("the scan sees the statements it is meant to police (not vacuous)", () => {
    const invokeStatements = Object.values(all)
      .flatMap((t) => policyDocuments(t))
      .flatMap(({ doc }) => toArray(doc.Statement) as Json[])
      .filter((st) =>
        toArray(st.Action).some(
          (a) => typeof a === "string" && INVOKE_ACTION.test(a),
        ),
      );
    expect(invokeStatements.length).toBeGreaterThanOrEqual(5);

    const serviceKeyStatements = Object.values(all)
      .flatMap((t) => Object.values(t.Resources ?? {}))
      .filter((r) => r.Type === "AWS::KMS::Key")
      .flatMap(
        (r) =>
          toArray(
            (((r.Properties ?? {}) as Json).KeyPolicy as Json | undefined)
              ?.Statement,
          ) as Json[],
      )
      .filter(
        (st) => toArray((st.Principal as Json | undefined)?.Service).length > 0,
      );
    expect(serviceKeyStatements.length).toBeGreaterThanOrEqual(2);
  });
});

/** IAM wildcard match: `*` is any run of characters (empty too), `?` is one. */
function iamGlobMatches(pattern: string, value: string): boolean {
  const source = pattern
    .split("")
    .map((c) =>
      c === "*"
        ? ".*"
        : c === "?"
          ? "."
          : c.replace(/[.+^${}()|[\]\\]/g, "\\$&"),
    )
    .join("");
  return new RegExp(`^${source}$`).test(value);
}

/** Allow statements of the role policies whose logical id starts with `idPrefix`. */
function allowStatements(template: CfnTemplate, idPrefix: string): Json[] {
  const out: Json[] = [];
  for (const [id, res] of Object.entries(template.Resources ?? {})) {
    if (res.Type !== "AWS::IAM::Policy" || !id.startsWith(idPrefix)) continue;
    const doc = ((res.Properties ?? {}) as Json).PolicyDocument as Json;
    for (const st of toArray(doc.Statement) as Json[]) {
      if (st.Effect === "Allow") out.push(st);
    }
  }
  return out;
}

const strings = (v: unknown): string[] =>
  toArray(v).filter((x): x is string => typeof x === "string");

describe("CIT-689 scoped grants keep what the handlers call", () => {
  const OTHER_ACCOUNT = "999999999999";
  let backend: CfnTemplate;
  let governance: CfnTemplate;
  let services: CfnTemplate;

  beforeAll(() => {
    const synthesized = synthAllStacks();
    backend = synthesized.backend.toJSON() as CfnTemplate;
    governance = synthesized.templates.governance.toJSON() as CfnTemplate;
    services = synthesized.templates.services.toJSON() as CfnTemplate;
  }, 240_000);

  /** The statements that name an action of the given service prefix. */
  const byActionPrefix = (statements: Json[], prefix: string): Json[] =>
    statements.filter((st) =>
      strings(st.Action).some((a) => a.toLowerCase().startsWith(prefix)),
    );

  test("agent-message handler may call InvokeAgentRuntime on runtimes of this account in any region, and nothing else in Bedrock", () => {
    const statements = allowStatements(
      backend,
      "AgentMessageHandlerFunctionServiceRole",
    );
    const bedrock = byActionPrefix(statements, "bedrock");
    expect(bedrock).toHaveLength(1);
    expect(strings(bedrock[0].Action)).toEqual([
      "bedrock-agentcore:InvokeAgentRuntime",
    ]);
    const resources = strings(bedrock[0].Resource);
    expect(resources).toEqual([
      `arn:aws:bedrock-agentcore:*:${ENV.account}:runtime/*`,
    ]);
    const matches = (arn: string) =>
      resources.some((r) => iamGlobMatches(r, arn));
    expect(
      matches(`arn:aws:bedrock-agentcore:eu-west-1:${ENV.account}:runtime/abc`),
    ).toBe(true);
    expect(
      matches(
        `arn:aws:bedrock-agentcore:eu-west-1:${ENV.account}:runtime/abc/runtime-endpoint/DEFAULT`,
      ),
    ).toBe(true);
    expect(
      matches(
        `arn:aws:bedrock-agentcore:eu-west-1:${OTHER_ACCOUNT}:runtime/abc`,
      ),
    ).toBe(false);
  });

  test("eval conversation worker may call InvokeAgentRuntime on runtimes of this account and region only", () => {
    const statements = allowStatements(
      governance,
      "EvalConversationWorkerFunctionServiceRole",
    );
    const agentcore = byActionPrefix(statements, "bedrock-agentcore");
    expect(agentcore).toHaveLength(1);
    expect(strings(agentcore[0].Action)).toEqual([
      "bedrock-agentcore:InvokeAgentRuntime",
    ]);
    const resources = strings(agentcore[0].Resource);
    expect(resources).toEqual([
      `arn:aws:bedrock-agentcore:${ENV.region}:${ENV.account}:runtime/*`,
    ]);
    const matches = (arn: string) =>
      resources.some((r) => iamGlobMatches(r, arn));
    expect(
      matches(
        `arn:aws:bedrock-agentcore:${ENV.region}:${ENV.account}:runtime/abc/runtime-endpoint/DEFAULT`,
      ),
    ).toBe(true);
    expect(
      matches(`arn:aws:bedrock-agentcore:eu-west-1:${ENV.account}:runtime/abc`),
    ).toBe(false);
    expect(
      matches(
        `arn:aws:bedrock-agentcore:${ENV.region}:${OTHER_ACCOUNT}:runtime/abc`,
      ),
    ).toBe(false);
  });

  test("intake runtime may call InvokeModel and InvokeModelWithResponseStream on Claude and Amazon models and on this account's inference profiles", () => {
    const statements = allowStatements(
      services,
      "AgentIntakeSingleRuntimeExecutionRole",
    );
    const invoke = statements.filter((st) =>
      strings(st.Action).includes("bedrock:InvokeModel"),
    );
    expect(invoke).toHaveLength(1);
    expect([...strings(invoke[0].Action)].sort()).toEqual([
      "bedrock:InvokeModel",
      "bedrock:InvokeModelWithResponseStream",
    ]);
    const resources = strings(invoke[0].Resource);
    expect([...resources].sort()).toEqual(
      [
        "arn:aws:bedrock:*::foundation-model/anthropic.claude-*",
        "arn:aws:bedrock:*::foundation-model/amazon.*",
        `arn:aws:bedrock:*:${ENV.account}:inference-profile/*`,
      ].sort(),
    );
    const matches = (arn: string) =>
      resources.some((r) => iamGlobMatches(r, arn));
    // Cross-region profile target in the profile's destination region.
    expect(
      matches(
        "arn:aws:bedrock:us-east-2::foundation-model/anthropic.claude-sonnet-5",
      ),
    ).toBe(true);
    // Global profile target: the foundation-model ARN has an empty region.
    expect(
      matches("arn:aws:bedrock:::foundation-model/anthropic.claude-sonnet-5"),
    ).toBe(true);
    expect(
      matches(
        `arn:aws:bedrock:${ENV.region}:${ENV.account}:inference-profile/global.anthropic.claude-sonnet-5`,
      ),
    ).toBe(true);
    expect(
      matches(
        `arn:aws:bedrock:${ENV.region}:${ENV.account}:inference-profile/us.anthropic.claude-sonnet-5`,
      ),
    ).toBe(true);
    // Refused: another vendor, another account's profile.
    expect(
      matches("arn:aws:bedrock:us-east-1::foundation-model/meta.llama3-70b"),
    ).toBe(false);
    expect(
      matches(
        `arn:aws:bedrock:${ENV.region}:${OTHER_ACCOUNT}:inference-profile/us.anthropic.claude-sonnet-5`,
      ),
    ).toBe(false);
  });

  test("the glob helper treats * as any run of characters, including none", () => {
    expect(iamGlobMatches("arn:aws:bedrock:*::x", "arn:aws:bedrock:::x")).toBe(
      true,
    );
    expect(iamGlobMatches("a*b", "axxb")).toBe(true);
    expect(iamGlobMatches("a*b", "axxc")).toBe(false);
    expect(iamGlobMatches("a.b", "axb")).toBe(false);
  });
});

describe("CIT-689 guard bite proofs", () => {
  const policy = (statement: Json): CfnTemplate => ({
    Resources: {
      P: {
        Type: "AWS::IAM::Policy",
        Properties: { PolicyDocument: { Statement: [statement] } },
      },
    },
  });
  const key = (statement: Json): CfnTemplate => ({
    Resources: {
      K: {
        Type: "AWS::KMS::Key",
        Properties: { KeyPolicy: { Statement: [statement] } },
      },
    },
  });

  test.each([
    ["bedrock:InvokeModel", "*"],
    ["bedrock:InvokeModelWithResponseStream", ["*"]],
    ["bedrock-agentcore:InvokeAgentRuntime", "*"],
    ["bedrock-agentcore:InvokeAgent", ["arn:aws:x", "*"]],
    ["bedrock:*", "*"],
  ])("flags %s on %j", (action, resource) => {
    expect(
      findWildcardInvokeGrants(
        policy({ Effect: "Allow", Action: action, Resource: resource }),
      ),
    ).toHaveLength(1);
  });

  test('accepts a scoped invoke grant and ignores an unrelated Resource "*" grant', () => {
    expect(
      findWildcardInvokeGrants(
        policy({
          Effect: "Allow",
          Action: ["bedrock:InvokeModel"],
          Resource: "arn:aws:bedrock:*::foundation-model/amazon.*",
        }),
      ),
    ).toEqual([]);
    expect(
      findWildcardInvokeGrants(
        policy({
          Effect: "Allow",
          Action: "bedrock:ListFoundationModels",
          Resource: "*",
        }),
      ),
    ).toEqual([]);
    expect(
      findWildcardInvokeGrants(
        policy({
          Effect: "Deny",
          Action: "bedrock:InvokeModel",
          Resource: "*",
        }),
      ),
    ).toEqual([]);
  });

  test("flags a service-principal key statement without a source condition", () => {
    expect(
      findUnconditionedServiceKeyStatements(
        key({
          Effect: "Allow",
          Principal: { Service: "sns.amazonaws.com" },
          Action: "kms:Decrypt",
          Resource: "*",
        }),
      ),
    ).toHaveLength(1);
    expect(
      findUnconditionedServiceKeyStatements(
        key({
          Effect: "Allow",
          Principal: { Service: "sns.amazonaws.com" },
          Action: "kms:Decrypt",
          Resource: "*",
          Condition: {
            StringEquals: { "kms:ViaService": "sns.us-east-1.amazonaws.com" },
          },
        }),
      ),
    ).toHaveLength(1);
  });

  test("accepts a service-principal statement with aws:SourceAccount or aws:SourceArn, and ignores AWS principals", () => {
    expect(
      findUnconditionedServiceKeyStatements(
        key({
          Effect: "Allow",
          Principal: { Service: "sns.amazonaws.com" },
          Action: "kms:Decrypt",
          Resource: "*",
          Condition: { StringEquals: { "aws:SourceAccount": "123456789012" } },
        }),
      ),
    ).toEqual([]);
    expect(
      findUnconditionedServiceKeyStatements(
        key({
          Effect: "Allow",
          Principal: { Service: "cloudwatch.amazonaws.com" },
          Action: "kms:Decrypt",
          Resource: "*",
          Condition: {
            ArnLike: { "aws:SourceArn": "arn:aws:cloudwatch:*:1:alarm:*" },
          },
        }),
      ),
    ).toEqual([]);
    expect(
      findUnconditionedServiceKeyStatements(
        key({
          Effect: "Allow",
          Principal: { AWS: "arn:aws:iam::123456789012:root" },
          Action: "kms:*",
          Resource: "*",
        }),
      ),
    ).toEqual([]);
  });
});
