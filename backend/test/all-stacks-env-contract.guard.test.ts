/**
 * Handler environment-variable contract guard — satellite stacks.
 *
 * `handler-env-contract.guard.test.ts` covers ProjectsStack (strict) and
 * BackendStack (with documented gaps). This guard applies the same contract to
 * the remaining stacks that own Node.js Lambdas: RegistryStack, ServicesStack,
 * GovernanceStack, GatewayStack, TelemetryStack, and the TypeScript functions
 * of ArbiterStack (its Python functions are covered by the arbiter env-parity
 * tests).
 *
 * For every synthesized Node.js Lambda whose handler resolves to
 * `backend/src/lambda/**`, the test walks the handler's transitive runtime
 * imports (type-only imports are skipped), collects each `process.env.X` read,
 * and compares the set with the function's synthesized Environment Variables.
 * A read that is not provided must be classified:
 *
 *   - AMBIENT_VARS (env-scan.ts): injected by the Lambda runtime.
 *   - KNOWN_GAPS: the read is real but defaulted/optional, so the function
 *     still behaves safely with the variable unset. One-line reason required.
 *   - EXCLUDED: a read that never runs in the deployed function (test or
 *     tooling-only code path). One-line reason required.
 *   - anything else is a real missing env var and fails the test.
 *
 * SECURITY_MODE_REQUIRED variables may never be classified: a defaulted read
 * of one of them silently selects a security behaviour (for example the
 * governance enforcement mode), so the stack must always set it.
 *
 * Every KNOWN_GAPS/EXCLUDED entry carries a stale-entry check: the entry fails
 * the test once the handler no longer reads the variable or the stack now
 * provides it.
 *
 * The stacks are wired exactly as `bin/app.ts` wires them, on top of a real
 * BackendStack, so provided-env results match what a deploy synthesizes.
 */
import * as cdk from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import * as fs from "fs";
import * as path from "path";
import {
  AMBIENT_VARS,
  SECURITY_MODE_REQUIRED,
  securityModeReads,
  envReadSitesTransitive,
  extractLambdaEnvMap,
  handlerToSourceFile,
  type LambdaEnvEntry,
} from "./helpers/env-scan";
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

import { ArbiterStack } from "../lib/arbiter-stack";
import { BackendStack } from "../lib/backend-stack";
import { GatewayStack } from "../lib/gateway-stack";
import { GovernanceStack } from "../lib/governance-stack";
import { RegistryStack } from "../lib/registry-stack";
import { ServicesStack } from "../lib/services-stack";
import { TelemetryStack } from "../lib/telemetry-stack";

jest.setTimeout(240000);

type StackKey =
  "registry" | "services" | "governance" | "gateway" | "telemetry" | "arbiter";

const STACK_KEYS: StackKey[] = [
  "registry",
  "services",
  "governance",
  "gateway",
  "telemetry",
  "arbiter",
];

interface Classified {
  /** "*" matches every stack (used for global tunables). */
  stack: StackKey | "*";
  /**
   * CDK handler string, e.g. "tool-config-resolver.handler". "*" matches every
   * function of the stack that reads the variable.
   */
  handler: string;
  variable: string;
  /** One line: why the read is safe to leave unset / never runs. */
  reason: string;
  /**
   * Set on entries expanded from a superset group (handlers x variables). A
   * group member that is no longer live is tolerated as long as at least one
   * member of the same group and handler is still live.
   */
  group?: string;
}

/** Expand one reason over several handlers and variables. */
function classify(
  stack: StackKey | "*",
  handlers: string | string[],
  variables: string | string[],
  reason: string,
  group?: string,
): Classified[] {
  const hs = Array.isArray(handlers) ? handlers : [handlers];
  const vs = Array.isArray(variables) ? variables : [variables];
  return hs.flatMap((h) =>
    vs.map((variable) => ({
      stack,
      handler: h === "*" ? "*" : `${h}.handler`,
      variable,
      reason,
      ...(group ? { group } : {}),
    })),
  );
}

