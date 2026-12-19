/**
 * CIT-879: every subscription gate fails closed when its resolver errors.
 *
 * A subscription gate is a Lambda resolver that throws to deny (the connect
 * time authorizers). A resolver with no request template runs as an AppSync
 * direct Lambda resolver, and a custom response template then replaces the
 * documented default, `#if($ctx.error) $util.error(...) #end`. A response
 * template without an error branch can deliver the subscription when the
 * function throws. Two guards:
 *
 *   1. Across the synthesized backend, projects, registry and governance
 *      stacks, every AWS::AppSync::Resolver on Subscription has a request
 *      template (the 2017-02-28 mode of the sibling gates) or a response
 *      template that contains `$ctx.error`.
 *   2. The two backend gates (onWorkflowProgress, onAppStatusChange) start
 *      their response template with the error branch, so no filter is
 *      registered and no result is emitted when the resolver errored, and
 *      the template is otherwise the one that shipped before (who may
 *      subscribe is unchanged).
 *
 * The spec of the template text is the template's own: a test cannot run
 * AppSync, so the order of the statements is what is pinned.
 */
import * as cdk from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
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

import { BackendStack } from "../lib/backend-stack";
import { ProjectsStack } from "../lib/projects-stack";
import { USER_SUB_INVALIDATION_FILTER_VTL } from "../lib/subscription-invalidation";
import { ENV, synthAllStacks } from "./helpers/synth-all-stacks";

jest.setTimeout(240000);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

interface SubscriptionResolver {
  stack: string;
  field: string;
  request: string | undefined;
  response: string;
}

const BACKEND_GATE_FIELDS = ["onWorkflowProgress", "onAppStatusChange"];

/** Render a template property (string or Fn::Join) as plain text. */
function text(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  return JSON.stringify(value);
}

function subscriptionResolvers(
  stack: string,
  template: Template,
): SubscriptionResolver[] {
  const found = template.findResources("AWS::AppSync::Resolver", {
    Properties: { TypeName: "Subscription" },
  }) as Record<string, Json>;
  return Object.values(found).map((r) => ({
    stack,
    field: r.Properties.FieldName as string,
    request:
      r.Properties.RequestMappingTemplate === undefined
        ? undefined
        : text(r.Properties.RequestMappingTemplate),
    response: text(r.Properties.ResponseMappingTemplate),
  }));
}

/** A resolver that cannot deliver data when its function errored. */
function failsClosed(r: SubscriptionResolver): boolean {
  return r.request !== undefined || r.response.includes("$ctx.error");
}

let all: SubscriptionResolver[];

beforeAll(() => {
  const synthed = synthAllStacks();
  all = [
    ...subscriptionResolvers("backend", synthed.backend),
    ...Object.entries(synthed.templates).flatMap(([name, t]) =>
      subscriptionResolvers(name, t),
    ),
  ];

  // ProjectsStack is not part of synthAllStacks; wire it as bin/app.ts does.
  const app = new cdk.App({ context: { "aws:cdk:bundling-stacks": [] } });
  const env = { account: ENV.account, region: ENV.region };
  const backend = new BackendStack(app, "GateBackend", {
    environment: "test",
    env,
  });
  const projects = new ProjectsStack(app, "GateProjects", {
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
  all.push(...subscriptionResolvers("projects", Template.fromStack(projects)));
});

describe("subscription gates fail closed (CIT-879)", () => {
  test("finds the gates of every stack that owns one", () => {
    const stacks = new Set(all.map((r) => r.stack));
    expect(stacks).toEqual(
      new Set(["backend", "projects", "registry", "governance"]),
    );
    const fields = all.map((r) => r.field);
    for (const f of BACKEND_GATE_FIELDS) expect(fields).toContain(f);
    expect(all.length).toBeGreaterThanOrEqual(11);
  });

  test("every Subscription resolver has a request template or a $ctx.error branch", () => {
    const open = all
      .filter((r) => !failsClosed(r))
      .map((r) => `${r.stack}:${r.field}`)
      .sort();
    expect(open).toEqual([]);
  });

  describe.each(BACKEND_GATE_FIELDS)("backend gate %s", (field) => {
    function gate(): SubscriptionResolver {
      const hit = all.find((r) => r.stack === "backend" && r.field === field);
      if (!hit) throw new Error(`no backend resolver for ${field}`);
      return hit;
    }

    test("is a direct Lambda resolver (no request template), so the error branch is its only guard", () => {
      expect(gate().request).toBeUndefined();
    });

    test("the response template starts with the $ctx.error branch that raises", () => {
      const body = gate().response.replace(/^\s+/, "");
      expect(body).toMatch(
        /^#if\(\$ctx\.error\)\s*\$util\.error\(\$ctx\.error\.message, \$ctx\.error\.type\)\s*#end/,
      );
    });

    test("nothing is registered or emitted before the error branch", () => {
      const body = gate().response;
      const raise = body.indexOf("$util.error(");
      expect(raise).toBeGreaterThanOrEqual(0);
      expect(
        body.indexOf("$extensions.setSubscriptionInvalidationFilter("),
      ).toBeGreaterThan(raise);
      expect(body.indexOf("$util.toJson($ctx.result)")).toBeGreaterThan(raise);
    });

    test("without the error branch the template is the one that shipped, so who may subscribe is unchanged", () => {
      const withoutBranch = gate()
        .response.replace(
          /#if\(\$ctx\.error\)\s*\$util\.error\(\$ctx\.error\.message, \$ctx\.error\.type\)\s*#end/,
          "",
        )
        .trim();
      expect(withoutBranch).toBe(
        `${USER_SUB_INVALIDATION_FILTER_VTL}\n$util.toJson($ctx.result)`,
      );
    });
  });
});
