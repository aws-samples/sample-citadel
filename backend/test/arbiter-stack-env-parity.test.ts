import * as cdk from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as events from "aws-cdk-lib/aws-events";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as appsync from "aws-cdk-lib/aws-appsync";
import { Bucket } from "aws-cdk-lib/aws-s3";
import * as fs from "fs";
import * as path from "path";
import {
  scaffoldBackendAssetDirs,
  scaffoldArbiterStubs,
} from "./helpers/scaffold-stub-assets";

scaffoldBackendAssetDirs(["dist/lambda", "src/schema"]);
scaffoldArbiterStubs();

import { ArbiterStack } from "../lib/arbiter-stack";

const ARBITER_ROOT = path.resolve(__dirname, "../../arbiter");

/**
 * GENERIC env-var parity guard.
 *
 * Contract: every environment variable a Lambda handler READS from its own
 * runtime (os.environ[...] / os.environ.get(...) / os.getenv(...)) — across its
 * entry package AND the specific shared-layer seam modules it executes — must
 * be PROVIDED on the corresponding synthesized CDK function, unless it is on a
 * documented allowlist of genuinely-optional / ambient / subprocess-injected
 * vars.
 *
 * This is the class of defect behind Bug C: the worker's governed-tool path
 * reads GOVERNANCE_LEDGER_TABLE (in the layer module arbiter/governance/
 * ledger.py) to write its write-once legibility record, but the WorkerAgentWrapper
 * function env never set it — so every governed tool call failed closed
 * ("cannot produce legibility record"). A FakeTable / unit test cannot see a
 * missing *deployment* env var; only a synth-vs-source parity check does.
 *
 * Scoping (deliberate, documented): we scan each function's entry directory
 * plus ONLY the layer seam modules that function actually runs — not the whole
 * shared layer — so unrelated layer modules (e.g. governance/engine.py,
 * d4_retrospective.py) don't over-attribute their env reads to a function that
 * never executes them.
 */