// Variables read by the replay-package builder (lambda/utils/replay-package-
// builder.ts) when it assembles a package.
const REPLAY_BUILDER_VARS = [
  "AGENT_CONFIG_TABLE",
  "CONVERSATIONS_TABLE",
  "COST_LEDGER_TABLE",
  "EXECUTIONS_TABLE",
  "EXECUTION_SPECS_TABLE",
  "GOVERNANCE_LEDGER_TABLE",
  "MODEL_CONFIG_TABLE",
  "WORKFLOWS_TABLE",
];

// ---------------------------------------------------------------------------
// KNOWN_GAPS: defaulted / optional reads. The handler reads the variable in a
// reachable path, the stack does not set it, and the code falls back to a
// safe default (or a feature that is off when unset).
// ---------------------------------------------------------------------------
const KNOWN_GAPS: Classified[] = [
  ...classify(
    "*",
    "*",
    "GOVERNANCE_FLAG_CACHE_TTL_SECONDS",
    "Cache-TTL tunable in utils/governance-flag.ts; falls back to 60s when unset.",
  ),
  ...classify(
    "*",
    "*",
    "LOG_LEVEL",
    "utils/logger.ts defaults the level to INFO when unset.",
  ),
  ...classify(
    "*",
    "*",
    "COMMIT_SHA",
    "Replay envelope reports producerCommit null when no build SHA is supplied (`|| null`).",
  ),
  ...classify(
    "*",
    "*",
    "EXTERNAL_ID_LEGACY_CUTOFF",
    "Optional ISO date in utils/external-id.ts; unset, blank, unparseable or past means refused (records with a legacy stored external id are refused unless a future date opts into a grace period).",
  ),
  ...classify(
    "*",
    "*",
    "IMPORT_INVOKE_LEGACY_CUTOFF",
    "Optional ISO date in utils/import-invoke-identity.ts (CDK context importInvokeLegacyCutoff, or the CIT-477 context agentcoreRuntimeLegacyCutoff); unset, blank, unparseable or past means imported AgentCore runtimes, Lambda functions and Bedrock agents that predate the platform-target approval are refused; a future date opts into a grace period during which they keep invoking, each use counted by a metric. Handlers that only import the module for its import-time rules never read it.",
  ),
  ...classify(
    "*",
    "*",
    "AGENTCORE_RUNTIME_LEGACY_CUTOFF",
    "The CIT-477 name of IMPORT_INVOKE_LEGACY_CUTOFF, still read by utils/import-invoke-identity.ts when the new variable is blank. CDK no longer sets it; an operator may still set it by hand.",
  ),
  ...classify(
    "governance",
    "eval-conversation-worker",
    "ORGANIZATIONS_TABLE",
    "Reached only through the static import of agent-message-handler for getAgentConfig; the imported-agent hop (hydrateInvocationExternalId) never runs here, the worker invokes the runtime directly.",
  ),
  ...classify(
    "registry",
    "agent-import-resolver",
    "AWS_ACCOUNT_ID",
    'lambda-invoke-adapter reads `?? ""` as a last-resort default for a value the caller normally passes.',
  ),
  ...classify(
    "registry",
    "agent-import-resolver",
    "AGENTCORE_GATEWAY_ID",
    "Resolved at runtime from GATEWAY_ID_PARAM via SSM and bridged into process.env before use (unknown at synth time).",
  ),
  ...classify(
    "registry",
    "agent-import-resolver",
    "OAUTH_DEFAULT_RETURN_URL",
    "Optional default OAuth return URL; gateway-target-manager skips it when unset.",
  ),
  ...classify(
    "registry",
    "fabricator-request-resolver",
    "APPS_TABLE",
    "Unset skips the app sourceProjectId lookup by design; wiring it changes fabricator gate behaviour, so it needs an owner decision.",
  ),
  ...classify(
    "governance",
    "governance-notifier",
    "GOVERNANCE_UI_BASE_URL",
    "Optional deep-link base (the stack prop is optional); the notifier prints a plain-text note when unset.",
  ),
  ...classify(
    "governance",
    "release-resolver",
    "USER_POOL_ID",
    "org-membership resolveSubFromUsername returns null when unset (identity-mapping fallback only).",
  ),
  ...classify(
    "governance",
    "eval-run-resolver",
    "EVAL_DEFAULT_MAX_LATENCY_MS",
    "`Number(...) || 900000` default case latency budget.",
  ),
  ...classify(
    "governance",
    "eval-comparison-resolver",
    "SCORER_VERSION",
    '`|| "v1"` default scorer version.',
  ),
  ...classify(
    "governance",
    "eval-comparison-resolver",
    "COST_LEDGER_TABLE",
    "Documented in-source gap: cost rows are skipped (`[]`) when unset; the aggregator's inline fallback has it wired.",
  ),
  ...classify(
    "telemetry",
    "cost-ledger-reconciler",
    "BEDROCK_INVOCATION_LOG_GROUP",
    "Unset keeps Tier B reconciliation inactive by design (the stack prop is optional).",
  ),
  ...classify(
    "telemetry",
    "trace-query-handler",
    ["SPANS_QUERY_MAX_POLL_ATTEMPTS", "SPANS_QUERY_POLL_INTERVAL_MS"],
    "Poll tunables with in-code defaults.",
  ),
  // Real functional gap, tracked as a follow-up: recordCaseCompletion
  // materializes the replay artifact through assembleReplayPackage, which
  // needs these tables plus read grants these two functions lack. The path
  // never throws and leaves artifactRef unset, so the gap is silent.
  ...classify(
    "governance",
    ["eval-runner", "eval-conversation-worker"],
    REPLAY_BUILDER_VARS,
    "Artifact materialization degrades to artifactRef unset (never throws); needs env plus table read grants (follow-up).",
    "replay-materialization",
  ),
  ...classify(
    "registry",
    "registry-agent-record-resolver",
    "ORGANIZATIONS_TABLE",
    "Per-org mode override in utils/governance-flag.ts; this handler never calls it, and an unset table yields the deployment mode.",
  ),
  ...classify(
    "governance",
    "environment-release-pointer-resolver",
    "ORGANIZATIONS_TABLE",
    "Per-org mode override in utils/governance-flag.ts; this handler never calls it, and an unset table yields the deployment mode.",
  ),
  ...classify(
    "arbiter",
    "governance-ui-resolver",
    "ORGANIZATIONS_TABLE",
    "Per-org mode override in utils/governance-flag.ts; this handler never calls it, and an unset table yields the deployment mode.",
  ),
];

