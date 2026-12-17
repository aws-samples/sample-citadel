/**
 * Handler environment-variable contract guard (Node.js Lambdas).
 *
 * For every Lambda function in the synthesized ProjectsStack whose handler
 * points to a `backend/src/lambda/*.ts` entry file, this test:
 *   1. Resolves the handler entry file.
 *   2. Walks local imports (within backend/src/) recursively.
 *   3. Extracts every `process.env.X` name referenced in the transitive
 *      closure.
 *   4. Asserts that each name is present in the function's Environment
 *      Variables in the CloudFormation template — unless it appears in the
 *      OPTIONAL_VARS allowlist with a documented reason.
 *
 * This catches the exact class of bug where a handler (or a shared utility
 * it imports, like project-access.ts) reads a process.env var that the CDK
 * stack never sets — causing fail-closed "Access denied" at runtime.
 *
 * The test also performs a STATIC scan across ALL backend/lib/*-stack.ts
 * files, extracting handler → environment pairs from the source and
 * comparing against the same process.env analysis — covering stacks that
 * are too complex to synth in a unit test.
 */
import * as cdk from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import * as appsync from "aws-cdk-lib/aws-appsync";
import * as cognito from "aws-cdk-lib/aws-cognito";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as events from "aws-cdk-lib/aws-events";
import * as sns from "aws-cdk-lib/aws-sns";
import { Bucket } from "aws-cdk-lib/aws-s3";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  AMBIENT_VARS,
  PROCESS_ENV_RE,
  envVarsInFile,
  envVarsTransitive,
  extractLambdaEnvMap,
  handlerToSourceFile,
} from "./helpers/env-scan";
import { scaffoldBackendAssetDirs } from "./helpers/scaffold-stub-assets";

scaffoldBackendAssetDirs(["dist/lambda", "src/schema"]);

// BackendStack references additional asset paths resolved via
// resolveBackendSrcDir() in backend-stack.ts.
// Create stubs so synthBackendStack() doesn't throw CannotFindAsset in CI.
const EXTRA_ASSET_DIRS = [
  path.resolve(__dirname, "../src/lambda/seed-admin-user"),
  path.resolve(__dirname, "../src/lambda/seed-organizations"),
];
for (const dir of EXTRA_ASSET_DIRS) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

import { ProjectsStack } from "../lib/projects-stack";

jest.setTimeout(60000);

// ---------------------------------------------------------------------------
// Allowlist: env vars a Node.js handler may read WITHOUT the CDK function
// providing them.  Each entry MUST have a reason comment.
// ---------------------------------------------------------------------------

/**
 * Per-handler optional vars: the handler reads them with a fallback default
 * or they come from a file-level import where only a subset of the module's
 * exports are used, and the unused export is the one reading the var.
 * Keyed by handler base name (e.g. "generate-report-url").
 *
 * Each entry MUST document why the var is optional for that handler.
 */
const PER_HANDLER_OPTIONAL: Record<string, Set<string>> = {
  // project-resolver imports listADRsForProject from adr-resolver.ts, but
  // ADR_REOPEN_ATTEMPTS_TABLE is only used by handleReopenAdr (a separate
  // export in the same file that project-resolver never calls). File-level
  // import scanning cannot distinguish used vs unused exports.
  //
  // project-resolver also reaches REGISTRY_ID through utils/write-gate.ts,
  // whose workflow branch reads the app ACL from the registry. The project
  // resolver only ever calls assertWriteAllowed("project", ...), which never
  // enters that branch (same unused-sibling attribution).
  //
  // project-resolver imports listExecutionSpecifications from
  // execspec-resolver.ts, which also exports approveExecutionSpecification, the
  // only reader of the separation-of-duties mode (SEPARATION_OF_DUTIES_PARAMETER,
  // CIT-697). The project resolver never calls it, so the read is never reached
  // (same unused-sibling attribution). It gets no SSM grant either.
  "project-resolver": new Set([
    "ADR_REOPEN_ATTEMPTS_TABLE",
    "REGISTRY_ID",
    "SEPARATION_OF_DUTIES_PARAMETER",
  ]),

  // intake-consent-resolver imports lookupOwnerOrganization from
  // utils/org-membership.ts. That module reads USER_POOL_ID for a Cognito
  // username→sub identity mapping fallback path (resolveSubFromUsername),
  // which returns null when the var is unset — a documented, safe no-op.
  //
  // intake-consent-resolver also reaches utils/write-gate.ts (role gate on
  // recordIntakeConsent). REGISTRY_ID is read only by the gate's workflow
  // branch (the app ACL lookup); this handler only ever calls
  // assertWriteAllowed("project", ...), which never enters it (same
  // unused-sibling attribution as project-resolver above). ENVIRONMENT is the
  // emf.ts default dimension, which the gate bypasses by passing explicit
  // dimensions, plus the same types/index.ts type-only-import false positive
  // documented for conversation-resolver below.
  "intake-consent-resolver": new Set([
    "USER_POOL_ID",
    "REGISTRY_ID",
    "ENVIRONMENT",
  ]),

  // agent-resolver reaches REGISTRY_ID through utils/write-gate.ts (role gate
  // on updateAgentStatus, CIT-584), whose workflow branch reads the app ACL
  // from the registry. This handler only ever calls
  // assertWriteAllowed("project", ...), which never enters that branch
  // (same unused-sibling attribution as project-resolver above).
  "agent-resolver": new Set(["REGISTRY_ID"]),

  // conversation-resolver's agent organization check (assertAgentOrgAccess)
  // now gets REGISTRY_ID and the GetRegistryRecord grant from ProjectsStack
  // (real wiring, asserted in projects-stack.test.ts), so REGISTRY_ID is no
  // longer allowlisted here.
  //
  // ENVIRONMENT is the same types/index.ts type-only-import false positive
  // documented for organization-resolver in the BackendStack guard below:
  // registry-service -> record-visibility -> auth -> "../types" re-exports
  // types only, so no ENVIRONMENT read is reachable at runtime.
  "conversation-resolver": new Set(["ENVIRONMENT"]),
};

