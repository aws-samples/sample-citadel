/**
 * Structural guard: EVERY CloudWatch alarm description must link to its
 * section in docs/RUNBOOKS.md, and the linked anchor must exist.
 *
 * Synthesizes the same alarm-bearing stacks as every-alarm-has-action.test.ts
 * (backend/projects/arbiter). Governance and telemetry alarms are covered by
 * a source-level check. A bite proof (bottom) shows the assertion fires on a
 * missing or dangling link.
 */
import * as fs from "fs";
import * as path from "path";
import * as cdk from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import * as cloudwatch from "aws-cdk-lib/aws-cloudwatch";
import {
  scaffoldBackendAssetDirs,
  scaffoldArbiterStubs,
} from "./helpers/scaffold-stub-assets";

scaffoldBackendAssetDirs(["dist/lambda", "src/schema"]);
scaffoldArbiterStubs();

import { BackendStack } from "../lib/backend-stack";
import { ProjectsStack } from "../lib/projects-stack";
import { ArbiterStack } from "../lib/arbiter-stack";
import { describeAlarm, runbookAnchor } from "../lib/runbook-links";

type AlarmResource = { Type: string; Properties?: Record<string, unknown> };

const RUNBOOKS_PATH = path.join(__dirname, "..", "..", "docs", "RUNBOOKS.md");

/** Anchors declared in docs/RUNBOOKS.md as `<a id="..."></a>`. */
const documentedAnchors: Set<string> = new Set(
  [...fs.readFileSync(RUNBOOKS_PATH, "utf8").matchAll(/<a id="([^"]+)">/g)].map(
    (m) => m[1],
  ),
);

/**
 * Returns "<logicalId>: <problem>" for every AWS::CloudWatch::Alarm whose
 * AlarmDescription lacks a RUNBOOKS.md link or links to an undocumented
 * anchor. Shared by the structural guard and the bite proof.
 */