// ---------------------------------------------------------------------------
// EXCLUDED: reads that never execute in the deployed function. The scanner
// follows every runtime import, so a handler that imports one export of a
// sibling module is credited with that module's other reads.
// ---------------------------------------------------------------------------
const EXCLUDED: Classified[] = [
  ...classify(
    "registry",
    "agent-import-resolver",
    ["ADR_REOPEN_ATTEMPTS_TABLE", "PROJECTS_TABLE", "LIST_FROM_PROJECTION"],
    "Sibling-module attribution: only getRegistryService/validateImportDescriptor and adr helpers are used, not the paths that read these.",
    "import-resolver-siblings",
  ),
  ...classify(
    "registry",
    "registry-agent-record-resolver",
    ["DLQ_URL", "TOOLS_CONFIG_TABLE"],
    "registry-sync module consts; syncNameKeyedRow takes the table as an argument and the DLQ path is registry-sync's own handler.",
  ),
  ...classify(
    "services",
    "intake-orchestration-resolver",
    [
      "APPSYNC_ENDPOINT",
      "DLQ_URL",
      "TOOLS_CONFIG_TABLE",
      "ORGANIZATIONS_TABLE",
      "MODEL_CATALOG_TABLE",
      "LIST_FROM_PROJECTION",
    ],
    "Sibling-module attribution: intake imports createApp/activateProjectAgents helpers, not updateApp, tag-policy enforcement, model-override validation or the list path.",
    "intake-siblings",
  ),
  ...classify(
    "gateway",
    "app-publish-handler",
    [
      "APPSYNC_ENDPOINT",
      "AUTHORITY_UNITS_TABLE",
      "DLQ_URL",
      "MODEL_CATALOG_TABLE",
      "TOOLS_CONFIG_TABLE",
      "USER_POOL_ID",
      "WORKFLOWS_TABLE",
    ],
    "registry-agent-record-resolver module consts; this handler imports only assertManifestAccess and getLegacyAgentRow.",
    "publish-siblings",
  ),
  ...classify(
    "governance",
    "program-review-resolver",
    [
      "ADR_REOPEN_ATTEMPTS_TABLE",
      "EVENT_BUS_NAME",
      "GOVERNANCE_TRANSCRIPTS_BUCKET",
    ],
    "Only the read-only listADRsForProject/listInterrogationRounds helpers are imported; reopen, notifier and transcript paths are never called.",
    "program-review-siblings",
  ),
  ...classify(
    "governance",
    "eval-conversation-worker",
    [
      "ACCOUNT_ID",
      "APPSYNC_ENDPOINT",
      "AWS_ACCOUNT_ID",
      "IDEMPOTENCY_TABLE",
      "IMPORT_ENABLED",
      "PROJECTS_TABLE",
      "REGISTRY_ID",
    ],
    "agent-message-handler import; the worker uses only getAgentConfig, not message handling or import dispatch.",
    "worker-message-handler",
  ),
  ...classify(
    "governance",
    "eval-run-resolver",
    REPLAY_BUILDER_VARS,
    "eval-runner import (fanOutEvalRun only); recordCaseCompletion and artifact materialization are never called.",
    "replay-unused-run-resolver",
  ),
  ...classify(
    "governance",
    "eval-comparison-resolver",
    REPLAY_BUILDER_VARS.filter((v) => v !== "COST_LEDGER_TABLE"),
    "eval-artifact-store import for resolveReplayBucketName only; no package is assembled.",
    "replay-unused-comparison",
  ),
  ...classify(
    "telemetry",
    ["eval-case-scorer", "eval-run-aggregator", "eval-sample-scorer"],
    REPLAY_BUILDER_VARS,
    "eval-artifact-store import for resolveReplayBucketName only; no package is assembled.",
    "replay-unused-scorers",
  ),
  ...classify(
    "telemetry",
    ["cost-ledger-writer", "cost-ledger-reconciler"],
    "EVENT_BUS_NAME",
    "model-catalog-sync import via cost-pricing for modelKeyFromId only; no event is published.",
  ),
];