const ENV_READ_PATTERNS = [
  /os\.environ\.get\(\s*['"]([A-Z0-9_]+)['"]/g,
  /os\.getenv\(\s*['"]([A-Z0-9_]+)['"]/g,
  /os\.environ\[\s*['"]([A-Z0-9_]+)['"]\s*\]/g,
];

function pyFilesUnder(target: string): string[] {
  const abs = path.join(ARBITER_ROOT, target);
  const stat = fs.statSync(abs);
  if (stat.isFile()) return [abs];
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        // Skip test + cache dirs — we want production runtime reads only.
        if (entry.name === "__tests__" || entry.name === "__pycache__")
          continue;
        walk(p);
      } else if (entry.name.endsWith(".py")) {
        out.push(p);
      }
    }
  };
  walk(abs);
  return out;
}

function envVarsRead(targets: string[]): Set<string> {
  const names = new Set<string>();
  for (const t of targets) {
    for (const file of pyFilesUnder(t)) {
      const src = fs.readFileSync(file, "utf8");
      for (const re of ENV_READ_PATTERNS) {
        for (const m of src.matchAll(re)) names.add(m[1]);
      }
    }
  }
  return names;
}

function functionEnvKeys(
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
 * Allowlist of env vars a handler may read WITHOUT the CDK function setting
 * them, each with a documented reason. Split into a shared set (ambient /
 * Lambda-runtime / subprocess-injected) and per-function optional/feature-gated
 * sets. Anything read but not here AND not set on the function fails the test.
 */
const AMBIENT_OR_SUBPROCESS = new Set<string>([
  // Lambda runtime / ambient credentials + tracing — injected by the platform.
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_REGION",
  "PATH",
  "_X_AMZN_TRACE_ID",
  // Set by the Lambda runtime; the worker reads both to confirm it is inside the
  // function sandbox before sweeping stray processes.
  "AWS_LAMBDA_FUNCTION_NAME",
  "LAMBDA_TASK_ROOT",
  // Per-invocation dispatch context the worker sets on the agent SUBPROCESS's
  // env at launch (never a CDK function env var): see workerWrapper subprocess
  // launch. All CITADEL_* + MODEL_OVERRIDE are in this class.
  "CITADEL_AGENT_ID",
  // Parked tool-approval resume (CIT-031): the call keys a human approved for
  // this node, read by the parent from the execution row and handed to the
  // child; absent -> nothing approved (a call parks again, never runs).
  "CITADEL_APPROVED_TOOL_CALLS",
  // Approval policies (CIT-031): "1" when the parent has APPROVAL_POLICIES_TABLE
  // configured and put the policies in the governance snapshot; absent -> the
  // policy phase is skipped.
  "CITADEL_APPROVAL_POLICIES",
  "CITADEL_DISPATCH_GENERATION",
  "CITADEL_EVAL_RUN_ID",
  "CITADEL_EXECUTION_ID",
  // Tool-execution ledger broker (CIT-834): the child's ledger transport switch.
  // build_subprocess_env sets it for the child only, after the vender confirmed
  // the session can call the broker. It must NEVER be a function env var: set on
  // the worker it would send the worker's own ledger steps through the broker.
  // The worker's configuration is the different name LEDGER_BROKER_URL.
  "CITADEL_LEDGER_BROKER_URL",
  "CITADEL_NODE_ID",
  "CITADEL_ORG_ID",
  "CITADEL_WORKFLOW_ID",
  "CITADEL_WORKFLOW_DEFINITION_ID",
  "MODEL_OVERRIDE",
]);

/**
 * Agent-process environment contract for the constitution gate
 * (arbiter/workerWrapper/constitution_gate.py).
 *
 * The worker PARENT builds the agent CHILD process env in
 * `build_subprocess_env` (arbiter/workerWrapper/worker_governance.py). Those
 * variables are an in-process contract between parent and child, never Lambda
 * configuration, so they must NOT be set on the CDK function. They are
 * classified here, and `classified agent-process env` below keeps each list
 * honest against the Python source so it cannot go stale.
 */
const WORKER_GOVERNANCE_FILE = "workerWrapper/worker_governance.py";
const CONSTITUTION_GATE_FILE = "workerWrapper/constitution_gate.py";

// Injected by build_subprocess_env; the test asserts each is still set there.
const SUBPROCESS_PROVIDED = new Set<string>([
  "CITADEL_RUN_ID", // server-minted run id; absent -> '' (omitted from evidence)
  "CITADEL_DECLARED_TOOLS", // declared tool list; absent -> None (scope unknown)
  "CITADEL_GOVERNANCE_STATE_FILE", // parent-loaded snapshot; absent -> live read
  "CITADEL_CONSTITUTION_MODE", // mode the parent loaded, for an untrusted table; absent -> strict
]);

// Read by the gate with a documented default but not yet set by any producer.
// The test asserts build_subprocess_env still does NOT set them; once a
// producer lands, move the variable to SUBPROCESS_PROVIDED.
const SUBPROCESS_RESERVED_UNSET = new Set<string>([
  "CITADEL_AGENT_DOMAIN", // absent -> '*' (all domains)
  "CITADEL_APP_ID", // absent -> None (no registry scope)
]);

// Security-mode variables. A handler reading one of these changes its
// enforcement posture, so the read must be a deliberate, declared decision and
// never an unclassified default. Each entry states the only acceptable
// deployed state; today that is ABSENT for every entry.
//
// ARBITER_GOVERNANCE_BYPASS: 'true' forces shadow-style dispatch (evaluate,
// record, always proceed) even when the persisted mode is 'strict'
// (arbiter/workerWrapper/constitution_gate.py, arbiter/supervisor/index.py;
// docs/GOVERNANCE_ROLLOUT_RUNBOOK.md "Emergency override"). It is a
// human-operator incident switch applied to a live function, never IaC. A
// deployed stack must never carry it, so the contract asserts absence on every
// synthesized Lambda in every synth, and fails if a new handler starts reading
// it without being declared here.
interface SecurityModeVar {
  // Source files (relative to arbiter/) that read the variable.
  readers: string[];
  // Handler functions (logical id prefix) whose scanned sources read it.
  handlers: string[];
  why: string;
}
const SECURITY_MODE_REQUIRED: Record<string, SecurityModeVar> = {
  ARBITER_GOVERNANCE_BYPASS: {
    readers: ["workerWrapper/constitution_gate.py", "supervisor/index.py"],
    handlers: ["WorkerAgentWrapper", "SupervisorAgent"],
    why: "emergency governance override; must never be set by IaC",
  },
};

function buildSubprocessEnvBody(): string {
  const src = fs.readFileSync(
    path.join(ARBITER_ROOT, WORKER_GOVERNANCE_FILE),
    "utf8",
  );
  const start = src.indexOf("def build_subprocess_env(");
  if (start < 0) throw new Error("build_subprocess_env not found");
  const rest = src.slice(start + 1);
  const next = rest.search(/\n(?:def|class) /);
  return next < 0 ? rest : rest.slice(0, next);
}

function setsInSubprocessEnv(body: string, name: string): boolean {
  return new RegExp(`env\\[\\s*['"]${name}['"]\\s*\\]\\s*=`).test(body);
}

interface Target {
  name: string;
  logicalIdPrefix: string;
  // Entry package + the specific layer seam modules this function executes.
  sources: string[];
  // Function-specific optional / feature-gated / tunable vars (read defensively
  // via .get() with a fallback/skip), documented per entry.
  optional: Set<string>;
  // Individually verified, real deployment gaps that are NOT fixed here
  // because the fix needs an IAM/design decision. Each entry carries its
  // reason. The test fails when an entry stops being a gap (variable no
  // longer read, or now set), so the list cannot go stale.
  knownGaps?: Record<string, string>;
}

const TARGETS: Target[] = [
  {
    name: "WorkerAgentWrapper",
    logicalIdPrefix: "WorkerAgentWrapper",
    sources: [
      "workerWrapper",
      // Governed-tool legibility seam (write-once ledger) — GOVERNANCE_LEDGER_TABLE
      // lives here, NOT in workerWrapper/. This is the Bug C seam.
      "governance/ledger.py",
      // Row TTL of the ledger rows and approval grants the worker writes
      // (CIT-649): retention.py reads LEDGER_RETENTION_DAYS.
      "governance/retention.py",
      // Governance enforcement-mode resolution: hierarchy.py reads ENVIRONMENT
      // to build the SSM path for enforce/effective_at parameters.
      "governance/hierarchy.py",
      // Tool-idempotency ledger the worker reserves/finalizes against.
      "governance/tool_execution_ledger.py",
      // Per-target circuit breaker store the worker consults at the tool seam
      // (task 28d624b1). Reads the TOOL_BREAKER_* tunables via BreakerConfig.
      "governance/tool_breaker_store.py",
    ],
    optional: new Set<string>([
      // Feature-gated / defensive reads (os.environ.get(...) with None/default,
      // never fail-closed for the core path). TOOLS_CONFIG_TABLE is NOT here:
      // the dispatch-time spec gate fails closed without it (CIT-578), so the
      // function must carry it.
      "DENIED_TOOLS", // optional deny list; '' default
      // CIT-641: blocking approval-policy selectors for the supervisor path.
      // Subprocess-injected per dispatch (build_subprocess_env, like
      // DENIED_TOOLS and TOOL_BREAKER_TARGETS — never a CDK env var). It is
      // read wherever no selectors are passed in: by the GovernanceEvaluator
      // the agent_runner child builds, and in the Lambda process on the
      // compensation path (compensation_executor.build_compensation_hook) and
      // the console tool-run path (tool_run_handler.process_tool_run ->
      // record_governance_decision). It is unset there, so no selectors apply.
      // A value on the function would reach every child that gets no selectors
      // of its own, and every compensation and tool run.
      "DENIED_TOOL_SELECTORS",
      "EVENT_BUS_NAME", // legacy alias; the worker emits on COMPLETION_BUS_NAME (which IS set)
      "WORKER_MAX_PROMPT_ADDITION_CHARS", // size cap tunable; has a default
      // tool-execution-ledger tunables — all have defaults (_int_env/_float_env):
      "TOOL_LEDGER_TTL_SECONDS",
      "TOOL_RESULT_MAX_INLINE_BYTES",
      "TOOL_LEDGER_LEASE_SECONDS",
      "TOOL_LEDGER_POLL_TIMEOUT_SECONDS",
      "TOOL_LEDGER_POLL_INTERVAL_SECONDS",
      // tool-target breaker (task 28d624b1): TARGETS is subprocess-injected per
      // dispatch (build_subprocess_env, like DENIED_TOOLS — never a CDK env
      // var); TTL_SECONDS and OPEN_ON_THROTTLE have defaults (_int_env/_bool_env)
      // so are not required on the function env. The remaining TOOL_BREAKER_*
      // (TABLE/THRESHOLD/WINDOW/RECOVERY/PROBE_LEASE/CACHE_TTL) ARE set on the
      // function env, so parity holds for them.
      "TOOL_BREAKER_TARGETS",
      "TOOL_BREAKER_TTL_SECONDS",
      "TOOL_BREAKER_OPEN_ON_THROTTLE",
      // governance ledger correlation id — best-effort, absent-tolerant:
    ]),
  },
  {
    name: "StepRunnerFunction",
    logicalIdPrefix: "StepRunnerFunction",
    sources: [
      "stepRunner",
      // Governance enforcement-mode resolution: hierarchy.py reads ENVIRONMENT
      // to build the SSM path for enforce/effective_at parameters. Loaded
      // dynamically by executor.py's _load_release_governance_modules().
      "governance/hierarchy.py",
      // The release gate's own mode (CIT-734): release_gate_mode.py reads
      // RELEASE_GATE_MODE_PARAMETER, so the function must carry it.
      "governance/release_gate_mode.py",
      // The authority gate (CIT-817): dispatch_authority_mode.py reads
      // DISPATCH_AUTHORITY_MODE_PARAMETER, and the finding it writes goes
      // through ledger.py (GOVERNANCE_LEDGER_TABLE) and retention.py
      // (LEDGER_RETENTION_DAYS), so the function must carry all three.
      "governance/dispatch_authority_mode.py",
      "governance/ledger.py",
      "governance/retention.py",
    ],
    optional: new Set<string>([
      "REGISTRY_ENABLED", // registry feature gate; default off
      "REGISTRY_ID", // only read when REGISTRY_ENABLED
      "WORKFLOW_TIMEOUT_SECONDS", // watchdog tunable; has a default
      "RELEASE_DISPATCH_ENVIRONMENT", // release-dispatch feature switch; feature-gated env
      // timeout_watchdog.py lives in the stepRunner asset dir but is only
      // executed by the WorkflowTimeoutWatchdogFunction, not this handler.
      "APPROVAL_TIMEOUT_SECONDS",
    ]),
  },
  {
    name: "EvalJudge",
    logicalIdPrefix: "EvalJudge",
    sources: ["eval_judge"],
    optional: new Set<string>([
      // Defaults to /citadel/eval-replay-bucket-${ENVIRONMENT}, the name the
      // stack provisions; ENVIRONMENT is set on the function.
      "REPLAY_BUCKET_PARAM",
    ]),
  },
  {
    name: "FabricatorAgent",
    logicalIdPrefix: "FabricatorAgent",
    // The design-assessment gate (fabricator/design_assessment_gate.py) reads
    // the enforcement mode (hierarchy.py) and writes a ledger finding
    // (ledger.py, retention.py) when a request carries no Project id.
    sources: [
      "fabricator",
      "governance/hierarchy.py",
      "governance/ledger.py",
      "governance/retention.py",
    ],
    optional: new Set<string>([]),
  },
  {
    name: "SeedAgentConfigFunction",
    logicalIdPrefix: "SeedAgentConfigFunction",
    sources: ["seedConfig"],
    optional: new Set<string>([
      // Smoke-fixture table, read only behind SMOKE_FIXTURES_ENABLED, which
      // the stack sets in non-prod environments only.
      "SMOKE_IDEMPOTENCY_TABLE",
    ]),
  },
  {
    name: "SupervisorAgent",
    logicalIdPrefix: "SupervisorAgent",
    sources: [
      "supervisor",
      "governance/models.py",
      "governance/hierarchy.py",
      "governance/engine.py",
      "governance/ledger.py",
      "governance/retention.py",
      "governance/release_resolution.py",
      "governance/grandfathering.py",
      "governance/record_approval.py",
      // The release gate's own mode (CIT-734): release_gate_mode.py reads
      // RELEASE_GATE_MODE_PARAMETER, so the function must carry it.
      "governance/release_gate_mode.py",
    ],
    optional: new Set<string>([]),
  },
  {
    // CIT-569: asset is arbiter/ledgerExport (handler index.handler).
    name: "LedgerExportFunction",
    logicalIdPrefix: "LedgerExportFunction",
    sources: ["ledgerExport/index.py"],
    optional: new Set<string>([]),
  },
  {
    // CIT-834: asset is arbiter/ledgerBroker (handler index.handler). It runs the
    // ledger module's table paths (never the child's broker transport), and the
    // result-offload reads, so both files are scanned.
    name: "ToolLedgerBroker",
    logicalIdPrefix: "ToolLedgerBroker",
    sources: ["ledgerBroker/index.py", "governance/tool_execution_ledger.py"],
    optional: new Set<string>([
      // The tunables fall back to defaults; the switch must stay UNSET here
      // (a test below pins that no classified agent-process variable is set).
      "TOOL_LEDGER_TTL_SECONDS",
      "TOOL_RESULT_MAX_INLINE_BYTES",
      "TOOL_LEDGER_LEASE_SECONDS",
      "TOOL_LEDGER_POLL_TIMEOUT_SECONDS",
      "TOOL_LEDGER_POLL_INTERVAL_SECONDS",
    ]),
  },
  {
    // CIT-563: asset is arbiter/supervisorWatchdog (handler index.handler).
    name: "OrchestrationWatchdogFunction",
    logicalIdPrefix: "OrchestrationWatchdogFunction",
    sources: ["supervisorWatchdog/index.py", "governance/retention.py"],
    optional: new Set<string>([]),
  },
  {
    name: "WorkflowTimeoutWatchdogFunction",
    logicalIdPrefix: "WorkflowTimeoutWatchdogFunction",
    // The deployed watchdog is stepRunner/timeout_watchdog.py (handler
    // `timeout_watchdog.handler`) and the stepRunner modules it imports.
    // stepRunner/index.py is the StepRunnerFunction entry and is not run here.
    sources: [
      "stepRunner/timeout_watchdog.py",
      "stepRunner/executor.py",
      "stepRunner/events.py",
      "stepRunner/dag.py",
      "stepRunner/condition.py",
      "stepRunner/retry.py",
      "governance/hierarchy.py",
    ],
    optional: new Set<string>([
      // Same classification as StepRunnerFunction: registry createdAt lookup
      // for grandfathering; absent -> conservative bypass, never fail-open.
      "REGISTRY_ENABLED",
      "REGISTRY_ID",
    ]),
    // schedule_frontier -> executor.invoke_node runs the release gate, the
    // record-approval gate and the approval-park check on every stalled-node
    // re-dispatch. None of their inputs are on this function: the release gate
    // is skipped (RELEASE_DISPATCH_ENVIRONMENT unset) and the approval gate
    // reads Table(None) and fails closed in strict. Wiring them needs read
    // grants (agent config table, release tables) that the watchdog role
    // deliberately lacks (least-privilege decision a41e12a6; the Step Runner
    // test pins dynamodb:Query as NOT granted), so this is a design change
    // tracked as a follow-up, not a one-line env fix. ORGANIZATIONS_TABLE and
    // the deployment enforcement mode source (ENVIRONMENT plus a GetParameter
    // grant on the enforce and effective_at parameters) are wired like the
    // worker, step runner and supervisor, so the per-org override is
    // consulted when the deployment mode is below strict.
    knownGaps: {
      AGENT_CONFIG_TABLE: "approval gate GetItem target; role has no grant",
      APPROVAL_GATE_ENABLED: "executor module-level pause/park switch",
      RELEASE_DISPATCH_ENVIRONMENT: "release gate feature switch",
    },
  },
];

/**
 * Synthesizes the arbiter stack for one environment name. Every optional
 * table prop that gates a function env var (apps, release tables) is supplied
 * so those conditional vars are exercised rather than skipped.
 */
function synthArbiterStack(environment: string): Template {
  const app = new cdk.App({ context: { "aws:cdk:bundling-stacks": [] } });
  const backendStack = new cdk.Stack(app, "MockBackendStack", {
    env: { account: "123456789012", region: "us-east-1" },
  });
  const agentEventBus = new events.EventBus(backendStack, "AgentEventBus", {
    eventBusName: `citadel-agents-${environment}`,
  });
  const mkTable = (id: string, name: string, pk: string) =>
    new dynamodb.Table(backendStack, id, {
      tableName: name,
      partitionKey: { name: pk, type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
  const agentConfigTable = mkTable(
    "AgentConfigTable",
    `citadel-agents-${environment}`,
    "agentId",
  );
  const workflowsTable = mkTable(
    "WorkflowsTable",
    `citadel-workflows-${environment}`,
    "workflowId",
  );
  const executionsTable = mkTable(
    "ExecutionsTable",
    `citadel-executions-${environment}`,
    "executionId",
  );
  const executionSpecificationsTable = mkTable(
    "ExecutionSpecificationsTable",
    `citadel-execution-specifications-${environment}`,
    "specId",
  );
  const appsTable = mkTable(
    "AppsTable",
    `citadel-apps-${environment}`,
    "appId",
  );
  const agentReleasesTable = mkTable(
    "AgentReleasesTable",
    `citadel-agent-releases-${environment}`,
    "agentId",
  );
  // CIT-217 slice 2: hierarchy.py reads ORGANIZATIONS_TABLE to resolve a
  // per-organisation enforcement override, so every function that loads it
  // must carry the env var.
  const organisationTable = mkTable(
    "OrganisationTable",
    `citadel-organisations-${environment}`,
    "orgId",
  );
  const environmentReleasePointersTable = mkTable(
    "EnvironmentReleasePointersTable",
    `citadel-environment-release-pointers-${environment}`,
    "pointerKey",
  );
  const codeBucket = new Bucket(backendStack, "CodeBucket", {
    bucketName: `citadel-code-${environment}`,
  });
  const fanoutFunction = new lambda.Function(backendStack, "FanoutFunction", {
    runtime: lambda.Runtime.NODEJS_26_X,
    handler: "workflow-progress-fanout.handler",
    code: lambda.Code.fromAsset("dist/lambda"),
    timeout: cdk.Duration.seconds(30),
  });
  const appSyncApi = new appsync.GraphqlApi(backendStack, "MockApi", {
    name: "mock-api",
    schema: appsync.SchemaFile.fromAsset(
      path.resolve(__dirname, "../src/schema/schema.graphql"),
    ),
  });

  const stack = new ArbiterStack(app, "TestArbiterStack", {
    environment,
    env: { account: "123456789012", region: "us-east-1" },
    agentEventBus,
    agentConfigTable,
    codeBucket,
    workflowsTable,
    executionsTable,
    fanoutFunction,
    appSyncEndpoint: appSyncApi.graphqlUrl,
    executionSpecificationsTable,
    appsTable,
    agentReleasesTable,
    environmentReleasePointersTable,
    organisationTable,
  });
  return Template.fromStack(stack);
}

describe("ArbiterStack — handler env-var parity (deployment contract)", () => {
  let template: Template;
  // A deployed-shaped synth (prod) used to assert security-mode absence.
  let prodTemplate: Template;

  beforeAll(() => {
    template = synthArbiterStack("test");
    prodTemplate = synthArbiterStack("prod");
  });

  for (const target of TARGETS) {
    test(`${target.name}: every required env var it reads is set on the function`, () => {
      const read = envVarsRead(target.sources);
      const provided = functionEnvKeys(template, target.logicalIdPrefix);

      const missing: string[] = [];
      for (const name of read) {
        if (AMBIENT_OR_SUBPROCESS.has(name)) continue;
        if (target.optional.has(name)) continue;
        if (name in SECURITY_MODE_REQUIRED) continue; // asserted separately
        if (target.knownGaps && name in target.knownGaps) continue;
        if (target.name === "WorkerAgentWrapper") {
          if (SUBPROCESS_PROVIDED.has(name)) continue;
          if (SUBPROCESS_RESERVED_UNSET.has(name)) continue;
        }
        if (!provided.has(name)) missing.push(name);
      }
      expect({ fn: target.name, missing: missing.sort() }).toEqual({
        fn: target.name,
        missing: [],
      });
    });
  }

  test("every known gap is still a real gap (list is not stale)", () => {
    const stale: string[] = [];
    for (const target of TARGETS) {
      if (!target.knownGaps) continue;
      const read = envVarsRead(target.sources);
      const provided = functionEnvKeys(template, target.logicalIdPrefix);
      for (const name of Object.keys(target.knownGaps)) {
        if (!read.has(name) || provided.has(name)) {
          stale.push(`${target.name}:${name}`);
        }
      }
    }
    expect(stale).toEqual([]);
  });

  describe("security-mode variables (SECURITY_MODE_REQUIRED)", () => {
    const entries = Object.entries(SECURITY_MODE_REQUIRED);

    test.each(entries)(
      "%s is still read by each declared reader (list is not stale)",
      (_name, def) => {
        for (const reader of def.readers) {
          expect({
            reader,
            reads: envVarsRead([reader]).has(_name),
          }).toEqual({ reader, reads: true });
        }
      },
    );

    test("every handler whose scanned sources read a security-mode variable is declared for it", () => {
      const undeclared: string[] = [];
      for (const target of TARGETS) {
        const read = envVarsRead(target.sources);
        for (const [name, def] of entries) {
          if (read.has(name) && !def.handlers.includes(target.name)) {
            undeclared.push(`${target.name} reads ${name}`);
          }
        }
      }
      expect(undeclared).toEqual([]);
    });

    test("every declared handler is a scanned target and still reads the variable", () => {
      const problems: string[] = [];
      for (const [name, def] of entries) {
        for (const handler of def.handlers) {
          const target = TARGETS.find((t) => t.name === handler);
          if (!target) {
            problems.push(`${name}: ${handler} is not in TARGETS`);
          } else if (!envVarsRead(target.sources).has(name)) {
            problems.push(`${name}: ${handler} no longer reads it`);
          }
        }
      }
      expect(problems).toEqual([]);
    });

    test.each([
      ["test", () => template],
      ["prod", () => prodTemplate],
    ])(
      "no synthesized Lambda sets a security-mode variable (%s synth)",
      (_label, getTemplate) => {
        const fns = getTemplate().findResources("AWS::Lambda::Function");
        const offenders: string[] = [];
        for (const [logicalId, res] of Object.entries(fns)) {
          const vars =
            (
              res as {
                Properties?: {
                  Environment?: { Variables?: Record<string, unknown> };
                };
              }
            ).Properties?.Environment?.Variables ?? {};
          for (const name of Object.keys(SECURITY_MODE_REQUIRED)) {
            if (name in vars) offenders.push(`${logicalId} sets ${name}`);
          }
        }
        expect(offenders).toEqual([]);
      },
    );
  });

  describe("classified agent-process env", () => {
    const classified = [...SUBPROCESS_PROVIDED, ...SUBPROCESS_RESERVED_UNSET];

    test.each([...SUBPROCESS_PROVIDED])(
      "%s is still set by build_subprocess_env",
      (name) => {
        expect(setsInSubprocessEnv(buildSubprocessEnvBody(), name)).toBe(true);
      },
    );

    test.each([...SUBPROCESS_RESERVED_UNSET])(
      "%s has no producer in build_subprocess_env (move to SUBPROCESS_PROVIDED once one lands)",
      (name) => {
        expect(setsInSubprocessEnv(buildSubprocessEnvBody(), name)).toBe(false);
      },
    );

    test.each(classified)(
      "%s is still read by the constitution gate (list is not stale)",
      (name) => {
        expect(envVarsRead([CONSTITUTION_GATE_FILE])).toContain(name);
      },
    );

    test("no classified agent-process variable is set on the WorkerAgentWrapper function", () => {
      const provided = functionEnvKeys(template, "WorkerAgentWrapper");
      const leaked = classified.filter((name) => provided.has(name));
      expect(leaked).toEqual([]);
    });
  });

  test("GOVERNANCE_LEDGER_TABLE is wired on the worker (Bug C regression guard)", () => {
    // The specific var behind Bug C — pinned so a future edit that drops it
    // fails loudly even if the generic scan is later rescoped.
    const provided = functionEnvKeys(template, "WorkerAgentWrapper");
    expect(provided.has("GOVERNANCE_LEDGER_TABLE")).toBe(true);
  });

  test("AGENT_LOG_LEVEL is wired on the worker (agent-subprocess log-level fix)", () => {
    // The tool-seam INFO log lines (tool_idempotency_hook.py et al.) never
    // reached CloudWatch because nothing configured a logging level in the
    // agent_runner subprocess. Delivered server-side on the static function
    // env — pinned here so a future edit that drops it fails loudly.
    const fns = template.findResources("AWS::Lambda::Function");
    const match = Object.entries(fns).find(([id]) =>
      id.startsWith("WorkerAgentWrapper"),
    );
    expect(match).toBeDefined();
    const vars =
      (
        match![1] as {
          Properties?: {
            Environment?: { Variables?: Record<string, unknown> };
          };
        }
      ).Properties?.Environment?.Variables ?? {};
    expect(vars).toHaveProperty("AGENT_LOG_LEVEL");
    expect(vars.AGENT_LOG_LEVEL).toBe("INFO");
  });

  // -----------------------------------------------------------------
  // CIT-772: the Supervisor chooses the dispatch queue from its own
  // environment instead of the agent's config, so the function must carry
  // both queue URLs, each the same queue the seed function is given, and the
  // two must differ.
  // -----------------------------------------------------------------
  test("supervisor carries the worker and fabricator queue URLs", () => {
    const envOf = (prefix: string): Record<string, unknown> => {
      const fns = template.findResources("AWS::Lambda::Function");
      const match = Object.entries(fns).find(([id]) => id.startsWith(prefix));
      expect(match).toBeDefined();
      return (
        (
          match![1] as {
            Properties?: {
              Environment?: { Variables?: Record<string, unknown> };
            };
          }
        ).Properties?.Environment?.Variables ?? {}
      );
    };
    const supervisor = envOf("SupervisorAgent");
    const seed = envOf("SeedAgentConfigFunction");
    expect(supervisor.WORKER_QUEUE_URL).toBeDefined();
    expect(supervisor.FABRICATOR_QUEUE_URL).toBeDefined();
    expect(supervisor.WORKER_QUEUE_URL).toEqual(seed.WORKER_QUEUE_URL);
    expect(supervisor.FABRICATOR_QUEUE_URL).toEqual(seed.FABRICATOR_QUEUE_URL);
    expect(supervisor.WORKER_QUEUE_URL).not.toEqual(
      supervisor.FABRICATOR_QUEUE_URL,
    );
  });

  // -----------------------------------------------------------------
  // CIT-632: the supervisor reads its loop bounds from the function env at
  // call time. The values must match the DEFAULT_SUPERVISOR_* constants in
  // arbiter/supervisor/index.py, so a deployed function behaves like the
  // documented defaults until an operator changes them.
  // -----------------------------------------------------------------
  test("supervisor loop caps are wired with the documented defaults", () => {
    const fns = template.findResources("AWS::Lambda::Function");
    const match = Object.entries(fns).find(([id]) =>
      id.startsWith("SupervisorAgent"),
    );
    expect(match).toBeDefined();
    const vars =
      (
        match![1] as {
          Properties?: {
            Environment?: { Variables?: Record<string, unknown> };
          };
        }
      ).Properties?.Environment?.Variables ?? {};
    expect(vars.SUPERVISOR_MAX_ROUNDS).toBe("25");
    expect(vars.SUPERVISOR_MAX_DISPATCHES_PER_ROUND).toBe("16");
    expect(vars.SUPERVISOR_TOOL_RESULT_MAX_CHARS).toBe("16000");

    const src = fs.readFileSync(
      path.join(ARBITER_ROOT, "supervisor/index.py"),
      "utf8",
    );
    const pyDefault = (name: string) =>
      src.match(new RegExp(`^${name}\\s*=\\s*(\\d+)`, "m"))?.[1];
    expect(pyDefault("DEFAULT_SUPERVISOR_MAX_ROUNDS")).toBe(
      vars.SUPERVISOR_MAX_ROUNDS,
    );
    expect(pyDefault("DEFAULT_SUPERVISOR_MAX_DISPATCHES_PER_ROUND")).toBe(
      vars.SUPERVISOR_MAX_DISPATCHES_PER_ROUND,
    );
    expect(pyDefault("DEFAULT_SUPERVISOR_TOOL_RESULT_MAX_CHARS")).toBe(
      vars.SUPERVISOR_TOOL_RESULT_MAX_CHARS,
    );
  });

  // -----------------------------------------------------------------
  // Execution pause/resume engine: APPROVAL_GATE_ENABLED must be set on
  // the StepRunnerFunction (executor.py reads it at module level) with
  // default 'false', and APPROVAL_TIMEOUT_SECONDS must be set on the
  // WorkflowTimeoutWatchdogFunction (timeoutWatchdog reads it) with
  // default '86400'.
  // -----------------------------------------------------------------
  test("APPROVAL_GATE_ENABLED is wired on the step runner with default 'false'", () => {
    const fns = template.findResources("AWS::Lambda::Function");
    const match = Object.entries(fns).find(([id]) =>
      id.startsWith("StepRunnerFunction"),
    );
    expect(match).toBeDefined();
    const vars =
      (
        match![1] as {
          Properties?: {
            Environment?: { Variables?: Record<string, unknown> };
          };
        }
      ).Properties?.Environment?.Variables ?? {};
    expect(vars).toHaveProperty("APPROVAL_GATE_ENABLED");
    expect(vars.APPROVAL_GATE_ENABLED).toBe("false");
  });

  test("APPROVAL_GATE_ENABLED is wired on the worker with default 'false'", () => {
    const fns = template.findResources("AWS::Lambda::Function");
    const match = Object.entries(fns).find(([id]) =>
      id.startsWith("WorkerAgentWrapper"),
    );
    expect(match).toBeDefined();
    const vars =
      (
        match![1] as {
          Properties?: {
            Environment?: { Variables?: Record<string, unknown> };
          };
        }
      ).Properties?.Environment?.Variables ?? {};
    expect(vars).toHaveProperty("APPROVAL_GATE_ENABLED");
    expect(vars.APPROVAL_GATE_ENABLED).toBe("false");
  });

  test("APPROVAL_GATE_ENABLED is wired on the supervisor with default 'false'", () => {
    const fns = template.findResources("AWS::Lambda::Function");
    const match = Object.entries(fns).find(([id]) =>
      id.startsWith("SupervisorAgent"),
    );
    expect(match).toBeDefined();
    const vars =
      (
        match![1] as {
          Properties?: {
            Environment?: { Variables?: Record<string, unknown> };
          };
        }
      ).Properties?.Environment?.Variables ?? {};
    expect(vars).toHaveProperty("APPROVAL_GATE_ENABLED");
    expect(vars.APPROVAL_GATE_ENABLED).toBe("false");
  });

  test("APPROVAL_TIMEOUT_SECONDS is wired on the timeout watchdog with default '86400'", () => {
    const fns = template.findResources("AWS::Lambda::Function");
    const match = Object.entries(fns).find(([id]) =>
      id.startsWith("WorkflowTimeoutWatchdogFunction"),
    );
    expect(match).toBeDefined();
    const vars =
      (
        match![1] as {
          Properties?: {
            Environment?: { Variables?: Record<string, unknown> };
          };
        }
      ).Properties?.Environment?.Variables ?? {};
    expect(vars).toHaveProperty("APPROVAL_TIMEOUT_SECONDS");
    expect(vars.APPROVAL_TIMEOUT_SECONDS).toBe("86400");
  });

  // -----------------------------------------------------------------
  // RELEASE_DEFAULT_ORG_ID must be set unconditionally on every function
  // that runs the release gate. When neither env nor context provides a
  // value, it defaults to 'Default' (the platform default organisation
  // used by the agent cache). This prevents the gate from running with
  // an empty org id.
  // -----------------------------------------------------------------
  test.each(["SupervisorAgent", "StepRunnerFunction", "WorkerAgentWrapper"])(
    "%s has RELEASE_DEFAULT_ORG_ID set to 'Default' when unset",
    (prefix) => {
      const fns = template.findResources("AWS::Lambda::Function");
      const match = Object.entries(fns).find(([id]) => id.startsWith(prefix));
      expect(match).toBeDefined();
      const vars =
        (
          match![1] as {
            Properties?: {
              Environment?: { Variables?: Record<string, unknown> };
            };
          }
        ).Properties?.Environment?.Variables ?? {};
      expect(vars).toHaveProperty("RELEASE_DEFAULT_ORG_ID");
      expect(vars.RELEASE_DEFAULT_ORG_ID).toBe("Default");
    },
  );

  // -----------------------------------------------------------------
  // Governance enforcement-mode regression guards: ENVIRONMENT must be
  // set on every function whose runtime loads hierarchy.py (which reads
  // os.environ['ENVIRONMENT'] to build the SSM path). Without it the
  // enforcement mode silently defaults to 'shadow'.
  // -----------------------------------------------------------------
  test.each(["StepRunnerFunction", "WorkerAgentWrapper", "SupervisorAgent"])(
    "%s has ENVIRONMENT set to the stack environment",
    (prefix) => {
      const provided = functionEnvKeys(template, prefix);
      expect(provided.has("ENVIRONMENT")).toBe(true);
    },
  );

  test.each(["StepRunnerFunction", "WorkerAgentWrapper", "SupervisorAgent"])(
    "%s has ssm:GetParameter on the governance enforce/effective_at parameters",
    (prefix) => {
      const fns = template.findResources("AWS::Lambda::Function");
      const match = Object.entries(fns).find(([id]) => id.startsWith(prefix));
      expect(match).toBeDefined();

      // CDK wires the Role as either { "Fn::GetAtt": ["RoleXXX", "Arn"] }
      // or { "Ref": "RoleXXX" }. Extract the role logical id from either.
      const roleProp = (
        match![1] as {
          Properties?: {
            Role?: { Ref?: string } | { "Fn::GetAtt"?: [string, string] };
          };
        }
      ).Properties?.Role;

      let roleLogicalId: string | undefined;
      if (roleProp && "Ref" in roleProp) {
        roleLogicalId = roleProp.Ref;
      } else if (roleProp && "Fn::GetAtt" in roleProp) {
        roleLogicalId = roleProp["Fn::GetAtt"]?.[0];
      }
      expect(roleLogicalId).toBeDefined();

      const policies = template.findResources("AWS::IAM::Policy");
      const hasGovernanceSsmGrant = Object.values(policies).some((pol) => {
        const props = (
          pol as {
            Properties?: {
              Roles?: Array<{ Ref?: string }>;
              PolicyDocument?: {
                Statement?: Array<{
                  Action?: string | string[];
                  Resource?: string | string[];
                }>;
              };
            };
          }
        ).Properties;
        const attachedToRole = props?.Roles?.some(
          (r) => r.Ref === roleLogicalId,
        );
        if (!attachedToRole) return false;
        return (props?.PolicyDocument?.Statement ?? []).some((stmt) => {
          const actions = Array.isArray(stmt.Action)
            ? stmt.Action
            : [stmt.Action];
          const resources = Array.isArray(stmt.Resource)
            ? stmt.Resource
            : [stmt.Resource];
          return (
            actions.includes("ssm:GetParameter") &&
            resources.some(
              (r) =>
                typeof r === "string" &&
                r.includes("/citadel/governance/enforce/"),
            ) &&
            resources.some(
              (r) =>
                typeof r === "string" &&
                r.includes("/citadel/governance/effective_at/"),
            )
          );
        });
      });
      expect(hasGovernanceSsmGrant).toBe(true);
    },
  );
});