function findRunbookProblems(
  resources: Record<string, AlarmResource>,
): string[] {
  const out: string[] = [];
  for (const [logicalId, resource] of Object.entries(resources)) {
    if (resource.Type !== "AWS::CloudWatch::Alarm") continue;
    const description = JSON.stringify(
      resource.Properties?.AlarmDescription ?? "",
    );
    const match = description.match(/RUNBOOKS\.md#([a-z0-9-]+)/);
    if (!match) {
      out.push(`${logicalId}: no RUNBOOKS.md link`);
    } else if (!documentedAnchors.has(match[1])) {
      out.push(`${logicalId}: anchor "${match[1]}" not in docs/RUNBOOKS.md`);
    }
  }
  return out;
}

test("docs/RUNBOOKS.md declares anchors", () => {
  expect(documentedAnchors.size).toBeGreaterThan(0);
});

describe("every CloudWatch alarm links to an existing runbook section", () => {
  let backendTemplate: Template;
  let projectsTemplate: Template;
  let arbiterTemplate: Template;

  beforeAll(() => {
    // Disable Docker bundling of the arbiter's PythonFunctions so the suite
    // runs without a container runtime (same context flag the arbiter-stack
    // tests use).
    const app = new cdk.App({
      context: { "aws:cdk:bundling-stacks": [] },
    });
    const env = { account: "123456789012", region: "us-east-1" };

    const backend = new BackendStack(app, "citadel-backend-test", {
      environment: "test",
      env,
    });

    const projects = new ProjectsStack(app, "citadel-projects-test", {
      environment: "test",
      env,
      appSyncApi: backend.appSyncApi,
      agentEventBus: backend.agentEventBus,
      projectsTable: backend.projectsTable,
      conversationsTable: backend.conversationsTable,
      agentStatusTable: backend.agentStatusTable,
      documentBucket: backend.documentBucket,
      idempotencyTable: backend.idempotencyTable,
      adrsTable: backend.adrsTable,
      executionSpecificationsTable: backend.executionSpecificationsTable,
      agentDesignAssessmentsTable: backend.agentDesignAssessmentsTable,
      userPool: backend.userPool,
      alarmTopic: backend.alarmTopic,
      userOrgMembershipTable: backend.userOrgMembershipTable,
      organisationTable: backend.organisationTable,
    });

    const arbiter = new ArbiterStack(app, "citadel-arbiter-test", {
      environment: "test",
      env,
      agentEventBus: backend.agentEventBus,
      agentConfigTable: backend.agentConfigTable,
      codeBucket: backend.codeBucket,
      workflowsTable: backend.workflowsTable,
      executionsTable: backend.executionsTable,
      fanoutFunction: backend.workflowProgressFanoutFunction,
      appSyncEndpoint: backend.appSyncApi.graphqlUrl,
      appsTable: backend.appsTable,
      executionSpecificationsTable: backend.executionSpecificationsTable,
      alarmTopic: backend.alarmTopic,
    });

    backendTemplate = Template.fromStack(backend);
    projectsTemplate = Template.fromStack(projects);
    arbiterTemplate = Template.fromStack(arbiter);
  });

  test("BackendStack: every alarm links to a documented runbook anchor", () => {
    backendTemplate.resourceCountIs("AWS::CloudWatch::Alarm", 12);
    expect(findRunbookProblems(backendTemplate.toJSON().Resources)).toEqual([]);
  });

  test("ProjectsStack: every alarm links to a documented runbook anchor", () => {
    projectsTemplate.resourceCountIs("AWS::CloudWatch::Alarm", 2);
    expect(findRunbookProblems(projectsTemplate.toJSON().Resources)).toEqual(
      [],
    );
  });

  test("ArbiterStack: every alarm links to a documented runbook anchor", () => {
    arbiterTemplate.resourceCountIs("AWS::CloudWatch::Alarm", 15);
    expect(findRunbookProblems(arbiterTemplate.toJSON().Resources)).toEqual([]);
  });
});

describe("source guard: governance and telemetry alarms are routed through describeAlarm", () => {
  // GovernanceStack and TelemetryStack need many cross-stack props to
  // synthesize, so their alarms are checked at the source level: every
  // `alarmDescription:` in lib/*.ts must be a describeAlarm(...) call.
  const libDir = path.join(__dirname, "..", "lib");
  const stackFiles = fs
    .readdirSync(libDir)
    .filter((f) => f.endsWith(".ts") && f !== "runbook-links.ts");

  test.each(stackFiles)("%s: no raw alarmDescription", (file) => {
    const text = fs.readFileSync(path.join(libDir, file), "utf8");
    const raw = [
      ...text.matchAll(/alarmDescription:\s*(?!\s|describeAlarm\()/g),
    ];
    expect(raw.length).toBe(0);
  });

  test("the guarded stacks contain the expected number of describeAlarm sites", () => {
    const count = (file: string) =>
      (
        fs
          .readFileSync(path.join(libDir, file), "utf8")
          .match(/alarmDescription:\s*describeAlarm\(/g) ?? []
      ).length;
    expect(count("governance-stack.ts")).toBe(2);
    // 13 alarms, plus the one site shared by the four SLO composite alarms
    // (a loop over lib/slo-subsystems.ts).
    expect(count("telemetry-stack.ts")).toBe(14);
  });
});

describe("bite proof: the runbook assertion fires when the link is missing or dangling", () => {
  function synthOneAlarm(description: string): Record<string, AlarmResource> {
    const app = new cdk.App();
    const stack = new cdk.Stack(app, "BiteStack", {
      env: { account: "123456789012", region: "us-east-1" },
    });
    new cloudwatch.Alarm(stack, "BiteAlarm", {
      alarmName: "citadel-bite-test",
      alarmDescription: description,
      metric: new cloudwatch.Metric({
        namespace: "Citadel/Test",
        metricName: "X",
        period: cdk.Duration.minutes(5),
        statistic: "Sum",
      }),
      threshold: 1,
      evaluationPeriods: 1,
      comparisonOperator:
        cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    return Template.fromStack(stack).toJSON().Resources;
  }

  test("RED: a description without a runbook link IS flagged", () => {
    const flagged = findRunbookProblems(
      synthOneAlarm("Lambda error rate exceeded threshold"),
    );
    expect(flagged.length).toBe(1);
    expect(() => expect(flagged).toEqual([])).toThrow();
  });

  test("RED: a link to an anchor that is not in the document IS flagged", () => {
    const flagged = findRunbookProblems(
      synthOneAlarm("x Runbook: docs/RUNBOOKS.md#citadel-no-such-section"),
    );
    expect(flagged.length).toBe(1);
  });

  test("GREEN: a description linking to a real anchor is not flagged", () => {
    const anchor = [...documentedAnchors][0];
    expect(
      findRunbookProblems(synthOneAlarm(describeAlarm("x", anchor))),
    ).toEqual([]);
  });
});

describe("runbook-links helpers", () => {
  test("runbookAnchor lower-cases and kebab-cases the alarm name", () => {
    expect(runbookAnchor("citadel-ProjectResolver-errors")).toBe(
      "citadel-projectresolver-errors",
    );
    expect(runbookAnchor("citadel step_runner errors")).toBe(
      "citadel-step-runner-errors",
    );
  });

  test("describeAlarm appends the runbook link and keeps the text", () => {
    expect(describeAlarm("Boom.", "citadel-appsync-4xx")).toBe(
      "Boom. Runbook: docs/RUNBOOKS.md#citadel-appsync-4xx",
    );
  });
});