// ---------------------------------------------------------------------------
// UNREACHED_SECURITY: a security-mode read the scanner attributes to a handler
// that never calls the code containing it. Not an "optional" classification:
// the entry must prove the call path is dead, and it is stale-checked.
// ---------------------------------------------------------------------------
const UNREACHED_SECURITY: Classified[] = [
  ...classify(
    "services",
    "intake-orchestration-resolver",
    "ROLE_GATE_PARAMETER",
    "Reached via workflow-resolver -> write-gate, but assertWriteAllowed runs only in workflow-resolver's AppSync dispatch, which intake never uses (it calls createWorkflow/publishWorkflow/importBlueprint directly).",
  ),
];

const key = (c: { stack: string; handler: string; variable: string }): string =>
  `${c.stack}::${c.handler}::${c.variable}`;

const keySet = (...lists: Classified[][]): Set<string> =>
  new Set(lists.flat().map(key));

/** Exact or wildcard (stack "*" and/or handler "*") match. */
const isClassified = (
  set: Set<string>,
  stack: string,
  handler: string,
  variable: string,
): boolean =>
  [stack, "*"].some((st) =>
    [handler, "*"].some((h) =>
      set.has(key({ stack: st, handler: h, variable })),
    ),
  );

// ---------------------------------------------------------------------------
// Fixture: real BackendStack + satellites wired as bin/app.ts wires them.
// ---------------------------------------------------------------------------