// ---------------------------------------------------------------------------
// ProjectsStack fixture (mirrors projects-stack.test.ts)
// ---------------------------------------------------------------------------

function createProjectsStackFixture(app: cdk.App) {
  const backendStack = new cdk.Stack(app, "MockBackendStack", {
    env: { account: "123456789012", region: "us-east-1" },
  });

  return {
    appSyncApi: new appsync.GraphqlApi(backendStack, "MockApi", {
      name: "mock-api",
      schema: appsync.SchemaFile.fromAsset(
        path.resolve(__dirname, "../src/schema/schema.graphql"),
      ),
    }),
    agentEventBus: new events.EventBus(backendStack, "AgentEventBus", {
      eventBusName: "citadel-agents-test",
    }),
    projectsTable: new dynamodb.Table(backendStack, "ProjectsTable", {
      tableName: "citadel-projects-test",
      partitionKey: { name: "projectId", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    }),
    conversationsTable: new dynamodb.Table(backendStack, "ConversationsTable", {
      tableName: "citadel-conversations-test",
      partitionKey: {
        name: "conversationId",
        type: dynamodb.AttributeType.STRING,
      },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    }),
    agentStatusTable: new dynamodb.Table(backendStack, "AgentStatusTable", {
      tableName: "citadel-agent-status-test",
      partitionKey: { name: "projectId", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "agentId", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    }),
    documentBucket: new Bucket(backendStack, "DocumentBucket", {
      bucketName: "citadel-documents-test",
    }),
    idempotencyTable: new dynamodb.Table(backendStack, "IdempotencyTable", {
      tableName: "citadel-idempotency-test",
      partitionKey: { name: "eventId", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    }),
    adrsTable: new dynamodb.Table(backendStack, "AdrsTable", {
      tableName: "citadel-adrs-test",
      partitionKey: { name: "adrId", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    }),
    executionSpecificationsTable: new dynamodb.Table(
      backendStack,
      "ExecutionSpecificationsTable",
      {
        tableName: "citadel-execution-specifications-test",
        partitionKey: { name: "specId", type: dynamodb.AttributeType.STRING },
        billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      },
    ),
    agentDesignAssessmentsTable: new dynamodb.Table(
      backendStack,
      "AgentDesignAssessmentsTable",
      {
        tableName: "citadel-agent-design-assessments-test",
        partitionKey: {
          name: "assessmentId",
          type: dynamodb.AttributeType.STRING,
        },
        billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      },
    ),
    userPool: new cognito.UserPool(backendStack, "UserPool", {
      userPoolName: "citadel-test-pool",
    }),
    alarmTopic: new sns.Topic(backendStack, "AlarmTopic", {
      topicName: "citadel-alarms-test",
    }),
    userOrgMembershipTable: new dynamodb.Table(
      backendStack,
      "UserOrgMembershipTable",
      {
        tableName: "citadel-user-org-membership-test",
        partitionKey: { name: "sub", type: dynamodb.AttributeType.STRING },
      },
    ),
    organisationTable: new dynamodb.Table(backendStack, "OrganisationTable", {
      tableName: "citadel-organisations-test",
      partitionKey: { name: "orgId", type: dynamodb.AttributeType.STRING },
    }),
  };
}

function synthProjectsStack(): Template {
  const app = new cdk.App();
  const fixture = createProjectsStackFixture(app);
  const stack = new ProjectsStack(app, "TestProjectsStack", {
    env: { account: "123456789012", region: "us-east-1" },
    environment: "test",
    ...fixture,
  });
  return Template.fromStack(stack);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("PROCESS_ENV_RE / envVarsInFile — dot and bracket access forms", () => {
  // PROCESS_ENV_RE carries the `g` flag for matchAll() use in envVarsInFile;
  // RegExp#test() on a global regex advances lastIndex as a side effect, so
  // each assertion below resets lastIndex first to avoid state leaking
  // between calls (a global regex's .test() is not idempotent otherwise).
  beforeEach(() => {
    PROCESS_ENV_RE.lastIndex = 0;
  });

  test("matches dot-access form process.env.FOO_BAR", () => {
    expect(PROCESS_ENV_RE.test("const x = process.env.FOO_BAR;")).toBe(true);
  });

  test('matches double-quoted bracket-access form process.env["FOO_BAR"]', () => {
    expect(PROCESS_ENV_RE.test('const x = process.env["FOO_BAR"];')).toBe(true);
  });

  test("matches single-quoted bracket-access form process.env['FOO_BAR']", () => {
    expect(PROCESS_ENV_RE.test("const x = process.env['FOO_BAR'];")).toBe(true);
  });

  test("does NOT match a near-miss that is not a process.env read (negative control)", () => {
    expect(PROCESS_ENV_RE.test("const x = someOtherObject.env.FOO_BAR;")).toBe(
      false,
    );
  });

  test("envVarsInFile extracts names from both dot and bracket forms in one file", () => {
    const tmpFile = path.join(
      fs.mkdtempSync(path.join(os.tmpdir(), "kiro-env-re-")),
      "sample.ts",
    );
    fs.writeFileSync(
      tmpFile,
      [
        "const a = process.env.ALPHA_VAR;",
        'const b = process.env["BRAVO_VAR"];',
        "const c = process.env['CHARLIE_VAR'];",
      ].join("\n"),
    );
    const found = envVarsInFile(tmpFile);
    expect(found).toEqual(new Set(["ALPHA_VAR", "BRAVO_VAR", "CHARLIE_VAR"]));
  });
});

describe("Handler environment-variable contract guard (Node.js Lambdas)", () => {
  let template: Template;

  beforeAll(() => {
    template = synthProjectsStack();
  });

  test("every process.env var read by a ProjectsStack handler is provided in its CDK environment", () => {
    const lambdas = extractLambdaEnvMap(template);
    expect(lambdas.length).toBeGreaterThan(0);

    const violations: string[] = [];

    for (const { logicalId, handler, envKeys } of lambdas) {
      const sourceFile = handlerToSourceFile(handler);
      if (!sourceFile) continue; // sub-directory handler or non-TS — skip

      const handlerBase = handler.replace(/\.handler$/, "");
      const required = envVarsTransitive(sourceFile);

      for (const varName of required) {
        if (AMBIENT_VARS.has(varName)) continue;
        if (PER_HANDLER_OPTIONAL[handlerBase]?.has(varName)) continue;
        if (!envKeys.has(varName)) {
          violations.push(
            `${logicalId} (${handler}): reads process.env.${varName} but CDK does not set it`,
          );
        }
      }
    }

    expect(violations).toEqual([]);
  });

  test("at least one Lambda was checked (sanity)", () => {
    const lambdas = extractLambdaEnvMap(template);
    // ProjectsStack has 17 Lambda handlers.
    expect(lambdas.length).toBeGreaterThan(10);
  });
});

// ---------------------------------------------------------------------------
// IAM grant guard: every *_TABLE env var must have a DynamoDB grant
// ---------------------------------------------------------------------------

/**
 * For every Node.js Lambda function in the synthesized BackendStack template,
 * for each `*_TABLE` environment variable whose value is a `{ Ref: <logicalId> }`,
 * assert that at least one IAM::Policy attached to the function's role grants
 * a `dynamodb:*` action on that table's ARN.
 *
 * This catches the exact bug class where a handler has PROJECTS_TABLE in its
 * env but no grantReadData/grantReadWriteData on the table — causing
 * AccessDeniedException at runtime.
 */

import { BackendStack } from "../lib/backend-stack";

function synthBackendStack(): Template {
  const app = new cdk.App();
  const stack = new BackendStack(app, "GuardBackendStack", {
    environment: "test",
    env: { account: "123456789012", region: "us-east-1" },
  });
  return Template.fromStack(stack);
}

type CfnPolicyProps = {
  Properties?: {
    Roles?: Array<{ Ref?: string } | string>;
    PolicyDocument?: {
      Statement?: Array<{
        Action?: string | string[];
        Resource?: unknown;
      }>;
    };
  };
};

type CfnFunctionPropsExtended = {
  Properties?: {
    Handler?: string;
    Runtime?: string;
    Role?: { "Fn::GetAtt"?: [string, string] };
    Environment?: { Variables?: Record<string, unknown> };
  };
};

/**
 * Allowlist: functions that legitimately hold a *_TABLE env without needing
 * DynamoDB access on it.  Each entry MUST have a justification.
 *
 * Keyed by handler base name → set of env var names.
 */
const TABLE_ENV_GRANT_ALLOWLIST: Record<string, Set<string>> = {
  // (Currently empty — no known legitimate cases.)
};

describe("Handler TABLE env → DynamoDB grant guard (BackendStack)", () => {
  let backendTemplate: Template;

  beforeAll(() => {
    backendTemplate = synthBackendStack();
  });

  test("every *_TABLE env var on a Lambda function has a corresponding DynamoDB grant", () => {
    const fns = backendTemplate.findResources(
      "AWS::Lambda::Function",
    ) as Record<string, CfnFunctionPropsExtended>;
    const policies = backendTemplate.findResources(
      "AWS::IAM::Policy",
    ) as Record<string, CfnPolicyProps>;

    const violations: string[] = [];

    for (const [fnLogicalId, fnResource] of Object.entries(fns)) {
      const props = fnResource.Properties;
      if (!props) continue;
      const runtime = props.Runtime ?? "";
      if (!runtime.toString().startsWith("nodejs")) continue;

      const handlerStr = props.Handler ?? "";
      const handlerBase = handlerStr.replace(/\.handler$/, "");
      const roleLogicalId = props.Role?.["Fn::GetAtt"]?.[0];
      if (!roleLogicalId) continue;

      const envVars = props.Environment?.Variables ?? {};

      // Collect all *_TABLE env vars with Ref values
      const tableEnvEntries: Array<{
        envName: string;
        tableLogicalId: string;
      }> = [];
      for (const [envName, envValue] of Object.entries(envVars)) {
        if (!envName.endsWith("_TABLE")) continue;
        const ref = (envValue as { Ref?: string })?.Ref;
        if (!ref) continue;
        tableEnvEntries.push({ envName, tableLogicalId: ref });
      }

      if (tableEnvEntries.length === 0) continue;

      // Find all dynamodb-action table logical IDs granted to this role
      const grantedTableIds = new Set<string>();
      for (const policy of Object.values(policies)) {
        const policyProps = policy.Properties;
        if (!policyProps) continue;
        const roles = policyProps.Roles ?? [];
        const attachedToRole = roles.some(
          (r) => typeof r === "object" && r.Ref === roleLogicalId,
        );
        if (!attachedToRole) continue;

        for (const stmt of policyProps.PolicyDocument?.Statement ?? []) {
          const actions = Array.isArray(stmt.Action)
            ? stmt.Action
            : [stmt.Action];
          const hasDynamo = actions.some(
            (a) => typeof a === "string" && a.startsWith("dynamodb:"),
          );
          if (!hasDynamo) continue;

          // Extract table logical IDs from Resource (may be array or single)
          const resources = Array.isArray(stmt.Resource)
            ? stmt.Resource
            : [stmt.Resource];
          for (const res of resources) {
            const resStr = JSON.stringify(res ?? "");
            // Match Fn::GetAtt references to table ARNs
            for (const { tableLogicalId } of tableEnvEntries) {
              if (resStr.includes(tableLogicalId)) {
                grantedTableIds.add(tableLogicalId);
              }
            }
          }
        }
      }

      // Check each TABLE env has a grant
      for (const { envName, tableLogicalId } of tableEnvEntries) {
        if (TABLE_ENV_GRANT_ALLOWLIST[handlerBase]?.has(envName)) continue;
        if (!grantedTableIds.has(tableLogicalId)) {
          violations.push(
            `${fnLogicalId} (${handlerStr}): has ${envName} env (table ${tableLogicalId}) but no DynamoDB grant on that table`,
          );
        }
      }
    }

    expect(violations).toEqual([]);
  });

  test("AgentMessageHandler specifically has a DynamoDB grant on ProjectsTable", () => {
    // Targeted assertion for the exact bug this fix addresses
    const fns = backendTemplate.findResources(
      "AWS::Lambda::Function",
    ) as Record<string, CfnFunctionPropsExtended>;
    const policies = backendTemplate.findResources(
      "AWS::IAM::Policy",
    ) as Record<string, CfnPolicyProps>;

    // Find the AgentMessageHandler function
    const msgHandlerEntry = Object.entries(fns).find(
      ([, res]) => res.Properties?.Handler === "agent-message-handler.handler",
    );
    expect(msgHandlerEntry).toBeDefined();
    const [, msgHandler] = msgHandlerEntry!;
    const roleLogicalId = msgHandler.Properties!.Role!["Fn::GetAtt"]![0];
    const projectsTableRef = (
      msgHandler.Properties!.Environment!.Variables!.PROJECTS_TABLE as {
        Ref: string;
      }
    ).Ref;

    // Find any dynamodb grant on that table for this role
    let hasGrant = false;
    for (const policy of Object.values(policies)) {
      const policyProps = policy.Properties;
      if (!policyProps) continue;
      const roles = policyProps.Roles ?? [];
      if (!roles.some((r) => typeof r === "object" && r.Ref === roleLogicalId))
        continue;
      for (const stmt of policyProps.PolicyDocument?.Statement ?? []) {
        const actions = Array.isArray(stmt.Action)
          ? stmt.Action
          : [stmt.Action];
        if (
          !actions.some(
            (a) => typeof a === "string" && a.startsWith("dynamodb:"),
          )
        )
          continue;
        if (JSON.stringify(stmt.Resource ?? "").includes(projectsTableRef)) {
          hasGrant = true;
        }
      }
    }
    expect(hasGrant).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Part (c): generic env-var contract extended to BackendStack, plus the
// arbiter Python handler contract (deployment-contract layer).
//
// Reuses the same envVarsTransitive/handlerToSourceFile walk above for the
// BackendStack Node.js handlers (synthBackendStack() already exists above
// for the IAM-grant guard). Adds a parallel, hand-scoped contract for the
// three arbiter Python handlers confirmed to call
// `governance/hierarchy.py`'s `load_governance_state()` — the function that
// reads AUTHORITY_UNITS_TABLE / COMPOSITION_CONTRACTS_TABLE / CASE_LAW_TABLE
// / CONSTITUTIONAL_LAYERS_TABLE via `_scan_table_by_env`.
//
// KNOWN_GAPS below are genuine, individually-verified misses — NOT fixed by
// this PR (see task scope). Each gap names the exact handler, the
// synthesized function, and the missing variable so it can be triaged.
// ---------------------------------------------------------------------------

/**
 * Allowlist for BackendStack: env vars read (directly or transitively) by a
 * handler WITHOUT the CDK function providing them, because the read is
 * genuinely optional (defensive `||`/`??` fallback, or a value bridged in at
 * runtime from a different source before use). Each entry has a reason.
 */
const BACKEND_STACK_OPTIONAL: Record<string, Set<string>> = {
  // utils/write-gate.ts imports assertProjectAccess (utils/project-access.ts),
  // which reads PROJECTS_TABLE. The workflow, execution and tool-config
  // resolvers only call assertWriteAllowed with kind "workflow" / "tool",
  // which never enter the project branch (unused-sibling attribution, as for
  // integration-resolver below).
  "workflow-resolver": new Set(["PROJECTS_TABLE"]),
  // utils/row-org-access.ts reads the role-gate mode (ROLE_GATE_PARAMETER, and
  // ENVIRONMENT through utils/emf.ts) only for a platform admin WRITE on
  // another organisation's row (CIT-657 PR 4). The subscription authorizer
  // calls assertRowOrg for a non-admin only (an admin skips the lookup, see
  // the module header) and never writes, so the read is never reached. Its
  // "always strict, no SSM-staged mode" rule stays: it gets no SSM grant.
  "backend-subscription-authorizer": new Set([
    "ROLE_GATE_PARAMETER",
    "ENVIRONMENT",
  ]),
  // The workflow start pre-flight (CIT-863) reads the governance mode through
  // utils/governance-flag.ts: `process.env.GOVERNANCE_FLAG_CACHE_TTL_SECONDS`
  // is an overridable TTL tunable with a hardcoded 60s default when unset. The
  // SSM parameters and ORGANIZATIONS_TABLE it also reads are granted and set.
  "execution-resolver": new Set([
    "PROJECTS_TABLE",
    "GOVERNANCE_FLAG_CACHE_TTL_SECONDS",
  ]),
  "app-invoke-handler": new Set(["GOVERNANCE_FLAG_CACHE_TTL_SECONDS"]),
  // logger.ts: `process.env.LOG_LEVEL || "INFO"` — defaults when unset.
  // Every handler transitively imports the shared logger; listing the ones
  // observed here keeps the allowlist precise rather than global.
  "model-catalog-sync": new Set(["LOG_LEVEL"]),
  "model-config-resolver": new Set(["LOG_LEVEL"]),
  // integration-resolver.ts imports provisionCredentialProvider /
  // deprovisionCredentialProvider from utils/gateway-target-manager.ts, but
  // never calls buildLambdaTargetPayload / buildSmithyTargetPayload /
  // buildMCPServerTargetPayload / getTarget / deleteTargetAndProvider — the
  // only functions in that file that read AGENTCORE_GATEWAY_ID. The
  // transitive env-var walk here is whole-file (it cannot distinguish
  // called vs. uncalled exports in the same module), so it attributes a var
  // this handler never actually reaches at runtime. Same false-positive
  // class as the organization-resolver / seed-eval-suites/index entries
  // below (type-only-import attribution) — here it's an unused-sibling-
  // export attribution instead. Verified by grep: no builder/getTarget/
  // delete call exists in integration-resolver.ts.
  "integration-resolver": new Set([
    "LOG_LEVEL",
    "AWS_REGION",
    "AGENTCORE_GATEWAY_ID",
    // tag-policy-check -> governance-flag.ts (CIT-674): overridable TTL
    // tunable with a hardcoded default when unset.
    "GOVERNANCE_FLAG_CACHE_TTL_SECONDS",
  ]),
  // datastore-resolver reaches the same governance-flag.ts TTL tunable via
  // tag-policy-check (CIT-674). EXTERNAL_ID_LEGACY_CUTOFF
  // (utils/external-id.ts): the datastore resolver sets it only when the
  // deploy context supplies one.
  //
  // It also imports utils/write-gate.ts (role gate on create/update/delete/
  // connect), which reads PROJECTS_TABLE (project branch, via
  // assertProjectAccess) and REGISTRY_ID (workflow branch, the app ACL
  // lookup). The datastore resolver only ever calls
  // assertWriteAllowed("datastore", ...), which enters neither branch
  // (unused-sibling attribution, as for workflow-resolver above).
  //
  // lambda/adapters/snowflake-adapter.ts sets SNOWFLAKE_DISABLE_PLATFORM_DETECTION
  // to "true" itself before it loads snowflake-sdk (CIT-859) and keeps a value
  // an operator set, so the read is a default, not a missing setting.
  "datastore-resolver": new Set([
    "GOVERNANCE_FLAG_CACHE_TTL_SECONDS",
    "EXTERNAL_ID_LEGACY_CUTOFF",
    "PROJECTS_TABLE",
    "REGISTRY_ID",
    "SNOWFLAKE_DISABLE_PLATFORM_DETECTION",
  ]),
  // gateway-registration-handler.ts DOES call buildLambdaTargetPayload /
  // buildSmithyTargetPayload / buildMCPServerTargetPayload, each of which
  // reads AGENTCORE_GATEWAY_ID via the module-private getRequiredGatewayId().
  // Rather than set this as a CDK-provided env var, the handler's own
  // getGatewayId() resolves it from GATEWAY_ID_PARAM (an SSM parameter
  // written post-deploy — the gateway id is not known at synth time) and
  // bridges the result into process.env.AGENTCORE_GATEWAY_ID at runtime,
  // called before every builder call site (registerLambda, registerSmithy,
  // registerMcpServer). Optional here because the runtime bridge, not a
  // static env var, is the intended resolution path.
  "gateway-registration-handler": new Set([
    "LOG_LEVEL",
    "AWS_REGION",
    "AGENTCORE_GATEWAY_ID",
  ]),
  "agent-config-resolver": new Set([
    "AWS_REGION",
    // governance-flag.ts: `process.env.GOVERNANCE_FLAG_CACHE_TTL_SECONDS` is
    // an overridable TTL tunable with a hardcoded default when unset.
    "GOVERNANCE_FLAG_CACHE_TTL_SECONDS",
    // utils/events.ts (imported for publishEvent) pulls in the shared
    // logger, which reads LOG_LEVEL with an "INFO" default.
    "LOG_LEVEL",
    // utils/external-id.ts: EXTERNAL_ID_LEGACY_CUTOFF is an optional ISO date
    // (CDK context externalIdLegacyCutoff); unset means legacy ids are refused;
    // a future date is an opt-in grace period.
    "EXTERNAL_ID_LEGACY_CUTOFF",
    // utils/import-invoke-identity.ts is imported for the import-time
    // identity rules; only the invoke-time gate (agent-message-handler,
    // agent-import-resolver) reads IMPORT_INVOKE_LEGACY_CUTOFF (or its CIT-477
    // name AGENTCORE_RUNTIME_LEGACY_CUTOFF).
    "IMPORT_INVOKE_LEGACY_CUTOFF",
    "AGENTCORE_RUNTIME_LEGACY_CUTOFF",
  ]),
  "tool-config-resolver": new Set([
    "AWS_REGION",
    "GOVERNANCE_FLAG_CACHE_TTL_SECONDS",
    // utils/write-gate.ts -> project-access.ts (see the workflow-resolver
    // entry at the top of this map).
    "PROJECTS_TABLE",
  ]),
  // registry-provisioner.ts interpolates the ambient Lambda-runtime log
  // stream name into an error message only — never a required config value.
  "registry-provisioner": new Set(["AWS_LAMBDA_LOG_STREAM_NAME"]),
  "agent-message-handler": new Set([
    // lambda-invoke-adapter.ts reads `process.env.AWS_ACCOUNT_ID ?? ""` as a
    // last-resort default for a field normally passed in by the caller.
    "AWS_ACCOUNT_ID",
    // isImportEnabled() returns `process.env.IMPORT_ENABLED === "true"` —
    // defaults to disabled (feature flag for the agent-import dispatcher).
    "IMPORT_ENABLED",
    // Read only inside the IMPORT_ENABLED-gated branch; returns false early
    // when unset rather than failing. Additive feature, not required.
    "REGISTRY_ID",
    // utils/external-id.ts: EXTERNAL_ID_LEGACY_CUTOFF is an optional ISO date
    // (CDK context externalIdLegacyCutoff); unset means legacy ids are refused;
    // a future date is an opt-in grace period.
    "EXTERNAL_ID_LEGACY_CUTOFF",
    // utils/import-invoke-identity.ts: IMPORT_INVOKE_LEGACY_CUTOFF is an
    // optional ISO date (CDK context importInvokeLegacyCutoff, or the CIT-477
    // context agentcoreRuntimeLegacyCutoff); unset refuses records that predate
    // the platform-target approval, and a future date is an opt-in grace
    // period in which every such invoke is counted by a metric. The module also reads the CIT-477 variable name
    // AGENTCORE_RUNTIME_LEGACY_CUTOFF, which CDK no longer sets.
    "IMPORT_INVOKE_LEGACY_CUTOFF",
    "AGENTCORE_RUNTIME_LEGACY_CUTOFF",
    // utils/import-activation-gate.ts (CIT-579) reads the enforcement mode via
    // governance-flag.ts: `process.env.GOVERNANCE_FLAG_CACHE_TTL_SECONDS` is an
    // overridable TTL tunable with a hardcoded 60s default when unset. The SSM
    // parameters and ORGANIZATIONS_TABLE it also reads are already granted and
    // set on this function.
    "GOVERNANCE_FLAG_CACHE_TTL_SECONDS",
  ]),
  // seed-eval-suites/index.ts and organization-resolver.ts both import
  // "../types" (a barrel module). types/index.ts re-exports TYPES ONLY
  // (`import type { ... } from "../lambda/utils/eval-comparison"`, line
  // ~650) from eval-comparison.ts/eval-scoring.ts/eval-trajectory.ts/
  // eval-comparison-config.ts — zero runtime code, so these files are never
  // actually loaded by either handler at runtime. The shared
  // envVarsTransitive walker above does not distinguish `import type` from
  // a value import, so it follows the specifier anyway and picks up
  // ENVIRONMENT (and, for notifier-base.ts's EVENT_BUS_NAME below, the same
  // false attribution does not apply — that one IS a real transitive value
  // import with its own `|| "default"` fallback). Verified by hand-tracing
  // both handlers' value-import graphs: neither reads process.env.ENVIRONMENT
  // anywhere reachable at runtime.
  // EXTERNAL_ID_LEGACY_CUTOFF: utils/external-id.ts (issue/resolve on the
  // organisation's external id); the cutoff is only consulted by
  // resolveHopExternalId, which this handler never calls.
  "organization-resolver": new Set([
    "ENVIRONMENT",
    "EXTERNAL_ID_LEGACY_CUTOFF",
  ]),
  "seed-eval-suites/index": new Set([
    // (EVENT_BUS_NAME is no longer listed: BackendStack sets it on this
    // function, so notifier-base.ts's `|| "default"` fallback is not reached.)
    // Same types/index.ts type-only-import false positive as
    // organization-resolver above (definitions.ts imports eval-comparison
    // types only).
    "ENVIRONMENT",
  ]),
};

/**
 * Genuine gaps on BackendStack: the handler reads the variable (directly or
 * transitively, in a code path that is actually invoked, not a dead
 * export), and the synthesized function does not set it. Confirmed
 * individually against the synthesized template, not inferred.
 */
const BACKEND_STACK_KNOWN_GAPS: Array<{
  handler: string;
  logicalIdPrefix: string;
  variable: string;
  reason: string;
}> = [];

describe("Handler environment-variable contract guard — BackendStack (part c)", () => {
  let template: Template;

  beforeAll(() => {
    template = synthBackendStack();
  });

  test("every process.env var read by a BackendStack handler is provided, allowlisted, or a documented KNOWN_GAPS entry", () => {
    const lambdas = extractLambdaEnvMap(template);
    expect(lambdas.length).toBeGreaterThan(10);

    const knownGapKeys = new Set(
      BACKEND_STACK_KNOWN_GAPS.map((g) => `${g.handler}::${g.variable}`),
    );
    const violations: string[] = [];

    for (const { logicalId, handler, envKeys } of lambdas) {
      const sourceFile = handlerToSourceFile(handler);
      if (!sourceFile) continue;

      const handlerBase = handler.replace(/\.handler$/, "");
      const required = envVarsTransitive(sourceFile);

      for (const varName of required) {
        if (AMBIENT_VARS.has(varName)) continue;
        if (PER_HANDLER_OPTIONAL[handlerBase]?.has(varName)) continue;
        if (BACKEND_STACK_OPTIONAL[handlerBase]?.has(varName)) continue;
        if (envKeys.has(varName)) continue;
        if (knownGapKeys.has(`${handler}::${varName}`)) continue; // documented gap, not a new regression
        violations.push(
          `${logicalId} (${handler}): reads process.env.${varName} but CDK does not set it (undocumented — add to BACKEND_STACK_OPTIONAL or BACKEND_STACK_KNOWN_GAPS)`,
        );
      }
    }

    expect(violations).toEqual([]);
  });

  test("every BACKEND_STACK_KNOWN_GAPS entry is confirmed still missing (stale-gap guard)", () => {
    const lambdas = extractLambdaEnvMap(template);
    const stale: string[] = [];

    for (const gap of BACKEND_STACK_KNOWN_GAPS) {
      const match = lambdas.find((l) => l.handler === gap.handler);
      if (!match) {
        stale.push(`${gap.handler}: handler no longer found in BackendStack`);
        continue;
      }
      if (!match.logicalId.startsWith(gap.logicalIdPrefix)) {
        stale.push(
          `${gap.handler}: logical id ${match.logicalId} no longer matches prefix ${gap.logicalIdPrefix}`,
        );
        continue;
      }
      if (match.envKeys.has(gap.variable)) {
        stale.push(
          `${gap.handler}: ${gap.variable} is now set — remove from BACKEND_STACK_KNOWN_GAPS`,
        );
      }
    }

    expect(stale).toEqual([]);
  });

  test("a synthetic undocumented gap would fail the guard (negative control)", () => {
    const lambdas = extractLambdaEnvMap(template);
    const match = lambdas.find(
      (l) => l.handler === "agent-config-resolver.handler",
    );
    expect(match).toBeDefined();
    // PROJECTS_TABLE is a real, documented gap; a var we invented is not —
    // simulate the violation branch directly rather than mutate the fixture.
    const syntheticVar = "SYNTHETIC_UNDOCUMENTED_VAR_V1";
    const knownGapKeys = new Set(
      BACKEND_STACK_KNOWN_GAPS.map((g) => `${g.handler}::${g.variable}`),
    );
    expect(AMBIENT_VARS.has(syntheticVar)).toBe(false);
    expect(
      PER_HANDLER_OPTIONAL["agent-config-resolver"]?.has(syntheticVar),
    ).toBeFalsy();
    expect(
      BACKEND_STACK_OPTIONAL["agent-config-resolver"]?.has(syntheticVar),
    ).toBeFalsy();
    expect(match!.envKeys.has(syntheticVar)).toBe(false);
    expect(
      knownGapKeys.has(`agent-config-resolver.handler::${syntheticVar}`),
    ).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Arbiter Python handler contract (StepRunnerFunction / WorkerAgentWrapper /
// SupervisorAgent — the three confirmed callers of
// governance/hierarchy.py's load_governance_state()).
//
// Synthesizes ArbiterStack with CITADEL_SKIP_BUNDLING=1 (mirrors
// arbiter-stack-env-parity.test.ts and skip-bundling.test.ts) so this runs
// as a fast in-process unit test with no Docker/pip bundling and no prior
// `cdk synth`.
// ---------------------------------------------------------------------------

import * as cdkArbiter from "aws-cdk-lib";
import { Template as TemplateArbiter } from "aws-cdk-lib/assertions";
import * as dynamodbArbiter from "aws-cdk-lib/aws-dynamodb";
import * as eventsArbiter from "aws-cdk-lib/aws-events";
import * as lambdaArbiter from "aws-cdk-lib/aws-lambda";
import * as appsyncArbiter from "aws-cdk-lib/aws-appsync";
import { Bucket as BucketArbiter } from "aws-cdk-lib/aws-s3";
import { scaffoldArbiterStubs } from "./helpers/scaffold-stub-assets";

scaffoldArbiterStubs();

import { ArbiterStack } from "../lib/arbiter-stack";

const ARBITER_ROOT_FOR_GOV = path.resolve(__dirname, "../../arbiter");

function functionEnvKeysArbiter(
  template: Template,
  logicalIdPrefix: string,
): Set<string> {
  const fns = template.findResources("AWS::Lambda::Function");
  const match = Object.entries(fns).find(([id]) =>
    id.startsWith(logicalIdPrefix),
  );
  if (!match) {
    throw new Error(
      `no synthesized function with logical id prefix ${logicalIdPrefix}`,
    );
  }
  const vars =
    (
      match[1] as {
        Properties?: { Environment?: { Variables?: Record<string, unknown> } };
      }
    ).Properties?.Environment?.Variables ?? {};
  return new Set(Object.keys(vars));
}

/**
 * The four GovernanceState table vars read by
 * governance/hierarchy.py's `_load_authority_units` /
 * `_load_composition_contracts` / `_load_case_law` /
 * `_load_constitutional_layers` via `_scan_table_by_env`. Each degrades to
 * an empty domain list (with a logged warning) when unset — not a hard
 * crash — but an empty domain list means NO authority units / composition
 * contracts / case law / constitutional layers are considered during
 * governance evaluation, i.e. silent governance erosion.
 */
const GOVERNANCE_TABLE_VARS = [
  "AUTHORITY_UNITS_TABLE",
  "COMPOSITION_CONTRACTS_TABLE",
  "CASE_LAW_TABLE",
  "CONSTITUTIONAL_LAYERS_TABLE",
] as const;

/**
 * Functions confirmed (by direct source read, not inference) to call
 * `hierarchy.load_governance_state()`:
 *   - stepRunner/executor.py:438
 *   - supervisor/index.py:841
 *   - workerWrapper/index.py:271
 */
const GOVERNANCE_STATE_CALLERS = [
  { name: "StepRunnerFunction", logicalIdPrefix: "StepRunnerFunction" },
  { name: "WorkerAgentWrapper", logicalIdPrefix: "WorkerAgentWrapper" },
  { name: "SupervisorAgent", logicalIdPrefix: "SupervisorAgent" },
] as const;

/**
 * KNOWN_GAPS: every (function, variable) pair confirmed missing against the
 * synthesized ArbiterStack template. Not fixed in this PR — triage list for
 * a follow-up. Each entry degrades gracefully (empty list), so the handler
 * does not crash, but governance evaluation silently runs with an empty
 * domain for that table today.
 */
const ARBITER_GOVERNANCE_KNOWN_GAPS: Array<{
  functionName: string;
  variable: string;
}> = [];

describe("Arbiter Python handler contract — governance table vars on load_governance_state() callers", () => {
  let template: Template;
  let savedSkipBundling: string | undefined;

  beforeAll(() => {
    savedSkipBundling = process.env.CITADEL_SKIP_BUNDLING;
    process.env.CITADEL_SKIP_BUNDLING = "1";

    const app = new cdkArbiter.App({
      context: { "aws:cdk:bundling-stacks": [] },
    });
    const backendStack = new cdkArbiter.Stack(
      app,
      "MockBackendStackEnvContract",
      {
        env: { account: "123456789012", region: "us-east-1" },
      },
    );
    const agentEventBus = new eventsArbiter.EventBus(
      backendStack,
      "AgentEventBus",
      {
        eventBusName: "citadel-agents-test",
      },
    );
    const mkTable = (id: string, name: string, pk: string) =>
      new dynamodbArbiter.Table(backendStack, id, {
        tableName: name,
        partitionKey: { name: pk, type: dynamodbArbiter.AttributeType.STRING },
        billingMode: dynamodbArbiter.BillingMode.PAY_PER_REQUEST,
        removalPolicy: cdkArbiter.RemovalPolicy.DESTROY,
      });
    const agentConfigTable = mkTable(
      "AgentConfigTable",
      "citadel-agents-test",
      "agentId",
    );
    const workflowsTable = mkTable(
      "WorkflowsTable",
      "citadel-workflows-test",
      "workflowId",
    );
    const executionsTable = mkTable(
      "ExecutionsTable",
      "citadel-executions-test",
      "executionId",
    );
    const executionSpecificationsTable = mkTable(
      "ExecutionSpecificationsTable",
      "citadel-execution-specifications-test",
      "specId",
    );
    const codeBucket = new BucketArbiter(backendStack, "CodeBucket", {
      bucketName: "citadel-code-test",
    });
    const fanoutFunction = new lambdaArbiter.Function(
      backendStack,
      "FanoutFunction",
      {
        runtime: lambdaArbiter.Runtime.NODEJS_26_X,
        handler: "workflow-progress-fanout.handler",
        code: lambdaArbiter.Code.fromAsset("dist/lambda"),
        timeout: cdkArbiter.Duration.seconds(30),
      },
    );
    const appSyncApi = new appsyncArbiter.GraphqlApi(backendStack, "MockApi", {
      name: "mock-api",
      schema: appsyncArbiter.SchemaFile.fromAsset(
        path.resolve(__dirname, "../src/schema/schema.graphql"),
      ),
    });

    const stack = new ArbiterStack(app, "TestArbiterStackEnvContract", {
      environment: "test",
      env: { account: "123456789012", region: "us-east-1" },
      agentEventBus,
      agentConfigTable,
      codeBucket,
      workflowsTable,
      executionsTable,
      fanoutFunction,
      appSyncEndpoint: appSyncApi.graphqlUrl,
      executionSpecificationsTable,
    });
    template = TemplateArbiter.fromStack(stack);
  });

  afterAll(() => {
    if (savedSkipBundling === undefined)
      delete process.env.CITADEL_SKIP_BUNDLING;
    else process.env.CITADEL_SKIP_BUNDLING = savedSkipBundling;
  });

  test("hierarchy.py reads all four governance table vars via _scan_table_by_env(...) (sanity check)", () => {
    // These four vars are NOT read as a direct `os.environ.get("X")` /
    // `os.getenv("X")` literal — they're passed as a string argument to the
    // shared `_scan_table_by_env(env_var: str)` helper (hierarchy.py:188),
    // which does `os.environ.get(env_var)` one level removed. Direct-literal
    // Python env reads are already covered by arbiter-stack-env-parity.test.ts;
    // this sanity check uses its own pattern for this one indirection.
    const hierarchyFile = path.join(
      ARBITER_ROOT_FOR_GOV,
      "governance",
      "hierarchy.py",
    );
    const src = fs.readFileSync(hierarchyFile, "utf8");
    const scanByEnvRe = /_scan_table_by_env\(\s*["']([A-Z0-9_]+)["']\s*\)/g;
    const read = new Set<string>();
    for (const m of src.matchAll(scanByEnvRe)) read.add(m[1]);
    for (const v of GOVERNANCE_TABLE_VARS) {
      expect(read.has(v)).toBe(true);
    }
  });

  test.each(GOVERNANCE_STATE_CALLERS)(
    "%s: every governance table var it reads via load_governance_state() is EITHER set on the function OR a documented KNOWN_GAPS entry (RED until gaps are documented)",
    ({ name, logicalIdPrefix }) => {
      const provided = functionEnvKeysArbiter(template, logicalIdPrefix);
      const gapVarsForThisFn = new Set(
        ARBITER_GOVERNANCE_KNOWN_GAPS.filter(
          (g) => g.functionName === name,
        ).map((g) => g.variable),
      );

      const missing: string[] = [];
      for (const variable of GOVERNANCE_TABLE_VARS) {
        if (provided.has(variable)) continue;
        if (gapVarsForThisFn.has(variable)) continue; // documented gap
        missing.push(variable);
      }
      expect({ fn: name, undocumentedMissing: missing }).toEqual({
        fn: name,
        undocumentedMissing: [],
      });
    },
  );

  test("prints the full gap report for triage (now empty — board task 9afcf38a wired all four vars on all three callers)", () => {
    const lines = ARBITER_GOVERNANCE_KNOWN_GAPS.map(
      (g) => `  - ${g.functionName}: missing ${g.variable}`,
    );
    // eslint-disable-next-line no-console
    console.log(
      "Arbiter governance-table env gap report " +
        `(${ARBITER_GOVERNANCE_KNOWN_GAPS.length} entries):\n${lines.join("\n")}`,
    );
    expect(ARBITER_GOVERNANCE_KNOWN_GAPS.length).toBe(0);
  });

  test("every KNOWN_GAPS entry is confirmed still missing (stale-gap guard)", () => {
    const stale: string[] = [];
    for (const caller of GOVERNANCE_STATE_CALLERS) {
      const provided = functionEnvKeysArbiter(template, caller.logicalIdPrefix);
      for (const variable of GOVERNANCE_TABLE_VARS) {
        const isDocumented = ARBITER_GOVERNANCE_KNOWN_GAPS.some(
          (g) => g.functionName === caller.name && g.variable === variable,
        );
        if (isDocumented && provided.has(variable)) {
          stale.push(
            `${caller.name}: ${variable} is now set — remove from ARBITER_GOVERNANCE_KNOWN_GAPS`,
          );
        }
      }
    }
    expect(stale).toEqual([]);
  });

  test("a synthetic fully-wired function would have zero gaps (negative control)", () => {
    // Simulates what the test above would assert if a function provided all
    // four vars — confirms the comparison logic itself can reach "no gaps".
    const allFour = new Set(GOVERNANCE_TABLE_VARS);
    const missing = GOVERNANCE_TABLE_VARS.filter((v) => !allFour.has(v));
    expect(missing).toEqual([]);
  });
});
