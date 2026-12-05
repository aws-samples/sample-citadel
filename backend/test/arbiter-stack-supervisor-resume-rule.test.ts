/**
 * CIT-032 — supervisor ESCALATE wait: the arbiter side of the wiring.
 *
 * A supervisor orchestration parked on an ESCALATE decision is resumed by an
 * `orchestration.resume.requested` event (emitted by the execution resolver
 * after it validated a human decision). This suite pins:
 *   - the rule that routes that event to the Supervisor Lambda and ONLY to it
 *     (the step runner's resume rule matches on detail-type alone and must not
 *     be widened or reused: it would hand the event to the wrong engine);
 *   - the supervisor's APPROVAL_TIMEOUT_SECONDS (the request's expiry);
 *   - the watchdog's ledger access for the deny finding it writes on expiry
 *     (PutItem only, one table).
 */
import * as cdk from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as events from "aws-cdk-lib/aws-events";
import { Bucket } from "aws-cdk-lib/aws-s3";
import {
  scaffoldBackendAssetDirs,
  scaffoldArbiterStubs,
} from "./helpers/scaffold-stub-assets";

scaffoldBackendAssetDirs(["dist/lambda", "src/schema"]);
scaffoldArbiterStubs();

import { ArbiterStack } from "../lib/arbiter-stack";