const ENV = { account: "123456789012", region: "us-east-1" };

interface Synthesized {
  templates: Record<StackKey, Template>;
}

function synthAllStacks(): Synthesized {
  const app = new cdk.App({ context: { "aws:cdk:bundling-stacks": [] } });
  const environment = "test";
  const stackProps = { env: ENV, environment };

  const backend = new BackendStack(app, "GuardAllBackend", stackProps);

  const registry = new RegistryStack(app, "GuardAllRegistry", {
    ...stackProps,
    appSyncApi: backend.appSyncApi,
    agentEventBus: backend.agentEventBus,
    appsTable: backend.appsTable,
    workflowsTable: backend.workflowsTable,
    agentConfigTable: backend.agentConfigTable,
    modelCatalogTable: backend.modelCatalogTable,
    idempotencyTable: backend.idempotencyTable,
    userPool: backend.userPool,
    adrsTable: backend.adrsTable,
    organisationTable: backend.organisationTable,
    projectsTable: backend.projectsTable,
    userOrgMembershipTable: backend.userOrgMembershipTable,
  });

  const workerWrapperFunctionArn = `arn:aws:lambda:${ENV.region}:${ENV.account}:function:citadel-worker-wrapper-${environment}`;
  const services = new ServicesStack(app, "GuardAllServices", {
    ...stackProps,
    agentEventBus: backend.agentEventBus,
    documentBucket: backend.documentBucket,
    appSyncApiArn: backend.appSyncApi.arn,
    appSyncApiId: backend.appSyncApi.apiId,
    appSyncGraphqlUrl: backend.appSyncApi.graphqlUrl,
    userPoolId: backend.userPool.userPoolId,
    userPoolArn: backend.userPool.userPoolArn,
    userOrgMembershipTable: backend.userOrgMembershipTable,
    workerWrapperFunctionArn,
  });

  const governance = new GovernanceStack(app, "GuardAllGovernance", {
    ...stackProps,
    appSyncApi: backend.appSyncApi,
    agentEventBus: backend.agentEventBus,
    accessLogsBucket: backend.accessLogsBucket,
    adrsTable: backend.adrsTable,
    adrReopenAttemptsTable: backend.adrReopenAttemptsTable,
    executionSpecificationsTable: backend.executionSpecificationsTable,
    interrogationRoundsTable: backend.interrogationRoundsTable,
    agentDesignAssessmentsTable: backend.agentDesignAssessmentsTable,
    programReviewsTable: backend.programReviewsTable,
    projectsTable: backend.projectsTable,
    evalSuitesTable: backend.evalSuitesTable,
    evalCasesTable: backend.evalCasesTable,
    evalRunsTable: backend.evalRunsTable,
    evalRunCaseResultsTable: backend.evalRunCaseResultsTable,
    evalBaselinesTable: backend.evalBaselinesTable,
    evalComparisonsTable: backend.evalComparisonsTable,
    evalComparisonConfigTable: backend.evalComparisonConfigTable,
    executionsTable: backend.executionsTable,
    conversationsTable: backend.conversationsTable,
    agentReleasesTable: backend.agentReleasesTable,
    agentReleaseWriterRole: backend.agentReleaseWriterRole,
    agentConfigTable: backend.agentConfigTable,
    environmentReleasePointersTable: backend.environmentReleasePointersTable,
    environmentReleasePointerWriterRole:
      backend.environmentReleasePointerWriterRole,
    promotionPolicyConfigTable: backend.promotionPolicyConfigTable,
    promotionPolicyConfigWriterRole: backend.promotionPolicyConfigWriterRole,
    userOrgMembershipTable: backend.userOrgMembershipTable,
    alarmTopic: backend.alarmTopic,
    governanceUiBaseUrl: undefined,
  });

  const arbiter = new ArbiterStack(app, "GuardAllArbiter", {
    ...stackProps,
    agentEventBus: backend.agentEventBus,
    agentConfigTable: backend.agentConfigTable,
    codeBucket: backend.codeBucket,
    workflowsTable: backend.workflowsTable,
    executionsTable: backend.executionsTable,
    fanoutFunction: backend.workflowProgressFanoutFunction,
    appSyncEndpoint: backend.appSyncApi.graphqlUrl,
    appsTable: backend.appsTable,
    executionSpecificationsTable: backend.executionSpecificationsTable,
    agentDesignAssessmentsTable: backend.agentDesignAssessmentsTable,
    dataStoresTable: backend.dataStoresTable,
    integrationsTable: backend.integrationsTable,
    appSyncApi: backend.appSyncApi,
    userPoolArn: backend.userPool.userPoolArn,
    agentReleasesTable: backend.agentReleasesTable,
    environmentReleasePointersTable: backend.environmentReleasePointersTable,
    smokeEchoLambdaFunction: services.smokeEchoLambdaFunction,
    releaseDefaultOrgId: "Default",
    alarmTopic: backend.alarmTopic,
  });

  const telemetry = new TelemetryStack(app, "GuardAllTelemetry", {
    ...stackProps,
    agentEventBus: backend.agentEventBus,
    modelCatalogTable: backend.modelCatalogTable,
    userPool: backend.userPool,
    frontendOrigin: "https://frontend.example.test",
    executionsTable: backend.executionsTable,
    conversationsTable: backend.conversationsTable,
    projectsTable: backend.projectsTable,
    alarmTopic: backend.alarmTopic,
    appSyncApiId: backend.appSyncApi.apiId,
    workflowsTable: backend.workflowsTable,
    agentConfigTable: backend.agentConfigTable,
    executionSpecificationsTable: backend.executionSpecificationsTable,
    modelConfigTable: backend.modelConfigTable,
    governanceLedgerTable: arbiter.governanceLedgerTable,
    accessLogsBucket: backend.accessLogsBucket,
    evalCasesTable: backend.evalCasesTable,
    evalRunsTable: backend.evalRunsTable,
    evalRunCaseResultsTable: backend.evalRunCaseResultsTable,
    evalSamplingConfigTable: backend.evalSamplingConfigTable,
    evalProdSamplesTable: backend.evalProdSamplesTable,
    idempotencyTable: backend.idempotencyTable,
  });

  const gateway = new GatewayStack(app, "GuardAllGateway", {
    ...stackProps,
    appsTable: backend.appsTable,
    eventBus: backend.agentEventBus,
    idempotencyTable: backend.idempotencyTable,
    agentConfigTable: backend.agentConfigTable,
    organisationTable: backend.organisationTable,
    projectsTable: backend.projectsTable,
  });

  return {
    templates: {
      registry: Template.fromStack(registry),
      services: Template.fromStack(services),
      governance: Template.fromStack(governance),
      gateway: Template.fromStack(gateway),
      telemetry: Template.fromStack(telemetry),
      arbiter: Template.fromStack(arbiter),
    },
  };
}

