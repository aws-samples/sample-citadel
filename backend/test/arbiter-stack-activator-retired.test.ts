/**
 * CIT-686 (decision 34441a33): the `agent.activate` EventBridge path is
 * retired. Activation goes through the GraphQL mutations only.
 *
 * Why: the activator took the organisation from the event it was checking,
 * and any function allowed to PutEvents on the agent bus could publish
 * source `agent.activate` (no events:source condition, no bus policy). The
 * only producer, the admin CLI, sent no orgId, so every CLI call was refused.
 *
 * These tests pin three things:
 *   1. the synthesised arbiter stack has no activator function, no rule that
 *      matches source `agent.activate`, and nothing that targets the activator;
 *   2. the activator module and its CLI are gone from the tree;
 *   3. no source file publishes or consumes source `agent.activate`.
 */
import * as fs from "fs";
import * as path from "path";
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

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const RETIRED_SOURCE = "agent.activate";
// `agent.activated` (past tense, a detail-type constant in events.ts) is a
// different name that starts with the same letters, so match the whole word.
const RETIRED_SOURCE_RE = /agent\.activate(?![A-Za-z0-9_])/;

function buildTemplate(): Template {
  const app = new cdk.App({ context: { "aws:cdk:bundling-stacks": [] } });
  const backendStack = new cdk.Stack(app, "MockBackendStackActivatorRetired", {
    env: { account: "123456789012", region: "us-east-1" },
  });
  const agentEventBus = new events.EventBus(backendStack, "AgentEventBus", {
    eventBusName: "citadel-agents-test-ar",
  });
  const agentConfigTable = new dynamodb.Table(
    backendStack,
    "AgentConfigTable",
    {
      tableName: "citadel-agents-test-ar",
      partitionKey: { name: "agentId", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    },
  );
  const codeBucket = new Bucket(backendStack, "CodeBucket", {
    bucketName: "citadel-code-test-ar",
  });
  const executionSpecificationsTable = new dynamodb.Table(
    backendStack,
    "ExecutionSpecificationsTable",
    {
      tableName: "citadel-execution-specifications-test-ar",
      partitionKey: { name: "specId", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    },
  );
  return Template.fromStack(
    new ArbiterStack(app, "TestArbiterStackActivatorRetired", {
      environment: "test",
      env: { account: "123456789012", region: "us-east-1" },
      agentEventBus,
      agentConfigTable,
      codeBucket,
      executionSpecificationsTable,
    }),
  );
}

describe("CIT-686: arbiter stack no longer deploys the agent.activate path", () => {
  let json: { Resources: Record<string, { Type: string; Properties?: any }> };

  beforeAll(() => {
    json = buildTemplate().toJSON();
  });

  test("no Lambda function has an Activator logical id", () => {
    const ids = Object.entries(json.Resources)
      .filter(([, r]) => r.Type === "AWS::Lambda::Function")
      .map(([id]) => id)
      .filter((id) => id.startsWith("ActivatorAgent"));
    expect(ids).toEqual([]);
  });

  test("no resource of any type carries an Activator or AgentActivate logical id", () => {
    const ids = Object.keys(json.Resources).filter(
      (id) => id.startsWith("ActivatorAgent") || id.startsWith("AgentActivate"),
    );
    expect(ids).toEqual([]);
  });

  test("no EventBridge rule matches source agent.activate", () => {
    const matching = Object.entries(json.Resources)
      .filter(([, r]) => r.Type === "AWS::Events::Rule")
      .filter(([, r]) =>
        (r.Properties?.EventPattern?.source ?? []).includes(RETIRED_SOURCE),
      )
      .map(([id]) => id);
    expect(matching).toEqual([]);
  });

  test("the synthesised template never mentions the retired source", () => {
    expect(JSON.stringify(json)).not.toMatch(RETIRED_SOURCE_RE);
  });

  test("the shared arbiter DLQ is still wired to the functions that remain", () => {
    // Near miss: removing one consumer must not drop the shared queue.
    const queues = Object.values(json.Resources).filter(
      (r) =>
        r.Type === "AWS::SQS::Queue" &&
        r.Properties?.QueueName === "citadel-arbiter-async-dlq-test",
    );
    expect(queues).toHaveLength(1);
  });
});

describe("CIT-686: the activator module and its CLI are gone", () => {
  test.each(["arbiter/activator", "arbiter/activator/admin_cli.py"])(
    "%s does not exist",
    (rel) => {
      expect(fs.existsSync(path.join(REPO_ROOT, rel))).toBe(false);
    },
  );
});

describe("CIT-686: nothing publishes or consumes source agent.activate", () => {
  const SCAN_ROOTS = [
    "backend/lib",
    "backend/src",
    "backend/bin",
    "arbiter",
    "service",
    "scripts",
  ];
  const SKIP_DIRS = new Set([
    "node_modules",
    "dist",
    "cdk.out",
    "__pycache__",
    ".git",
  ]);
  const EXTS = new Set([
    ".ts",
    ".tsx",
    ".js",
    ".mjs",
    ".py",
    ".json",
    ".yml",
    ".yaml",
    ".sh",
  ]);
  const SELF = path.relative(REPO_ROOT, __filename);

  function walk(dir: string, out: string[]): void {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (SKIP_DIRS.has(e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full, out);
      else if (EXTS.has(path.extname(e.name))) out.push(full);
    }
  }

  test("no source file names the retired event source", () => {
    const files: string[] = [];
    for (const root of SCAN_ROOTS) walk(path.join(REPO_ROOT, root), files);
    const offenders = files
      .filter((f) => path.relative(REPO_ROOT, f) !== SELF)
      .filter((f) => RETIRED_SOURCE_RE.test(fs.readFileSync(f, "utf-8")))
      .map((f) => path.relative(REPO_ROOT, f));
    expect(offenders).toEqual([]);
  });

  test("near miss: the agent.activated detail-type constant is untouched", () => {
    expect(RETIRED_SOURCE_RE.test("agent.activated")).toBe(false);
    expect(RETIRED_SOURCE_RE.test('Source: "agent.activate",')).toBe(true);
    const eventsTs = fs.readFileSync(
      path.join(REPO_ROOT, "backend/src/utils/events.ts"),
      "utf-8",
    );
    expect(eventsTs).toContain('AGENT_ACTIVATED: "agent.activated"');
  });
});