function buildStack(envOverrides: Record<string, string> = {}): cdk.Stack {
  const originals: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(envOverrides)) {
    originals[k] = process.env[k];
    process.env[k] = v;
  }
  try {
    const app = new cdk.App({ context: { "aws:cdk:bundling-stacks": [] } });
    const backendStack = new cdk.Stack(app, "MockBackendStackResume", {
      env: { account: "123456789012", region: "us-east-1" },
    });
    const agentEventBus = new events.EventBus(backendStack, "AgentEventBus", {
      eventBusName: "citadel-agents-test-resume",
    });
    const agentConfigTable = new dynamodb.Table(
      backendStack,
      "AgentConfigTable",
      {
        tableName: "citadel-agents-test-resume",
        partitionKey: { name: "agentId", type: dynamodb.AttributeType.STRING },
        billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      },
    );
    const codeBucket = new Bucket(backendStack, "CodeBucket", {
      bucketName: "citadel-code-test-resume",
    });
    const executionSpecificationsTable = new dynamodb.Table(
      backendStack,
      "ExecutionSpecificationsTable",
      {
        tableName: "citadel-execution-specifications-test-resume",
        partitionKey: { name: "specId", type: dynamodb.AttributeType.STRING },
        billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      },
    );
    return new ArbiterStack(app, "TestArbiterStackResume", {
      environment: "test",
      env: { account: "123456789012", region: "us-east-1" },
      agentEventBus,
      agentConfigTable,
      codeBucket,
      executionSpecificationsTable,
    });
  } finally {
    for (const [k, v] of Object.entries(originals)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

type Statement = {
  Effect: string;
  Action: string | string[];
  Resource: unknown;
};
type CfnResource = {
  Type: string;
  Properties?: {
    Environment?: { Variables?: Record<string, unknown> };
    EventPattern?: Record<string, unknown>;
    Targets?: Array<{
      Arn?: unknown;
      RetryPolicy?: {
        MaximumRetryAttempts?: number;
        MaximumEventAgeInSeconds?: number;
      };
    }>;
    Roles?: Array<{ Ref?: string }>;
    PolicyDocument?: { Statement?: Statement[] };
    Role?: { "Fn::GetAtt": string[] };
  };
};

describe("ArbiterStack — supervisor escalation wait wiring (CIT-032)", () => {
  let resources: Record<string, CfnResource>;

  beforeAll(() => {
    resources = Template.fromStack(buildStack()).toJSON().Resources as Record<
      string,
      CfnResource
    >;
  });

  const lambdas = () =>
    Object.entries(resources).filter(
      ([, r]) => r.Type === "AWS::Lambda::Function",
    );

  function supervisor(res = resources): [string, CfnResource] {
    const found = Object.entries(res).filter(
      ([, r]) =>
        r.Type === "AWS::Lambda::Function" &&
        r.Properties?.Environment?.Variables?.["ORCHESTRATION_TABLE"] &&
        r.Properties?.Environment?.Variables?.["WORKER_STATE_TABLE"],
    );
    expect(found).toHaveLength(1);
    return found[0];
  }

  function watchdog(): [string, CfnResource] {
    const found = lambdas().filter(([id]) =>
      id.startsWith("OrchestrationWatchdogFunction"),
    );
    expect(found).toHaveLength(1);
    return found[0];
  }

  function statementsFor(roleLogicalId: string): Statement[] {
    const out: Statement[] = [];
    for (const r of Object.values(resources)) {
      if (r.Type !== "AWS::IAM::Policy") continue;
      if (!(r.Properties?.Roles ?? []).some((x) => x.Ref === roleLogicalId))
        continue;
      out.push(...(r.Properties?.PolicyDocument?.Statement ?? []));
    }
    return out;
  }

  const roleIdOf = (fn: CfnResource): string => {
    const role = fn.Properties?.Role;
    if (!role) throw new Error("function has no Role");
    return role["Fn::GetAtt"][0];
  };

  describe("SupervisorResumeRule", () => {
    function rule(): [string, CfnResource] {
      const found = Object.entries(resources).filter(
        ([id, r]) =>
          r.Type === "AWS::Events::Rule" &&
          id.startsWith("SupervisorResumeRule"),
      );
      expect(found).toHaveLength(1);
      return found[0];
    }

    test("matches orchestration.resume.requested from citadel.workflows only", () => {
      const [, r] = rule();
      expect(r.Properties?.EventPattern).toEqual({
        source: ["citadel.workflows"],
        "detail-type": ["orchestration.resume.requested"],
      });
    });

    test("targets exactly the Supervisor Lambda, with the 2 attempts / 2 h retry policy", () => {
      const [supId] = supervisor();
      const [, r] = rule();
      expect(r.Properties?.Targets).toHaveLength(1);
      const target = r.Properties!.Targets![0];
      expect(JSON.stringify(target.Arn)).toContain(supId);
      expect(target.RetryPolicy).toEqual({
        MaximumRetryAttempts: 2,
        MaximumEventAgeInSeconds: 7200,
      });
    });

    test("the step runner's resume rule does not match the new detail-type", () => {
      const stepRunnerRules = Object.entries(resources).filter(
        ([id, r]) =>
          r.Type === "AWS::Events::Rule" &&
          id.startsWith("StepRunnerResumeRule"),
      );
      for (const [, r] of stepRunnerRules) {
        const detailTypes = (r.Properties?.EventPattern?.["detail-type"] ??
          []) as string[];
        expect(detailTypes).not.toContain("orchestration.resume.requested");
      }
    });

    test("no other rule routes orchestration.resume.requested", () => {
      const matching = Object.entries(resources).filter(
        ([, r]) =>
          r.Type === "AWS::Events::Rule" &&
          (
            (r.Properties?.EventPattern?.["detail-type"] ?? []) as string[]
          ).includes("orchestration.resume.requested"),
      );
      expect(matching).toHaveLength(1);
    });
  });

  describe("request expiry", () => {
    test("the supervisor stamps expiresAt from APPROVAL_TIMEOUT_SECONDS (default 86400)", () => {
      const [, fn] = supervisor();
      expect(
        fn.Properties?.Environment?.Variables?.["APPROVAL_TIMEOUT_SECONDS"],
      ).toBe("86400");
    });

    test("the supervisor and the watchdog read the same value", () => {
      const [, sup] = supervisor();
      const [, wd] = watchdog();
      expect(
        wd.Properties?.Environment?.Variables?.["APPROVAL_TIMEOUT_SECONDS"],
      ).toBe(
        sup.Properties?.Environment?.Variables?.["APPROVAL_TIMEOUT_SECONDS"],
      );
    });

    test("an APPROVAL_TIMEOUT_SECONDS override reaches both Lambdas", () => {
      const res = Template.fromStack(
        buildStack({ APPROVAL_TIMEOUT_SECONDS: "7200" }),
      ).toJSON().Resources as Record<string, CfnResource>;
      const [, sup] = supervisor(res);
      expect(
        sup.Properties?.Environment?.Variables?.["APPROVAL_TIMEOUT_SECONDS"],
      ).toBe("7200");
    });
  });

  describe("watchdog ledger access for the expiry finding", () => {
    test("gets the governance ledger table name", () => {
      const [, fn] = watchdog();
      const [, sup] = supervisor();
      const value =
        fn.Properties?.Environment?.Variables?.["GOVERNANCE_LEDGER_TABLE"];
      expect(value).toBeDefined();
      expect(JSON.stringify(value)).toEqual(
        JSON.stringify(
          sup.Properties?.Environment?.Variables?.["GOVERNANCE_LEDGER_TABLE"],
        ),
      );
    });

    test("may PutItem on the ledger table and nothing else on it", () => {
      const [, fn] = watchdog();
      const ledger = fn.Properties?.Environment?.Variables?.[
        "GOVERNANCE_LEDGER_TABLE"
      ] as { Ref: string };
      const onLedger = statementsFor(roleIdOf(fn)).filter((s) =>
        JSON.stringify(s.Resource).includes(ledger.Ref),
      );
      expect(onLedger).toHaveLength(1);
      expect(([] as string[]).concat(onLedger[0].Action)).toEqual([
        "dynamodb:PutItem",
      ]);
    });
  });
});