// ---------------------------------------------------------------------------
// Scan
// ---------------------------------------------------------------------------

interface ScannedFunction extends LambdaEnvEntry {
  stack: StackKey;
  /** variable -> source files (relative to backend/src) that read it. */
  reads: Map<string, Set<string>>;
}

interface StackScan {
  scanned: ScannedFunction[];
  /** Node.js handlers that do not resolve to backend/src/lambda (skipped). */
  unresolved: string[];
}

function scanStack(stack: StackKey, template: Template): StackScan {
  const scanned: ScannedFunction[] = [];
  const unresolved: string[] = [];
  for (const fn of extractLambdaEnvMap(template)) {
    const source = handlerToSourceFile(fn.handler);
    if (!source) {
      unresolved.push(`${fn.logicalId} (${fn.handler})`);
      continue;
    }
    scanned.push({ ...fn, stack, reads: envReadSitesTransitive(source) });
  }
  return { scanned, unresolved };
}

/** Reads not provided by the function's Environment and not ambient. */
function missingReads(fn: ScannedFunction): string[] {
  return [...fn.reads.keys()]
    .filter((v) => !AMBIENT_VARS.has(v) && !fn.envKeys.has(v))
    .sort();
}

describe("Handler environment-variable contract guard — satellite stacks", () => {
  let scans: Record<StackKey, StackScan>;
  let savedSkipBundling: string | undefined;
  let savedHostUrl: string | undefined;

  beforeAll(() => {
    savedSkipBundling = process.env.CITADEL_SKIP_BUNDLING;
    savedHostUrl = process.env.HOST_URL;
    process.env.CITADEL_SKIP_BUNDLING = "1";
    delete process.env.HOST_URL; // keep the optional notifier link unset
    const { templates } = synthAllStacks();
    scans = {} as Record<StackKey, StackScan>;
    for (const k of STACK_KEYS) scans[k] = scanStack(k, templates[k]);
  });

  afterAll(() => {
    if (savedSkipBundling === undefined)
      delete process.env.CITADEL_SKIP_BUNDLING;
    else process.env.CITADEL_SKIP_BUNDLING = savedSkipBundling;
    if (savedHostUrl !== undefined) process.env.HOST_URL = savedHostUrl;
  });

  const allScanned = (): ScannedFunction[] =>
    STACK_KEYS.flatMap((k) => scans[k].scanned);

  test.each(STACK_KEYS)(
    "%s: at least one Node.js handler was resolved and scanned (sanity)",
    (k) => {
      expect(scans[k].scanned.length).toBeGreaterThan(0);
    },
  );

  test("every scanned Node.js handler maps to an existing backend/src/lambda source file", () => {
    for (const fn of allScanned()) {
      expect(handlerToSourceFile(fn.handler)).toBeDefined();
    }
  });

  test("every process.env var read by a satellite-stack handler is provided, ambient, or classified", () => {
    const classified = keySet(KNOWN_GAPS, EXCLUDED, UNREACHED_SECURITY);
    const violations: string[] = [];

    for (const fn of allScanned()) {
      for (const v of missingReads(fn)) {
        if (isClassified(classified, fn.stack, fn.handler, v)) continue;
        const sites = [...(fn.reads.get(v) ?? [])].sort().join(", ");
        violations.push(
          `${fn.stack}/${fn.logicalId} (${fn.handler}): reads process.env.${v} in [${sites}] but CDK does not set it`,
        );
      }
    }

    expect(violations).toEqual([]);
  });

  test("security-mode vars reached by a handler are set, unless a proven-unreached entry exists", () => {
    const unreached = keySet(UNREACHED_SECURITY);
    const violations: string[] = [];
    for (const fn of allScanned()) {
      for (const v of securityModeReads(fn.reads)) {
        if (fn.envKeys.has(v)) continue;
        if (isClassified(unreached, fn.stack, fn.handler, v)) continue;
        violations.push(
          `${fn.stack}/${fn.logicalId} (${fn.handler}): security-mode var ${v} is read but not set`,
        );
      }
    }
    expect(violations).toEqual([]);
  });

  test("no KNOWN_GAPS or EXCLUDED entry names a security-mode var", () => {
    const offenders = [...KNOWN_GAPS, ...EXCLUDED]
      .filter((c) => SECURITY_MODE_REQUIRED.has(c.variable))
      .map(key);
    expect(offenders).toEqual([]);
  });

  test("every classification entry has a one-line reason, and the lists share no key", () => {
    const all = [...KNOWN_GAPS, ...EXCLUDED, ...UNREACHED_SECURITY];
    const badReason = all
      .filter((c) => c.reason.trim().length < 10 || c.reason.includes("\n"))
      .map(key);
    expect(badReason).toEqual([]);
    const keys = all.map(key);
    expect(keys.filter((k, i) => keys.indexOf(k) !== i)).toEqual([]);
  });

  test("stale-entry guard: every classification entry is still read by its handler and still not set", () => {
    const stale: string[] = [];
    const groupLive = new Map<string, boolean>();

    for (const entry of [...KNOWN_GAPS, ...EXCLUDED, ...UNREACHED_SECURITY]) {
      const stacks = entry.stack === "*" ? STACK_KEYS : [entry.stack];
      const fns = stacks
        .flatMap((s) => scans[s].scanned)
        .filter((f) => entry.handler === "*" || f.handler === entry.handler);
      const live = fns.some(
        (f) => f.reads.has(entry.variable) && !f.envKeys.has(entry.variable),
      );

      if (entry.group) {
        const gk = `${entry.stack}::${entry.handler}::${entry.group}`;
        groupLive.set(gk, (groupLive.get(gk) ?? false) || live);
        continue;
      }
      if (fns.length === 0) {
        stale.push(`${key(entry)}: handler not found in ${entry.stack}`);
      } else if (!live) {
        stale.push(
          `${key(entry)}: no matching function reads it while lacking it — remove the entry`,
        );
      }
    }
    for (const [gk, live] of groupLive) {
      if (!live) stale.push(`${gk}: whole group is stale — remove it`);
    }
    expect(stale).toEqual([]);
  });

  // -------------------------------------------------------------------------
  // Negative controls: prove each guard branch can fail.
  // -------------------------------------------------------------------------

  test("negative control: a missing read on a real function is reported when unclassified", () => {
    const fn = allScanned()[0];
    const injected: ScannedFunction = {
      ...fn,
      reads: new Map([
        ...fn.reads,
        ["SYNTHETIC_UNSET_VAR_V1", new Set(["x.ts"])],
      ]),
    };
    expect(missingReads(injected)).toContain("SYNTHETIC_UNSET_VAR_V1");
    expect(
      isClassified(
        keySet(KNOWN_GAPS, EXCLUDED, UNREACHED_SECURITY),
        fn.stack,
        fn.handler,
        "SYNTHETIC_UNSET_VAR_V1",
      ),
    ).toBe(false);
  });

  test("negative control: security-mode detection keys on the reading file, not the variable name", () => {
    expect(
      securityModeReads(
        new Map([
          ["ENVIRONMENT", new Set(["lambda/agent-config-resolver.ts"])],
        ]),
      ),
    ).toEqual(["ENVIRONMENT"]);
    // emf.ts reads ENVIRONMENT only as a metric dimension.
    expect(
      securityModeReads(new Map([["ENVIRONMENT", new Set(["utils/emf.ts"])]])),
    ).toEqual([]);
    expect(
      securityModeReads(
        new Map([
          ["ROLE_GATE_PARAMETER", new Set(["utils/role-gate-mode.ts"])],
        ]),
      ),
    ).toEqual(["ROLE_GATE_PARAMETER"]);
  });

  test("negative control: the security rule fires when a security var is removed from a function's env", () => {
    const fn = allScanned().find((f) =>
      securityModeReads(f.reads).includes("ENVIRONMENT"),
    );
    expect(fn).toBeDefined();
    const withoutEnv: ScannedFunction = {
      ...fn!,
      envKeys: new Set([...fn!.envKeys].filter((k) => k !== "ENVIRONMENT")),
    };
    const flagged = securityModeReads(withoutEnv.reads).filter(
      (v) => !withoutEnv.envKeys.has(v),
    );
    expect(flagged).toContain("ENVIRONMENT");
  });

  test("the handler files named by classification entries exist on disk", () => {
    const missing = [...KNOWN_GAPS, ...EXCLUDED, ...UNREACHED_SECURITY]
      .filter((c) => c.handler !== "*")
      .filter((c) => {
        const f = handlerToSourceFile(c.handler);
        return !f || !fs.existsSync(f);
      })
      .map(key);
    expect(missing).toEqual([]);
  });

  test("prints scan coverage for triage", () => {
    const lines = STACK_KEYS.map(
      (k) =>
        `  ${k}: ${scans[k].scanned.length} scanned, ${scans[k].unresolved.length} skipped (non-src handlers)`,
    );
    // eslint-disable-next-line no-console
    console.log(`All-stacks env contract coverage:\n${lines.join("\n")}`);
    expect(path.basename(__filename)).toContain("env-contract");
  });
});
