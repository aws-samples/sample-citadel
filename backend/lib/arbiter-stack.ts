import * as cdk from "aws-cdk-lib";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as events from "aws-cdk-lib/aws-events";
import * as targets from "aws-cdk-lib/aws-events-targets";
import * as cloudwatch from "aws-cdk-lib/aws-cloudwatch";
import * as cw_actions from "aws-cdk-lib/aws-cloudwatch-actions";
import * as sns from "aws-cdk-lib/aws-sns";
import * as kms from "aws-cdk-lib/aws-kms";
import * as iam from "aws-cdk-lib/aws-iam";
import * as logs from "aws-cdk-lib/aws-logs";
import * as ssm from "aws-cdk-lib/aws-ssm";
import * as appsync from "aws-cdk-lib/aws-appsync";
// Cfn L1 AppSync constructs — used cross-stack to attach a data source +
// resolvers to BackendStack's GraphQL API without creating those resources
// in BackendStack (which would force a stack dependency cycle, since the
// governance ledger table is owned here in ArbiterStack). Same pattern as
// governance-stack.ts.
import { aws_appsync as appsyncCfn } from "aws-cdk-lib";
import { PythonFunction } from "@aws-cdk/aws-lambda-python-alpha";
import { PolicyStatement, Effect } from "aws-cdk-lib/aws-iam";
import { Queue } from "aws-cdk-lib/aws-sqs";
import { SqsEventSource } from "aws-cdk-lib/aws-lambda-event-sources";
import {
  BlockPublicAccess,
  Bucket,
  ObjectLockRetention,
} from "aws-cdk-lib/aws-s3";
import { CapMailBroker } from "./cap-mail-broker";
import { resolveLedgerExportConfig } from "./ledger-export-config";
import { ledgerRetentionEnv } from "./ledger-retention-config";
import { CapabilityBroker, CapabilityCountersTable } from "./capability-broker";
import { HTTP_CAPABILITY } from "../src/capabilities/http/constants";
import { MCP_CAPABILITY } from "../src/capabilities/mcp/constants";
import { Construct } from "constructs";
import { NagSuppressions } from "./nag-suppressions-compat";
import {
  attachAlarmDelivery,
  grantCloudWatchAlarmPublish,
  type AlarmDeliveryConfig,
} from "./alarm-delivery";
import * as path from "path";
import * as fs from "fs";
import * as crypto from "crypto";
import { REGISTRY_GENERATION } from "./registry-generation";
import {
  PYTHON_RUNTIME,
  LAMBDA_ARCHITECTURE,
  NODE_RUNTIME,
  archVerificationSnippet,
  pythonAssetCode,
  pythonBundlingOverrides,
  isSkipBundling,
} from "./runtime-constants";
import { PYTHON_ASSET_EXCLUDES } from "./python-asset-excludes";
import {
  defaultApprovalGateEnabled,
  isGovernedByDefaultEnvironment,
} from "./governance-seed-mode";
import { releaseGateParameterName } from "./release-gate-mode";
import { dispatchAuthorityParameterName } from "./dispatch-authority-mode";
import { SEED_SCOPE_ORG_ID } from "../src/utils/seed-scope";
import { describeAlarm } from "./runbook-links";
import { orchestrationTableName } from "./orchestration-table-name";
import {
  boundaryEnvironment,
  roleMintingStatements,
} from "./permissions-boundaries";
import type { PythonFunctionProps } from "@aws-cdk/aws-lambda-python-alpha";
import { wireLiveMembershipReads } from "./live-membership";
import { DocparseCapability } from "./docparse-capability";
import {
  smokeMarkerTableName,
  toolLedgerBrokerName,
} from "../src/utils/tool-ledger-broker";

// ---------------------------------------------------------------------------
// CIT-305: PythonFunction factory that skips Docker under the flag.
// PythonFunction always calls Docker internally (its Bundling class doesn't
// support the `local` ILocalBundling interface). Under skip-bundling we
// construct a plain lambda.Function with inert placeholder code instead.
// ---------------------------------------------------------------------------
function makePythonFunction(
  scope: Construct,
  id: string,
  props: PythonFunctionProps,
): lambda.Function {
  if (isSkipBundling()) {
    const { entry, index, handler, bundling: _bundling, ...rest } = props;
    const pyModule = (index ?? "index.py").replace(/\.py$/, "");
    return new lambda.Function(scope, id, {
      ...rest,
      code: pythonAssetCode(entry, {}).code,
      handler: `${pyModule}.${handler ?? "handler"}`,
    });
  }
  return new PythonFunction(scope, id, props);
}

// Resolve the repo-root `arbiter/` directory regardless of whether this
// module is loaded from source (`backend/lib/`) via ts-jest or from the
// compiled output (`backend/dist/lib/`) via `node dist/bin/app.js`.
// The correct `arbiter/` directory is the one containing the `catalog/`
// subfolder (the shared Python layer source) — the sibling `arbiter/`
// that sometimes appears one level above the repo only holds unused
// stub `index.py` files and must NOT be selected.
function resolveArbiterRoot(startDir: string): string {
  const candidates = [
    path.join(startDir, "..", "..", "arbiter"), // source: backend/lib/ -> repo/arbiter
    path.join(startDir, "..", "..", "..", "arbiter"), // dist:   backend/dist/lib/ -> repo/arbiter
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, "catalog"))) {
      return candidate;
    }
  }
  throw new Error(
    `Unable to locate repo-root arbiter/ directory from ${startDir}. ` +
      `Tried: ${candidates.join(", ")}`,
  );
}
const ARBITER_ROOT = resolveArbiterRoot(__dirname);

// ---------------------------------------------------------------------------
// Strip layer-provided packages from PythonFunction bundles
// ---------------------------------------------------------------------------
// The catalogLayer (arbiter/layers/common/requirements.txt) already ships
// boto3, botocore, s3transfer, jmespath, dateutil, six, urllib3,
// aws_xray_sdk, wrapt, strands-agents (+ opentelemetry, pydantic, watchdog,
// docstring-parser, pyyaml, jsonschema), and mcp (+ httpx, starlette, uvicorn,
// anyio) at /opt/python. PythonFunction's pip install re-bundles them
// (botocore alone is ~31 MB), pushing Lambda towards the 250 MB code + layers
// limit. This hook deletes those packages from the asset output AFTER pip
// installs.
//
// This list MUST mirror arbiter/layers/common/requirements.txt plus its
// transitive dependency set. Update both in lockstep.
const LAYER_PROVIDED_PACKAGES = [
  // boto3 + aws-xray-sdk tree
  "boto3",
  "botocore",
  "s3transfer",
  "jmespath",
  "dateutil",
  "python_dateutil",
  "six",
  "six.py",
  "urllib3",
  "aws_xray_sdk",
  "wrapt",
  // strands-agents tree
  "strands",
  "strands_agents",
  "opentelemetry",
  "opentelemetry_api",
  "opentelemetry_sdk",
  "opentelemetry_instrumentation_threading",
  "opentelemetry_semantic_conventions",
  "docstring_parser",
  "watchdog",
  "jsonschema",
  "jsonschema_specifications",
  "referencing",
  "rpds",
  "rpds_py",
  "attrs",
  // mcp tree
  "mcp",
  "pydantic",
  "pydantic_core",
  "pydantic_settings",
  "annotated_types",
  "typing_extensions",
  "typing_inspection",
  "anyio",
  "sniffio",
  "httpx",
  "httpx_sse",
  "httpcore",
  "certifi",
  "h11",
  "idna",
  "starlette",
  "sse_starlette",
  "uvicorn",
  "python_multipart",
  "pyjwt",
  "click",
  "pyyaml",
  "yaml",
  "dotenv",
  "python_dotenv",
] as const;

/**
 * Build an ICommandHooks that strips layer-provided packages from the
 * PythonFunction asset output after pip install.
 */
export function buildStripLayerPackagesHook(): import("@aws-cdk/aws-lambda-python-alpha").ICommandHooks {
  return {
    beforeBundling(_inputDir: string, _outputDir: string): string[] {
      return [];
    },
    afterBundling(_inputDir: string, outputDir: string): string[] {
      return LAYER_PROVIDED_PACKAGES.map(
        (p) => `rm -rf ${outputDir}/${p} ${outputDir}/${p}-*.dist-info`,
      );
    },
  };
}

// ---------------------------------------------------------------------------
// Agent runner: one run per process (CIT-852)
// ---------------------------------------------------------------------------
// The managed Python runtime keeps one process across invocations and parses
// every event in it, so one tenant's scoped credentials stay in the heap that
// the next tenant's agent child can read. The runner therefore starts through
// AWS_LAMBDA_EXEC_WRAPPER: the wrapper replaces the runtime's loop with
// agent_runner_bootstrap.py, which serves ONE event and exits (the next run is
// served by a new process). The wrapper must be executable
// in the deployed asset whatever the bundler does with file modes.
const AGENT_RUNNER_WRAPPER_FILE = "agent_runner_wrapper.sh";
const AGENT_RUNNER_WRAPPER_PATH = `/var/task/${AGENT_RUNNER_WRAPPER_FILE}`;
// The runner's reserved concurrency (CIT-866, item 4 of decision D37). Lambda
// limits the tenant environments of a function, active or idle, to 2,500 per
// 1,000 concurrent executions (documented: Lambda developer guide, tenant
// isolation troubleshooting). Taken as linear in the reservation, which is
// derived and not documented, that is 2.5 per reserved execution: 25 at the
// reservation of 10 the runner had before tenant isolation, 50 at 20. The
// runner keeps one environment per organisation that ran lately, so the limit
// is the number of organisations that can run within one environment's idle
// time. Dev had 12 organisations when this was set. The worker's queue runs at
// most 8 workers at once, so the reservation is far above what runs
// concurrently; it is sized by the environment limit, and it takes 20 from the
// account's unreserved pool (AWS keeps 100 unreserved, so the account quota
// must be at least 120). Above the limit an invoke fails with
// TooManyRequestsException (documented) and the worker does not retry it (a
// retry could run the agent twice): the run fails with AgentRunnerUnavailable
// and the worker counts it in AgentRunnerFailed, which the failures alarm
// reads. Whether the refusal also counts in the runner's Throttles metric is
// not documented, so that alarm may not fire for it.
export const AGENT_RUNNER_RESERVED_CONCURRENCY = 20;
// The worker queue's event source runs at most this many workers at once, so
// at most this many runs call the runner together.
export const AGENT_RUNNER_QUEUE_MAX_CONCURRENCY = 8;

/**
 * The runner's bundling hooks: the shared layer-package strip, then `chmod 755`
 * on the wrapper script. Exported for tests.
 */
export function buildAgentRunnerBundlingHook(): import("@aws-cdk/aws-lambda-python-alpha").ICommandHooks {
  const strip = buildStripLayerPackagesHook();
  return {
    beforeBundling: (inputDir: string, outputDir: string): string[] =>
      strip.beforeBundling(inputDir, outputDir),
    afterBundling: (inputDir: string, outputDir: string): string[] => [
      ...strip.afterBundling(inputDir, outputDir),
      `chmod 755 ${outputDir}/${AGENT_RUNNER_WRAPPER_FILE}`,
    ],
  };
}

/** Exported for tests. */
export { LAYER_PROVIDED_PACKAGES };
export { PYTHON_ASSET_EXCLUDES } from "./python-asset-excludes";

// ---------------------------------------------------------------------------
// Python bundling image — imported from ./runtime-constants.ts
// ---------------------------------------------------------------------------
// PYTHON_RUNTIME names the Lambda runtime.  The bundling image's tag is a
// literal in backend/lib/python-build-image/Dockerfile (so Dependabot can
// bump it), and backend/lib/__tests__/runtime-constants.test.ts fails when
// it differs from PYTHON_RUNTIME, so the two cannot diverge unnoticed.  Uses
// the official Lambda base image (public.ecr.aws/lambda/python:3.15) because
// the SAM build image does not exist for 3.15 yet.  The previous fallback
// to the 3.14 SAM image caused a pydantic_core C-extension ABI mismatch
// (#525 regression).

// ---------------------------------------------------------------------------
// Seed-module content digest (finding 588c7fb8)
// ---------------------------------------------------------------------------
// The seed custom resource (SeedAgentConfigResource, below) uploads agent
// module files from arbiter/seedConfig/ to the code bucket at
// agents/<recordId>/<filename> — today demo_echo_agent.py, demo_router_agent.py
// AND smoke_idempotency_agent.py (all ride this exact path), plus any future
// sibling module the seed handler uploads. Historically the custom resource's
// ONLY change-detection input was a hand-bumped `Version` string, so editing a module's SOURCE changed no
// custom-resource property: CloudFormation reported the resource unchanged and
// never re-invoked the handler, so a repository fix to a module never reached
// S3 (the module stayed at whatever bytes were last uploaded). This is the
// finding-588c7fb8 defect.
//
// Making a content digest of the seed source part of the custom resource's
// properties forces a re-upload on the next deploy whenever ANY seed source
// file changes. __pycache__/__tests__/*.pyc are excluded so byte-compiled
// caches and local test runs never churn the digest.
//
// IMPLEMENTATION NOTE (finding b9627d6f): this used to delegate to CDK's
// cdk.FileSystem.fingerprint. That primitive is CONTENT-addressed at the
// hashing layer, but each file's content hash is memoized in an on-disk
// cache (~/.cdk/cache/fingerprints/<dirHash>.json) keyed by
// `${ino}|${mtimeMs}|${size}` — not by content. CDK trades correctness for
// build-speed here: it assumes a file with unchanged (inode, mtime, size)
// has unchanged content, which is a safe bet for a real deploy's source
// tree but NOT for a same-length rewrite landing within one mtime tick
// (coarse filesystem clock resolution, a fast rewrite in a temp dir, or
// inode reuse after a delete+recreate) — exactly the scenario the test
// "changing a module source file changes the digest" exercises, and the
// scenario the CI flake reproduced (attempt 1 stat-collided on a stale
// cache entry from a prior run against the same resolved directory path;
// attempt 2 landed on a fresh mtime and passed). We read every file's bytes
// directly and fold them into a single sha256 — no stat-based cache layer,
// so the digest can only change when content changes.
export const SEED_MODULE_FINGERPRINT_EXCLUDES: readonly string[] = [
  "__pycache__",
  "__tests__",
  "*.pyc",
];

function isExcluded(name: string): boolean {
  return SEED_MODULE_FINGERPRINT_EXCLUDES.some((pattern) => {
    if (pattern.startsWith("*.")) {
      return name.endsWith(pattern.slice(1));
    }
    return name === pattern;
  });
}

/** Recursively lists files under `dir`, skipping excluded names, sorted for determinism. */
function listSeedFiles(dir: string, root: string): string[] {
  const out: string[] = [];
  for (const entry of fs
    .readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (isExcluded(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listSeedFiles(full, root));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

export function computeSeedModuleDigest(seedConfigDir: string): string {
  const hash = crypto.createHash("sha256");
  for (const file of listSeedFiles(seedConfigDir, seedConfigDir)) {
    const relPath = path.relative(seedConfigDir, file).replace(/\\/g, "/");
    hash.update(relPath);
    hash.update(fs.readFileSync(file));
  }
  return hash.digest("hex");
}

/**
 * The only organisation-table attributes the arbiter Lambdas may read
 * (CIT-217 slice 2). `externalId` (on `EXTERNAL_ID#<name>` rows) is absent on
 * purpose. Mirrors `_ORG_RESERVATION_ATTRIBUTES` + `_ORG_ROW_ATTRIBUTES` in
 * arbiter/governance/hierarchy.py.
 */
// Sparse GSI on the orchestration table (CIT-617); the supervisor watchdog
// (arbiter/supervisorWatchdog/index.py ORCHESTRATION_STATUS_INDEX) queries it.
const ORCHESTRATION_STATUS_INDEX = "status-index";

const ORG_ENFORCEMENT_READ_ATTRIBUTES = [
  "orgId",
  "itemType",
  "reservedOrgId",
  "enforcementMode",
  "enforcementEffectiveAt",
] as const;

interface ArbiterStackProps extends cdk.StackProps {
  /**
   * Shared server-access-logs bucket from BackendStack. The ledger archive
   * bucket logs to it under `ledger-export/` when given; without it (unit
   * tests that build the stack alone) the AwsSolutions-S1 finding is
   * suppressed with a reason instead.
   */
  accessLogsBucket?: Bucket;
  agentEventBus: events.EventBus;
  agentConfigTable: dynamodb.Table;
  codeBucket: Bucket;
  environment: string;
  workflowsTable?: dynamodb.Table;
  executionsTable?: dynamodb.Table;
  fanoutFunction?: lambda.Function;
  appSyncEndpoint?: string;
  appsTable?: dynamodb.Table;
  // QT3-6: shared read handle on the ExecutionSpecifications
  // table so both the fabricator (fabrication-time) and worker (dispatch-time)
  // Lambdas can resolve spec status without a cross-service HTTP call.
  executionSpecificationsTable: dynamodb.Table;
  // US-ARB-017: optional read handle on the AgentDesignAssessments table
  // so the fabricator's design-assessment precondition gate can verify a
  // completed assessment exists before fabricating. Optional because the
  // gate is forward-compatible -- when the table/prop is absent the
  // gate's env-var fallback simply no-ops.
  agentDesignAssessmentsTable?: dynamodb.Table;
  // Wave 2b (fix/vender-org-scoping): optional read handles so the
  // AgentCredentialVender Lambda can resolve declared dataStore/integration
  // ids to their owning org before granting any AssumeRole policy. Optional
  // because some test paths construct ArbiterStack without them; when
  // absent the vender's lookups resolve nothing and every org-scoped
  // request that declares a dataStore/integration id fails closed.
  dataStoresTable?: dynamodb.Table;
  integrationsTable?: dynamodb.Table;
  // Governance UI Wave 1: optional AppSync API handle so the new
  // governance-ui-resolver can be wired as a data source + resolvers on
  // the BackendStack-owned API. Optional because some test paths
  // construct ArbiterStack without an API; production wiring lives in
  // backend/bin/app.ts.
  appSyncApi?: appsync.GraphqlApi;
  // Governance UI Wave 1: optional Cognito user pool ARN so the
  // governance-ui-resolver Lambda can scope its `cognito-idp:AdminGetUser`
  // permission to the actual pool. When omitted, the policy falls back to
  // the broader `userpool/*` ARN scope (with a TODO comment in the
  // attaching code).
  userPoolArn?: string;
  // Release-aware dispatch (this story): optional read-only handles on the
  // two release tables (both owned by BackendStack — see
  // backend-stack.ts's AgentReleasesTable / EnvironmentReleasePointersTable
  // construction sites) so the Supervisor and Step Runner Lambdas can
  // resolve the (org, agent, environment) pointer at dispatch time.
  // Optional because the release-resolution gate is forward-compatible —
  // when either table/prop is absent, the corresponding env var is simply
  // omitted and release_resolution.py's own table-name-unset check
  // resolves every lookup to NO_POINTER (see that module's docstring),
  // never a crash. GetItem/Query ONLY — see the grantReadData calls below;
  // neither Lambda is ever granted PutItem/UpdateItem/DeleteItem on either
  // table (the releases table must never gain a write grant beyond its
  // sole writer role in backend-stack.ts/governance-stack.ts, and the
  // pointer table's write grant is confined to the promotion resolver
  // there too).
  agentReleasesTable?: dynamodb.Table;
  environmentReleasePointersTable?: dynamodb.Table;
  // G3 — the named org seam for release-aware dispatch. resolve_release
  // resolves pointers for this single org per deployment
  // (RELEASE_DEFAULT_ORG_ID); the switch itself is RELEASE_DISPATCH_
  // ENVIRONMENT, derived from `environment` at synth time. Operator-
  // provisioned (env/CDK context in bin/app.ts); when absent, defaults to
  // 'Default' (the platform default organisation used by the agent cache)
  // so the release gate never runs with an empty org id. Set
  // unconditionally on supervisor, stepRunner, and worker.
  releaseDefaultOrgId?: string;
  /**
   * Shared platform alarm topic (`citadel-alarms-<env>`, owned by
   * BackendStack). The six operational Lambda/DLQ alarms below (Step Runner,
   * timeout watchdog, worker DLQ depth, supervisor, fabricator, worker error
   * rate) page to it. Optional so test paths that construct ArbiterStack in
   * isolation still synth; when absent, those alarms fall back to the
   * in-stack CMK-encrypted escalation topic so no alarm is ever left muted.
   */
  alarmTopic?: sns.ITopic;
  /**
   * Resolved alarm-delivery destination (email | slack | none) for the
   * CMK-encrypted escalation topic, resolved ONCE in bin/app.ts and passed
   * down (same pattern as BackendStack). Optional so tests synth without it;
   * absent is treated as 'none'.
   */
  alarmDelivery?: AlarmDeliveryConfig;
  /**
   * The smoke echo fixture's runnable Lambda (ServicesStack's
   * SmokeEchoLambdaFunction, board task 10c3bf48 Slice 2 follow-up). The
   * seeded tool record declares `credentialMode: 'none'`, so
   * tool_run_handler.py's `_invoke_lambda_binding` calls it under the
   * worker's OWN execution role (no scoped STS session) — this requires an
   * explicit `lambda:InvokeFunction` grant scoped to exactly this
   * function's ARN, applied below. Optional and non-prod-only: ServicesStack
   * only constructs the fixture when `environment !== 'prod'`, and some test
   * paths construct ArbiterStack without it; when absent, the grant is
   * simply skipped (prod never has the fixture to invoke). A real construct
   * reference — not a deterministic-ARN string — is safe here because
   * ServicesStack is instantiated BEFORE ArbiterStack in app.ts and
   * ArbiterStack already depends on it
   * (arbiterStack.addStackDependency(servicesStack)).
   */
  smokeEchoLambdaFunction?: lambda.Function;
  /**
   * The organisation table (owned by BackendStack). CIT-217 slice 2: the
   * worker, step runner, supervisor and workflow timeout watchdog read an
   * organisation's per-org
   * enforcement-mode override from its row at dispatch
   * (`arbiter/governance/hierarchy.py`, `_load_org_override`). Each gets
   * `ORGANIZATIONS_TABLE` plus one GetItem-only statement restricted to the
   * attributes the reader projects: the table also holds `EXTERNAL_ID#<name>`
   * rows whose `externalId` is a tenant STS secret, so `grantReadData` (which
   * also grants Scan/Query on every attribute) must not be used. Optional so
   * test paths synth without it; when absent no env or statement is added and
   * the reader applies the deployment values.
   */
  organisationTable?: dynamodb.ITable;
}

export class ArbiterStack extends cdk.Stack {
  public readonly orchestrationTable: dynamodb.Table;

  // ============================================================
  // US-ARB-002: Governance authority/ledger tables (Δ8)
  // ============================================================
  // Exposed as public readonly so downstream stories (US-ARB-003
  // hierarchy loader, US-ARB-004 ledger writer) can grant read/write
  // access from other Lambdas without reaching into stack internals.
  public readonly authorityUnitsTable: dynamodb.Table;
  public readonly compositionContractsTable: dynamodb.Table;
  public readonly caseLawTable: dynamodb.Table;
  public readonly constitutionalLayersTable: dynamodb.Table;
  public readonly governanceLedgerTable: dynamodb.Table;
  // Wave 4.E.A — daily snapshot table for the authority graph history
  // scrubber. Default OFF (operators opt in via the settings card on the
  // Graph page). Marked public so both the snapshot Lambda and the
  // governance-ui-resolver can grant on it without reaching into stack
  // internals.
  public readonly governanceGraphSnapshotsTable: dynamodb.Table;
  // Wave 4.E.A.2 — on-change snapshot Lambda. Mirrors the scheduled
  // GovernanceGraphSnapshotFn but is triggered by DynamoDB streams on
  // the four authority source tables instead of an EventBridge cron.
  public readonly governanceGraphSnapshotOnChangeFn: lambda.Function;

  constructor(scope: Construct, id: string, props: ArbiterStackProps) {
    super(scope, id, props);
    wireLiveMembershipReads(this, props.environment);

    // ----------------------------------------------------------------
    // Approval-gate deployment toggles — env → context → default
    // ----------------------------------------------------------------
    // Precedence: process.env wins over CDK context, which wins over the
    // per-environment default (CIT-562): off for dev and test, on for a
    // production-like environment, so a fresh staging or prod deployment parks
    // an ESCALATE or REQUIRE_APPROVAL decision for a human instead of letting
    // it fall through. Values are validated at synth time so a typo
    // ("True" instead of "true") surfaces immediately, not at deploy.
    const resolvedApprovalGateEnabled: string =
      process.env.APPROVAL_GATE_ENABLED ??
      (this.node.tryGetContext("approvalGateEnabled") as string | undefined) ??
      defaultApprovalGateEnabled(props.environment);
    if (
      resolvedApprovalGateEnabled === "false" &&
      isGovernedByDefaultEnvironment(props.environment)
    ) {
      cdk.Annotations.of(this).addWarning(
        `APPROVAL_GATE_ENABLED is false for the production-like environment '${props.environment}': ` +
          "escalated and approval-required decisions are not parked for a human. " +
          "Unset it to restore the default (true), or record why the gate is off.",
      );
    }
    if (
      resolvedApprovalGateEnabled !== "true" &&
      resolvedApprovalGateEnabled !== "false"
    ) {
      cdk.Annotations.of(this).addError(
        `Invalid APPROVAL_GATE_ENABLED value '${resolvedApprovalGateEnabled}'. ` +
          "Must be 'true' or 'false'.",
      );
    }

    const resolvedApprovalTimeoutSeconds: string =
      process.env.APPROVAL_TIMEOUT_SECONDS ??
      (this.node.tryGetContext("approvalTimeoutSeconds") as
        string | undefined) ??
      "86400";
    if (!/^[1-9]\d*$/.test(resolvedApprovalTimeoutSeconds)) {
      cdk.Annotations.of(this).addError(
        `Invalid APPROVAL_TIMEOUT_SECONDS value '${resolvedApprovalTimeoutSeconds}'. ` +
          "Must be a positive integer.",
      );
    }

    const registryId = ssm.StringParameter.valueForStringParameter(
      this,
      `/citadel/${props.environment}/registry/id`,
    );
    const registryArn = ssm.StringParameter.valueForStringParameter(
      this,
      `/citadel/${props.environment}/registry/arn`,
    );

    this.orchestrationTable = new dynamodb.Table(this, "OrchestrationTable", {
      tableName: orchestrationTableName(props.environment),
      partitionKey: {
        name: "orchestrationId",
        type: dynamodb.AttributeType.STRING,
      },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
    });
    // CIT-617: the supervisor watchdog finds parked orchestrations with a
    // Query on this index instead of scanning the table every 5 minutes.
    // `status` is absent while an orchestration runs and is set only when it
    // parks (`awaiting_approval`), fails or is denied, so the index is sparse.
    // Every writer of `status` updates a row that create_orchestration made,
    // and that row always carries `instance` (epoch seconds), so every
    // statused row is indexed. KEYS_ONLY: the watchdog reads the row itself.
    // Adding a GSI to a PAY_PER_REQUEST table is an in-place update; DynamoDB
    // backfills rows parked before the deploy.
    this.orchestrationTable.addGlobalSecondaryIndex({
      indexName: ORCHESTRATION_STATUS_INDEX,
      partitionKey: { name: "status", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "instance", type: dynamodb.AttributeType.NUMBER },
      projectionType: dynamodb.ProjectionType.KEYS_ONLY,
    });

    const workerStateTable = new dynamodb.Table(this, "WorkerStateTable", {
      tableName: `citadel-worker-state-${props.environment}`,
      partitionKey: { name: "requestId", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      // CIT-563: tracking rows are stamped with `ttl` (createdAt + 7 days) by
      // the supervisor (create_workflow_tracking_record). Without it a row
      // whose worker message dead-lettered stayed here for ever. Rows written
      // before this change have no `ttl` and are not aged by it.
      timeToLiveAttribute: "ttl",
    });

    // Shared layer for arbiter root packages so all arbiter PythonFunctions
    // can `from catalog.registry_client import ...` and `from common.region
    // import ...`. The layer structures catalog/ at /opt/python/catalog/,
    // common/ at /opt/python/common/, and governance/ at
    // /opt/python/governance/ per the Python Lambda layer convention.
    //
    // governance/ was added for release-aware dispatch (this story): the
    // Step Runner's Lambda asset is `code.fromAsset(ARBITER_ROOT/stepRunner)`
    // ONLY (see StepRunnerFunction below) — unlike the Supervisor, which
    // widens `entry` to the arbiter/ root specifically so its own
    // `_load_governance_package()` can reach the sibling governance/
    // directory. Without this layer addition, executor.py's equivalent
    // dynamic governance-package loader would have nothing to load in a
    // deployed stepRunner Lambda, and its own fail-closed refusal (mirrors
    // the Supervisor's _GOVERNANCE_AVAILABLE gate) would fire on every
    // dispatch once RELEASE_DISPATCH_ENVIRONMENT is set. Bundled here
    // (rather than widening the Step Runner's own `code.fromAsset` root the
    // way the Supervisor does) because the layer is already the
    // established sharing mechanism between the Step Runner and the
    // catalog/common packages, and staging governance/ alongside them
    // keeps a single copy shared by every governance-aware Python Lambda
    // rather than duplicating the package per-function asset.
    // aws-xray-sdk is installed here (arbiter/layers/common/requirements.txt)
    // rather than relying on each Lambda's own requirements.txt, because
    // common/tracing.py's module-level `configure()` (imported by every
    // arbiter entry point) is staged into THIS layer at /opt/python/common,
    // so its `from aws_xray_sdk.core import patch_all` import must resolve
    // from the same /opt/python site the layer populates — a per-function
    // requirements.txt pin only affects that function's own bundled asset
    // dir, not /opt/python. Finding 616dc6e6/40061019: prior to this pin,
    // the layer's bundling command only copied source directories with no
    // pip install step, so aws_xray_sdk was never actually present at
    // /opt/python and every patch_all() call raised ModuleNotFoundError.
    // Shared arbiter modules: catalog (registry_client + utilities), common
    // (cross-region prefix + tracing), governance (release resolution +
    // grandfathering). aws-xray-sdk ensures common.tracing's patch_all()
    // activation succeeds at /opt/python; prior finding 616dc6e6/40061019.
    const catalogLayer = new lambda.LayerVersion(this, "ArbiterCatalogLayer", {
      layerVersionName: `citadel-arbiter-catalog-${props.environment}`,
      code: pythonAssetCode(
        ARBITER_ROOT,
        {
          command: [
            "bash",
            "-c",
            [
              "mkdir -p /asset-output/python",
              "cp -r /asset-input/catalog /asset-output/python/catalog",
              "cp -r /asset-input/common /asset-output/python/common",
              "cp -r /asset-input/governance /asset-output/python/governance",
              "pip install -r /asset-input/layers/common/requirements.txt -t /asset-output/python",
              archVerificationSnippet("/asset-output/python"),
            ].join(" && "),
          ],
        },
        { exclude: [...PYTHON_ASSET_EXCLUDES] },
      ).code,
      compatibleRuntimes: [PYTHON_RUNTIME],
      compatibleArchitectures: [LAMBDA_ARCHITECTURE],
      description:
        "Shared arbiter Python packages: catalog, common, governance modules " +
        "plus boto3, aws-xray-sdk, strands-agents, and mcp.",
    });

    // --- Strip layer-provided packages from PythonFunction bundles ----------
    // See LAYER_PROVIDED_PACKAGES and buildStripLayerPackagesHook() above.
    const stripLayerPackagesHook = buildStripLayerPackagesHook();

    // --- Shared per-stack async DLQ (CIT-125 slice A) ----------------------
    // Function-level Lambda DeadLetterConfig, matching governance-notifier's
    // established shape — catches handler-throw drops that Lambda's
    // internal async retry exhausts, which an EventBridge target-level DLQ
    // cannot see. Every consumer Lambda defined in THIS stack sets
    // `deadLetterQueue: arbiterAsyncDlq`. Raw EventBridge envelope lands on
    // the queue so a redrive can re-publish it verbatim
    // (docs/runbooks/DLQ_REDRIVE.md, slice C). Declared before the first
    // consumer (supervisorLambda) since deadLetterQueue is a construction
    // prop, not settable post-construction.
    const arbiterAsyncDlq = new Queue(this, "ArbiterAsyncDlq", {
      queueName: `citadel-arbiter-async-dlq-${props.environment}`,
      retentionPeriod: cdk.Duration.days(14),
      encryption: cdk.aws_sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
    });

    // Per-organisation enforcement mode (CIT-217 slice 2): env + a GetItem-only
    // statement restricted to the attributes the reader projects, so the
    // `externalId` of an `EXTERNAL_ID#<name>` row can never be read. Keep
    // ORG_ENFORCEMENT_READ_ATTRIBUTES in sync with `_ORG_RESERVATION_ATTRIBUTES`
    // and `_ORG_ROW_ATTRIBUTES` in arbiter/governance/hierarchy.py (pinned by
    // test/arbiter-stack-org-enforcement-mode-wiring.test.ts).
    const grantOrgEnforcementRead = (fn: lambda.Function): void => {
      const organisationTable = props.organisationTable;
      if (!organisationTable) return;
      fn.addEnvironment("ORGANIZATIONS_TABLE", organisationTable.tableName);
      fn.addToRolePolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ["dynamodb:GetItem"],
          resources: [organisationTable.tableArn],
          conditions: {
            "ForAllValues:StringEquals": {
              "dynamodb:Attributes": [...ORG_ENFORCEMENT_READ_ATTRIBUTES],
            },
            // ForAllValues is vacuously true when a request names no
            // attributes; this makes a ProjectionExpression mandatory.
            Null: { "dynamodb:Attributes": "false" },
            StringEqualsIfExists: {
              "dynamodb:Select": "SPECIFIC_ATTRIBUTES",
            },
          },
        }),
      );
    };

    // CIT-734: the release gate (the Supervisor's step 5b and the Step Runner's
    // _check_release_gate) runs in its own staged mode, not the shared
    // /citadel/governance/enforce/{env}. Moving the shared mode to strict used to
    // switch the gate on for every agent before any agent had a release
    // pointer. The parameter is operator-owned and seeded create-only by
    // GovernanceStack (lib/release-gate-mode.ts: strict when the environment
    // name starts with `prod`, shadow otherwise); this stack only names it and
    // grants the two roles that run the gate GetParameter on it.
    // arbiter/governance/release_gate_mode.py reads it, and reads an unreadable
    // one as strict.
    const releaseGateParameter = releaseGateParameterName(props.environment);
    // CIT-817: the Step Runner's authority gate runs in its own staged mode too,
    // for the same reason: the shared mode is already strict in dev. Seeded
    // create-only by GovernanceStack (lib/dispatch-authority-mode.ts); this stack
    // only names it and grants the Step Runner GetParameter on it.
    const dispatchAuthorityParameter = dispatchAuthorityParameterName(
      props.environment,
    );
    // GetParameter on that one parameter, for the two roles that run the gate.
    const grantReleaseGateModeRead = (fn: lambda.Function): void => {
      fn.addToRolePolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ["ssm:GetParameter"],
          resources: [
            `arn:aws:ssm:${this.region}:${this.account}:parameter${releaseGateParameter}`,
          ],
        }),
      );
    };

    const supervisorLambda = makePythonFunction(this, "SupervisorAgent", {
      runtime: PYTHON_RUNTIME,
      architecture: LAMBDA_ARCHITECTURE,
      // Widened to the arbiter/ root (rather than arbiter/supervisor/) so
      // the governance package and the common package — both siblings of
      // supervisor/ that `_load_governance_package()` and the
      // `from common.region import ...` line in arbiter/supervisor/index.py
      // resolve at runtime — are inside the bundling container's mounted
      // input dir and can be included in the asset directly. A prior
      // commandHooks.afterBundling approach tried to `cp -r
      // ${inputDir}/../governance` post-bundling, but only `entry` itself is
      // mounted into the Docker/Finch bundling container, so `../governance`
      // never existed there and every synth failed with
      // FailedToBundleAsset. assetExcludes below strips everything under
      // arbiter/ that the supervisor does not need at runtime, while
      // keeping supervisor/, governance/, and common/.
      entry: ARBITER_ROOT,
      index: "supervisor/index.py",
      handler: "handler",
      layers: [catalogLayer],
      bundling: pythonBundlingOverrides({
        assetHashType: cdk.AssetHashType.SOURCE,
        commandHooks: stripLayerPackagesHook,
        assetExcludes: [
          "fabricator",
          "stepRunner",
          "workerWrapper",
          "seedConfig",
          "catalog",
          ...PYTHON_ASSET_EXCLUDES,
        ],
      }),
      timeout: cdk.Duration.seconds(30),
      memorySize: 1024,
      environment: {
        ORCHESTRATION_TABLE: this.orchestrationTable.tableName,
        COMPLETION_BUS_NAME: props.agentEventBus.eventBusName,
        EVENT_BUS_NAME: props.agentEventBus.eventBusName,
        WORKER_STATE_TABLE: workerStateTable.tableName,
        AGENT_CONFIG_TABLE: props.agentConfigTable.tableName,
        // Governance enforcement-mode resolution: hierarchy.py reads
        // ENVIRONMENT to build the SSM parameter path
        // /citadel/governance/enforce/{ENVIRONMENT}. Without it the mode
        // silently defaults to 'shadow' and all governance gates are inert.
        ENVIRONMENT: props.environment,
        // CIT-734: where the release gate reads its own mode
        // (arbiter/governance/release_gate_mode.py).
        RELEASE_GATE_MODE_PARAMETER: releaseGateParameter,
        // Configurable model selection: the supervisor resolves its model
        // from these two tables via the shared pure resolver, falling back to
        // its previous default on any miss.
        MODEL_CONFIG_TABLE: `citadel-model-config-${props.environment}`,
        MODEL_CATALOG_TABLE: `citadel-model-catalog-${props.environment}`,
        CODE_VERSION: "2", // Force Lambda code update
        ...(props.appsTable && { APPS_TABLE: props.appsTable.tableName }),
        REGISTRY_ID: registryId,

        REGISTRY_GENERATION,

        REGISTRY_ENABLED: "true",
        // Release-aware dispatch (this story): table names only, omitted
        // entirely when the tables aren't provisioned (forward-compatible
        // no-op — see ArbiterStackProps's agentReleasesTable/
        // environmentReleasePointersTable doc comment). G3: this stack now
        // ALSO sets RELEASE_DISPATCH_ENVIRONMENT (the feature switch,
        // uppercased to match EnvironmentLiteral / pointer SK) and
        // RELEASE_DEFAULT_ORG_ID (the named org seam) so each env's stack
        // resolves its OWN pointer set at dispatch time.
        ...(props.agentReleasesTable && {
          AGENT_RELEASES_TABLE: props.agentReleasesTable.tableName,
        }),
        ...(props.environmentReleasePointersTable && {
          ENVIRONMENT_RELEASE_POINTERS_TABLE:
            props.environmentReleasePointersTable.tableName,
          RELEASE_DISPATCH_ENVIRONMENT: props.environment.toUpperCase(),
        }),
        // G3 — the named org for release-aware dispatch. Set
        // unconditionally (bin/app.ts defaults to 'Default') so the
        // release gate never runs with an empty org id.
        RELEASE_DEFAULT_ORG_ID: props.releaseDefaultOrgId ?? "Default",
        // Execution pause/resume engine: supervisor/index.py reads
        // APPROVAL_GATE_ENABLED to decide whether an ESCALATE decision
        // parks the orchestration pending human approval or falls back
        // to the existing terminal behaviour. Precedence:
        // process.env.APPROVAL_GATE_ENABLED → CDK context
        // `approvalGateEnabled` → 'false'. Validated at synth time above.
        APPROVAL_GATE_ENABLED: resolvedApprovalGateEnabled,
        // CIT-032: a parked ESCALATE request expires this many seconds after
        // it was requested (clamped to 6 days in the supervisor so it ends
        // before the 7-day tracking row does). Same value, same precedence
        // as the supervisor watchdog's fallback below, so the request's
        // expiresAt and the watchdog's window agree.
        APPROVAL_TIMEOUT_SECONDS: resolvedApprovalTimeoutSeconds,
        // CIT-632: loop bounds. Every task.completion re-runs Converse and
        // dispatches again while the model emits toolUse, so injected agent
        // output could keep an orchestration going. The supervisor reads all
        // three at call time (arbiter/supervisor/index.py); an operator can
        // change them on the function without a deploy. Above the round or
        // dispatch cap the orchestration fails (round_cap_exceeded /
        // dispatch_cap_exceeded) and each worker result fed back to the model
        // is cut at the character limit. Keep these equal to the
        // DEFAULT_SUPERVISOR_* constants in the supervisor.
        SUPERVISOR_MAX_ROUNDS: "25",
        SUPERVISOR_MAX_DISPATCHES_PER_ROUND: "16",
        SUPERVISOR_TOOL_RESULT_MAX_CHARS: "16000",
      },
      initialPolicy: [
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: [
            "bedrock:InvokeModel",
            "bedrock:InvokeModelWithResponseStream",
          ],
          resources: [
            `arn:aws:bedrock:*::foundation-model/anthropic.claude-*`,
            `arn:aws:bedrock:*::foundation-model/amazon.*`,
            `arn:aws:bedrock:*:${this.account}:inference-profile/*`,
          ],
        }),
      ],
      deadLetterQueueEnabled: true,
      deadLetterQueue: arbiterAsyncDlq,
    });

    grantOrgEnforcementRead(supervisorLambda);
    this.orchestrationTable.grantReadWriteData(supervisorLambda);
    props.agentEventBus.grantPutEventsTo(supervisorLambda);
    workerStateTable.grantReadWriteData(supervisorLambda);
    props.agentConfigTable.grantReadData(supervisorLambda);
    if (props.appsTable) {
      props.appsTable.grantReadData(supervisorLambda);
    }
    // Release-aware dispatch (this story): GetItem/Query ONLY. This floor
    // has been broken twice already in this story — grantReadData() never
    // grants Put/Update/Delete, and no other statement below adds them.
    // Do not widen this beyond grantReadData for either table.
    if (props.agentReleasesTable) {
      props.agentReleasesTable.grantReadData(supervisorLambda);
    }
    if (props.environmentReleasePointersTable) {
      props.environmentReleasePointersTable.grantReadData(supervisorLambda);
    }

    // Configurable model selection (read-only). The supervisor reads the
    // platform model-config + model-catalog tables to resolve its model via
    // the shared pure resolver, with a bulletproof fallback to its previous
    // default. Least privilege: grantReadData only — the supervisor never
    // writes these tables. Referenced by deterministic name via fromTableName
    // (owned elsewhere) to avoid a cross-stack construct dependency.
    const modelConfigTable = dynamodb.Table.fromTableName(
      this,
      "SupervisorModelConfigTableRef",
      `citadel-model-config-${props.environment}`,
    );
    const modelCatalogTable = dynamodb.Table.fromTableName(
      this,
      "SupervisorModelCatalogTableRef",
      `citadel-model-catalog-${props.environment}`,
    );
    modelConfigTable.grantReadData(supervisorLambda);
    modelCatalogTable.grantReadData(supervisorLambda);

    // CIT-125 slice B: event.id dedupe (at-least-once delivery + DLQ
    // redrive safety). Reuses the existing shared idempotency table
    // (BackendStack, `citadel-idempotency-${env}`, PK `eventId`, TTL attr
    // `ttl`) — no new table. Referenced by NAME (fromTableName), same
    // no-cross-stack-construct-dependency pattern as the model tables
    // immediately above, since ArbiterStack already depends on ServicesStack
    // which depends on BackendStack. Least privilege: RW only on this table
    // (PutItem for the claim, GetItem/UpdateItem not needed by the
    // supervisor's single-claim guard).
    const supervisorIdempotencyTable = dynamodb.Table.fromTableName(
      this,
      "SupervisorIdempotencyTableRef",
      `citadel-idempotency-${props.environment}`,
    );
    supervisorIdempotencyTable.grantReadWriteData(supervisorLambda);
    supervisorLambda.addEnvironment(
      "IDEMPOTENCY_TABLE",
      `citadel-idempotency-${props.environment}`,
    );

    // Grant Supervisor read-only access to Registry APIs so it can
    // resolve agent/app identifiers during orchestration. Full CRUD
    // stays on the Fabricator per least-privilege.
    if (registryArn) {
      supervisorLambda.addToRolePolicy(
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: [
            "agent-registry:GetRegistryRecord",
            "agent-registry:ListRegistryRecords",
          ],
          resources: [registryArn, `${registryArn}/*`],
        }),
      );
    }

    // SQS permissions are granted below after queue creation (see workerAgentQueue / fabricatorQueue grants)

    const taskRequestRule = new events.Rule(this, "TaskRequestRule", {
      eventBus: props.agentEventBus,
      eventPattern: {
        source: ["task.request"],
      },
    });

    const completionRule = new events.Rule(this, "TaskCompletionRule", {
      eventBus: props.agentEventBus,
      eventPattern: {
        source: ["task.completion"],
      },
    });

    taskRequestRule.addTarget(
      new targets.LambdaFunction(supervisorLambda, {
        // CIT-125 slice A: without retryProps, an undeliverable event sits
        // in EventBridge's default 24h/185-attempt retry storm before
        // ever reaching the DLQ. 2 attempts / 2h mirrors the cost-ledger
        // writer's retryProps (telemetry-stack.ts) — the same "reach the
        // DLQ in minutes, not a day" rationale, now applied to supervisor.
        retryAttempts: 2,
        maxEventAge: cdk.Duration.hours(2),
      }),
    );
    completionRule.addTarget(
      new targets.LambdaFunction(supervisorLambda, {
        retryAttempts: 2,
        maxEventAge: cdk.Duration.hours(2),
      }),
    );

    // CIT-032: a human decision for a supervisor orchestration parked on an
    // ESCALATE decision. The execution resolver validates the caller and emits
    // `orchestration.resume.requested`; the supervisor re-verifies it against
    // the orchestration row and applies it. Its own rule rather than the step
    // runner's StepRunnerResumeRule: that rule matches on detail-type alone and
    // targets the step runner, so reusing or widening it would hand the
    // decision to the wrong engine. Source is pinned too (the resolver's
    // emitEvent uses `citadel.workflows`), so a lookalike detail-type from
    // another source never reaches the supervisor.
    const supervisorResumeRule = new events.Rule(this, "SupervisorResumeRule", {
      eventBus: props.agentEventBus,
      eventPattern: {
        source: ["citadel.workflows"],
        detailType: ["orchestration.resume.requested"],
      },
    });
    supervisorResumeRule.addTarget(
      new targets.LambdaFunction(supervisorLambda, {
        retryAttempts: 2,
        maxEventAge: cdk.Duration.hours(2),
      }),
    );

    // Dead letter queue for failed worker messages
    const workerAgentDLQ = new Queue(this, `workerAgentDLQ`, {
      queueName: `citadel-worker-agent-dlq-${props.environment}`,
      retentionPeriod: cdk.Duration.days(14),
      enforceSSL: true,
    });

    const workerAgentQueue = new Queue(this, `workerAgentQueue`, {
      queueName: `citadel-worker-agent-queue-${props.environment}`,
      visibilityTimeout: cdk.Duration.minutes(15),
      retentionPeriod: cdk.Duration.days(7),
      enforceSSL: true,
      deadLetterQueue: {
        queue: workerAgentDLQ,
        maxReceiveCount: 3, // Retry 3 times before sending to DLQ
      },
    });

    // Agent Credential Vender — lightweight TypeScript Lambda that
    // creates scoped IAM roles and returns temporary credentials
    const credentialVenderLambda = new lambda.Function(
      this,
      "AgentCredentialVender",
      {
        runtime: NODE_RUNTIME,
        architecture: LAMBDA_ARCHITECTURE,
        handler: "agent-credential-vender.handler",
        code: lambda.Code.fromAsset("dist/lambda"),
        timeout: cdk.Duration.seconds(30),
        memorySize: 256,
        environment: {
          ENVIRONMENT: props.environment,
          // CIT-557: PolicyManager sets this boundary on every role it mints.
          ...boundaryEnvironment(["agent"], this.account, props.environment),
          AGENT_CONFIG_TABLE: props.agentConfigTable.tableName,
          // Wave 2b (fix/vender-org-scoping): omitted entirely when the
          // stack is constructed without these optional tables (test paths);
          // the vender's org-resolution lookups then find nothing and
          // every request declaring a dataStore/integration id fails closed.
          ...(props.dataStoresTable && {
            DATASTORES_TABLE: props.dataStoresTable.tableName,
          }),
          ...(props.integrationsTable && {
            INTEGRATIONS_TABLE: props.integrationsTable.tableName,
          }),
          MODEL_CATALOG_TABLE: `citadel-model-catalog-${props.environment}`,
          // CIT-834: the ledger broker (its name, not its URL: the vender adds
          // lambda:InvokeFunctionUrl, and lambda:InvokeFunction only through the
          // URL, on exactly this function to every session) is built here only when the executions table is
          // wired, as the broker needs it to find the run.
          ...(props.executionsTable && {
            LEDGER_BROKER_FUNCTION_NAME: toolLedgerBrokerName(
              props.environment,
            ),
          }),
          // CIT-834: the seeded smoke agent's own session may put one marker
          // row (non-production only: the table is never created in prod).
          ...(props.environment !== "prod" && {
            SMOKE_MARKER_TABLE_NAME: smokeMarkerTableName(props.environment),
          }),
        },
        initialPolicy: [
          // Create a role or write its policy only with the agent boundary
          // (CIT-557); the other role actions carry no condition.
          ...roleMintingStatements({
            family: "agent",
            account: this.account,
            environment: props.environment,
            managementActions: [
              "iam:DeleteRole",
              "iam:GetRole",
              "iam:DeleteRolePolicy",
              "iam:TagRole",
            ],
          }),
          new PolicyStatement({
            effect: Effect.ALLOW,
            actions: ["sts:AssumeRole"],
            resources: [`arn:aws:iam::${this.account}:role/citadel-agent-*`],
          }),
          new PolicyStatement({
            effect: Effect.ALLOW,
            actions: ["sts:GetCallerIdentity"],
            resources: ["*"],
          }),
        ],
      },
    );

    // Wave 2b (fix/vender-org-scoping): read-only access to the agent
    // config table (agent's own orgId) and, when provisioned, the
    // datastore/integration tables the vender resolves declared ids
    // against before granting any AssumeRole policy.
    props.agentConfigTable.grantReadData(credentialVenderLambda);
    props.dataStoresTable?.grantReadData(credentialVenderLambda);
    props.integrationsTable?.grantReadData(credentialVenderLambda);

    // Model catalog read access for inference-profile ARN resolution
    const venderModelCatalogTable = dynamodb.Table.fromTableName(
      this,
      "VenderModelCatalogTableRef",
      `citadel-model-catalog-${props.environment}`,
    );
    venderModelCatalogTable.grantReadData(credentialVenderLambda);

    // CIT-826: an agent that declares a capability broker integration gets the
    // broker's function URL in its scoped session, and the vender reads that
    // URL here. One read action on the platform's own brokers of this
    // environment. It invokes nothing and assumes no role.
    credentialVenderLambda.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["lambda:GetFunctionUrlConfig"],
        resources: [
          `arn:aws:lambda:${this.region}:${this.account}:function:citadel-cap-*-${props.environment}`,
        ],
      }),
    );

    // Tool-call idempotency ledger (PR1). Org-scoped, TTL'd operational
    // dedupe table — NOT an audit artifact (distinct from the governance ledger
    // (365 days by default)). PK = orgId#executionId, SK =
    // nodeId#callIndex#toolName#argsHash. TTL (attribute `ttl`) is 48h,
    // derived server-side at write time by the worker; it exists to bound
    // storage, not to retain accountability records. Encrypted at rest with
    // an AWS-managed KMS key and PITR on.
    const toolExecutionLedgerTable = new dynamodb.Table(
      this,
      "ToolExecutionLedgerTable",
      {
        tableName: `citadel-tool-execution-ledger-${props.environment}`,
        partitionKey: { name: "pk", type: dynamodb.AttributeType.STRING },
        sortKey: { name: "sk", type: dynamodb.AttributeType.STRING },
        billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
        timeToLiveAttribute: "ttl",
        encryption: dynamodb.TableEncryption.AWS_MANAGED,
        pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
        // Deploy-safety (findings 7f42ae86 / 9c92a738): this is an operational
        // idempotency store (short TTL, not an audit artifact) — but its rows
        // are LIVE in-flight state, and a divergent-branch deploy that silently
        // DELETES the whole table would break idempotency guarantees for every
        // reservation currently inside its TTL window (the finding-9c92a738
        // DELETE_COMPLETE path). RETAIN + deletionProtection guard the TABLE;
        // the `ttl` attribute above still expires individual rows, so the
        // operational self-cleaning this store was designed around is
        // unchanged. This deliberately reverses the prior DESTROY intent per
        // the approved finding. Orphaned-table-on-re-add recovery (AlreadyExists
        // -> import or rename) is documented in docs/DEPLOYMENT.md.
        removalPolicy: cdk.RemovalPolicy.RETAIN,
        deletionProtection: true,
      },
    );

    // Per-target tool circuit-breaker state (task 28d624b1). One item per
    // external target (PK = orgId#targetKind#targetId, SK = "STATE"), so each
    // target is its own partition. Shared across the short-lived worker
    // subprocesses via conditional writes (single-prober HALF_OPEN lease,
    // stateVersion-guarded transitions). RETAIN + deletionProtection like the
    // ledger, but the justification is STRONGER: these rows are LIVE OPEN state
    // that concurrent workers depend on for the fast-fail — a silent
    // whole-table delete on a divergent-branch deploy would drop every OPEN
    // state and let the fleet stampede a known-bad target. The `ttl` attribute
    // still self-cleans idle rows, so RETAIN only blocks silent teardown, not
    // operational cleanup.
    const toolBreakerStateTable = new dynamodb.Table(
      this,
      "ToolBreakerStateTable",
      {
        tableName: `citadel-tool-breaker-state-${props.environment}`,
        partitionKey: { name: "pk", type: dynamodb.AttributeType.STRING },
        sortKey: { name: "sk", type: dynamodb.AttributeType.STRING },
        billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
        timeToLiveAttribute: "ttl",
        encryption: dynamodb.TableEncryption.AWS_MANAGED,
        pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
        removalPolicy: cdk.RemovalPolicy.RETAIN,
        deletionProtection: true,
      },
    );
    // Approval policies (CIT-031). One row per organisation policy: PK =
    // orgId, SK = policyId, an optimistic `version` on each row. A policy says
    // which tool calls (by agent, tool name or glob, risk class and argument
    // match) need a human, are pre-approved, or are refused; the worker
    // evaluates them at the tool-call gate. There is no TTL and no stream: the
    // rows are the organisation's authored governance configuration, and the
    // worker reads one org's rows by key (no GSI). RETAIN + deletionProtection
    // + PITR, like the other governance configuration tables, because a
    // silent whole-table delete on a divergent-branch deploy would turn every
    // `deny` and `require_approval` an organisation configured into "allowed".
    // The table is new and empty, and APPROVAL_POLICIES_TABLE (set on the
    // worker below) is what switches the phase on; unset, the worker behaves
    // exactly as before the feature.
    const approvalPoliciesTable = new dynamodb.Table(
      this,
      "ApprovalPoliciesTable",
      {
        tableName: `citadel-approval-policies-${props.environment}`,
        partitionKey: { name: "orgId", type: dynamodb.AttributeType.STRING },
        sortKey: { name: "policyId", type: dynamodb.AttributeType.STRING },
        billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
        encryption: dynamodb.TableEncryption.AWS_MANAGED,
        pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
        removalPolicy: cdk.RemovalPolicy.RETAIN,
        deletionProtection: true,
      },
    );
    // Tool-result offload (PR2). Oversized tool results (> inline cap) are
    // offloaded here instead of being truncated, so a deduped/replayed caller
    // receives the FULL recorded body. Security condition C3: a dedicated CMK
    // (SSE-KMS enforced, non-KMS + wrong-key puts DENIED by the bucket policy
    // below, mirroring the governance-transcripts precedent), block-public,
    // TLS-only. Object keys are org/execution-prefixed
    // (tool-results/{orgId}/{executionId}/…) and the worker's grant is
    // prefix-scoped with NO cross-org path and NO DeleteObject; the stored
    // resultRef is additionally re-checked against the caller's org prefix on
    // read in tool_execution_ledger._fetch_result_ref. A short TTL keeps this
    // an operational store, not an audit artifact (matches the ledger table).
    const toolResultsKey = new kms.Key(this, "ToolResultsKey", {
      description: "Citadel tool-result offload bucket encryption key",
      enableKeyRotation: true,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      alias: `alias/citadel-tool-results-${props.environment}`,
    });
    const toolResultsBucket = new Bucket(this, "ToolResultsBucket", {
      bucketName: `citadel-tool-results-${props.environment}-${this.account}-${this.region}`,
      encryption: cdk.aws_s3.BucketEncryption.KMS,
      encryptionKey: toolResultsKey,
      bucketKeyEnabled: true,
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      // Deploy-safety (findings 7f42ae86 / 9c92a738): oversized tool results
      // offloaded here are LIVE state referenced by not-yet-expired ledger
      // rows; a divergent-branch deploy that silently DELETES the bucket would
      // make those resultRefs unresolvable (the finding-9c92a738 path applied
      // to a bucket). RETAIN so the bucket survives stack teardown/reconcile.
      // S3 has no per-bucket deletionProtection flag; the KMS CMK above is
      // already RETAIN, so the objects stay decryptable. The 7-day lifecycle
      // rule below still expires individual objects, so this stays an
      // operational store — RETAIN only blocks silent whole-bucket teardown.
      // This deliberately reverses the prior DESTROY intent per the approved
      // finding; orphaned-bucket-on-re-add recovery is in docs/DEPLOYMENT.md.
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      lifecycleRules: [
        {
          id: "tool-results-operational-ttl",
          enabled: true,
          expiration: cdk.Duration.days(7),
        },
      ],
    });
    // Deny any PutObject that is not SSE-KMS encrypted.
    toolResultsBucket.addToResourcePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.DENY,
        principals: [new iam.AnyPrincipal()],
        actions: ["s3:PutObject"],
        resources: [toolResultsBucket.arnForObjects("*")],
        conditions: {
          StringNotEquals: { "s3:x-amz-server-side-encryption": "aws:kms" },
        },
      }),
    );
    // Deny any PutObject that uses a different KMS key than our CMK.
    toolResultsBucket.addToResourcePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.DENY,
        principals: [new iam.AnyPrincipal()],
        actions: ["s3:PutObject"],
        resources: [toolResultsBucket.arnForObjects("*")],
        conditions: {
          StringNotEqualsIfExists: {
            "s3:x-amz-server-side-encryption-aws-kms-key-id":
              toolResultsKey.keyArn,
          },
        },
      }),
    );
    NagSuppressions.addResourceSuppressions(toolResultsBucket, [
      {
        id: "AwsSolutions-S1",
        reason:
          "Operational, short-TTL tool-result offload bucket (not an audit " +
          "artifact); server-access logging is not wired in the arbiter stack " +
          "(no shared access-logs bucket prop). Access is loopback of the " +
          "worker role only, prefix-scoped, and object keys are org-isolated.",
      },
    ]);

    // ------------------------------------------------------------------
    // Idempotency-seam smoke fixture — DIAGNOSTIC ONLY, non-prod exclusive.
    // ------------------------------------------------------------------
    // No existing conditional-resource-creation-by-environment pattern was
    // found anywhere in this CDK codebase (see the repo's operational-
    // lessons note on this task) — every other env-scoped construct here
    // varies a NAME by `props.environment` but is still created in every
    // environment. This block introduces the first "absent entirely in
    // prod" gate, on the stack's own `environment` prop, per this task's
    // instruction to gate on the stack's environment prop when no existing
    // pattern exists.
    //
    // A dedicated table (not a shared one) so the worker's smoke grant can
    // be scoped to exactly one ARN with exactly one action
    // (dynamodb:PutItem) — no Query/Scan/Update/Delete, no wildcard, and no
    // path that could reach any product table. Org-scoped partition key
    // (`orgId`) + TTL (`ttl`, 24h) so it self-cleans; this is an operational
    // smoke fixture, not an audit record (mirrors the tool-execution
    // ledger's TTL rationale). PAY_PER_REQUEST + DESTROY removal policy:
    // this table holds no data worth retaining past stack teardown.
    const isNonProdSmokeEnv = props.environment !== "prod";
    const smokeIdempotencyTable = isNonProdSmokeEnv
      ? new dynamodb.Table(this, "SmokeIdempotencyTable", {
          tableName: `citadel-smoke-idempotency-${props.environment}`,
          partitionKey: { name: "orgId", type: dynamodb.AttributeType.STRING },
          sortKey: { name: "markerId", type: dynamodb.AttributeType.STRING },
          billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
          timeToLiveAttribute: "ttl",
          encryption: dynamodb.TableEncryption.AWS_MANAGED,
          removalPolicy: cdk.RemovalPolicy.DESTROY,
        })
      : undefined;
    if (smokeIdempotencyTable) {
      NagSuppressions.addResourceSuppressions(smokeIdempotencyTable, [
        {
          id: "AwsSolutions-DDB3",
          reason:
            "Diagnostic, 24h-TTL'd smoke fixture holding no data worth " +
            "recovering (rows are freshly-uuid'd markers written by a " +
            "manual smoke run, never product data). PITR is unwarranted " +
            "for a table designed to self-clean; mirrors the accepted " +
            "tradeoff on the tool-execution ledger's own operational TTL " +
            "rationale. Non-prod only — never created in production.",
        },
      ]);
    }

    // ------------------------------------------------------------------
    // Tool-execution ledger broker (CIT-834).
    // ------------------------------------------------------------------
    // The agent child that runs agent code holds no credential for the ledger
    // table (the credential guard scrubs the worker's role from it, CIT-812).
    // Its idempotency hook calls this function's URL, signed with the agent's
    // own session; the broker holds the ledger grants and builds the keys
    // itself (arbiter/ledgerBroker/index.py). It sits behind an AWS_IAM
    // function URL and is NOT in the `citadel-cap-` family, so no integration
    // role can be pointed at it. It needs the executions table to find the run
    // it authorises, so it exists only when that table is wired.
    //
    // Grants are the worker's own ledger grants (Put/Get/Update on the one
    // table, no Delete/Scan/Query), the executions table's exact-key GetItem
    // and the transaction's ConditionCheckItem (same attribute scope as the
    // worker's), and the result-offload bucket prefix. Nothing else.
    const toolLedgerBrokerFn = props.executionsTable
      ? new lambda.Function(this, "ToolLedgerBroker", {
          functionName: toolLedgerBrokerName(props.environment),
          runtime: PYTHON_RUNTIME,
          architecture: LAMBDA_ARCHITECTURE,
          handler: "index.handler",
          code: lambda.Code.fromAsset(path.join(ARBITER_ROOT, "ledgerBroker"), {
            exclude: [...PYTHON_ASSET_EXCLUDES],
          }),
          // `governance` and `common` come from the shared layer.
          layers: [catalogLayer],
          timeout: cdk.Duration.seconds(30),
          memorySize: 256,
          environment: {
            ENVIRONMENT: props.environment,
            TOOL_EXECUTION_LEDGER_TABLE: toolExecutionLedgerTable.tableName,
            EXECUTIONS_TABLE: props.executionsTable.tableName,
            TOOL_RESULT_BUCKET: toolResultsBucket.bucketName,
            TOOL_RESULT_KMS_KEY_ID: toolResultsKey.keyArn,
          },
        })
      : undefined;
    const toolLedgerBrokerUrl = toolLedgerBrokerFn?.addFunctionUrl({
      authType: lambda.FunctionUrlAuthType.AWS_IAM,
    });
    if (toolLedgerBrokerFn && props.executionsTable) {
      toolLedgerBrokerFn.addToRolePolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: [
            "dynamodb:PutItem",
            "dynamodb:GetItem",
            "dynamodb:UpdateItem",
          ],
          resources: [toolExecutionLedgerTable.tableArn],
        }),
      );
      toolLedgerBrokerFn.addToRolePolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ["dynamodb:GetItem"],
          resources: [props.executionsTable.tableArn],
        }),
      );
      toolLedgerBrokerFn.addToRolePolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ["dynamodb:ConditionCheckItem"],
          resources: [props.executionsTable.tableArn],
          conditions: {
            "ForAllValues:StringEquals": {
              "dynamodb:Attributes": ["nodeResults", "executionId"],
            },
          },
        }),
      );
      toolLedgerBrokerFn.addToRolePolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ["s3:PutObject", "s3:GetObject"],
          resources: [toolResultsBucket.arnForObjects("tool-results/*")],
        }),
      );
      toolResultsKey.grantEncryptDecrypt(toolLedgerBrokerFn);
      NagSuppressions.addResourceSuppressions(
        toolLedgerBrokerFn.role!,
        [
          {
            id: "AwsSolutions-IAM4",
            reason:
              "The AWS-managed AWSLambdaBasicExecutionRole policy gives the " +
              "function its log group writes, as for the other Lambdas of " +
              "this stack.",
            appliesTo: [
              "Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole",
            ],
          },
          {
            id: "AwsSolutions-IAM5",
            reason:
              "Offloaded tool results are written and read under the " +
              "tool-results/ prefix of the one result bucket, under keys " +
              "that carry the organisation and execution ids, which are not " +
              "known at deploy time; the broker builds the key. The KMS " +
              "grant names the one result key and its data-key actions.",
            appliesTo: [
              { regex: "/^Resource::.*tool-results\\/\\*$/" },
              "Action::kms:ReEncrypt*",
              "Action::kms:GenerateDataKey*",
            ],
          },
        ],
        true,
      );
    }

    const workerAgentWrapperLambda = makePythonFunction(
      this,
      "WorkerAgentWrapper",
      {
        // Deterministic name (board task 10c3bf48, Slice 1): ServicesStack's
        // ToolRunResolverFunction needs an `lambda:InvokeFunction` grant
        // scoped to exactly this function's ARN, but ServicesStack is
        // instantiated BEFORE ArbiterStack in app.ts (and ArbiterStack
        // already depends on ServicesStack) — a direct construct reference
        // the other direction would create a cycle. app.ts instead builds
        // this ARN as a plain string from the fixed name, mirroring the
        // existing `publishHandlerArn` pattern used for the same
        // BackendStack/GatewayStack ordering constraint.
        functionName: `citadel-worker-wrapper-${props.environment}`,
        runtime: PYTHON_RUNTIME,
        architecture: LAMBDA_ARCHITECTURE,
        entry: path.join(ARBITER_ROOT, "workerWrapper"),
        handler: "lambda_handler",
        layers: [catalogLayer],
        bundling: pythonBundlingOverrides({
          assetHashType: cdk.AssetHashType.SOURCE,
          commandHooks: stripLayerPackagesHook,
          assetExcludes: [...PYTHON_ASSET_EXCLUDES],
        }),
        timeout: cdk.Duration.minutes(15),
        memorySize: 1024,
        environment: {
          COMPLETION_BUS_NAME: props.agentEventBus.eventBusName,
          AGENT_CONFIG_TABLE: props.agentConfigTable.tableName,
          AGENT_BUCKET_NAME: props.codeBucket.bucketName,
          CREDENTIAL_VENDER_FUNCTION: credentialVenderLambda.functionName,
          // Configurable model selection: the worker resolves the runtime
          // model from these two tables and unions the foundation model id
          // into the vend request's requiredPermissions.models (PR-5 task 2).
          MODEL_CONFIG_TABLE: `citadel-model-config-${props.environment}`,
          MODEL_CATALOG_TABLE: `citadel-model-catalog-${props.environment}`,
          // Governance enforcement-mode resolution: hierarchy.py reads
          // ENVIRONMENT to build the SSM parameter path
          // /citadel/governance/enforce/{ENVIRONMENT}. Without it the mode
          // silently defaults to 'shadow' and all governance gates are inert.
          ENVIRONMENT: props.environment,
          // QT3-6: dispatch-time spec status validation.
          EXECUTION_SPECS_TABLE: props.executionSpecificationsTable.tableName,
          // Write-then-signal (decision O2): the worker persists a completed
          // node's result to the executions table BEFORE emitting
          // workflow.node.completed. Env is set only when the executions table
          // is wired; the worker no-ops the durable write when it is absent.
          ...(props.executionsTable && {
            EXECUTIONS_TABLE: props.executionsTable.tableName,
          }),
          // Tool-call idempotency (PR1): the ledger the worker reserves/
          // finalizes tool executions against. Always wired; the worker's
          // idempotency hook is itself gated on per-node execution/node
          // context, so a missing key context is a back-compat no-op.
          TOOL_EXECUTION_LEDGER_TABLE: toolExecutionLedgerTable.tableName,
          // CIT-834: the ledger broker's function URL. Configuration only: the
          // worker keeps using the table with its own role, and passes this
          // URL to the agent child (as CITADEL_LEDGER_BROKER_URL) when the
          // vender confirms the child's session can call it.
          ...(toolLedgerBrokerUrl && {
            LEDGER_BROKER_URL: toolLedgerBrokerUrl.url,
          }),
          // Governed single-tool-run request path (board task 10c3bf48,
          // Slice 1): per-binding execution budget for the console/testTool
          // "Run tool" direct-invoke path (tool_run_handler.py). Documented
          // risk, NOT a concurrency change — this bounds one binding call,
          // leaving headroom inside the resolver's 25s client timeout and
          // AppSync's 30s ceiling; it does not touch the worker function's
          // reserved/provisioned concurrency.
          TOOL_RUN_BINDING_TIMEOUT_SECONDS: "20",
          // Tool-result offload (PR2): oversized results are written here
          // (SSE-KMS, org-prefixed) instead of being truncated; the worker
          // no-ops offload when unset and small results always stay inline.
          TOOL_RESULT_BUCKET: toolResultsBucket.bucketName,
          TOOL_RESULT_KMS_KEY_ID: toolResultsKey.keyArn,
          // Per-target circuit breaker (task 28d624b1). Table + tunables
          // delivered CDK -> function env -> build_subprocess_env -> worker
          // subprocess (NEVER the S3 tool module). Always wired; the breaker is
          // itself gated on a per-dispatch external-binding target map
          // (TOOL_BREAKER_TARGETS), so a dispatch with only local tools is a
          // no-op. THROTTLE is excluded from opening by default (D4) — it
          // surfaces as a distinct metric; TRANSIENT/TIMEOUT are the health
          // signals. Fail-open: if this table is unreachable the worker
          // proceeds (a breaker-store outage never becomes a fleet outage).
          TOOL_BREAKER_TABLE: toolBreakerStateTable.tableName,
          // Approval policies (CIT-031): the org-scoped policy table. Read by
          // the worker parent only (the agent subprocess has no AWS
          // credentials and gets the rows in the governance snapshot). Unset
          // skips the policy phase entirely. The admin API's resolver Lambda
          // (ApprovalPolicyResolverFn) also gets the name, as the table's only
          // writer.
          APPROVAL_POLICIES_TABLE: approvalPoliciesTable.tableName,
          TOOL_BREAKER_FAILURE_THRESHOLD: "5",
          TOOL_BREAKER_WINDOW_SECONDS: "60",
          TOOL_BREAKER_RECOVERY_SECONDS: "30",
          TOOL_BREAKER_PROBE_LEASE_SECONDS: "30",
          TOOL_BREAKER_CACHE_TTL_SECONDS: "3",
          REGISTRY_ID: registryId,

          REGISTRY_GENERATION,

          REGISTRY_ENABLED: "true",
          // G3 — the named org for release-aware dispatch. Set
          // unconditionally (bin/app.ts defaults to 'Default') so the
          // release gate never runs with an empty org id.
          RELEASE_DEFAULT_ORG_ID: props.releaseDefaultOrgId ?? "Default",
          // Idempotency-seam smoke fixture (non-prod only): the worker's
          // smoke tool refuses to run (raises, never silently no-ops) if
          // SMOKE_IDEMPOTENCY_TABLE is unset — so a prod deploy, which never
          // sets this var, structurally cannot write to a smoke table that
          // does not exist there.
          ...(smokeIdempotencyTable && {
            SMOKE_IDEMPOTENCY_TABLE: smokeIdempotencyTable.tableName,
          }),
          // Execution pause/resume engine: governance_tool_hook.py reads
          // APPROVAL_GATE_ENABLED to decide whether a REQUIRE_APPROVAL
          // governance decision parks the tool call pending human approval
          // or falls back to DENY. Precedence:
          // process.env.APPROVAL_GATE_ENABLED → CDK context
          // `approvalGateEnabled` → 'false'. Validated at synth time above.
          APPROVAL_GATE_ENABLED: resolvedApprovalGateEnabled,
        },
        initialPolicy: [
          new PolicyStatement({
            effect: Effect.ALLOW,
            actions: [
              "bedrock:InvokeModel",
              "bedrock:InvokeModelWithResponseStream",
            ],
            // Scoped to the same foundation models + inference profiles the
            // supervisor/fabricator are granted — never a blanket '*'. This keeps
            // the worker role's residual AwsSolutions-IAM5 suppression (below)
            // pointed ONLY at the unavoidable cloudwatch:PutMetricData /
            // sts:GetCallerIdentity Resource::*, not at Bedrock. These scoped
            // Bedrock ARNs are covered by the app-level IAM5 regex suppression
            // (foundation-model/*, inference-profile/*).
            resources: [
              `arn:aws:bedrock:*::foundation-model/anthropic.claude-*`,
              `arn:aws:bedrock:*::foundation-model/amazon.*`,
              `arn:aws:bedrock:*:${this.account}:inference-profile/*`,
            ],
          }),
        ],
      },
    );

    grantOrgEnforcementRead(workerAgentWrapperLambda);
    props.agentEventBus.grantPutEventsTo(workerAgentWrapperLambda);
    props.agentConfigTable.grantReadData(workerAgentWrapperLambda);
    // Record-scoped agent code only: the worker loads agents/<recordId>/<file>
    // from the key its record names, never a key directly under agents/
    // (CIT-759).
    props.codeBucket.grantRead(workerAgentWrapperLambda, "agents/*/*");
    credentialVenderLambda.grantInvoke(workerAgentWrapperLambda);
    // Smoke echo fixture (board task 10c3bf48 Slice 2 follow-up): the
    // seeded tool declares credentialMode: 'none', so the worker invokes
    // this Lambda under its own execution role rather than vended STS
    // credentials — grant it directly, scoped to this one function's ARN.
    // Non-prod only; absent in prod where ServicesStack never builds the
    // fixture.
    props.smokeEchoLambdaFunction?.grantInvoke(workerAgentWrapperLambda);
    // read-only access to ExecutionSpecifications for dispatch-time
    // status checks. Never written to from the worker.
    props.executionSpecificationsTable.grantReadData(workerAgentWrapperLambda);
    // PR-5 task 2: worker reads the model-config + model-catalog tables to
    // resolve the runtime model and union it into the vend request. Read-only.
    modelConfigTable.grantReadData(workerAgentWrapperLambda);
    modelCatalogTable.grantReadData(workerAgentWrapperLambda);

    // Write-then-signal durable write (decision O2, HARD GATE). The worker's
    // access to the executions table is deliberately NOT a bare
    // grantWriteData (which would grant Put/Delete/BatchWrite on every
    // attribute — a full multi-tenant read/write/delete blast radius if the
    // worker, which runs untrusted/semi-trusted agent bodies, is compromised).
    // Instead it is:
    //   * ACTION-SCOPED to dynamodb:UpdateItem ONLY (no Put/Delete/BatchWrite).
    //   * ATTRIBUTE-SCOPED via FGAC (dynamodb:Attributes) to the nodeResults
    //     map + the executionId key. nodeResults is a TOP-LEVEL attribute and
    //     DynamoDB FGAC scopes at the top level, so this STRUCTURALLY prevents
    //     the worker from ever writing execution-level status / orgId / output
    //     / error / runId — even a fully compromised worker cannot flip an
    //     execution's status or cross into another tenant's execution fields.
    //   * ReturnValues-restricted so the worker cannot exfiltrate other
    //     attributes via ALL_OLD/ALL_NEW.
    // The application-level ConditionExpression (status <> completed) is a
    // correctness first-write-wins guard, NOT a security boundary (a
    // compromised worker can omit it) — the IAM narrowing above is the boundary.
    // Residual (accepted, documented): the worker can still write SOME node's
    // nodeResults on any execution (item-level LeadingKeys pinning is not
    // possible since it handles arbitrary executions); a per-dispatch scoped
    // STS session keyed to the executionId is the follow-up to close that.
    if (props.executionsTable) {
      workerAgentWrapperLambda.addToRolePolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ["dynamodb:UpdateItem"],
          resources: [props.executionsTable.tableArn],
          conditions: {
            "ForAllValues:StringEquals": {
              "dynamodb:Attributes": ["nodeResults", "executionId"],
            },
            StringEqualsIfExists: {
              "dynamodb:ReturnValues": ["NONE", "UPDATED_NEW", "UPDATED_OLD"],
            },
          },
        }),
      );
      // PR2 dispatch-generation fence: the tool-call reserve is a
      // TransactWriteItems that Puts the ledger row AND performs a
      // ConditionCheck on this execution row's
      // nodeResults.<nodeId>.dispatchGeneration in the SAME atomic write
      // (security condition C2 — the guard is in the reserve's condition, no
      // read-then-check TOCTOU window). ConditionCheck is a read-only
      // condition (no write), scoped to the same nodeResults/executionId
      // attributes as the UpdateItem grant above — it does not widen the
      // worker's write surface.
      workerAgentWrapperLambda.addToRolePolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ["dynamodb:ConditionCheckItem"],
          resources: [props.executionsTable.tableArn],
          conditions: {
            "ForAllValues:StringEquals": {
              "dynamodb:Attributes": ["nodeResults", "executionId"],
            },
          },
        }),
      );
      // Tool-call idempotency (PR1) server-side org resolution: the worker
      // reads the execution row (exact-key GetItem on executionId) to resolve
      // orgId SERVER-SIDE — the ledger PK prefix and cross-org isolation seam,
      // which the design REQUIRES be read from the trusted row and NEVER taken
      // from the subprocess-supplied dispatch payload (see
      // _resolve_execution_org_id in arbiter/workerWrapper/index.py). Without
      // this the read AccessDenied'd (idempotency_org_resolve_failed in the
      // first real smoke run). This is a DISTINCT, READ-ONLY statement scoped
      // to this one table ARN — it deliberately does NOT touch, widen, or
      // relax the UpdateItem / ConditionCheckItem FGAC statements above (which
      // remain attribute-scoped to nodeResults/executionId). No wildcard, no
      // Query/Scan — exact-key GetItem only, the minimum org resolution needs.
      workerAgentWrapperLambda.addToRolePolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ["dynamodb:GetItem"],
          resources: [props.executionsTable.tableArn],
        }),
      );
    }

    // Tool-call idempotency (PR1): least-privilege grant on the tool-execution
    // ledger. The worker reserves (conditional PutItem), reads recorded
    // results (GetItem), and finalizes/releases/reclaims (UpdateItem). It is
    // DELIBERATELY NOT grantReadWriteData: no dynamodb:DeleteItem (release is a
    // status transition, not a delete) and no dynamodb:Scan/Query (all access
    // is by exact key). Scoped to this one table ARN.
    workerAgentWrapperLambda.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          "dynamodb:PutItem",
          "dynamodb:GetItem",
          "dynamodb:UpdateItem",
        ],
        resources: [toolExecutionLedgerTable.tableArn],
      }),
    );

    // Per-target circuit breaker (task 28d624b1): least-privilege grant on the
    // breaker-state table. The worker reads state (GetItem), and transitions it
    // via conditional writes (PutItem/UpdateItem). DELIBERATELY NOT
    // grantReadWriteData: NO dynamodb:DeleteItem (transitions are conditional
    // updates; the `ttl` attribute handles row expiry, mirroring the ledger
    // grant) and NO dynamodb:Scan/Query (all access is by exact key). Scoped to
    // this one table ARN, as a DISTINCT statement.
    workerAgentWrapperLambda.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          "dynamodb:PutItem",
          "dynamodb:GetItem",
          "dynamodb:UpdateItem",
        ],
        resources: [toolBreakerStateTable.tableArn],
      }),
    );

    // Approval policies (CIT-031): READ-ONLY grant. The worker parent loads one
    // organisation's rows by key (Query on the partition key, GetItem for a
    // single policy). DELIBERATELY NOT grantReadData: no Scan, no
    // BatchGetItem, and no write of any kind. Policies are authored through
    // the governance admin API, never by a worker, so a compromised worker
    // cannot loosen the rules that bind it (the admin API's
    // ApprovalPolicyResolverFn holds the write grant). Scoped to this one table ARN as a
    // DISTINCT statement (the table has no index, so there is no /index/* ARN).
    workerAgentWrapperLambda.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["dynamodb:GetItem", "dynamodb:Query"],
        resources: [approvalPoliciesTable.tableArn],
      }),
    );

    // Tool-result offload (PR2), least-privilege: PutObject + GetObject on the
    // tool-results/* prefix ONLY — no DeleteObject, no cross-bucket, no
    // ListBucket. Per-org isolation is by the org/execution key prefix plus
    // the read-time resultRef org re-check in the ledger; a per-dispatch scoped
    // STS session pinning a single org prefix is the follow-up to close the
    // residual (mirrors the executions-table item-level pinning note above).
    workerAgentWrapperLambda.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["s3:PutObject", "s3:GetObject"],
        resources: [toolResultsBucket.arnForObjects("tool-results/*")],
      }),
    );

    // Idempotency-seam smoke fixture, least-privilege: dynamodb:PutItem
    // ONLY on the one dedicated smoke table — no GetItem/Query/Scan/
    // UpdateItem/DeleteItem, no wildcard. The smoke tool never reads back
    // its own writes (a manual smoke check reads the table via the console/
    // CLI under an operator's own credentials, never the worker role), so
    // Put-only is sufficient and strictly narrower than the ledger grant
    // above. Only wired at all when the table exists (non-prod).
    if (smokeIdempotencyTable) {
      workerAgentWrapperLambda.addToRolePolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ["dynamodb:PutItem"],
          resources: [smokeIdempotencyTable.tableArn],
        }),
      );
    }
    // SSE-KMS on the offload bucket needs GenerateDataKey (put) + Decrypt (get)
    // on the CMK. grantEncryptDecrypt covers both; scoped to this one key.
    toolResultsKey.grantEncryptDecrypt(workerAgentWrapperLambda);

    // The worker emits best-effort metrics into three namespaces:
    //   - Citadel/Workflows: node-level metrics (NodeDurationMs / NodeFailure,
    //     cold start), workerWrapper/index.py via common/metrics_constants.py.
    //   - CitadelGovernance: OffFrontierEscalations, workerWrapper/tools/
    //     escalate.py.
    //   - Citadel/Arbiter: tenant-guard metrics, common/tenant_guard.py
    //     (require_same_org, called from workerWrapper/index.py).
    // PutMetricData has no resource-level scoping, so Resource must be "*";
    // the cloudwatch:namespace condition narrows the grant to these three.
    workerAgentWrapperLambda.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["cloudwatch:PutMetricData"],
        resources: ["*"],
        conditions: {
          StringEquals: {
            "cloudwatch:namespace": [
              "Citadel/Workflows",
              "CitadelGovernance",
              "Citadel/Arbiter",
            ],
          },
        },
      }),
    );
    NagSuppressions.addResourceSuppressions(
      workerAgentWrapperLambda.role!,
      [
        {
          id: "AwsSolutions-IAM5",
          reason:
            "cloudwatch:PutMetricData has no resource-level scoping, so " +
            "Resource must be *; the statement is narrowed by a " +
            "cloudwatch:namespace StringEquals condition to " +
            "Citadel/Workflows, CitadelGovernance and Citadel/Arbiter, the " +
            "only namespaces the worker writes.",
          appliesTo: ["Resource::*"],
        },
        {
          id: "AwsSolutions-IAM5",
          reason:
            "Tool-result offload (PR2): the worker Put/Get is scoped to the " +
            "tool-results/* key prefix of the dedicated offload bucket only " +
            "(no DeleteObject, no ListBucket, no cross-bucket). The object-path " +
            "prefix wildcard (Resource::<bucket.Arn>/tool-results/*) is " +
            "suppressed at the app level (bin/app.ts appLambdaSuppressions); " +
            "per-org isolation is enforced by the org key prefix plus the " +
            "read-time resultRef org re-check.",
          appliesTo: ["Action::s3:GetObject", "Action::s3:PutObject"],
        },
        {
          id: "AwsSolutions-IAM5",
          reason:
            "SSE-KMS on the tool-results offload bucket requires the AWS SDK " +
            "GenerateDataKey*/ReEncrypt* wildcard actions on the single " +
            "dedicated CMK (grantEncryptDecrypt), scoped to that key only.",
          appliesTo: ["Action::kms:GenerateDataKey*", "Action::kms:ReEncrypt*"],
        },
      ],
      true,
    );

    // Grant IAM permissions for PolicyManager (agent scope). Creating a role or
    // writing its policy needs the agent boundary (CIT-557).
    for (const statement of roleMintingStatements({
      family: "agent",
      account: this.account,
      environment: props.environment,
      managementActions: [
        "iam:DeleteRole",
        "iam:GetRole",
        "iam:DeleteRolePolicy",
        "iam:TagRole",
      ],
    })) {
      workerAgentWrapperLambda.addToRolePolicy(statement);
    }

    // Grant STS permissions for PolicyManager (agent scope)
    workerAgentWrapperLambda.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["sts:AssumeRole"],
        resources: [`arn:aws:iam::${this.account}:role/citadel-agent-*`],
      }),
    );
    workerAgentWrapperLambda.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["sts:GetCallerIdentity"],
        resources: ["*"],
      }),
    );

    // Grant WorkerAgentWrapper read-only access to Registry APIs so it
    // can resolve agent/app identifiers at dispatch time. Full CRUD
    // stays on the Fabricator per least-privilege.
    if (registryArn) {
      workerAgentWrapperLambda.addToRolePolicy(
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: [
            "agent-registry:GetRegistryRecord",
            "agent-registry:ListRegistryRecords",
          ],
          resources: [registryArn, `${registryArn}/*`],
        }),
      );
    }

    // Governance enforcement-mode: hierarchy.py reads the SSM parameters
    // /citadel/governance/enforce/{env} and /citadel/governance/effective_at/{env}
    // to resolve the enforcement mode. Without this the worker's
    // load_governance_state call silently defaults to 'shadow'.
    workerAgentWrapperLambda.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["ssm:GetParameter"],
        resources: [
          `arn:aws:ssm:${this.region}:${this.account}:parameter/citadel/governance/enforce/${props.environment}`,
          `arn:aws:ssm:${this.region}:${this.account}:parameter/citadel/governance/effective_at/${props.environment}`,
        ],
      }),
    );

    // Agent runner (CIT-812, decision D8 option C). The worker above holds the
    // broad execution role and runs NO agent code. The agent child runs in this
    // function, which the worker invokes synchronously with the request, the
    // scoped credentials it vended and the files the child needs (see
    // arbiter/workerWrapper/agent_runner_host.py). Its execution role is the
    // default one the construct creates: CloudWatch Logs through
    // AWSLambdaBasicExecutionRole and, from the tracing aspect, X-Ray. It is
    // given NO other grant, no environment variable (but the wrapper path,
    // below, which is a fixed string) and no trigger, so agent
    // code that reads this function's environment or memory finds nothing it
    // can use against the platform. Do not add a grant here without an owner
    // decision: arbiter-stack-agent-runner.test.ts fails on any data, identity,
    // lambda or event permission.
    //
    // Same code asset and layer as the worker (the child runs agent_runner.py
    // and its siblings), handler in agent_runner_host.py.
    //
    // One run per process (CIT-852): the function does not run under the
    // managed runtime's own loop. AWS_LAMBDA_EXEC_WRAPPER starts
    // agent_runner_bootstrap.py, which fetches one event, runs
    // agent_runner_host.handle_event, posts the answer and exits; the next run
    // is served by a new process, so no process that held one tenant's
    // credentials hosts another tenant's agent child. The configured handler
    // (lambda_handler) refuses every event, so a deploy that loses the wrapper
    // fails loudly instead of bringing the shared process back. Cost: every run
    // is a cold start of this function.
    //
    // Tenant isolation (CIT-866, consensus decision D37, option D2): the
    // function is created with tenant isolation per tenant. Lambda then gives
    // every tenant id its own execution environments and never reuses one for
    // another tenant id, and refuses an invoke that names none. The worker
    // names the organisation of the run as the tenant id on every invoke
    // (arbiter/workerWrapper/runner_tenant.py, index.py). The property is
    // `tenancyConfig` of the installed aws-cdk-lib (2.279.0, CfnFunction
    // `TenancyConfig`), not an override. Lambda cannot enable the mode on an
    // existing function (CloudFormation: update requires replacement), and a
    // function with a fixed name is replaced only under a new name, so the
    // runner is `citadel-agent-runner-tenant-<env>`; CloudFormation removes the
    // old `citadel-agent-runner-<env>` when the deploy cleans up. The worker's
    // AGENT_RUNNER_FUNCTION and its invoke grant follow the new function in this
    // stack, and the alarms read it. Lambda does not allow the mode together
    // with SnapStart, provisioned concurrency or a function URL: the runner has
    // none of them and the tests fail if one is added. What it does not close:
    // agents of one organisation still share an execution environment (RR-28).
    //
    // Capacity (CIT-814, consensus decision D12 option A, raised by CIT-866):
    // see AGENT_RUNNER_RESERVED_CONCURRENCY. The worker queue's event source
    // runs at most 8 workers at once, so slots stay free for a runner that is
    // still finishing after its worker timed out. The reservation is a ceiling
    // and also keeps agent runs from using up the account pool the resolvers
    // share. Staging and production need their own numbers.
    const agentRunnerLambda = makePythonFunction(this, "AgentRunner", {
      functionName: `citadel-agent-runner-tenant-${props.environment}`,
      tenancyConfig: lambda.TenancyConfig.PER_TENANT,
      runtime: PYTHON_RUNTIME,
      architecture: LAMBDA_ARCHITECTURE,
      entry: path.join(ARBITER_ROOT, "workerWrapper"),
      index: "agent_runner_host.py",
      handler: "lambda_handler",
      layers: [catalogLayer],
      bundling: pythonBundlingOverrides({
        assetHashType: cdk.AssetHashType.SOURCE,
        commandHooks: buildAgentRunnerBundlingHook(),
        assetExcludes: [...PYTHON_ASSET_EXCLUDES],
      }),
      // One run per process (CIT-852): the wrapper starts a bootstrap that
      // serves one event and exits. Not a secret, not a resource reference.
      environment: { AWS_LAMBDA_EXEC_WRAPPER: AGENT_RUNNER_WRAPPER_PATH },
      timeout: cdk.Duration.minutes(15),
      memorySize: 1024,
      reservedConcurrentExecutions: AGENT_RUNNER_RESERVED_CONCURRENCY,
    });
    // The only principal that may invoke the runner, on exactly its ARN (no
    // `:*` qualifier wildcard; the worker invokes it by name). No resource
    // policy is added for anyone else.
    //
    // A separate managed policy, not `grantInvoke` / `addToRolePolicy`: the
    // worker's inline policy is already close to the size at which the
    // construct library starts merging statements, and one more statement made
    // it merge the single-action PutItem grants that
    // arbiter-stack-step-runner.test.ts pins as distinct. Managed policies do
    // not count towards the role's inline policy limit.
    new iam.ManagedPolicy(this, "WorkerInvokeAgentRunnerPolicy", {
      description:
        "Lets the worker function invoke the agent runner function, and nothing else.",
      statements: [
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ["lambda:InvokeFunction"],
          resources: [agentRunnerLambda.functionArn],
        }),
      ],
      roles: [workerAgentWrapperLambda.role!],
    });
    workerAgentWrapperLambda.addEnvironment(
      "AGENT_RUNNER_FUNCTION",
      agentRunnerLambda.functionName,
    );

    // ------------------------------------------------------------------
    // Code validator function (CIT-833, owner decision B of 2026-12-16)
    // ------------------------------------------------------------------
    // A Code-tab save (agent-code-resolver, RegistryStack) calls this function
    // with the agent's code and records what the validator says on the agent
    // record, bound to the code's SHA-256; the approval page shows it. The
    // function runs arbiter/fabricator/code_validation.py and nothing else: it
    // reads nothing, writes nothing and has no trigger. It has no environment
    // variable that names a table, bucket, key or credential (only the two
    // Powertools logging settings). Its execution role is the construct's
    // default (CloudWatch Logs through AWSLambdaBasicExecutionRole and, from
    // the tracing aspect, X-Ray).
    // Do not add a grant here: arbiter-stack-code-validator.test.ts fails on
    // any other permission.
    //
    // The name is deterministic so RegistryStack can name it without a
    // cross-stack reference. A caller that cannot reach it records "not
    // checked"; the result is advice and never blocks a save or an approval.
    // The code asset is the fabricator directory, the validator's own home.
    makePythonFunction(this, "CodeValidator", {
      functionName: `citadel-code-validator-${props.environment}`,
      runtime: PYTHON_RUNTIME,
      architecture: LAMBDA_ARCHITECTURE,
      entry: path.join(ARBITER_ROOT, "fabricator"),
      index: "code_validator_handler.py",
      handler: "lambda_handler",
      layers: [catalogLayer],
      bundling: pythonBundlingOverrides({
        assetHashType: cdk.AssetHashType.SOURCE,
        commandHooks: stripLayerPackagesHook,
        assetExcludes: [...PYTHON_ASSET_EXCLUDES],
      }),
      timeout: cdk.Duration.seconds(30),
      memorySize: 512,
    });

    workerAgentWrapperLambda.addEventSource(
      new SqsEventSource(workerAgentQueue, {
        batchSize: 1, // Process one message at a time
        reportBatchItemFailures: true, // Enable partial batch responses
        maxConcurrency: AGENT_RUNNER_QUEUE_MAX_CONCURRENCY, // CIT-814: below the runner's reservation
      }),
    );

    const toolsConfigTable = new dynamodb.Table(this, "ToolsConfigTable", {
      tableName: `citadel-tools-${props.environment}`,
      partitionKey: { name: "toolId", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
    });

    // CIT-578: the worker's dispatch-time ExecutionSpecification gate loads the
    // declared tools' config rows from this table (BatchGetItem by toolId). The
    // env var was never set on the worker, so the gate was skipped in every
    // environment; the worker now fails closed without it. Read-only and
    // exactly the two actions the gate and the single-tool run path use: no
    // Scan/Query, no writes, no index wildcard. The table is defined after the
    // worker function, hence addEnvironment rather than the props.
    workerAgentWrapperLambda.addEnvironment(
      "TOOLS_CONFIG_TABLE",
      toolsConfigTable.tableName,
    );
    workerAgentWrapperLambda.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["dynamodb:BatchGetItem", "dynamodb:GetItem"],
        resources: [toolsConfigTable.tableArn],
      }),
    );

    const fabricatorDLQ = new Queue(this, `fabricatorDLQ`, {
      queueName: `citadel-fabricator-dlq-${props.environment}`,
      retentionPeriod: cdk.Duration.days(14),
      enforceSSL: true,
    });

    const fabricatorQueue = new Queue(this, `fabricatorQueue`, {
      queueName: `citadel-fabricator-queue-${props.environment}`,
      // Reliability hardening: visibilityTimeout MUST strictly exceed the
      // FabricatorAgent Lambda timeout (15 min, below). When they are
      // equal, an invocation that runs near the function timeout causes
      // SQS to redeliver the same message — stacking duplicate
      // fabrications and prematurely draining the DLQ. AWS guidance for
      // SQS->Lambda is visibilityTimeout >= 6x the function timeout to
      // absorb retries/throttling, i.e. 6 x 15 min = 90 min. With
      // batchSize=1 (see SqsEventSource below) each invocation handles a
      // single fabrication (~11 min observed worst case), so the message
      // is well within one visibility window. Tradeoff: a genuinely
      // poison message takes up to maxReceiveCount(3) x 90 min before it
      // lands in the DLQ — acceptable because real fabrication failures
      // surface via the agent.fabrication.failed event and the
      // FabricatorErrorAlarm, not via DLQ latency. Never set this equal
      // to (or below) the function timeout.
      visibilityTimeout: cdk.Duration.minutes(90),
      retentionPeriod: cdk.Duration.days(7),
      enforceSSL: true,
      deadLetterQueue: {
        queue: fabricatorDLQ,
        maxReceiveCount: 3,
      },
    });

    const fabricatorLambda = makePythonFunction(this, "FabricatorAgent", {
      runtime: PYTHON_RUNTIME,
      architecture: LAMBDA_ARCHITECTURE,
      entry: path.join(ARBITER_ROOT, "fabricator"),
      handler: "lambda_handler",
      layers: [catalogLayer],
      bundling: pythonBundlingOverrides({
        assetHashType: cdk.AssetHashType.SOURCE,
        commandHooks: stripLayerPackagesHook,
        assetExcludes: [...PYTHON_ASSET_EXCLUDES],
      }),
      // Platform max reached — Lambda's hard cap is 900s (15 min): verified
      // against the installed generated service models (aws-cdk-lib 2.261.0
      // lambda.generated.d.ts and @aws-sdk/client-lambda 3.1071.0
      // models_0.d.ts: "The maximum allowed value is 900 seconds"). Do not
      // raise. Headroom is owned by the runtime deadline guard
      // (arbiter/fabricator/deadline.py, 60s safety margin); worst observed
      // successful build is 748s.
      timeout: cdk.Duration.minutes(15),
      memorySize: 1024,
      environment: {
        COMPLETION_BUS_NAME: props.agentEventBus.eventBusName,
        WORKFLOW_STATE_TABLE: workerStateTable.tableName,
        AGENT_CONFIG_TABLE: props.agentConfigTable.tableName,
        // Configurable model selection: the fabricator resolves its model
        // from these two tables via the shared pure resolver, falling back to
        // its previous default on any miss.
        MODEL_CONFIG_TABLE: `citadel-model-config-${props.environment}`,
        MODEL_CATALOG_TABLE: `citadel-model-catalog-${props.environment}`,
        TOOL_CONFIG_TABLE: toolsConfigTable.tableName,
        AGENT_BUCKET_NAME: props.codeBucket.bucketName,
        WORKER_QUEUE_URL: workerAgentQueue.queueUrl,
        // Durable per-agent fabrication status table (owned by BackendStack).
        // The consumer writes PROCESSING/COMPLETED/FAILED transitions. Empty
        // string keeps the write a no-op when the table isn't provisioned.
        FABRICATION_JOBS_TABLE: `citadel-fabrication-jobs-${props.environment}`,
        CODE_VERSION: "2", // Force Lambda code update
        // QT3-6: fabrication-time spec status validation.
        EXECUTION_SPECS_TABLE: props.executionSpecificationsTable.tableName,
        // fabrication-time design-assessment precondition.
        // Empty-string fallback keeps the gate's no-op path active when
        // the table is not provisioned in a given environment.
        AGENT_DESIGN_ASSESSMENTS_TABLE:
          props.agentDesignAssessmentsTable?.tableName ?? "",
        // fabricator/fence.py tags its injection-pattern metric with
        // Environment=os.getenv("ENVIRONMENT", "dev"); without this the metric
        // is mislabelled "dev" in every other environment.
        ENVIRONMENT: props.environment,
        REGISTRY_ID: registryId,

        REGISTRY_GENERATION,

        REGISTRY_ENABLED: "true",
      },
      initialPolicy: [
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: [
            "bedrock:InvokeModel",
            "bedrock:InvokeModelWithResponseStream",
          ],
          resources: [
            `arn:aws:bedrock:*::foundation-model/anthropic.claude-*`,
            `arn:aws:bedrock:*::foundation-model/amazon.*`,
            `arn:aws:bedrock:*:${this.account}:inference-profile/*`,
          ],
        }),
      ],
    });

    props.agentEventBus.grantPutEventsTo(fabricatorLambda);
    workerStateTable.grantReadWriteData(fabricatorLambda);
    props.agentConfigTable.grantReadWriteData(fabricatorLambda);
    toolsConfigTable.grantReadWriteData(fabricatorLambda);
    props.codeBucket.grantReadWrite(fabricatorLambda);
    // read-only access to ExecutionSpecifications so
    // assert_spec_approved can verify the bound spec_id is APPROVED.
    props.executionSpecificationsTable.grantReadData(fabricatorLambda);

    // Configurable model selection (read-only). Mirrors the supervisor: the
    // fabricator reads the platform model-config + model-catalog tables to
    // resolve its model via the shared pure resolver, with a bulletproof
    // fallback to its previous default. Least privilege: grantReadData only —
    // the fabricator never writes these tables. Referenced by deterministic
    // name via fromTableName (owned elsewhere) to avoid a cross-stack
    // construct dependency. Construct ids are Fabricator-prefixed so they
    // don't collide with the supervisor's SupervisorModel*TableRef refs.
    const fabricatorModelConfigTable = dynamodb.Table.fromTableName(
      this,
      "FabricatorModelConfigTableRef",
      `citadel-model-config-${props.environment}`,
    );
    const fabricatorModelCatalogTable = dynamodb.Table.fromTableName(
      this,
      "FabricatorModelCatalogTableRef",
      `citadel-model-catalog-${props.environment}`,
    );
    fabricatorModelConfigTable.grantReadData(fabricatorLambda);
    fabricatorModelCatalogTable.grantReadData(fabricatorLambda);

    // CIT-125 slice B: dedupe on message id (at-least-once delivery + DLQ
    // redrive safety). Reuses the same shared idempotency table as the
    // supervisor (BackendStack, `citadel-idempotency-${env}`) — no new
    // table. Referenced by NAME, construct id Fabricator-prefixed so it
    // doesn't collide with SupervisorIdempotencyTableRef. Least privilege:
    // RW only on this table — the fabricator's two-phase claim needs
    // PutItem (claim), GetItem (resolve PENDING vs DONE on a duplicate),
    // and UpdateItem (promote to DONE).
    const fabricatorIdempotencyTable = dynamodb.Table.fromTableName(
      this,
      "FabricatorIdempotencyTableRef",
      `citadel-idempotency-${props.environment}`,
    );
    fabricatorIdempotencyTable.grantReadWriteData(fabricatorLambda);
    fabricatorLambda.addEnvironment(
      "IDEMPOTENCY_TABLE",
      `citadel-idempotency-${props.environment}`,
    );

    // PutItem/UpdateItem on the durable fabrication-jobs table (owned by
    // BackendStack) so the consumer can upsert PROCESSING/COMPLETED/FAILED
    // status. Referenced by deterministic name + constructed ARN — importing
    // the BackendStack table construct here would create a circular dependency
    // (ArbiterStack already depends ON ServicesStack which depends ON
    // BackendStack). Least privilege: PutItem + UpdateItem only.
    fabricatorLambda.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["dynamodb:PutItem", "dynamodb:UpdateItem"],
        resources: [
          `arn:aws:dynamodb:${this.region}:${this.account}:table/citadel-fabrication-jobs-${props.environment}`,
        ],
      }),
    );

    // read-only access to AgentDesignAssessments so the
    // design-assessment precondition gate can verify a completed
    // assessment exists for the referenced projectId. Conditional
    // because the prop is optional (forward-compatible wiring).
    if (props.agentDesignAssessmentsTable) {
      props.agentDesignAssessmentsTable.grantReadData(fabricatorLambda);
    }

    // CIT-681 / CIT-714: a request without a Project id is judged by the
    // enforcement mode (arbiter/fabricator/design_assessment_gate.py): strict
    // refuses and writes a ledger finding, shadow writes a would-block finding
    // and proceeds. The gate takes the mode from
    // governance/hierarchy.py resolve_enforcement_mode_for_org, which reads the
    // `enforce` parameter (ENVIRONMENT is set above) and the organisation's
    // override. It reads no grandfathering cutoff, so there is no `effective_at`
    // grant. Without these grants the mode is unreadable and counts as strict.
    // The ledger env var and PutItem are added where the ledger table exists.
    grantOrgEnforcementRead(fabricatorLambda);
    fabricatorLambda.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["ssm:GetParameter"],
        resources: [
          `arn:aws:ssm:${this.region}:${this.account}:parameter/citadel/governance/enforce/${props.environment}`,
        ],
      }),
    );

    // Grant Fabricator permission to call Registry APIs
    if (registryArn) {
      fabricatorLambda.addToRolePolicy(
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: [
            "agent-registry:CreateRegistryRecord",
            "agent-registry:UpdateRegistryRecord",
            "agent-registry:UpdateRegistryRecordStatus",
            "agent-registry:SubmitRegistryRecordForApproval",
            "agent-registry:DeleteRegistryRecord",
            "agent-registry:GetRegistryRecord",
            "agent-registry:ListRegistryRecords",
          ],
          resources: [registryArn, `${registryArn}/*`],
        }),
      );
    }

    // The fabricator emits best-effort metrics into four namespaces:
    //   - CitadelArbiter: FabricatorStalePendingClaim
    //     (fabricator/index.py, STALE_PENDING_METRIC_NAMESPACE).
    //   - Citadel/Fabricator: SparseConfigSkipped, LegacyToolKeyFallback
    //     (fabricator/index.py, fabricator/tools_config.py).
    //   - Citadel/Arbiter: tenant-guard metrics, common/tenant_guard.py
    //     (filter_by_org, called from fabricator/tools_config.py).
    //   - Citadel/Workflows: GovernanceModeUnresolved
    //     (governance/hierarchy.py, read by the design-assessment gate).
    // PutMetricData has no resource-level scoping, so Resource must be "*";
    // the cloudwatch:namespace condition narrows the grant to these four.
    fabricatorLambda.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["cloudwatch:PutMetricData"],
        resources: ["*"],
        conditions: {
          StringEquals: {
            "cloudwatch:namespace": [
              "Citadel/Fabricator",
              "CitadelArbiter",
              "Citadel/Arbiter",
              "Citadel/Workflows",
            ],
          },
        },
      }),
    );
    NagSuppressions.addResourceSuppressions(
      fabricatorLambda.role!,
      [
        {
          id: "AwsSolutions-IAM5",
          reason:
            "cloudwatch:PutMetricData has no resource-level scoping, so " +
            "Resource must be *; the statement is narrowed by a " +
            "cloudwatch:namespace StringEquals condition to CitadelArbiter, " +
            "Citadel/Fabricator, Citadel/Arbiter and Citadel/Workflows, the " +
            "only namespaces the fabricator writes.",
          appliesTo: ["Resource::*"],
        },
      ],
      true,
    );

    // Reliability hardening: batchSize=1 so each Lambda invocation processes
    // exactly ONE fabrication message. The SQS default (up to 10) lets a
    // single invocation stack many agents and blow past the 15-min function
    // timeout, triggering redelivery + duplicate fabrication. One message per
    // invocation bounds the invocation to a single agent fabrication.
    fabricatorLambda.addEventSource(
      new SqsEventSource(fabricatorQueue, { batchSize: 1 }),
    );

    // Grant scoped SQS permissions to Supervisor (S-02 fix)
    supervisorLambda.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["sqs:SendMessage", "sqs:ReceiveMessage", "sqs:DeleteMessage"],
        resources: [workerAgentQueue.queueArn, fabricatorQueue.queueArn],
      }),
    );
    // CIT-772: the Supervisor picks the dispatch queue itself (the system
    // fabricator agent -> the fabricator queue, every other agent -> the
    // worker queue) instead of trusting the agent config's action.target.
    // Added here because the fabricator queue is created after the Supervisor.
    supervisorLambda.addEnvironment(
      "WORKER_QUEUE_URL",
      workerAgentQueue.queueUrl,
    );
    supervisorLambda.addEnvironment(
      "FABRICATOR_QUEUE_URL",
      fabricatorQueue.queueUrl,
    );

    // Governance enforcement-mode: hierarchy.py reads the SSM parameters
    // /citadel/governance/enforce/{env} and /citadel/governance/effective_at/{env}
    // to resolve the enforcement mode. Without this the supervisor's
    // load_governance_state call silently defaults to 'shadow'.
    supervisorLambda.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["ssm:GetParameter"],
        resources: [
          `arn:aws:ssm:${this.region}:${this.account}:parameter/citadel/governance/enforce/${props.environment}`,
          `arn:aws:ssm:${this.region}:${this.account}:parameter/citadel/governance/effective_at/${props.environment}`,
        ],
      }),
    );

    grantReleaseGateModeRead(supervisorLambda);

    // The supervisor emits best-effort metrics with no grant behind them, so
    // every put_metric_data call failed with AccessDenied inside its catch:
    //   - Citadel/Workflows: release-dispatch, canary-assignment and
    //     approval-dispatch metrics (arbiter/supervisor/index.py via
    //     common.metrics_constants.METRIC_NAMESPACE) and
    //     GovernanceModeUnresolved (arbiter/governance/hierarchy.py).
    //   - Citadel/Arbiter: SupervisorOrgSourceMismatch
    //     (arbiter/supervisor/index.py) and the tenant-guard metric
    //     (arbiter/common/tenant_guard.py, reached through agent_config).
    // PutMetricData has no resource-level scoping, so Resource must be "*";
    // the cloudwatch:namespace condition narrows the grant to these two
    // namespaces. StringEquals with a list is a logical OR. Same shape as the
    // registry-sync grant in registry-stack.ts.
    supervisorLambda.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["cloudwatch:PutMetricData"],
        resources: ["*"],
        conditions: {
          StringEquals: {
            "cloudwatch:namespace": ["Citadel/Workflows", "Citadel/Arbiter"],
          },
        },
      }),
    );
    NagSuppressions.addResourceSuppressions(
      supervisorLambda.role!,
      [
        {
          id: "AwsSolutions-IAM5",
          reason:
            "cloudwatch:PutMetricData has no resource-level scoping, so " +
            "Resource must be *; the statement is narrowed by a " +
            "cloudwatch:namespace StringEquals condition to Citadel/Workflows " +
            "and Citadel/Arbiter, the only namespaces the supervisor writes.",
          appliesTo: ["Resource::*"],
        },
      ],
      true,
    );

    // Seed initial agent configuration
    const seedAgentConfigLambda = new lambda.Function(
      this,
      "SeedAgentConfigFunction",
      {
        runtime: PYTHON_RUNTIME,
        architecture: LAMBDA_ARCHITECTURE,
        handler: "index.handler",
        code: lambda.Code.fromAsset(path.join(ARBITER_ROOT, "seedConfig"), {
          exclude: [...PYTHON_ASSET_EXCLUDES],
        }),
        // Catalog layer so the seed can `from catalog.registry_client import
        // list_agent_records` for the demo agent registry-record idempotency
        // lookup (the seed degrades to DDB-only seeding when unavailable).
        layers: [catalogLayer],
        timeout: cdk.Duration.seconds(30),
        environment: {
          AGENT_CONFIG_TABLE: props.agentConfigTable.tableName,
          WORKER_QUEUE_URL: workerAgentQueue.queueUrl,
          FABRICATOR_QUEUE_URL: fabricatorQueue.queueUrl,
          // Lets the seed upload the runnable demo agent module to the code
          // bucket so the seeded agent config's ``filename`` is reachable.
          AGENT_BUCKET_NAME: props.codeBucket.bucketName,
          // Dual-store agent seam: the seed also creates the demo agent's
          // AgentCore Registry record (the app-publish readiness gate resolves
          // agents by name in the registry). Same conditional pattern as the
          // fabricator — unset in registry-less environments, where the seed
          // logs and skips the registry write.
          REGISTRY_ID: registryId,

          REGISTRY_GENERATION,

          REGISTRY_ENABLED: "true",
          // Idempotency-seam smoke agent (non-prod only): gates whether the
          // seed writes the diagnostic smoke-idempotency-agent row at all.
          // A prod deploy leaves this unset, and the seed's own
          // SMOKE_FIXTURES_ENABLED check (arbiter/seedConfig/index.py) skips
          // the whole block.
          ...(isNonProdSmokeEnv && { SMOKE_FIXTURES_ENABLED: "true" }),
          // CIT-744: the seeder writes a seed release and the pointer of this
          // environment for each seeded system agent, so a strict release gate
          // can dispatch them (arbiter/seedConfig/seed_release.py). Both
          // tables and the switch travel together; without the release tables
          // the seeder skips the step.
          ...(props.agentReleasesTable &&
            props.environmentReleasePointersTable && {
              AGENT_RELEASES_TABLE: props.agentReleasesTable.tableName,
              ENVIRONMENT_RELEASE_POINTERS_TABLE:
                props.environmentReleasePointersTable.tableName,
              RELEASE_DISPATCH_ENVIRONMENT: props.environment.toUpperCase(),
            }),
        },
      },
    );

    props.agentConfigTable.grantWriteData(seedAgentConfigLambda);
    // CIT-744: the seeder's grants on the two release tables, the narrowest
    // that the seed step needs (arbiter/seedConfig/seed_release.py).
    //  * Releases are keyed by releaseId (a content hash), so no key
    //    condition can tie a row to the all-organisations scope. PutItem
    //    only: a release is create-only (the code's attribute_not_exists
    //    condition), so the seeder is never granted UpdateItem or DeleteItem.
    //  * Pointers are keyed by orgId. GetItem (read the current pointer, to
    //    skip an unchanged one and to take its version) and PutItem
    //    (create it, or move it under the version lock), both limited by
    //    dynamodb:LeadingKeys to the all-organisations partition: the seeder
    //    can neither read nor write another organisation's pointer.
    // The pointer history table gets no grant. Nobody else writes the scope
    // either: the TypeScript stores refuse it (src/utils/seed-scope.ts).
    if (props.agentReleasesTable && props.environmentReleasePointersTable) {
      seedAgentConfigLambda.addToRolePolicy(
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["dynamodb:PutItem"],
          resources: [props.agentReleasesTable.tableArn],
        }),
      );
      seedAgentConfigLambda.addToRolePolicy(
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["dynamodb:GetItem", "dynamodb:PutItem"],
          resources: [props.environmentReleasePointersTable.tableArn],
          conditions: {
            "ForAllValues:StringEquals": {
              "dynamodb:LeadingKeys": [SEED_SCOPE_ORG_ID],
            },
          },
        }),
      );
    }
    // The seed rewrites each canonical row whole. When the registry gives no
    // createdAt it first reads the one the row holds, so a re-seed never
    // erases it (CIT-742, `_existing_created_at` in arbiter/seedConfig/
    // index.py). GetItem only, and only the createdAt attribute:
    // `dynamodb:Attributes` limits the projection, and `Null: false` makes a
    // ProjectionExpression mandatory (ForAllValues alone is vacuously true
    // for a request that names no attributes). Keep the attribute list in
    // sync with the ProjectionExpression of that function (pinned by
    // test/arbiter-stack-seed-created-at-read.test.ts).
    seedAgentConfigLambda.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["dynamodb:GetItem"],
        resources: [props.agentConfigTable.tableArn],
        conditions: {
          "ForAllValues:StringEquals": {
            "dynamodb:Attributes": ["createdAt"],
          },
          Null: { "dynamodb:Attributes": "false" },
          StringEqualsIfExists: {
            "dynamodb:Select": "SPECIFIC_ATTRIBUTES",
          },
        },
      }),
    );

    // Registry surface for the demo-agent record seed: the seed path calls
    // ListRegistryRecords (idempotency lookup), CreateRegistryRecord,
    // GetRegistryRecord (post-create verification), and
    // SubmitRegistryRecordForApproval (transitions system agent records from
    // DRAFT → PENDING_APPROVAL so the out-of-box demo flow passes the
    // approval gate). No update/delete APIs. Scoped to the registry ARN
    // like the fabricator's grant, and only wired when a registry is
    // provisioned.
    if (registryArn) {
      seedAgentConfigLambda.addToRolePolicy(
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: [
            "agent-registry:CreateRegistryRecord",
            "agent-registry:GetRegistryRecord",
            "agent-registry:ListRegistryRecords",
            "agent-registry:SubmitRegistryRecordForApproval",
          ],
          resources: [registryArn, `${registryArn}/*`],
        }),
      );
      // Same residual wildcard as every other registry-wired role (see the
      // registryArnSuppression list in bin/app.ts): AgentCore registry
      // operations require <registryArn>/* for record sub-resources. Scoped
      // to exactly that form via appliesTo regex.
      NagSuppressions.addResourceSuppressions(
        seedAgentConfigLambda.role!,
        [
          {
            id: "AwsSolutions-IAM5",
            reason:
              "AgentCore registry record operations require wildcard on " +
              "registry ARN sub-resources (records). Scoped to the specific " +
              "registry ARN; mirrors the registryArnSuppression applied to " +
              "the fabricator/supervisor roles in bin/app.ts.",
            appliesTo: [
              {
                regex: "/^Resource::<AgentCoreRegistry\\.RegistryArn>\\/\\*$/g",
              },
            ],
          },
        ],
        true,
      );
    }
    // PutObject only — the seed writes the demo agent module, never reads or
    // deletes from the code bucket. Path-scoped to the agents/* object-key
    // prefix: the seed only writes agents/demo_echo_agent.py, so it never needs
    // write access anywhere else in the bucket.
    props.codeBucket.grantPut(seedAgentConfigLambda, "agents/*");
    // The seed's _copy_s3_to_scoped_key helper calls head_object on
    // agents/{recordId}/{basename} to check existence before copying. S3
    // HeadObject is authorised by s3:GetObject, so grant read on the same
    // agents/* prefix (least privilege — no ListBucket, no DeleteObject,
    // no access outside agents/*).
    props.codeBucket.grantRead(seedAgentConfigLambda, "agents/*");
    // The agents/* object-key prefix is the residual (and unavoidable) S3
    // resource wildcard — you cannot PutObject without a key. The app-level
    // IAM5 suppression covers a bucket-wide <Arn>/* but not this narrower
    // <Arn>/agents/* form, so scope the residual suppression to exactly the
    // agents/* prefix here. (The s3:PutObject*/Abort* action wildcards are
    // already covered by the app-level action suppression.)
    NagSuppressions.addResourceSuppressions(
      seedAgentConfigLambda.role!,
      [
        {
          id: "AwsSolutions-IAM5",
          reason:
            "Seed S3 write is path-scoped to agents/* (writes only " +
            "agents/demo_echo_agent.py). The residual wildcard is the object-key " +
            "prefix inherent to any S3 PutObject; no bucket-wide or cross-prefix " +
            "write is granted.",
          appliesTo: [{ regex: "/^Resource::<.+\\.Arn>\\/agents\\/\\*$/g" }],
        },
      ],
      true,
    );

    // Invoke the Custom Resource to seed agent config table
    // This must come after fabricatorQueue is created since we pass its URL.
    // Bumped Version v1.3.0 → v1.4.0 so the CFN Update event fires on the
    // next non-prod deploy and the diagnostic smoke-idempotency-agent (gated
    // on SMOKE_FIXTURES_ENABLED) is seeded in existing non-prod environments.
    //
    // finding 588c7fb8: the change-detection inputs are now TWO levers:
    //   * `Version` — a manual lever (bump to force a re-seed even when no
    //     source changed, e.g. to re-run a seed after an out-of-band table
    //     wipe). Kept for backward-compat with the deploy runbook.
    //   * `ModuleDigest` — an AUTOMATIC content digest of the seed source
    //     (every uploaded agent module + the handler). Any source edit changes
    //     this digest, so CloudFormation re-invokes the seed handler on the
    //     next deploy and the corrected module bytes actually reach S3. This
    //     closes the stale-module defect: previously only `Version` gated the
    //     re-run, so a module source fix that left `Version` untouched never
    //     re-uploaded. The digest covers EVERY uploaded file (not just one
    //     entry point) — see computeSeedModuleDigest above.
    const seedModuleDigest = computeSeedModuleDigest(
      path.join(ARBITER_ROOT, "seedConfig"),
    );
    // HealNonce: operator escape-hatch — pass `-c seedHealNonce=$(date +%s)`
    // to force a seeder re-run without a code change (e.g. after an
    // out-of-band table wipe or backfill incident). Default '' so the
    // property is always present but changes nothing unless explicitly set.
    const seedHealNonce: string =
      (this.node.tryGetContext("seedHealNonce") as string | undefined) ?? "";

    const seedAgentConfigResource = new cdk.CustomResource(
      this,
      "SeedAgentConfigResource",
      {
        serviceToken: seedAgentConfigLambda.functionArn,
        properties: {
          // bumped so the seed re-runs and submits pre-existing system agent records now that the role may approve them
          Version: "v1.4.1",
          ModuleDigest: seedModuleDigest,
          RegistryGeneration: REGISTRY_GENERATION,
          // Bump this constant to force a one-time re-run on the next deploy.
          // Complements ModuleDigest (which tracks source changes): this lever
          // forces re-invocation even when no source changed, e.g. to heal
          // externally damaged rows.
          SeedRunVersion: 2,
          // Operator escape-hatch: `npx cdk deploy citadel-arbiter-<env> -c seedHealNonce=$(date +%s)`
          // from backend/ forces a re-run without any code change.
          HealNonce: seedHealNonce,
        },
      },
    );

    // Ensure the Custom Resource runs after the table and queue are created
    seedAgentConfigResource.node.addDependency(props.agentConfigTable);
    seedAgentConfigResource.node.addDependency(fabricatorQueue);

    // ============================================================
    // eval_judge Lambda + governance.eval.case.judge.requested rule
    // (CIT-103 Pass B; decision 60f1fad5)
    // ============================================================
    //
    // Consumes the FROZEN TS -> Py contract governance.eval.case.judge.
    // requested (Source citadel.backend — EVENTBRIDGE_CATALOG.md,
    // emitted by eval-case-scorer.ts/eval-sample-scorer.ts) and judges
    // each requested dimension via Bedrock Converse, emitting one
    // governance.eval.case.judged event per dimension (Py -> TS, FROZEN).
    // Read-only: eval_judge never writes DynamoDB directly (TS is the
    // single writer of eval tables, design §7) and never writes the S3
    // replay-package artifact (GetObject only — it only ever READS the
    // artifact eval-case-scorer/eval-run-completion already materialized).
    const evalJudgeLambda = makePythonFunction(this, "EvalJudge", {
      runtime: PYTHON_RUNTIME,
      architecture: LAMBDA_ARCHITECTURE,
      entry: path.join(ARBITER_ROOT, "eval_judge"),
      handler: "handler",
      layers: [catalogLayer],
      bundling: pythonBundlingOverrides({
        assetHashType: cdk.AssetHashType.SOURCE,
        commandHooks: stripLayerPackagesHook,
        assetExcludes: [...PYTHON_ASSET_EXCLUDES],
      }),
      timeout: cdk.Duration.seconds(60),
      memorySize: 512,
      environment: {
        EVENT_BUS_NAME: props.agentEventBus.eventBusName,
        ENVIRONMENT: props.environment,
        // Configurable model selection (read-only): resolves the "judge"
        // slot via the shared pure resolver, same tables/convention as
        // the supervisor/fabricator above.
        MODEL_CONFIG_TABLE: `citadel-model-config-${props.environment}`,
        MODEL_CATALOG_TABLE: `citadel-model-catalog-${props.environment}`,
      },
      initialPolicy: [
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: [
            "bedrock:InvokeModel",
            "bedrock:InvokeModelWithResponseStream",
          ],
          resources: [
            `arn:aws:bedrock:*::foundation-model/anthropic.claude-*`,
            `arn:aws:bedrock:*::foundation-model/amazon.*`,
            `arn:aws:bedrock:*:${this.account}:inference-profile/*`,
          ],
        }),
      ],
      deadLetterQueueEnabled: true,
      deadLetterQueue: arbiterAsyncDlq,
    });

    props.agentEventBus.grantPutEventsTo(evalJudgeLambda);

    const evalJudgeModelConfigTable = dynamodb.Table.fromTableName(
      this,
      "EvalJudgeModelConfigTableRef",
      `citadel-model-config-${props.environment}`,
    );
    const evalJudgeModelCatalogTable = dynamodb.Table.fromTableName(
      this,
      "EvalJudgeModelCatalogTableRef",
      `citadel-model-catalog-${props.environment}`,
    );
    evalJudgeModelConfigTable.grantReadData(evalJudgeLambda);
    evalJudgeModelCatalogTable.grantReadData(evalJudgeLambda);

    // F4 (CIT-102 design §6, DECISION d36fbbf7 binding): the replay-
    // package bucket is owned by TelemetryStack, which this stack cannot
    // hold a construct reference to (TelemetryStack instantiates AFTER
    // ArbiterStack in bin/app.ts) — eval_judge resolves the bucket NAME at
    // runtime via the SSM parameter TelemetryStack publishes
    // (ReplayPackageBucketNameParam, `/citadel/eval-replay-bucket-
    // ${environment}`), exactly mirroring governance-stack.ts's
    // grantEvalArtifactAccess for the same reason. The parameter ARN is a
    // synth-time literal; the bucket ARN can only absorb CloudFormation's
    // own random bucket-name suffix (no explicit bucketName on
    // ReplayPackageBucket), scoped to the eval-runs/ prefix and GetObject
    // only — eval_judge is read-only on this artifact, unlike the
    // governance Lambda's Put+Get (it never writes the case artifact).
    const evalJudgeReplayBucketParamArn = `arn:aws:ssm:${this.region}:${this.account}:parameter/citadel/eval-replay-bucket-${props.environment}`;
    const evalJudgeReplayBucketArnPattern = `arn:aws:s3:::citadel-telemetry-${props.environment}-replaypackagebucket*`;
    evalJudgeLambda.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["ssm:GetParameter"],
        resources: [evalJudgeReplayBucketParamArn],
      }),
    );
    evalJudgeLambda.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["s3:GetObject"],
        resources: [`${evalJudgeReplayBucketArnPattern}/eval-runs/*`],
      }),
    );
    NagSuppressions.addResourceSuppressionsByPath(
      this,
      `/${this.stackName}/${evalJudgeLambda.node.id}/ServiceRole/DefaultPolicy/Resource`,
      [
        {
          id: "AwsSolutions-IAM5",
          reason:
            "S3 object ARN uses a bucket-name wildcard because the " +
            "replay-package bucket (owned by TelemetryStack, which " +
            "instantiates AFTER this stack in bin/app.ts) is not " +
            "referenceable as a CDK construct here; its name is " +
            "published to SSM and resolved at RUNTIME (DECISION " +
            "d36fbbf7, same precedent as governance-stack.ts's " +
            "grantEvalArtifactAccess). The wildcard absorbs only " +
            "CloudFormation's own random bucket-name suffix.",
          appliesTo: [
            `Resource::${evalJudgeReplayBucketArnPattern}/eval-runs/*`,
          ],
        },
      ],
      true,
    );

    const evalCaseJudgeRequestedRule = new events.Rule(
      this,
      "EvalCaseJudgeRequestedRule",
      {
        eventBus: props.agentEventBus,
        ruleName: `citadel-eval-case-judge-requested-${props.environment}`,
        description:
          "CIT-103 Pass A -> Pass B: routes governance.eval.case.judge." +
          "requested to eval-judge, which judges each requested " +
          "dimension via Bedrock and emits governance.eval.case.judged " +
          "(never writes DynamoDB directly, design §7).",
        eventPattern: {
          source: ["citadel.backend"],
          detailType: ["governance.eval.case.judge.requested"],
        },
        targets: [
          new targets.LambdaFunction(evalJudgeLambda, {
            retryAttempts: 2,
          }),
        ],
      },
    );
    // Referenced to satisfy lint when the rule's own construct id is the
    // only thing needed (rule has no further post-construction config).
    void evalCaseJudgeRequestedRule;

    // --- Step Runner Lambda (Task 1.6) ---
    // Collects every operational Lambda/DLQ alarm in this stack so they can
    // all be actioned to a single destination topic once it is resolved
    // below (Step Runner + watchdog alarms are declared inside the guard
    // block; DLQ/supervisor/fabricator/worker alarms unconditionally).
    const operationalAlarms: cloudwatch.Alarm[] = [];
    // Hoisted above the guard block (rather than `const` inside it) so the
    // governance-table wiring further down this constructor — added once
    // `this.authorityUnitsTable` etc. exist — can still reach this function.
    // Mirrors the existing pattern used for seedAgentConfigLambda/
    // workerAgentWrapperLambda/supervisorLambda, all patched in post-hoc for
    // the same "table construct declared later" reason.
    let stepRunnerFunction: lambda.Function | undefined;
    if (
      props.workflowsTable &&
      props.executionsTable &&
      props.appSyncEndpoint
    ) {
      stepRunnerFunction = new lambda.Function(this, "StepRunnerFunction", {
        runtime: PYTHON_RUNTIME,
        architecture: LAMBDA_ARCHITECTURE,
        handler: "index.handler",
        code: lambda.Code.fromAsset(path.join(ARBITER_ROOT, "stepRunner"), {
          exclude: [...PYTHON_ASSET_EXCLUDES],
        }),
        // Shared arbiter layer so `from common import workflow_contract`
        // resolves at runtime (common/ is staged at /opt/python/common).
        layers: [catalogLayer],
        timeout: cdk.Duration.minutes(5),
        memorySize: 1024,
        environment: {
          EXECUTIONS_TABLE: props.executionsTable.tableName,
          WORKFLOWS_TABLE: props.workflowsTable.tableName,
          AGENT_CONFIG_TABLE: props.agentConfigTable.tableName,
          TOOLS_CONFIG_TABLE: toolsConfigTable.tableName,
          EVENT_BUS_NAME: props.agentEventBus.eventBusName,
          APPSYNC_ENDPOINT: props.appSyncEndpoint,
          // Governance enforcement-mode resolution: hierarchy.py reads
          // ENVIRONMENT to build the SSM parameter path
          // /citadel/governance/enforce/{ENVIRONMENT}. Without it the mode
          // silently defaults to 'shadow' and all governance gates are inert.
          ENVIRONMENT: props.environment,
          // CIT-734: where the release gate reads its own mode
          // (arbiter/governance/release_gate_mode.py).
          RELEASE_GATE_MODE_PARAMETER: releaseGateParameter,
          // CIT-817: where the authority gate reads its own mode
          // (arbiter/governance/dispatch_authority_mode.py). Unset, it reads
          // strict.
          DISPATCH_AUTHORITY_MODE_PARAMETER: dispatchAuthorityParameter,
          // URL of the worker agent queue. The Step Runner dispatches a
          // workflow node to the worker by sending a discriminated message to
          // this SQS queue; the worker runs the agent and emits the node
          // completed/failed events the rules below consume.
          WORKER_QUEUE_URL: workerAgentQueue.queueUrl,
          // Release-aware dispatch (this story): mirrors the Supervisor's
          // env var wiring above — table names, plus G3's
          // RELEASE_DISPATCH_ENVIRONMENT (feature switch, uppercased) and
          // RELEASE_DEFAULT_ORG_ID (named org seam). Omitted when the
          // tables/prop aren't provisioned. See ArbiterStackProps's doc
          // comment for the rationale.
          ...(props.agentReleasesTable && {
            AGENT_RELEASES_TABLE: props.agentReleasesTable.tableName,
          }),
          ...(props.environmentReleasePointersTable && {
            ENVIRONMENT_RELEASE_POINTERS_TABLE:
              props.environmentReleasePointersTable.tableName,
            RELEASE_DISPATCH_ENVIRONMENT: props.environment.toUpperCase(),
          }),
          // G3 — the named org for release-aware dispatch. Set
          // unconditionally (bin/app.ts defaults to 'Default') so the
          // release gate never runs with an empty org id.
          RELEASE_DEFAULT_ORG_ID: props.releaseDefaultOrgId ?? "Default",
          // Execution pause/resume engine: executor.py reads
          // APPROVAL_GATE_ENABLED at module level to decide whether
          // invoke_node parks a node pending human approval before
          // dispatch. Precedence:
          // process.env.APPROVAL_GATE_ENABLED → CDK context
          // `approvalGateEnabled` → 'false'. Validated at synth time above.
          APPROVAL_GATE_ENABLED: resolvedApprovalGateEnabled,
        },
        deadLetterQueueEnabled: true,
        deadLetterQueue: arbiterAsyncDlq,
      });

      // Least-privilege IAM per design 8.2
      grantOrgEnforcementRead(stepRunnerFunction);
      props.executionsTable.grantReadWriteData(stepRunnerFunction);
      props.workflowsTable.grantReadData(stepRunnerFunction);
      props.agentConfigTable.grantReadData(stepRunnerFunction);
      toolsConfigTable.grantReadData(stepRunnerFunction);
      // Release-aware dispatch (this story): GetItem/Query ONLY, mirrors
      // the Supervisor's identical grant above. Never widen beyond
      // grantReadData for either table.
      if (props.agentReleasesTable) {
        props.agentReleasesTable.grantReadData(stepRunnerFunction);
      }
      if (props.environmentReleasePointersTable) {
        props.environmentReleasePointersTable.grantReadData(stepRunnerFunction);
      }
      props.agentEventBus.grantPutEventsTo(stepRunnerFunction);
      // SendMessage only, on the single worker agent queue — the Step Runner
      // dispatches node execution to the worker via SQS and never receives or
      // deletes from this queue (the worker owns consumption).
      workerAgentQueue.grantSendMessages(stepRunnerFunction);

      // The Step Runner emits best-effort node-level metrics (NodeDurationMs /
      // NodeFailure, canary assignment) into the Citadel/Workflows namespace
      // only (stepRunner/executor.py via common/metrics_constants.py).
      // PutMetricData has no resource-level scoping, so Resource must be "*";
      // the cloudwatch:namespace condition narrows the grant to it.
      stepRunnerFunction.addToRolePolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ["cloudwatch:PutMetricData"],
          resources: ["*"],
          conditions: {
            StringEquals: {
              "cloudwatch:namespace": ["Citadel/Workflows"],
            },
          },
        }),
      );
      NagSuppressions.addResourceSuppressions(
        stepRunnerFunction.role!,
        [
          {
            id: "AwsSolutions-IAM5",
            reason:
              "cloudwatch:PutMetricData has no resource-level scoping, so " +
              "Resource must be *; the statement is narrowed by a " +
              "cloudwatch:namespace StringEquals condition to " +
              "Citadel/Workflows, the only namespace the step runner writes.",
            appliesTo: ["Resource::*"],
          },
        ],
        true,
      );

      // Governance enforcement-mode: hierarchy.py reads the SSM parameters
      // /citadel/governance/enforce/{env} and /citadel/governance/effective_at/{env}
      // to resolve the enforcement mode. Without this the step runner's
      // load_governance_state call silently defaults to 'shadow'.
      stepRunnerFunction.addToRolePolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ["ssm:GetParameter"],
          resources: [
            `arn:aws:ssm:${this.region}:${this.account}:parameter/citadel/governance/enforce/${props.environment}`,
            `arn:aws:ssm:${this.region}:${this.account}:parameter/citadel/governance/effective_at/${props.environment}`,
          ],
        }),
      );

      grantReleaseGateModeRead(stepRunnerFunction);

      // CIT-817: the authority gate's own mode parameter. GetParameter on that
      // one parameter, which GovernanceStack seeds (lib/dispatch-authority-mode.ts);
      // this stack never writes it.
      stepRunnerFunction.addToRolePolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ["ssm:GetParameter"],
          resources: [
            `arn:aws:ssm:${this.region}:${this.account}:parameter${dispatchAuthorityParameter}`,
          ],
        }),
      );

      // EventBridge rules targeting StepRunner
      const stepRunnerStartRule = new events.Rule(this, "StepRunnerStartRule", {
        eventBus: props.agentEventBus,
        eventPattern: {
          detailType: ["execution.start.requested"],
        },
      });
      stepRunnerStartRule.addTarget(
        new targets.LambdaFunction(stepRunnerFunction),
      );

      const stepRunnerNodeCompletedRule = new events.Rule(
        this,
        "StepRunnerNodeCompletedRule",
        {
          eventBus: props.agentEventBus,
          eventPattern: {
            detailType: ["workflow.node.completed"],
          },
        },
      );
      stepRunnerNodeCompletedRule.addTarget(
        new targets.LambdaFunction(stepRunnerFunction),
      );

      const stepRunnerNodeFailedRule = new events.Rule(
        this,
        "StepRunnerNodeFailedRule",
        {
          eventBus: props.agentEventBus,
          eventPattern: {
            detailType: ["workflow.node.failed"],
          },
        },
      );
      stepRunnerNodeFailedRule.addTarget(
        new targets.LambdaFunction(stepRunnerFunction),
      );

      const stepRunnerCancelRule = new events.Rule(
        this,
        "StepRunnerCancelRule",
        {
          eventBus: props.agentEventBus,
          eventPattern: {
            detailType: ["execution.cancel.requested"],
          },
        },
      );
      stepRunnerCancelRule.addTarget(
        new targets.LambdaFunction(stepRunnerFunction),
      );

      // Advance-only resume (durable-execution-resume): route
      // execution.resume.requested (emitted by the resumeExecution resolver)
      // to the step runner, which re-derives the frontier from persisted
      // state and dispatches only the pending-ready nodes.
      const stepRunnerResumeRule = new events.Rule(
        this,
        "StepRunnerResumeRule",
        {
          eventBus: props.agentEventBus,
          eventPattern: {
            detailType: [
              "execution.resume.requested",
              "execution.pause.requested",
            ],
          },
        },
      );
      stepRunnerResumeRule.addTarget(
        new targets.LambdaFunction(stepRunnerFunction),
      );

      // WorkflowProgressFanoutRule — matches workflow.* events → FanoutFunction
      if (props.fanoutFunction) {
        const workflowProgressFanoutRule = new events.Rule(
          this,
          "WorkflowProgressFanoutRule",
          {
            eventBus: props.agentEventBus,
            eventPattern: {
              source: ["citadel.workflows"],
              detailType: [
                "workflow.started",
                "workflow.node.started",
                "workflow.node.completed",
                "workflow.node.failed",
                "workflow.node.retrying",
                "workflow.completed",
                "workflow.failed",
              ],
            },
          },
        );
        workflowProgressFanoutRule.addTarget(
          new targets.LambdaFunction(props.fanoutFunction),
        );
      }

      // --- Workflow Timeout Watchdog (reconcile-or-fail) ---
      // A scheduled sweep that gives every stuck 'running' execution a definite
      // disposition: reconcile a lost-event frontier (re-derive + dispatch via
      // the executor's shared schedule_frontier), reconcile-or-fail a stalled
      // node, else fail the execution at the execution-level backstop. It
      // shares the stepRunner asset AND (decision O4) now reads the workflows
      // table + reuses the executor's re-entry primitive — a deliberate
      // revision of the former "no executor coupling" constraint, with the IAM
      // widening below kept strictly resource-scoped.
      const workflowTimeoutWatchdogFunction = new lambda.Function(
        this,
        "WorkflowTimeoutWatchdogFunction",
        {
          runtime: PYTHON_RUNTIME,
          architecture: LAMBDA_ARCHITECTURE,
          handler: "timeout_watchdog.handler",
          code: lambda.Code.fromAsset(path.join(ARBITER_ROOT, "stepRunner"), {
            exclude: [...PYTHON_ASSET_EXCLUDES],
          }),
          layers: [catalogLayer],
          timeout: cdk.Duration.minutes(2),
          memorySize: 256,
          environment: {
            EXECUTIONS_TABLE: props.executionsTable.tableName,
            WORKFLOWS_TABLE: props.workflowsTable.tableName,
            EVENT_BUS_NAME: props.agentEventBus.eventBusName,
            // Re-dispatch of a stalled node goes to the shared worker queue via
            // the executor's invoke_node.
            WORKER_QUEUE_URL: workerAgentQueue.queueUrl,
            // Executions still 'running' after this many seconds are considered
            // stuck and failed by the sweep. Default 1 hour.
            WORKFLOW_TIMEOUT_SECONDS: "3600",
            // Per-node stall threshold = NODE_STALL_TIMEOUT_SECONDS *
            // NODE_STALL_FACTOR (decision O6; 900s worker ceiling * 2).
            NODE_STALL_TIMEOUT_SECONDS: "900",
            NODE_STALL_FACTOR: "2",
            // Execution pause/resume engine: the approval-timeout watchdog
            // (arbiter/timeoutWatchdog/index.py) reads APPROVAL_TIMEOUT_SECONDS
            // as the fallback expiry when a paused node has no expiresAt.
            // Precedence: process.env.APPROVAL_TIMEOUT_SECONDS → CDK
            // context `approvalTimeoutSeconds` → '86400'. Validated at
            // synth time above.
            APPROVAL_TIMEOUT_SECONDS: resolvedApprovalTimeoutSeconds,
            // Governance enforcement-mode resolution: hierarchy.py reads
            // ENVIRONMENT to build the SSM parameter path
            // /citadel/governance/enforce/{ENVIRONMENT}. The executor runs the
            // governance reader on a stalled-node re-dispatch; without it the
            // deployment mode resolved to 'strict' and the per-organisation
            // override was never consulted.
            ENVIRONMENT: props.environment,
          },
          deadLetterQueueEnabled: true,
          deadLetterQueue: arbiterAsyncDlq,
        },
      );

      // Per-organisation enforcement mode (CIT-217 slice 2): the same
      // ORGANIZATIONS_TABLE env and attribute-scoped GetItem grant as the
      // worker, step runner and supervisor, so the governance reader the
      // executor runs on a stalled-node re-dispatch can read an
      // organisation's override.
      grantOrgEnforcementRead(workflowTimeoutWatchdogFunction);

      // Governance enforcement-mode: hierarchy.py reads the SSM parameters
      // /citadel/governance/enforce/{env} and /citadel/governance/effective_at/{env}
      // to resolve the deployment enforcement mode and grandfathering cutoff.
      // Same GetParameter-only grant, on the same two parameters, as the
      // worker, step runner and supervisor. Without it the watchdog's
      // deployment mode resolved to 'strict' regardless of the parameter.
      workflowTimeoutWatchdogFunction.addToRolePolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ["ssm:GetParameter"],
          resources: [
            `arn:aws:ssm:${this.region}:${this.account}:parameter/citadel/governance/enforce/${props.environment}`,
            `arn:aws:ssm:${this.region}:${this.account}:parameter/citadel/governance/effective_at/${props.environment}`,
          ],
        }),
      );

      // Least-privilege (decision O4/a41e12a6, reconciled — finding d037634b,
      // superseding a41e12a6's original text). SendMessage to the worker
      // queue ARN re-dispatches a stalled node; PutEvents on the shared bus
      // emits workflow.failed/workflow.completed; PutMetricData (below) is
      // the best-effort timeout metric. Distinct, higher-trust role than the
      // worker (UpdateItem-only + FGAC); triggered ONLY by its EventBridge
      // schedule, never externally invokable.
      //
      // DynamoDB grants verified against every call reachable from the
      // watchdog's own code path (timeout_watchdog.py + the shared
      // executor.py primitives it calls: _load_execution, invoke_node,
      // _reconcile_or_fail_node, handle_node_failure, _finalize_execution):
      //   * dynamodb:Scan — PRE-EXISTING (predates the durable-execution
      //     work at c991af7). Load-bearing: the executions table's only
      //     index is WorkflowIndex (workflowId/startedAt); there is no
      //     status index, so `_scan_running()`'s filtered Scan for
      //     status == 'running' is the only viable access pattern for this
      //     low-frequency sweep (see that function's own docstring).
      //   * dynamodb:GetItem — added by c991af7 (durable-execution work).
      //     Load-bearing: `executor._load_execution` reads a single
      //     execution row by key when reconciling/re-dispatching.
      //   * dynamodb:UpdateItem — PRE-EXISTING. Load-bearing: `_fail_stuck`,
      //     `invoke_node`'s conditional pending->running dispatch,
      //     `_reconcile_or_fail_node`'s stall re-dispatch flip,
      //     `handle_node_failure`, and `_finalize_execution` all write
      //     through this table via conditional-guarded UpdateItem calls
      //     (never a bare write — see executor.py's own ConditionExpression
      //     guards).
      //   * dynamodb:Query — REMOVED. Added by c991af7 alongside GetItem but
      //     never actually called: no function reachable from the watchdog
      //     (including the shared executor.py primitives above) issues a
      //     Query against this table. Confirmed by direct grep of the
      //     watchdog + executor + dag modules for `.query(`.
      workflowTimeoutWatchdogFunction.addToRolePolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ["dynamodb:Scan", "dynamodb:GetItem", "dynamodb:UpdateItem"],
          resources: [props.executionsTable.tableArn],
        }),
      );
      // Workflows table: GetItem-only (read-only, no write). PRE-EXISTING
      // GetItem (via `executor._load_workflow`, called to read the DAG graph
      // for reconcile — see `_load_workflow`'s docstring: "read-only
      // GetItem"). dynamodb:Query REMOVED for the identical reason as above
      // — never called; the workflows table is looked up by its partition
      // key (workflowId) only, never queried.
      workflowTimeoutWatchdogFunction.addToRolePolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ["dynamodb:GetItem"],
          resources: [props.workflowsTable.tableArn],
        }),
      );
      workerAgentQueue.grantSendMessages(workflowTimeoutWatchdogFunction);
      props.agentEventBus.grantPutEventsTo(workflowTimeoutWatchdogFunction);
      // Namespaces written by stepRunner/timeout_watchdog.py (and the
      // executor it imports): Citadel/Workflows (METRIC_NAMESPACE) and
      // Citadel/StepRunner. Resource must be "*"; the cloudwatch:namespace
      // condition narrows the grant to these two.
      workflowTimeoutWatchdogFunction.addToRolePolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ["cloudwatch:PutMetricData"],
          resources: ["*"],
          conditions: {
            StringEquals: {
              "cloudwatch:namespace": [
                "Citadel/Workflows",
                "Citadel/StepRunner",
              ],
            },
          },
        }),
      );
      NagSuppressions.addResourceSuppressions(
        workflowTimeoutWatchdogFunction.role!,
        [
          {
            id: "AwsSolutions-IAM5",
            reason:
              "cloudwatch:PutMetricData has no resource-level scoping, so " +
              "Resource must be *; the statement is narrowed by a " +
              "cloudwatch:namespace StringEquals condition to " +
              "Citadel/Workflows and Citadel/StepRunner, the only " +
              "namespaces the workflow timeout watchdog writes.",
            appliesTo: ["Resource::*"],
          },
        ],
        true,
      );

      // Sweep every 5 minutes on an EventBridge schedule.
      const workflowTimeoutWatchdogSchedule = new events.Rule(
        this,
        "WorkflowTimeoutWatchdogSchedule",
        {
          ruleName: `citadel-workflow-timeout-watchdog-${props.environment}`,
          description:
            "Periodically fails workflow executions stuck in the running state past their timeout.",
          schedule: events.Schedule.rate(cdk.Duration.minutes(5)),
        },
      );
      workflowTimeoutWatchdogSchedule.addTarget(
        new targets.LambdaFunction(workflowTimeoutWatchdogFunction),
      );

      // Error-rate alarm for the Step Runner Lambda. Declared inside this
      // guard block so it only exists when the Step Runner does. Mirrors the
      // Supervisor/Fabricator pattern: Errors metric, 5-minute period,
      // NOT_BREACHING, threshold 3 (the Step Runner is invoked on every
      // workflow lifecycle event, so a burst of errors is the signal).
      const stepRunnerErrorAlarm = new cloudwatch.Alarm(
        this,
        "StepRunnerErrorAlarm",
        {
          alarmName: `citadel-step-runner-errors-${props.environment}`,
          metric: stepRunnerFunction.metricErrors({
            period: cdk.Duration.minutes(5),
          }),
          threshold: 3,
          evaluationPeriods: 1,
          comparisonOperator:
            cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
          treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
          alarmDescription: describeAlarm(
            "Step Runner Lambda error rate exceeded threshold",
            "citadel-step-runner-errors",
          ),
        },
      );
      operationalAlarms.push(stepRunnerErrorAlarm);

      // Error-rate alarm for the workflow timeout watchdog. Threshold is 1
      // (not 3 like the request-driven Lambdas): the watchdog runs once per
      // 5-minute schedule, so a threshold of 3 within a single 5-minute
      // period could never be reached and the alarm would be dead. A single
      // failed sweep means stuck executions aren't being reaped, which is
      // itself worth paging on. Same Errors metric / NOT_BREACHING pattern.
      const workflowTimeoutWatchdogErrorAlarm = new cloudwatch.Alarm(
        this,
        "WorkflowTimeoutWatchdogErrorAlarm",
        {
          alarmName: `citadel-workflow-timeout-watchdog-errors-${props.environment}`,
          metric: workflowTimeoutWatchdogFunction.metricErrors({
            period: cdk.Duration.minutes(5),
          }),
          threshold: 1,
          evaluationPeriods: 1,
          comparisonOperator:
            cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
          treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
          alarmDescription: describeAlarm(
            "Workflow timeout watchdog Lambda error rate exceeded threshold",
            "citadel-workflow-timeout-watchdog-errors",
          ),
        },
      );
      operationalAlarms.push(workflowTimeoutWatchdogErrorAlarm);
    }

    // --- Supervisor watchdog (CIT-563) ---
    // A worker message that dead-letters, or a task.completion that never
    // arrives, leaves a WORKER_STATE_TABLE tracking row open for ever and the
    // orchestration never answers its caller. An orchestration parked
    // `awaiting_approval` (APPROVAL_GATE_ENABLED=true) has no expiry either:
    // the approval-timeout watchdog only scans the executions table. This
    // scheduled sweep (arbiter/supervisorWatchdog/index.py) fails both kinds
    // after a bounded wait, tells the caller through a failed task.response,
    // and emits Citadel/Arbiter StalledOrchestrations for the alarm below.
    // Resuming a parked orchestration stays CIT-032.
    //
    // Least privilege, per call the code makes:
    //   * worker-state table: Scan (find stale open rows) and DeleteItem
    //     (drop a row once its orchestration is failed or gone). Never
    //     PutItem/UpdateItem: the watchdog cannot mark a node complete.
    //   * orchestration table: GetItem, Scan (parked rows), UpdateItem (the
    //     conditional status flip).
    //   * PutEvents on the shared bus (the failed task.response).
    //   * PutMetricData restricted by condition to Citadel/Arbiter.
    const supervisorStallTimeoutSeconds = "3600";
    const supervisorWatchdogFunction = new lambda.Function(
      this,
      "OrchestrationWatchdogFunction",
      {
        runtime: PYTHON_RUNTIME,
        architecture: LAMBDA_ARCHITECTURE,
        handler: "index.handler",
        code: lambda.Code.fromAsset(
          path.join(ARBITER_ROOT, "supervisorWatchdog"),
          { exclude: [...PYTHON_ASSET_EXCLUDES] },
        ),
        // `common` (tracing, pagination, reserved tracking keys) comes from
        // the shared layer, like the other asset-based arbiter Lambdas.
        layers: [catalogLayer],
        timeout: cdk.Duration.minutes(2),
        memorySize: 256,
        environment: {
          // Named WATCHDOG_* (not WORKER_STATE_TABLE / ORCHESTRATION_TABLE) on
          // purpose: several arbiter-stack tests identify the Supervisor
          // function by that env pair, which is Supervisor-only.
          WATCHDOG_TRACKING_TABLE: workerStateTable.tableName,
          WATCHDOG_ORCHESTRATION_TABLE: this.orchestrationTable.tableName,
          EVENT_BUS_NAME: props.agentEventBus.eventBusName,
          // An open tracking row older than this fails its orchestration.
          // Above the 900 s worker ceiling plus SQS retries, far below the
          // 7 day row TTL.
          SUPERVISOR_STALL_TIMEOUT_SECONDS: supervisorStallTimeoutSeconds,
          // Fallback expiry for a parked approval request with no expiresAt;
          // same value and precedence as the approval-timeout watchdog.
          APPROVAL_TIMEOUT_SECONDS: resolvedApprovalTimeoutSeconds,
        },
        deadLetterQueueEnabled: true,
        deadLetterQueue: arbiterAsyncDlq,
      },
    );
    supervisorWatchdogFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["dynamodb:Scan", "dynamodb:DeleteItem"],
        resources: [workerStateTable.tableArn],
      }),
    );
    supervisorWatchdogFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["dynamodb:GetItem", "dynamodb:UpdateItem"],
        resources: [this.orchestrationTable.tableArn],
      }),
    );
    // CIT-617: Query on the status index only, not on the table.
    supervisorWatchdogFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["dynamodb:Query"],
        resources: [
          `${this.orchestrationTable.tableArn}/index/${ORCHESTRATION_STATUS_INDEX}`,
        ],
      }),
    );
    props.agentEventBus.grantPutEventsTo(supervisorWatchdogFunction);
    supervisorWatchdogFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["cloudwatch:PutMetricData"],
        resources: ["*"],
        conditions: {
          StringEquals: { "cloudwatch:namespace": "Citadel/Arbiter" },
        },
      }),
    );
    NagSuppressions.addResourceSuppressions(
      supervisorWatchdogFunction.role!,
      [
        {
          id: "AwsSolutions-IAM5",
          reason:
            "cloudwatch:PutMetricData has no resource-level scoping, so " +
            "Resource must be *; the statement is narrowed by a " +
            "cloudwatch:namespace StringEquals condition to Citadel/Arbiter, " +
            "the only namespace the supervisor watchdog writes.",
          appliesTo: ["Resource::*"],
        },
      ],
      true,
    );

    new events.Rule(this, "SupervisorWatchdogSchedule", {
      ruleName: `citadel-supervisor-watchdog-${props.environment}`,
      description:
        "Periodically fails orchestrations whose worker result never arrived and parked approvals that expired.",
      schedule: events.Schedule.rate(cdk.Duration.minutes(5)),
      targets: [new targets.LambdaFunction(supervisorWatchdogFunction)],
    });

    // Page on any orchestration the watchdog had to fail. Sum >= 1 over 5
    // minutes, missing data NOT_BREACHING (the sweep emits 0 on a quiet run).
    operationalAlarms.push(
      new cloudwatch.Alarm(this, "StalledOrchestrationsAlarm", {
        alarmName: `citadel-stalled-orchestrations-${props.environment}`,
        metric: new cloudwatch.Metric({
          namespace: "Citadel/Arbiter",
          metricName: "StalledOrchestrations",
          dimensionsMap: { Component: "SupervisorWatchdog" },
          statistic: "Sum",
          period: cdk.Duration.minutes(5),
        }),
        threshold: 1,
        evaluationPeriods: 1,
        comparisonOperator:
          cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        alarmDescription: describeAlarm(
          "The supervisor watchdog failed at least one orchestration whose " +
            "worker result never arrived (dead-lettered worker message or " +
            "lost task.completion) or whose approval request expired. The " +
            "caller was sent a failed task.response.",
          "citadel-stalled-orchestrations",
        ),
      }),
    );

    // One failed sweep means stale rows are not being reaped (and a per-row
    // error is re-raised at the end of the sweep), so threshold 1 like the
    // workflow timeout watchdog's error alarm.
    operationalAlarms.push(
      new cloudwatch.Alarm(this, "SupervisorWatchdogErrorAlarm", {
        alarmName: `citadel-supervisor-watchdog-errors-${props.environment}`,
        metric: supervisorWatchdogFunction.metricErrors({
          period: cdk.Duration.minutes(5),
        }),
        threshold: 1,
        evaluationPeriods: 1,
        comparisonOperator:
          cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        alarmDescription: describeAlarm(
          "Supervisor watchdog Lambda errored; stuck orchestrations are not " +
            "being failed",
          "citadel-supervisor-watchdog-errors",
        ),
      }),
    );

    // O-03: Enable X-Ray active tracing on all Lambda functions
    // O-02: Add Powertools structured logging env vars
    this.node.findAll().forEach((child) => {
      if (child instanceof lambda.Function || child instanceof PythonFunction) {
        const fn = child as lambda.Function;
        fn.addEnvironment("POWERTOOLS_LOG_LEVEL", "INFO");
        fn.addEnvironment("POWERTOOLS_SERVICE_NAME", "citadel");
        const cfnFunction = fn.node.defaultChild as lambda.CfnFunction;
        if (cfnFunction && !cfnFunction.tracingConfig) {
          cfnFunction.addPropertyOverride("TracingConfig", { Mode: "Active" });
        }
      }
    });

    // O-01: CloudWatch alarms for DLQ depth and critical Lambda errors
    operationalAlarms.push(
      new cloudwatch.Alarm(this, "WorkerDLQDepthAlarm", {
        alarmName: `citadel-worker-dlq-depth-${props.environment}`,
        metric: workerAgentDLQ.metricApproximateNumberOfMessagesVisible({
          period: cdk.Duration.minutes(5),
        }),
        threshold: 1,
        evaluationPeriods: 1,
        comparisonOperator:
          cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        alarmDescription: describeAlarm(
          "Worker agent DLQ has messages — indicates failed processing",
          "citadel-worker-dlq-depth",
        ),
      }),
    );

    operationalAlarms.push(
      new cloudwatch.Alarm(this, "SupervisorErrorAlarm", {
        alarmName: `citadel-supervisor-errors-${props.environment}`,
        metric: supervisorLambda.metricErrors({
          period: cdk.Duration.minutes(5),
        }),
        threshold: 3,
        evaluationPeriods: 1,
        comparisonOperator:
          cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        alarmDescription: describeAlarm(
          "Supervisor Lambda error rate exceeded threshold",
          "citadel-supervisor-errors",
        ),
      }),
    );

    operationalAlarms.push(
      new cloudwatch.Alarm(this, "FabricatorErrorAlarm", {
        alarmName: `citadel-fabricator-errors-${props.environment}`,
        metric: fabricatorLambda.metricErrors({
          period: cdk.Duration.minutes(5),
        }),
        threshold: 3,
        evaluationPeriods: 1,
        comparisonOperator:
          cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        alarmDescription: describeAlarm(
          "Fabricator Lambda error rate exceeded threshold",
          "citadel-fabricator-errors",
        ),
      }),
    );

    operationalAlarms.push(
      new cloudwatch.Alarm(this, "EvalJudgeErrorAlarm", {
        alarmName: `citadel-eval-judge-errors-${props.environment}`,
        metric: evalJudgeLambda.metricErrors({
          period: cdk.Duration.minutes(5),
        }),
        threshold: 3,
        evaluationPeriods: 1,
        comparisonOperator:
          cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        alarmDescription: describeAlarm(
          "eval_judge Lambda error rate exceeded threshold",
          "citadel-eval-judge-errors",
        ),
      }),
    );

    // Board 2b52a985 (slice-B checker advisory): the fabricator's two-phase
    // idempotency claim (arbiter/fabricator/index.py, _claim_message_id)
    // ACKS a redelivered poison/wedged message on ALREADY_PENDING instead of
    // letting it three-strike into citadel-fabricator-dlq-${props.environment}
    // — see the runbook's fabricator section
    // (docs/runbooks/DLQ_REDRIVE.md) for the full lifecycle. That poison-ack
    // was previously invisible except via a manual DynamoDB scan for stale
    // PENDING rows. `_route_to_reconcile` now emits one
    // CitadelArbiter/FabricatorStalePendingClaim (Count, Dimensions:
    // [{Name: Consumer, Value: fabricator}]) metric per ack — this alarm
    // pages on ANY occurrence in a 5-minute window (Sum > 0), the same
    // "even one is notable" threshold shape as OffFrontierEscalationAlarm
    // below. Single-metric alarm (no metric math), well under CloudWatch's
    // metric-math operand limits. Routed through the shared
    // `operationalAlarms` array below, so it inherits the existing
    // alarm-delivery path (props.alarmTopic -> citadel-alarms-<env> SNS, or
    // the in-stack escalation topic fallback) — the fabricator's
    // `cloudwatch:PutMetricData` grant (added above, near the registry
    // grants) covers the emit side. Additive only.
    operationalAlarms.push(
      new cloudwatch.Alarm(this, "FabricatorStalePendingClaimAlarm", {
        alarmName: `citadel-fabricator-stale-pending-claim-${props.environment}`,
        metric: new cloudwatch.Metric({
          namespace: "CitadelArbiter",
          metricName: "FabricatorStalePendingClaim",
          dimensionsMap: { Consumer: "fabricator" },
          statistic: "Sum",
          period: cdk.Duration.minutes(5),
        }),
        threshold: 0,
        evaluationPeriods: 1,
        datapointsToAlarm: 1,
        comparisonOperator:
          cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        alarmDescription: describeAlarm(
          "Fabricator redelivered a message while a prior fabrication " +
            "attempt was still PENDING (poisoned/wedged fabrication). The " +
            "message was acked, not DLQ'd — triage via the stale-PENDING " +
            "scan in docs/runbooks/DLQ_REDRIVE.md's fabricator section.",
          "citadel-fabricator-stale-pending-claim",
        ),
      }),
    );

    // Governance enforcement mode could not be resolved. Both readers fail
    // closed to 'strict' (last-known-good first) when the SSM parameter is
    // unreadable or invalid, and emit one
    // Citadel/Workflows GovernanceModeUnresolved (Count, Dimensions:
    // [{Name: Reason}]) metric per failed read:
    //   - arbiter/governance/hierarchy.py: Reason = environment_unset |
    //     ssm_error | invalid_value | org_read_error | cutoff_missing
    //     (PutMetricData, granted to the supervisor/worker/step-runner
    //     roles). org_read_error (CIT-217 slice 2): a per-organisation
    //     enforcement override row could not be read; the gate used the
    //     deployment mode. cutoff_missing (G27): the effective mode is
    //     shadow or strict but effective_at is absent, "__EMPTY__" or
    //     unparseable, so nothing is grandfathered.
    //   - backend/src/utils/governance-flag.ts: Reason = ssm_error |
    //     invalid_value | cutoff_missing (EMF log line, no grant needed).
    // CloudWatch alarms cannot SEARCH(), and a metric only matches on its
    // exact dimension set, so the five Reason values are summed with
    // FILL(.., 0) in one metric-math alarm. Same threshold shape as
    // FabricatorStalePendingClaimAlarm: Sum > 0 over 5 minutes, missing data
    // NOT_BREACHING, same shared `operationalAlarms` action wiring.
    const governanceModeUnresolvedMetric = (reason: string) =>
      new cloudwatch.Metric({
        namespace: "Citadel/Workflows",
        metricName: "GovernanceModeUnresolved",
        dimensionsMap: { Reason: reason },
        statistic: "Sum",
        period: cdk.Duration.minutes(5),
      });
    operationalAlarms.push(
      new cloudwatch.Alarm(this, "GovernanceModeUnresolvedAlarm", {
        alarmName: `citadel-governance-mode-unresolved-${props.environment}`,
        metric: new cloudwatch.MathExpression({
          expression:
            "FILL(env_unset, 0) + FILL(ssm_err, 0) + FILL(invalid, 0) + FILL(org_err, 0) + FILL(cutoff, 0)",
          usingMetrics: {
            env_unset: governanceModeUnresolvedMetric("environment_unset"),
            ssm_err: governanceModeUnresolvedMetric("ssm_error"),
            invalid: governanceModeUnresolvedMetric("invalid_value"),
            org_err: governanceModeUnresolvedMetric("org_read_error"),
            cutoff: governanceModeUnresolvedMetric("cutoff_missing"),
          },
          period: cdk.Duration.minutes(5),
        }),
        threshold: 0,
        evaluationPeriods: 1,
        datapointsToAlarm: 1,
        comparisonOperator:
          cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        alarmDescription: describeAlarm(
          "A governance enforcement mode (SSM enforce parameter) could " +
            "not be resolved and the gate fell back to last-known-good or " +
            "'strict', or an organisation's enforcement override could not " +
            "be read and the gate used the deployment mode, or the mode is " +
            "shadow/strict but effective_at is missing so nothing is " +
            "grandfathered (cutoff_missing). Check " +
            "/citadel/governance/enforce/<env> and effective_at/<env>, the " +
            "reader's IAM grant, ENVIRONMENT and ORGANIZATIONS_TABLE; see " +
            "docs/GOVERNANCE_ROLLOUT_RUNBOOK.md.",
          "citadel-governance-mode-unresolved",
        ),
      }),
    );

    // A governance policy row failed validation (CIT-576). The loader
    // (arbiter/governance/hierarchy.py) counts each defective row in
    // Citadel/Workflows GovernancePolicyInvalid (Count, Dimensions: Kind and
    // Reason): an unusable authority-unit expiry, a rule with an unknown
    // operator, a layer without a rules attribute, an unset policy table.
    // Under strict the row stops granting authority (a defective unit is
    // dropped, a defective rule or an unset table denies every dispatch), so
    // without an alarm the operator sees blocked agents and nothing that names
    // the policy row. Reason is open-ended and a CloudWatch alarm cannot
    // SEARCH, so the loader also emits a dimension-free total per state load;
    // this alarm reads that one series. Same threshold shape as the neighbour
    // above: Sum > 0 over 5 minutes, missing data NOT_BREACHING, shared
    // `operationalAlarms` action wiring.
    operationalAlarms.push(
      new cloudwatch.Alarm(this, "GovernancePolicyInvalidAlarm", {
        alarmName: `citadel-governance-policy-invalid-${props.environment}`,
        metric: new cloudwatch.Metric({
          namespace: "Citadel/Workflows",
          metricName: "GovernancePolicyInvalid",
          statistic: "Sum",
          period: cdk.Duration.minutes(5),
        }),
        threshold: 0,
        evaluationPeriods: 1,
        datapointsToAlarm: 1,
        comparisonOperator:
          cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        alarmDescription: describeAlarm(
          "A governance policy row failed validation (unusable authority " +
            "unit expiry, malformed constitutional rule or case law, a " +
            "layer without rules, or an unset policy table). Under strict " +
            "the row grants nothing or every dispatch is refused. Find the " +
            "row with the governance_policy_invalid log fields; see " +
            "docs/GOVERNANCE_ROLLOUT_RUNBOOK.md.",
          "citadel-governance-policy-invalid",
        ),
      }),
    );

    // Worker agent Lambda error-rate alarm (workflow dispatch path). Mirrors
    // the Supervisor/Fabricator pattern: Errors metric, 5-minute period,
    // NOT_BREACHING, threshold 3. The worker's SQS DLQ depth is covered
    // separately by WorkerDLQDepthAlarm; this alarm surfaces in-invocation
    // failures (bad dispatch payload, agent crash) that are retried and may
    // never reach the DLQ.
    operationalAlarms.push(
      new cloudwatch.Alarm(this, "WorkerErrorAlarm", {
        alarmName: `citadel-worker-errors-${props.environment}`,
        metric: workerAgentWrapperLambda.metricErrors({
          period: cdk.Duration.minutes(5),
        }),
        threshold: 3,
        evaluationPeriods: 1,
        comparisonOperator:
          cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        alarmDescription: describeAlarm(
          "Worker agent Lambda error rate exceeded threshold",
          "citadel-worker-errors",
        ),
      }),
    );

    // Agent runner alarms (CIT-814, CIT-872). The runner is the function that
    // runs agent code. A workflow-node run that fails inside the agent comes
    // back to the worker as node.failed and the worker returns normally, so
    // the worker Errors alarm above and the DLQ never see it.
    //
    // There is no alarm on the runner's own Errors metric. The runner's
    // process exits after every run (CIT-852, one run per process). The fixture
    // run on dev of 2026-12-18 counted Errors 1 per run (five runs, Errors Sum 5,
    // every answer successful) and the alarm went to ALARM;
    // that is an observation, no test here shows it, and the alarm below does
    // not depend on it (decision D36, option B). The worker invokes the
    // runner, so it counts the runs that failed (`AgentRunnerFailed`: the
    // invoke raised, a function error, an answer that is not the version-1
    // envelope) and the alarm reads that. The metric is an EMF line from the
    // worker's log, so it needs no PutMetricData grant. One failure in
    // 5 minutes is enough: the worker does not retry the invoke (a retry could
    // run the agent twice), so a failure is a failed run, not a delayed one.
    //
    // The throttle alarm stays: it says why when the invoke failed because
    // the runner was throttled, which the metric counts too. An invoke refused
    // above the tenant environment limit (TooManyRequestsException, CIT-866)
    // fails the run and is counted by `AgentRunnerFailed` for certain; whether
    // it also counts as a throttle is not documented. Same pattern as
    // the alarm above: 5-minute period, 1 evaluation, NOT_BREACHING.
    operationalAlarms.push(
      new cloudwatch.Alarm(this, "AgentRunnerFailureAlarm", {
        alarmName: `citadel-agent-runner-failures-${props.environment}`,
        metric: new cloudwatch.Metric({
          namespace: "Citadel/Workflows",
          metricName: "AgentRunnerFailed",
          statistic: "Sum",
          period: cdk.Duration.minutes(5),
        }),
        threshold: 1,
        evaluationPeriods: 1,
        comparisonOperator:
          cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        alarmDescription: describeAlarm(
          "The worker counted a failed run of the agent runner function",
          "citadel-agent-runner-failures",
        ),
      }),
      new cloudwatch.Alarm(this, "AgentRunnerThrottleAlarm", {
        alarmName: `citadel-agent-runner-throttles-${props.environment}`,
        metric: agentRunnerLambda.metricThrottles({
          period: cdk.Duration.minutes(5),
        }),
        threshold: 1,
        evaluationPeriods: 1,
        comparisonOperator:
          cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        alarmDescription: describeAlarm(
          "Agent runner Lambda was throttled; the run failed and is not retried",
          "citadel-agent-runner-throttles",
        ),
      }),
    );

    // ============================================================
    // Jagged-Frontier escalation alarm (follow-up #8)
    // ============================================================
    // Every invocation of the ``escalate`` tool in
    // ``arbiter/workerWrapper/tools/escalate.py`` emits one
    // ``CitadelGovernance/OffFrontierEscalations`` metric increment
    // (dimension ``ProjectId``) and one ``governance.offfrontier.escalated``
    // EventBridge event. Escalations are rare by design — the C12
    // Jagged-Frontier principle says agents should escalate only tasks
    // outside AI-analytical scope — so even a single escalation in an
    // hour is notable and should page operators.
    //
    // Threshold: Sum > 0 over 1 hour. Treat missing data as not-breaching
    // so quiet environments don't fire phantom alarms.
    //
    // Routes to a dedicated KMS-encrypted SNS topic (ESCALATION_TOPIC_ARN)
    // that operators can subscribe to (email / Slack / PagerDuty bridge).
    // The topic ARN is also exposed as an env var on both the supervisor
    // and worker Lambdas so a future change can wire escalate() to
    // publish to SNS directly in addition to the current CloudWatch +
    // EventBridge emission path.
    //
    // No dimension filter on the alarm — any ProjectId that escalates
    // triggers it. A future refinement could split per-project alarms
    // using metric math, but for the MVP the aggregate is the right
    // signal.
    const escalationTopicKey = new kms.Key(this, "EscalationTopicKey", {
      description: `Citadel Jagged-Frontier escalation SNS topic CMK (${props.environment})`,
      enableKeyRotation: true,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // ``enforceSSL: true`` tells CDK 2.100+ to emit the
    // ``AllowPublishThroughSSLOnly`` DENY statement into the auto-created
    // TopicPolicy — that alone satisfies AwsSolutions-SNS3. An earlier
    // version of this block also added the same statement explicitly via
    // ``addToResourcePolicy`` as a belt-and-braces guard for older CDK
    // versions; that produced two statements sharing the same SID in one
    // policy, which SNS rejects with:
    // "Invalid parameter: Every policy statement must have a unique ID"
    // Do NOT re-add the explicit statement.
    const escalationTopic = new sns.Topic(this, "EscalationTopic", {
      topicName: `citadel-governance-escalations-${props.environment}`,
      displayName: `Citadel Governance Escalations (${props.environment})`,
      masterKey: escalationTopicKey,
      enforceSSL: true,
    });

    new cloudwatch.Alarm(this, "OffFrontierEscalationAlarm", {
      alarmName: `citadel-offfrontier-escalations-${props.environment}`,
      metric: new cloudwatch.Metric({
        namespace: "CitadelGovernance",
        metricName: "OffFrontierEscalations",
        statistic: "Sum",
        period: cdk.Duration.hours(1),
      }),
      threshold: 0,
      evaluationPeriods: 1,
      datapointsToAlarm: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      alarmDescription: describeAlarm(
        "Any Jagged-Frontier escalation within the last hour. " +
          "Routes to citadel-governance-escalations-<env> SNS topic — operators " +
          "should investigate why an agent escalated and whether the underlying " +
          "task belongs on the AI-analytical frontier.",
        "citadel-offfrontier-escalations",
      ),
    }).addAlarmAction(new cw_actions.SnsAction(escalationTopic));

    // CloudWatch itself must be able to publish to this CMK-encrypted
    // topic, or the alarm action above fails SILENTLY (the alarm still
    // transitions state; no message ever reaches the topic, so no
    // subscriber — email, Chatbot, or any future destination — ever sees
    // it). This is UNCONDITIONAL — not gated on alarmDelivery mode —
    // because CloudWatch's publish is what puts the notification on the
    // topic in the first place, before any downstream delivery-mode
    // branching in attachAlarmDelivery even runs. Scoped to this key only.
    grantCloudWatchAlarmPublish(escalationTopicKey);

    // Expose the topic ARN to both Lambdas that can legitimately emit
    // escalations in the future (today only the worker emits via the
    // escalate tool; supervisor reserves the env var for a routing
    // refactor). Grant Publish on both so neither path needs a follow-up
    // IAM change when wiring lands.
    workerAgentWrapperLambda.addEnvironment(
      "ESCALATION_TOPIC_ARN",
      escalationTopic.topicArn,
    );
    supervisorLambda.addEnvironment(
      "ESCALATION_TOPIC_ARN",
      escalationTopic.topicArn,
    );
    escalationTopic.grantPublish(workerAgentWrapperLambda);
    escalationTopic.grantPublish(supervisorLambda);

    // cdk-nag suppressions: Topic.grantPublish() on a
    // KMS-encrypted topic auto-attaches kms:GenerateDataKey* (covers
    // GenerateDataKey and GenerateDataKeyWithoutPlaintext) and
    // kms:ReEncrypt* to the caller's DefaultPolicy. Standard AWS
    // pattern — cannot be narrowed without losing SNS publish
    // functionality. Tracked: AAF-NAG-IAM5-kms. reviewBy: 2027-03-31.
    const kmsPublishSuppression = [
      {
        id: "AwsSolutions-IAM5",
        reason:
          "Topic.grantPublish() on KMS-encrypted SNS topic attaches " +
          "kms:GenerateDataKey* and kms:ReEncrypt* wildcards via AWS SDK " +
          "defaults; these cannot be narrowed without breaking publish. " +
          "Resource is scoped to the escalation topic CMK only. " +
          "Tracked: AAF-NAG-IAM5-kms. reviewBy: 2027-03-31.",
        appliesTo: ["Action::kms:GenerateDataKey*", "Action::kms:ReEncrypt*"],
      },
    ];
    NagSuppressions.addResourceSuppressions(
      supervisorLambda.role!,
      kmsPublishSuppression,
      true,
    );
    NagSuppressions.addResourceSuppressions(
      workerAgentWrapperLambda.role!,
      kmsPublishSuppression,
      true,
    );

    // ============================================================
    // Alarm delivery — action the operational alarms + subscribe topics
    // ============================================================
    // The six operational Lambda/DLQ alarms are infrastructure-health
    // signals, not governance escalations, so they page to the shared
    // platform alarm topic (`citadel-alarms-<env>`, BackendStack) when it is
    // wired through props. In an isolated ArbiterStack (test paths that omit
    // alarmTopic) they fall back to the in-stack escalation topic so no
    // alarm is ever left actionless. The OffFrontierEscalation alarm stays
    // on the escalation topic — its audience (governance/on-call for agents
    // stepping off the AI-analytical frontier) is distinct from ops health.
    const operationalAlarmTopic: sns.ITopic =
      props.alarmTopic ?? escalationTopic;
    for (const alarm of operationalAlarms) {
      alarm.addAlarmAction(new cw_actions.SnsAction(operationalAlarmTopic));
    }

    // Subscribe the CMK-encrypted escalation topic to the configurable
    // external destination (email | slack | none). Email delivery from a
    // CMK-encrypted topic requires the sns.amazonaws.com decrypt grant that
    // attachAlarmDelivery adds via the escalationTopicKey passed here — miss
    // it and delivery fails silently. Unconfigured case is env-scoped (throw
    // for staging/prod, no-op for dev/test/CI) — see alarm-delivery.ts.
    attachAlarmDelivery(this, {
      config: props.alarmDelivery ?? { mode: "none" },
      environment: props.environment,
      topics: [
        {
          topic: escalationTopic,
          nameHint: "escalation",
          encryptionKey: escalationTopicKey,
        },
      ],
    });

    // ============================================================
    // Governance authority/ledger tables (Δ8)
    // ============================================================
    //
    // Four governance-critical configuration tables (authority units,
    // composition contracts, case law, constitutional layers) plus one
    // append-only ledger. All five carry DeletionProtection and
    // RemovalPolicy.RETAIN so the corpus AND the accountability ledger
    // survive stack deletion / divergent-branch reconciliation (findings
    // 7f42ae86, 9c92a738). The ledger additionally keeps a row TTL (LEDGER_RETENTION_DAYS, 365 days by default; CIT-569, CIT-649)
    // (`ttl` attr): deletionProtection guards the TABLE while the TTL still
    // expires individual rows, so operational self-cleaning is unchanged —
    // only silent whole-table teardown is now blocked.
    // All five enable PITR to satisfy AwsSolutions-DDB3 (cdk-nag).
    //
    // Tables are exposed as public readonly fields on ArbiterStack so
    // downstream stories (US-ARB-003 hierarchy loader, US-ARB-004 ledger
    // writer) can grantReadData / grantWriteData from other Lambdas
    // without reaching into constructor-local scope. The alias-const
    // pattern (see /016 in backend-stack.ts) keeps any
    // downstream in-constructor references terse.

    this.authorityUnitsTable = new dynamodb.Table(this, "AuthorityUnitsTable", {
      tableName: `citadel-authority-units-${props.environment}`,
      partitionKey: { name: "unitId", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      deletionProtection: true,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      // Wave 4.E.A.2: enable DynamoDB streams so governance-graph-snapshot-on-change
      // produces a fresh snapshot row whenever this table changes.
      stream: dynamodb.StreamViewType.NEW_AND_OLD_IMAGES,
    });

    this.compositionContractsTable = new dynamodb.Table(
      this,
      "CompositionContractsTable",
      {
        tableName: `citadel-composition-contracts-${props.environment}`,
        partitionKey: {
          name: "contractId",
          type: dynamodb.AttributeType.STRING,
        },
        billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
        removalPolicy: cdk.RemovalPolicy.RETAIN,
        deletionProtection: true,
        pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
        // Wave 4.E.A.2: enable DynamoDB streams so governance-graph-snapshot-on-change
        // produces a fresh snapshot row whenever this table changes.
        stream: dynamodb.StreamViewType.NEW_AND_OLD_IMAGES,
      },
    );

    this.caseLawTable = new dynamodb.Table(this, "CaseLawTable", {
      tableName: `citadel-case-law-${props.environment}`,
      partitionKey: { name: "entryId", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      deletionProtection: true,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      // Wave 4.E.A.2: enable DynamoDB streams so governance-graph-snapshot-on-change
      // produces a fresh snapshot row whenever this table changes.
      stream: dynamodb.StreamViewType.NEW_AND_OLD_IMAGES,
    });

    this.constitutionalLayersTable = new dynamodb.Table(
      this,
      "ConstitutionalLayersTable",
      {
        tableName: `citadel-constitutional-layers-${props.environment}`,
        partitionKey: { name: "layerId", type: dynamodb.AttributeType.STRING },
        billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
        removalPolicy: cdk.RemovalPolicy.RETAIN,
        deletionProtection: true,
        pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
        // Wave 4.E.A.2: enable DynamoDB streams so governance-graph-snapshot-on-change
        // produces a fresh snapshot row whenever this table changes.
        stream: dynamodb.StreamViewType.NEW_AND_OLD_IMAGES,
      },
    );

    // Wave 4.E.A — authority graph snapshots table. Stores daily snapshots
    // of the four source tables (authorityUnits, compositionContracts,
    // constitutionalLayers, caseLaw) so the Wave 4.E.B time scrubber can
    // pivot between historical points. Snapshots are reproducible from
    // the source tables, so RemovalPolicy.DESTROY is intentional —
    // RETAIN here would orphan storage that has no off-stack restore
    // value. TTL via `expiresAt` enforces the operator-selected
    // retention window without manual cleanup.
    this.governanceGraphSnapshotsTable = new dynamodb.Table(
      this,
      "GovernanceGraphSnapshotsTable",
      {
        tableName: `citadel-governance-graph-snapshots-${props.environment}`,
        partitionKey: {
          name: "snapshotId",
          type: dynamodb.AttributeType.STRING,
        },
        sortKey: { name: "timestamp", type: dynamodb.AttributeType.NUMBER },
        billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
        pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
        timeToLiveAttribute: "expiresAt",
      },
    );
    this.governanceGraphSnapshotsTable.addGlobalSecondaryIndex({
      indexName: "kind-timestamp-index",
      partitionKey: { name: "kind", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "timestamp", type: dynamodb.AttributeType.NUMBER },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    this.governanceLedgerTable = new dynamodb.Table(
      this,
      "GovernanceLedgerTable",
      {
        tableName: `citadel-governance-ledger-${props.environment}`,
        partitionKey: {
          name: "findingId",
          type: dynamodb.AttributeType.STRING,
        },
        billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
        // Deploy-safety (findings 7f42ae86 / 9c92a738): the governance ledger
        // is an accountability/audit store. RETAIN + deletionProtection so a
        // divergent-branch deploy cannot silently DELETE the table (finding
        // 9c92a738's DELETE_COMPLETE path). The `ttl` attribute still expires
        // individual rows after LEDGER_RETENTION_DAYS (365 days by default; CIT-569, CIT-649; the ledger export keeps a copy beyond it) — deletionProtection guards
        // the TABLE, not the rows — so operational self-cleaning is unchanged;
        // only whole-table teardown-by-reconcile is now blocked. Tradeoff:
        // orphaned-table-on-re-add (AlreadyExists) recovery in docs/DEPLOYMENT.md.
        removalPolicy: cdk.RemovalPolicy.RETAIN,
        deletionProtection: true,
        timeToLiveAttribute: "ttl",
        pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
        // Wave 3.C: enable DynamoDB streams so the governance-finding-fanout
        // Lambda can project new ledger rows into the AppSync
        // `publishGovernanceFinding` mutation. Adding StreamSpecification
        // is an in-place table update per AWS::DynamoDB::Table CloudFormation
        // spec (no Replacement: True), so this is safe even though the
        // existing table is in production. The stream view is
        // NEW_AND_OLD_IMAGES for forward-compatibility (a future
        // delete/update fanout could read OldImage); the current Lambda
        // reads NewImage only.
        stream: dynamodb.StreamViewType.NEW_AND_OLD_IMAGES,
      },
    );
    const governanceLedgerTable = this.governanceLedgerTable;

    // ============================================================
    // Governance ledger export (CIT-569)
    // ============================================================
    // Ledger rows expire through the table's `ttl` after LEDGER_RETENTION_DAYS (365 days by default;
    // lib/ledger-retention-config.ts, arbiter/governance/retention.py). A regulated tenant needs the audit
    // trail for longer, so a scheduled Lambda copies every inserted row to a
    // KMS-encrypted, versioned, Object Lock bucket with DynamoDB's own
    // point-in-time export (arbiter/ledgerExport/index.py): no read capacity,
    // no table scan. The table has PITR on; the export reads from it.
    //
    // Lock mode and retention come from LEDGER_EXPORT_LOCK_MODE (governance |
    // compliance, default governance) and LEDGER_EXPORT_RETENTION_DAYS
    // (default 2555, seven years); an invalid value fails the synth. Compliance
    // mode cannot be undone by anyone for the whole retention period, so it is
    // an explicit owner decision for production (lib/ledger-export-config.ts).
    const ledgerExportConfig = resolveLedgerExportConfig();
    const ledgerExportKey = new kms.Key(this, "LedgerExportKey", {
      description: "Citadel governance ledger export bucket encryption key",
      enableKeyRotation: true,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      alias: `alias/citadel-ledger-export-${props.environment}`,
    });
    const ledgerExportRetention = cdk.Duration.days(
      ledgerExportConfig.retentionDays,
    );
    const ledgerExportBucket = new Bucket(this, "LedgerExportBucket", {
      bucketName: `citadel-ledger-export-${props.environment}-${this.account}-${this.region}`,
      encryption: cdk.aws_s3.BucketEncryption.KMS,
      encryptionKey: ledgerExportKey,
      bucketKeyEnabled: true,
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      versioned: true,
      objectLockEnabled: true,
      objectLockDefaultRetention:
        ledgerExportConfig.lockMode === "compliance"
          ? ObjectLockRetention.compliance(ledgerExportRetention)
          : ObjectLockRetention.governance(ledgerExportRetention),
      // An audit archive: never torn down with the stack.
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      ...(props.accessLogsBucket && {
        serverAccessLogsBucket: props.accessLogsBucket,
        serverAccessLogsPrefix: "ledger-export/",
      }),
      lifecycleRules: [
        {
          id: "ledger-export-after-lock",
          enabled: true,
          // Objects cannot be removed before their lock expires; once it has,
          // lifecycle clears them (and the old versions) so storage is bounded.
          expiration: cdk.Duration.days(ledgerExportConfig.retentionDays + 30),
          noncurrentVersionExpiration: cdk.Duration.days(
            ledgerExportConfig.retentionDays + 30,
          ),
        },
      ],
    });
    // Deny any PutObject that is not SSE-KMS, or that uses another key.
    ledgerExportBucket.addToResourcePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.DENY,
        principals: [new iam.AnyPrincipal()],
        actions: ["s3:PutObject"],
        resources: [ledgerExportBucket.arnForObjects("*")],
        conditions: {
          StringNotEquals: { "s3:x-amz-server-side-encryption": "aws:kms" },
        },
      }),
    );
    ledgerExportBucket.addToResourcePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.DENY,
        principals: [new iam.AnyPrincipal()],
        actions: ["s3:PutObject"],
        resources: [ledgerExportBucket.arnForObjects("*")],
        conditions: {
          StringNotEqualsIfExists: {
            "s3:x-amz-server-side-encryption-aws-kms-key-id":
              ledgerExportKey.keyArn,
          },
        },
      }),
    );
    if (!props.accessLogsBucket) {
      NagSuppressions.addResourceSuppressions(ledgerExportBucket, [
        {
          id: "AwsSolutions-S1",
          reason:
            "No shared access-logs bucket was passed to this stack (unit-test " +
            "construction); the deployed stack receives BackendStack's access-logs " +
            "bucket from bin/app.ts and logs under ledger-export/.",
        },
      ]);
    }

    const ledgerExportStateParamName = `/citadel/${props.environment}/ledger-export/state`;
    const ledgerExportFunction = new lambda.Function(
      this,
      "LedgerExportFunction",
      {
        runtime: PYTHON_RUNTIME,
        architecture: LAMBDA_ARCHITECTURE,
        handler: "index.handler",
        code: lambda.Code.fromAsset(path.join(ARBITER_ROOT, "ledgerExport"), {
          exclude: [...PYTHON_ASSET_EXCLUDES],
        }),
        // `common.tracing` comes from the shared layer.
        layers: [catalogLayer],
        timeout: cdk.Duration.minutes(2),
        memorySize: 256,
        environment: {
          LEDGER_TABLE_ARN: governanceLedgerTable.tableArn,
          LEDGER_EXPORT_BUCKET: ledgerExportBucket.bucketName,
          LEDGER_EXPORT_PREFIX: `ledger/${props.environment}/`,
          LEDGER_EXPORT_KMS_KEY_ARN: ledgerExportKey.keyArn,
          LEDGER_EXPORT_STATE_PARAM: ledgerExportStateParamName,
        },
        deadLetterQueueEnabled: true,
        deadLetterQueue: arbiterAsyncDlq,
      },
    );
    // Least privilege, per call the code makes: start an export of the ledger
    // table and describe exports of it; read/write the one state parameter;
    // put objects into the archive bucket (the caller's rights are what
    // DynamoDB uses to write the export) and use its key; emit the metric.
    // No PutItem, no Scan, no DeleteObject, no BypassGovernanceRetention.
    ledgerExportFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["dynamodb:ExportTableToPointInTime"],
        resources: [governanceLedgerTable.tableArn],
      }),
    );
    ledgerExportFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["dynamodb:DescribeExport"],
        resources: [`${governanceLedgerTable.tableArn}/export/*`],
      }),
    );
    ledgerExportFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["ssm:GetParameter", "ssm:PutParameter"],
        resources: [
          `arn:aws:ssm:${this.region}:${this.account}:parameter${ledgerExportStateParamName}`,
        ],
      }),
    );
    ledgerExportFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["s3:PutObject", "s3:AbortMultipartUpload"],
        resources: [ledgerExportBucket.arnForObjects("*")],
      }),
    );
    ledgerExportFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["kms:GenerateDataKey", "kms:Decrypt", "kms:DescribeKey"],
        resources: [ledgerExportKey.keyArn],
      }),
    );
    ledgerExportFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["cloudwatch:PutMetricData"],
        resources: ["*"],
        conditions: {
          StringEquals: { "cloudwatch:namespace": "Citadel/Arbiter" },
        },
      }),
    );
    NagSuppressions.addResourceSuppressions(
      ledgerExportFunction.role!,
      [
        {
          id: "AwsSolutions-IAM5",
          reason:
            "cloudwatch:PutMetricData has no resource-level scoping (narrowed by " +
            "a cloudwatch:namespace condition to Citadel/Arbiter). The export " +
            "writes objects under keys DynamoDB chooses in the archive bucket " +
            "only (a full export under <prefix>/full/AWSDynamoDB/<exportId>/" +
            "data/, incremental exports under the shared <prefix>/incremental/" +
            "AWSDynamoDB/data/ and per-export manifests), and DescribeExport " +
            "is addressed by export id (<table>/export/<id>), neither known " +
            "at deploy time.",
          appliesTo: ["Resource::*", { regex: "/^Resource::.*\\/\\*$/" }],
        },
      ],
      true,
    );

    // Resources the operator-run go-live check reads (CIT-615):
    // backend/scripts/verify-ledger-export.mjs resolves them from this stack's
    // outputs. See docs/RUNBOOKS.md citadel-ledger-export-lag.
    new cdk.CfnOutput(this, "LedgerExportBucketName", {
      value: ledgerExportBucket.bucketName,
      description: "Object Lock archive bucket of the governance ledger export",
    });
    new cdk.CfnOutput(this, "LedgerExportKeyArn", {
      value: ledgerExportKey.keyArn,
      description: "KMS key that encrypts the ledger export bucket",
    });
    new cdk.CfnOutput(this, "LedgerExportStateParameterName", {
      value: ledgerExportStateParamName,
      description:
        "SSM parameter holding the ledger export watermark and pending export",
    });
    new cdk.CfnOutput(this, "LedgerExportFunctionName", {
      value: ledgerExportFunction.functionName,
      description: "Lambda that starts the scheduled ledger exports",
    });
    new cdk.CfnOutput(this, "LedgerTableName", {
      value: governanceLedgerTable.tableName,
      description: "Governance ledger table the export copies",
    });

    new events.Rule(this, "LedgerExportSchedule", {
      ruleName: `citadel-ledger-export-${props.environment}`,
      description:
        "Copies new governance ledger rows to the Object Lock archive bucket.",
      schedule: events.Schedule.rate(cdk.Duration.hours(6)),
      targets: [new targets.LambdaFunction(ledgerExportFunction)],
    });

    // Export lag, emitted by every run (arbiter/ledgerExport/index.py): now
    // minus the end of the newest COMPLETED export, or, until one completes,
    // now minus the first run. Over 36 h for four 6 h periods in a row means
    // rows are at risk of expiring un-archived.
    // Missing data is MISSING, not breaching (CIT-638). With breaching, a new
    // alarm went to ALARM seconds after it was created: the four periods it
    // looks back over predate the deploy and had no data. It stayed there
    // until the first datapoint, which came with the first scheduled run 6 h
    // after the rule is created, because the first run emitted nothing. With
    // MISSING a new alarm stays in its initial INSUFFICIENT_DATA state, which
    // ran no action in a 6-minute dev test on 2026-12-06 (docs/RUNBOOKS.md
    // citadel-ledger-export-lag). The same topic is attached as the
    // INSUFFICIENT_DATA action, so an exporter that stops reporting after the
    // alarm has been OK still notifies.
    // The operationalAlarms action loop above has already run (the ledger
    // table is created below it), so the topic action is attached here.
    const ledgerExportLagAlarm = new cloudwatch.Alarm(
      this,
      "LedgerExportLagAlarm",
      {
        alarmName: `citadel-ledger-export-lag-${props.environment}`,
        metric: new cloudwatch.Metric({
          namespace: "Citadel/Arbiter",
          metricName: "LedgerExportLagSeconds",
          dimensionsMap: { Component: "LedgerExport" },
          statistic: "Maximum",
          period: cdk.Duration.hours(6),
        }),
        threshold: 36 * 3600,
        evaluationPeriods: 4,
        datapointsToAlarm: 4,
        comparisonOperator:
          cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.MISSING,
        alarmDescription: describeAlarm(
          "The governance ledger export is more than 36 hours behind, or has " +
            "stopped reporting. Ledger rows expire after LEDGER_RETENTION_DAYS " +
            "(365 by default); an export that stays down risks losing audit " +
            "rows beyond that.",
          "citadel-ledger-export-lag",
        ),
      },
    );
    const ledgerExportAlarms = [
      ledgerExportLagAlarm,
      new cloudwatch.Alarm(this, "LedgerExportErrorAlarm", {
        alarmName: `citadel-ledger-export-errors-${props.environment}`,
        metric: ledgerExportFunction.metricErrors({
          period: cdk.Duration.minutes(5),
        }),
        threshold: 1,
        evaluationPeriods: 1,
        comparisonOperator:
          cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        alarmDescription: describeAlarm(
          "The governance ledger export Lambda errored; a run could not start " +
            "or check an export",
          "citadel-ledger-export-errors",
        ),
      }),
    ];
    for (const alarm of ledgerExportAlarms) {
      alarm.addAlarmAction(new cw_actions.SnsAction(operationalAlarmTopic));
    }
    // Only the lag alarm: the error alarm treats missing data as not breaching.
    ledgerExportLagAlarm.addInsufficientDataAction(
      new cw_actions.SnsAction(operationalAlarmTopic),
    );

    // ============================================================
    // Governance legibility wiring for WorkerAgentWrapper (Bug C)
    // ============================================================
    // WorkerAgentWrapper is declared far earlier in this constructor (before
    // the governance ledger table construct exists), so — like
    // SeedAgentConfigFunction above — its governance-ledger env var and grant
    // are patched in here now that `governanceLedgerTable` is defined.
    //
    // Without GOVERNANCE_LEDGER_TABLE on the worker's env, the governed tool
    // path's write-once legibility record (arbiter/governance/ledger.py) fails
    // CLOSED on EVERY tool call ("GOVERNANCE_LEDGER_TABLE not configured —
    // cannot produce legibility record") — a missing legibility record means
    // the decision cannot be honoured (Article 3), so no governed tool runs.
    //
    // The grant is deliberately dynamodb:PutItem ONLY on the single ledger
    // table ARN — the ledger is write-once (a conditional
    // attribute_not_exists(findingId) PutItem), so no UpdateItem/DeleteItem/
    // Query/Scan and no wildcard, matching the least-privilege shape of the
    // sibling governance writers and this worker's own tool-ledger grant.
    //
    // Approval-required tool gating (finding c947aa77) adds a DISTINCT
    // dynamodb:GetItem statement below: the worker READS the pre-granted
    // approval row (a GetItem on the sole findingId HASH key for a row written
    // before CIT-869; since then a Query of one `workflow-index` partition, see
    // the separate statement below) and WRITES the single-use consumption marker + the always-visible
    // APPROVAL finding (both conditional attribute_not_exists PutItems, already
    // covered by the PutItem statement). The read grant is kept a SEPARATE
    // statement so the write-once PutItem shape stays pinned on its own.
    workerAgentWrapperLambda.addEnvironment(
      "GOVERNANCE_LEDGER_TABLE",
      governanceLedgerTable.tableName,
    );
    // Row TTL: the LEDGER_RETENTION_DAYS setting (CIT-649), read by
    // arbiter/governance/retention.py when this function writes a ledger row.
    for (const [name, value] of Object.entries(ledgerRetentionEnv())) {
      workerAgentWrapperLambda.addEnvironment(name, value);
    }
    // OPT-IN approval-required tool set (finding c947aa77), delivered on the
    // server-assembled dispatch path exactly like DENIED_TOOLS — NEVER via
    // the S3 tool module (finding 588c7fb8, which runs stale). Empty by
    // default (no tool gated); operators enable via CDK context
    // `approvalRequiredTools` (comma-separated tool names).
    workerAgentWrapperLambda.addEnvironment(
      "APPROVAL_REQUIRED_TOOLS",
      (this.node.tryGetContext("approvalRequiredTools") as string) ?? "",
    );
    // Agent-subprocess logging level: the tool-seam INFO log lines
    // (tool_idempotency_hook.py, governance_tool_hook.py, worker_governance.py)
    // never reached CloudWatch because nothing in the agent_runner subprocess
    // configured a logging level, so Python's implicit root-logger default
    // (WARNING) silently dropped every INFO record. Delivered SERVER-SIDE on
    // the static function env (never via the S3 tool module, never via the
    // per-dispatch build_subprocess_env path) so it is present for every
    // subprocess launch regardless of dispatch shape. Defaults to INFO;
    // operators can raise it via CDK context `agentLogLevel` (e.g. "WARNING"
    // to silence the seam again without a code change). agent_runner.py
    // parses this defensively — an invalid value falls back to INFO rather
    // than crashing the subprocess.
    workerAgentWrapperLambda.addEnvironment(
      "AGENT_LOG_LEVEL",
      (this.node.tryGetContext("agentLogLevel") as string) ?? "INFO",
    );
    workerAgentWrapperLambda.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["dynamodb:PutItem"],
        resources: [governanceLedgerTable.tableArn],
      }),
    );
    // SupervisorAgent also produces approval findings and needs the same
    // write-once PutItem access to the governance ledger — otherwise its
    // legibility record writes fail CLOSED identically to the worker's
    // pre-fix behavior above. Mirrors the worker's env var + grant shape
    // exactly (PutItem only, scoped to the single ledger table ARN).
    supervisorLambda.addEnvironment(
      "GOVERNANCE_LEDGER_TABLE",
      governanceLedgerTable.tableName,
    );
    // Row TTL: the LEDGER_RETENTION_DAYS setting (CIT-649), read by
    // arbiter/governance/retention.py when this function writes a ledger row.
    for (const [name, value] of Object.entries(ledgerRetentionEnv())) {
      supervisorLambda.addEnvironment(name, value);
    }
    supervisorLambda.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["dynamodb:PutItem"],
        resources: [governanceLedgerTable.tableArn],
      }),
    );
    // CIT-817: the Step Runner's authority gate writes one finding per node
    // dispatch, as the supervisor's gate does, so it needs the same shape:
    // the env var, the retention setting and PutItem on the single ledger table
    // ARN, nothing else. Without them the gate's finding write fails, and in
    // strict that refuses the node (fail closed). Patched in here, where the
    // ledger table exists, because the Step Runner is defined earlier in the
    // constructor.
    if (stepRunnerFunction) {
      stepRunnerFunction.addEnvironment(
        "GOVERNANCE_LEDGER_TABLE",
        governanceLedgerTable.tableName,
      );
      for (const [name, value] of Object.entries(ledgerRetentionEnv())) {
        stepRunnerFunction.addEnvironment(name, value);
      }
      stepRunnerFunction.addToRolePolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ["dynamodb:PutItem"],
          resources: [governanceLedgerTable.tableArn],
        }),
      );
    }
    // CIT-681 / CIT-714: the fabricator's design-assessment gate writes a
    // finding when a request carries no Project id (a deny under strict, a
    // would-block record under shadow). Same shape as the supervisor's grant:
    // the env var, the retention setting and PutItem on the single ledger
    // table ARN, nothing else. A fabricator without them cannot write the
    // finding, and the gate then refuses the request (fail closed).
    fabricatorLambda.addEnvironment(
      "GOVERNANCE_LEDGER_TABLE",
      governanceLedgerTable.tableName,
    );
    for (const [name, value] of Object.entries(ledgerRetentionEnv())) {
      fabricatorLambda.addEnvironment(name, value);
    }
    fabricatorLambda.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["dynamodb:PutItem"],
        resources: [governanceLedgerTable.tableArn],
      }),
    );
    // CIT-032: the supervisor watchdog writes the deny finding of an expired
    // supervisor escalation request (one write-once row per held call). Same
    // shape as the supervisor's grant above: the env var and PutItem on the
    // single ledger table ARN, nothing else. Added here, where the ledger
    // table exists, rather than with the watchdog function, which is defined
    // earlier in the constructor.
    supervisorWatchdogFunction.addEnvironment(
      "GOVERNANCE_LEDGER_TABLE",
      governanceLedgerTable.tableName,
    );
    // Row TTL: the LEDGER_RETENTION_DAYS setting (CIT-649), read by
    // arbiter/governance/retention.py when this function writes a ledger row.
    for (const [name, value] of Object.entries(ledgerRetentionEnv())) {
      supervisorWatchdogFunction.addEnvironment(name, value);
    }
    supervisorWatchdogFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["dynamodb:PutItem"],
        resources: [governanceLedgerTable.tableArn],
      }),
    );
    // Approval-required tool gating (finding c947aa77): a DISTINCT read-only
    // GetItem statement (never folded into the write-once PutItem statement
    // above — a new read grant stays its own least-privilege statement so the
    // write-once shape is pinned separately). The worker READS a pre-granted
    // approval row by its deterministic findingId (a GetItem on the sole HASH
    // key: since CIT-869 only a row written before that change has such an id);
    // the consumption marker + APPROVAL finding writes reuse the PutItem grant.
    // This statement has no UpdateItem/DeleteItem/Query/Scan, no wildcard, no
    // /index/* — scoped to the single ledger table ARN. The Query for later
    // grants is its own statement below.
    workerAgentWrapperLambda.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["dynamodb:GetItem"],
        resources: [governanceLedgerTable.tableArn],
      }),
    );
    // CIT-869: every approval is a grant row of its own, so the worker finds
    // the grants of one tuple with a Query of the `workflow-index` partition
    // `TOOL_APPROVAL#<tuple digest>` (arbiter/governance/tool_approval.py,
    // read_grants), plus the GetItem above for a row written before the change.
    // The grant is a SEPARATE statement and as narrow as the others: Query only,
    // on the one index (not the table ARN, not `index/*`), and only for the
    // partitions the grant writer uses, through dynamodb:LeadingKeys (the index's
    // partition key, `workflowId`), so it cannot read any other ledger row.
    workerAgentWrapperLambda.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["dynamodb:Query"],
        resources: [`${governanceLedgerTable.tableArn}/index/workflow-index`],
        conditions: {
          "ForAllValues:StringLike": {
            "dynamodb:LeadingKeys": ["TOOL_APPROVAL#*"],
          },
        },
      }),
    );

    governanceLedgerTable.addGlobalSecondaryIndex({
      indexName: "workflow-index",
      partitionKey: { name: "workflowId", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "timestamp", type: dynamodb.AttributeType.NUMBER },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    // Governance ledger read-isolation (decisions 7b3f4fe2 / 2dd461f6,
    // slice 3): listGovernanceFindings must Query by the caller's
    // server-derived org rather than Scan-then-filter — a Scan's
    // LastEvaluatedKey would leak a foreign findingId across a page
    // boundary, and Limit-before-Filter would leak cross-org page
    // density. `orgId` is populated on every ledger row that has one
    // (arbiter/governance/ledger.py); the two permanently-unstamped
    // write sites (eval-drift writer, supervisor path) simply omit the
    // attribute, so they never appear in this index — those rows stay
    // admin-only via the Scan path (getGovernanceMode-adjacent handlers
    // are unaffected). Sort key mirrors workflow-index's `timestamp` so
    // recency ordering/pagination behaves identically to the existing GSI.
    governanceLedgerTable.addGlobalSecondaryIndex({
      indexName: "org-index",
      partitionKey: { name: "orgId", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "timestamp", type: dynamodb.AttributeType.NUMBER },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    // ============================================================
    // wire governance seed into SeedAgentConfigFunction
    // ============================================================
    // The seed lambda is declared earlier in the stack (before the
    // governance tables exist as constructs) so we patch in the extra
    // env vars / grants / construct dependencies here. The table
    // existence is further enforced at deploy time via
    // CustomResource.addDependency so the put_items cannot race the
    // CreateTable calls.
    seedAgentConfigLambda.addEnvironment(
      "AUTHORITY_UNITS_TABLE",
      this.authorityUnitsTable.tableName,
    );
    seedAgentConfigLambda.addEnvironment(
      "CONSTITUTIONAL_LAYERS_TABLE",
      this.constitutionalLayersTable.tableName,
    );

    this.authorityUnitsTable.grantWriteData(seedAgentConfigLambda);
    this.constitutionalLayersTable.grantWriteData(seedAgentConfigLambda);

    seedAgentConfigResource.node.addDependency(this.authorityUnitsTable);
    seedAgentConfigResource.node.addDependency(this.constitutionalLayersTable);

    // ============================================================
    // Governance table read access for the three execution functions
    // (board task 9afcf38a, consensus bbe782e1, option A)
    // ============================================================
    // StepRunnerFunction, WorkerAgentWrapper and SupervisorAgent each call
    // governance/hierarchy.py's load_governance_state(), which scans the
    // four tables below via `_scan_table_by_env`. All three functions are
    // declared earlier in this constructor (before `this.authorityUnitsTable`
    // etc. exist as constructs), so — exactly like seedAgentConfigLambda
    // above and the GovernanceGraphSnapshotFn / GovernanceGraphSnapshotOnChangeFn
    // Lambdas further down — the env vars and grants are patched in here.
    //
    // READ-ONLY: grantReadData only (GetItem/Query/Scan/BatchGetItem, plus
    // any GSI the table carries); no write actions. hierarchy.py's loaders
    // never mutate these tables, so a write grant would violate least
    // privilege.
    //
    // Enforcement-mode default: hierarchy.py's _resolve_enforcement_mode()
    // reads ENVIRONMENT (already wired on all three functions above) to
    // build the SSM parameter path /citadel/governance/enforce/{ENVIRONMENT}
    // and falls back to its last-known-good value, else
    // _DEFAULT_ENFORCEMENT_MODE = 'strict', whenever that parameter is unset
    // or unresolvable (GovernanceModeUnresolvedAlarm pages on it) — so these
    // three functions fail closed until an operator sets the SSM parameter
    // explicitly.
    const governanceTableReaders: lambda.Function[] = [
      workerAgentWrapperLambda,
      supervisorLambda,
    ];
    if (stepRunnerFunction) {
      governanceTableReaders.push(stepRunnerFunction);
    }
    for (const fn of governanceTableReaders) {
      fn.addEnvironment(
        "AUTHORITY_UNITS_TABLE",
        this.authorityUnitsTable.tableName,
      );
      fn.addEnvironment(
        "COMPOSITION_CONTRACTS_TABLE",
        this.compositionContractsTable.tableName,
      );
      fn.addEnvironment("CASE_LAW_TABLE", this.caseLawTable.tableName);
      fn.addEnvironment(
        "CONSTITUTIONAL_LAYERS_TABLE",
        this.constitutionalLayersTable.tableName,
      );

      this.authorityUnitsTable.grantReadData(fn);
      this.compositionContractsTable.grantReadData(fn);
      this.caseLawTable.grantReadData(fn);
      this.constitutionalLayersTable.grantReadData(fn);
    }

    // ============================================================
    // Governance UI Wave 1 — read-only resolver for the ledger table
    // ============================================================
    //
    // The ledger table (governanceLedgerTable) lives in this stack, so the
    // resolver Lambda + AppSync data source must too. Putting the
    // CfnDataSource/CfnResolver on the BackendStack-owned API via
    // L2 `addLambdaDataSource()` would stamp the Lambda's ARN into
    // BackendStack's template and create a BackendStack → ArbiterStack
    // dependency edge — a cycle, since ArbiterStack already depends on
    // BackendStack via every other prop on ArbiterStackProps.
    //
    // The fix is the same as governance-stack.ts: reference
    // props.appSyncApi.apiId (a string token) from L1
    // `appsyncCfn.CfnDataSource` + `CfnResolver`, which materialises the
    // resources in *this* stack and only creates a one-way string-token
    // dependency. The `LAMBDA_REQUEST_MAPPING` / `LAMBDA_RESPONSE_MAPPING`
    // literals match the L2 defaults so the runtime payload shape is
    // identical to other resolvers.
    const LAMBDA_REQUEST_MAPPING = `{
  "version": "2017-02-28",
  "operation": "Invoke",
  "payload": $util.toJson($context)
}`;
    const LAMBDA_RESPONSE_MAPPING = `$util.toJson($ctx.result)`;

    const governanceUiResolverFn = new lambda.Function(
      this,
      "GovernanceUiResolverFn",
      {
        runtime: NODE_RUNTIME,
        architecture: LAMBDA_ARCHITECTURE,
        handler: "governance-ui-resolver.handler",
        code: lambda.Code.fromAsset("dist/lambda"),
        timeout: cdk.Duration.seconds(30),
        environment: {
          ENVIRONMENT: props.environment,
          GOVERNANCE_LEDGER_TABLE: this.governanceLedgerTable.tableName,
          AUTHORITY_UNITS_TABLE: this.authorityUnitsTable.tableName,
          // Wave 4.A: listCompositionContracts reads the composition
          // contracts table for the authority graph projection. Admin-only
          // path; the resolver throws when unset.
          COMPOSITION_CONTRACTS_TABLE: this.compositionContractsTable.tableName,
          // Wave 4.C: listConstitutionalLayers reads the constitutional
          // layers table for the rule tree page. Admin-only; the resolver
          // throws when unset.
          CONSTITUTIONAL_LAYERS_TABLE: this.constitutionalLayersTable.tableName,
          // Wave 4.D: listCaseLaw reads the case-law table for the
          // precedence timeline page. Admin-only (read-only); the
          // resolver throws when unset. Encode/revoke admin actions ship
          // in Wave 4.D.2 — no write grant in this wave.
          CASE_LAW_TABLE: this.caseLawTable.tableName,
          // Wave 4.E.A: getAuthorityGraphHistorySettings scans the
          // snapshots table to count snapshots within the retention
          // window. Same table is also written by the scheduled
          // governance-graph-snapshot Lambda below.
          GRAPH_SNAPSHOTS_TABLE: this.governanceGraphSnapshotsTable.tableName,
          // Wave 2.E: setGovernanceMode emits a governance.mode.transition
          // EventBridge event via the shared notifier-base helper. The Lambda
          // needs the bus name on the env so the EventBridgeClient targets the
          // correct bus (default fallback is 'default', which would silently
          // drop the audit event on accounts where the agent bus is the only
          // bus the governance rule is subscribed to).
          EVENT_BUS_NAME: props.agentEventBus.eventBusName,
          // Wave 2.B: data-2 + data-3 read from the AgentCore Registry. Only
          // wire REGISTRY_ID / REGISTRY_ENABLED when an actual registry is
          // provisioned; the resolver tolerates an unset REGISTRY_ID by
          // returning UNKNOWN for those checks.
          REGISTRY_ID: registryId,

          REGISTRY_GENERATION,

          REGISTRY_ENABLED: "true",
        },
        logGroup: new logs.LogGroup(this, "GovernanceUiResolverFnLogs", {
          retention: logs.RetentionDays.ONE_WEEK,
          removalPolicy: cdk.RemovalPolicy.DESTROY,
        }),
      },
    );

    // Wave 5.C.1: getTrustPath uses LAMBDA_EXEC_ROLE_ARN as the assumer
    // anchor for hop 1 of the trust chain. Resolved post-construction
    // because the role ARN is a Function attribute. Names of the
    // datastores + integrations tables are passed as env vars so the
    // resolver can read resources by id without re-deriving the table
    // name from the environment string.
    governanceUiResolverFn.addEnvironment(
      "LAMBDA_EXEC_ROLE_ARN",
      governanceUiResolverFn.role!.roleArn,
    );
    governanceUiResolverFn.addEnvironment(
      "DATASTORES_TABLE",
      `citadel-datastores-${props.environment}`,
    );
    governanceUiResolverFn.addEnvironment(
      "INTEGRATIONS_TABLE",
      `citadel-integrations-${props.environment}`,
    );
    // Pass 2 (design §4, decision f1cbd5ef): getDecisionTrace's
    // findings->execution pivot by runId needs read access to the
    // executions table. Optional wiring mirrors the existing
    // `props.executionsTable &&` guard pattern used elsewhere in this
    // stack (e.g. stepRunnerFunction) — the resolver itself already
    // degrades to `linkedExecutionId: null` when EXECUTIONS_TABLE is
    // unset, so this is additive, not a hard dependency.
    if (props.executionsTable) {
      governanceUiResolverFn.addEnvironment(
        "EXECUTIONS_TABLE",
        props.executionsTable.tableName,
      );
      props.executionsTable.grantReadData(governanceUiResolverFn);
    }

    this.governanceLedgerTable.grantReadData(governanceUiResolverFn);
    // Wave 2.A: data-1 readiness check scans the authority units table.
    this.authorityUnitsTable.grantReadData(governanceUiResolverFn);
    // Wave 4.A: listCompositionContracts scans the composition contracts
    // table. Read-only — the resolver only ever calls Scan on this table.
    this.compositionContractsTable.grantReadData(governanceUiResolverFn);
    // Wave 4.C: listConstitutionalLayers scans the constitutional layers
    // table. Read-only — the resolver only ever calls Scan on this table.
    this.constitutionalLayersTable.grantReadData(governanceUiResolverFn);
    // Wave 4.C.2: addConstitutionalRule / updateConstitutionalRule /
    // deleteConstitutionalRule write the new rules JSON list back via
    // PutItem (we read the row then overwrite with the new rules).
    // GetItem is also required (pre-write reconnaissance + final
    // re-projection). Scoped to the same table only.
    governanceUiResolverFn.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          "dynamodb:GetItem",
          "dynamodb:PutItem",
          "dynamodb:UpdateItem",
        ],
        resources: [this.constitutionalLayersTable.tableArn],
      }),
    );
    // Wave 4.D: listCaseLaw scans the case-law table. Read-only —
    // the resolver only ever calls Scan on this table; encode/revoke
    // admin actions ship in Wave 4.D.2 with their own write grants.
    this.caseLawTable.grantReadData(governanceUiResolverFn);
    // Wave 4.D.2: revokeCaseLaw / unrevokeCaseLaw / updateCaseLawPrecedence
    // mutate the soft-delete + precedence fields via UpdateItem. Scoped
    // to the case-law table only. GetItem is already covered by
    // grantReadData above; only UpdateItem is added here.
    governanceUiResolverFn.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["dynamodb:UpdateItem"],
        resources: [this.caseLawTable.tableArn],
      }),
    );
    // Allow the GSI to be queried as well — grantReadData covers the base
    // table only; index reads need an explicit /index/* resource grant.
    governanceUiResolverFn.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["dynamodb:Query"],
        resources: [`${this.governanceLedgerTable.tableArn}/index/*`],
      }),
    );

    // Wave 4.E.A: getAuthorityGraphHistorySettings scans the snapshots
    // table to count rows within the retention window. Read-only on
    // the snapshots table from the resolver — writes happen exclusively
    // from the scheduled snapshot Lambda.
    //
    // Wave 4.E.B: listAuthorityGraphSnapshots queries the
    // `kind-timestamp-index` GSI to enumerate snapshot summaries; the
    // GSI requires its own /index/* resource grant.
    // getAuthorityGraphSnapshot uses a Query on the base table keyed
    // on the partition key only.
    governanceUiResolverFn.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["dynamodb:Scan", "dynamodb:Query", "dynamodb:GetItem"],
        resources: [
          this.governanceGraphSnapshotsTable.tableArn,
          `${this.governanceGraphSnapshotsTable.tableArn}/index/*`,
        ],
      }),
    );

    // SSM read scope: getReconcilerStatus / governance-flag helper reads,
    // rb-1 readiness check (GetParameter on enforce mode), and rb-2
    // readiness check (GetParameterHistory on enforce mode for transition
    // detection in the last 7 days).
    governanceUiResolverFn.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["ssm:GetParameter", "ssm:GetParameterHistory"],
        resources: [
          `arn:aws:ssm:${this.region}:${this.account}:parameter/citadel/governance/*`,
        ],
      }),
    );

    // Wave 2.E: setGovernanceMode mutates the enforce + effective_at SSM
    // parameters. Scoped to the two exact ARNs (one per parameter) — never
    // wildcarded over /citadel/governance/* because nothing else under that
    // prefix should be writable from this resolver.
    governanceUiResolverFn.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["ssm:PutParameter"],
        resources: [
          `arn:aws:ssm:${this.region}:${this.account}:parameter/citadel/governance/enforce/${props.environment}`,
          `arn:aws:ssm:${this.region}:${this.account}:parameter/citadel/governance/effective_at/${props.environment}`,
          // Wave 4.E.A: updateAuthorityGraphHistorySettings writes the
          // authority-graph-history JSON blob. Scoped to the exact ARN
          // for this env so no other parameter under /citadel/governance/
          // becomes writable.
          `arn:aws:ssm:${this.region}:${this.account}:parameter/citadel/governance/authority-graph-history/${props.environment}`,
        ],
      }),
    );

    // Wave 2.B.2: markReadinessCheckVerified writes operator attestation
    // blobs to /citadel/governance/readiness/manual/<env>/<checkId>. The
    // resolver's allowlist constrains <checkId> to the 6 manual stubs,
    // so the wildcard at the end of the ARN is bounded by code rather
    // than IAM. Nag suppression below documents why the trailing `*` is
    // acceptable here.
    governanceUiResolverFn.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["ssm:PutParameter"],
        resources: [
          `arn:aws:ssm:${this.region}:${this.account}:parameter/citadel/governance/readiness/manual/*`,
        ],
      }),
    );
    NagSuppressions.addResourceSuppressions(
      governanceUiResolverFn.role!,
      [
        {
          id: "AwsSolutions-IAM5",
          reason:
            "ssm:PutParameter on /citadel/governance/readiness/manual/* is " +
            "narrowed in code to a 6-item allowlist of manual checkIds " +
            "(tel-1, tel-2, rb-2, own-1, own-2, own-3) and the four-value " +
            "expiresInDays allowlist; broader IAM scoping would require one " +
            "statement per (env, checkId) pair, which adds complexity without " +
            "reducing blast radius.",
          appliesTo: [
            "Resource::arn:<AWS::Partition>:ssm:<AWS::Region>:<AWS::AccountId>:parameter/citadel/governance/readiness/manual/*",
          ],
        },
      ],
      true,
    );

    // Wave 2.E: setGovernanceMode emits a governance.mode.transition
    // EventBridge event on the agent event bus via the shared
    // emitGovernanceEvent helper. Mirrors the Supervisor / Worker grant
    // pattern (PutEvents on the bus ARN).
    props.agentEventBus.grantPutEventsTo(governanceUiResolverFn);

    // Wave 2.B tel-3: GetMetricStatistics for RegistrySync/SyncFailure
    // over the last 48h. CloudWatch metrics do not support resource-level
    // scoping — the action must be granted on '*'. The metric query is
    // narrowly bound to the RegistrySync namespace and SyncFailure metric
    // in the resolver.
    governanceUiResolverFn.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["cloudwatch:GetMetricStatistics"],
        resources: ["*"],
      }),
    );
    NagSuppressions.addResourceSuppressions(
      governanceUiResolverFn.role!,
      [
        {
          id: "AwsSolutions-IAM5",
          reason:
            "cloudwatch:GetMetricStatistics has no resource-level scoping; " +
            "the resolver narrows the query to namespace=RegistrySync, " +
            "metric=SyncFailure for the tel-3 readiness check.",
          appliesTo: ["Resource::*"],
        },
      ],
      true,
    );

    // Wave 2.B data-2 + data-3: read the AgentCore Registry. Mirrors the
    // Supervisor / Worker grants — never CRUD, just Get + List. Only attach
    // the policy when the registry ARN is provided; in test paths the
    // resolver tolerates UNKNOWN for these two checks.
    if (registryArn) {
      governanceUiResolverFn.addToRolePolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: [
            "agent-registry:GetRegistryRecord",
            "agent-registry:ListRegistryRecords",
          ],
          resources: [registryArn, `${registryArn}/*`],
        }),
      );
    }

    // Cognito AdminGetUser scope for isAdminFromEvent's fallback path.
    // Prefer the precise user-pool ARN when supplied; otherwise fall back
    // to the broader userpool/* path with a TODO so the wiring can be
    // tightened when bin/app.ts always passes the ARN.
    if (props.userPoolArn) {
      governanceUiResolverFn.addToRolePolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ["cognito-idp:AdminGetUser"],
          resources: [props.userPoolArn],
        }),
      );
    } else {
      // TODO(governance-ui): tighten this scope to the BackendStack user pool
      // ARN once bin/app.ts always wires `userPoolArn` into ArbiterStackProps.
      governanceUiResolverFn.addToRolePolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ["cognito-idp:AdminGetUser"],
          resources: [
            `arn:aws:cognito-idp:${this.region}:${this.account}:userpool/*`,
          ],
        }),
      );
    }

    // Wave 5.C.1: getTrustPath inspects the IAM assume chain that the
    // governance UI resolver follows to reach a target resource. Per
    // hop the resolver calls iam:GetRole + iam:GetRolePolicy. Scope is
    // the three citadel scoped-role prefixes plus the Lambda's own
    // execution role ARN — never wildcarded across all roles.
    governanceUiResolverFn.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["iam:GetRole", "iam:GetRolePolicy"],
        resources: [
          `arn:aws:iam::${this.account}:role/citadel-ds-*`,
          `arn:aws:iam::${this.account}:role/citadel-int-*`,
          `arn:aws:iam::${this.account}:role/citadel-agent-*`,
          governanceUiResolverFn.role!.roleArn,
        ],
      }),
    );
    NagSuppressions.addResourceSuppressions(
      governanceUiResolverFn.role!,
      [
        {
          id: "AwsSolutions-IAM5",
          reason:
            "iam:GetRole / iam:GetRolePolicy on citadel-{ds,int,agent}-* " +
            "wildcards a single resourceId suffix per scope, mirroring the " +
            "PolicyManager naming convention. Read-only inspection used by " +
            "the Wave 5.C.1 IAM trust path page; no write actions. The " +
            "fourth resource is the Lambda's own role ARN (exact).",
          appliesTo: [
            "Resource::arn:aws:iam::<AWS::AccountId>:role/citadel-ds-*",
            "Resource::arn:aws:iam::<AWS::AccountId>:role/citadel-int-*",
            "Resource::arn:aws:iam::<AWS::AccountId>:role/citadel-agent-*",
          ],
        },
      ],
      true,
    );

    // Wave 5.C.1: getTrustPath uses sts:GetCallerIdentity to resolve the
    // account id for scoped role ARN construction. Already implicitly
    // allowed via the AWS SDK default, but granted explicitly here so
    // the IAM blast radius is documented next to the other governance
    // UI grants.
    governanceUiResolverFn.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["sts:GetCallerIdentity"],
        resources: ["*"],
      }),
    );
    NagSuppressions.addResourceSuppressions(
      governanceUiResolverFn.role!,
      [
        {
          id: "AwsSolutions-IAM5",
          reason:
            "sts:GetCallerIdentity has no resource-level scoping; it returns " +
            "the caller's own identity and grants no access beyond what is " +
            "already implicitly available to the Lambda execution role.",
          appliesTo: ["Resource::*"],
        },
      ],
      true,
    );

    // Wave 5.C.1: getTrustPath reads the datastores + integrations tables
    // to look up an optional crossAccountRoleArn. Read-only, scoped to the
    // exact table ARNs (and the integrations GSI used by the resolver
    // read path). Audit: neither table is granted on the governance UI
    // resolver in earlier waves.
    governanceUiResolverFn.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["dynamodb:GetItem"],
        resources: [
          `arn:aws:dynamodb:${this.region}:${this.account}:table/citadel-datastores-${props.environment}`,
        ],
      }),
    );
    governanceUiResolverFn.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["dynamodb:Query"],
        resources: [
          `arn:aws:dynamodb:${this.region}:${this.account}:table/citadel-integrations-${props.environment}`,
          `arn:aws:dynamodb:${this.region}:${this.account}:table/citadel-integrations-${props.environment}/index/IntegrationIdIndex`,
        ],
      }),
    );

    // Only attach the AppSync data source + resolvers when an API is
    // actually wired. Existing arbiter-stack-*.test.ts paths construct the
    // stack without an API, and that should remain a valid synthesis.
    if (props.appSyncApi) {
      // ============================================================
      // Approval-required tool gating (finding c947aa77) — decideToolApproval
      // ============================================================
      // A dedicated resolver Lambda + data source for the ONE Mutation field
      // that PRE-GRANTS a single-use tool approval into GOVERNANCE_LEDGER_TABLE
      // (write-once conditional PutItem via tool-approval-grant-writer.ts).
      // Homed in THIS stack because the ledger table lives here; wired to the
      // BackendStack-owned API by apiId string token (same one-way-dependency
      // technique as the governance UI resolver above — no stack cycle).
      const toolApprovalResolverFn = new lambda.Function(
        this,
        "ToolApprovalResolverFn",
        {
          runtime: NODE_RUNTIME,
          architecture: LAMBDA_ARCHITECTURE,
          handler: "tool-approval-resolver.handler",
          code: lambda.Code.fromAsset("dist/lambda"),
          timeout: cdk.Duration.seconds(30),
          environment: {
            ENVIRONMENT: props.environment,
            GOVERNANCE_LEDGER_TABLE: this.governanceLedgerTable.tableName,
            // Row TTL: the LEDGER_RETENTION_DAYS setting (CIT-649).
            ...ledgerRetentionEnv(),
            // extractOrgFromEvent prefers the `custom:organization` JWT claim;
            // USER_POOL_ID enables the AdminGetUser fallback during the token-
            // refresh transition window. Derived from the pool ARN when wired.
            ...(props.userPoolArn && {
              USER_POOL_ID: cdk.Fn.select(
                1,
                cdk.Fn.split("/", props.userPoolArn),
              ),
            }),
          },
          logGroup: new logs.LogGroup(this, "ToolApprovalResolverFnLogs", {
            retention: logs.RetentionDays.ONE_WEEK,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
          }),
        },
      );
      // Least privilege: the resolver only WRITES the write-once grant row
      // (conditional attribute_not_exists PutItem). No Get/Update/Delete/
      // Query/Scan, no wildcard — the worker (not this resolver) reads/consumes.
      toolApprovalResolverFn.addToRolePolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ["dynamodb:PutItem"],
          resources: [this.governanceLedgerTable.tableArn],
        }),
      );
      // Cognito AdminGetUser for the org-claim fallback (mirror the governance
      // UI resolver's scoping: precise ARN when supplied, else userpool/*).
      toolApprovalResolverFn.addToRolePolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ["cognito-idp:AdminGetUser"],
          resources: [
            props.userPoolArn ??
              `arn:aws:cognito-idp:${this.region}:${this.account}:userpool/*`,
          ],
        }),
      );

      const toolApprovalDataSourceRole = new iam.Role(
        this,
        "ToolApprovalDataSourceRole",
        { assumedBy: new iam.ServicePrincipal("appsync.amazonaws.com") },
      );
      toolApprovalResolverFn.grantInvoke(toolApprovalDataSourceRole);

      const toolApprovalLambdaDataSource = new appsyncCfn.CfnDataSource(
        this,
        "ToolApprovalLambdaDataSource",
        {
          apiId: props.appSyncApi.apiId,
          name: "ToolApprovalLambdaDataSource",
          type: "AWS_LAMBDA",
          serviceRoleArn: toolApprovalDataSourceRole.roleArn,
          lambdaConfig: {
            lambdaFunctionArn: toolApprovalResolverFn.functionArn,
          },
        },
      );

      const decideToolApprovalResolver = new appsyncCfn.CfnResolver(
        this,
        "ToolApproval_decideToolApproval_Resolver",
        {
          apiId: props.appSyncApi.apiId,
          typeName: "Mutation",
          fieldName: "decideToolApproval",
          dataSourceName: toolApprovalLambdaDataSource.attrName,
          requestMappingTemplate: LAMBDA_REQUEST_MAPPING,
          responseMappingTemplate: LAMBDA_RESPONSE_MAPPING,
        },
      );
      decideToolApprovalResolver.addResourceDependency(
        toolApprovalLambdaDataSource,
      );

      // ============================================================
      // Approval policy admin API (CIT-031) — list / put / delete
      // ============================================================
      // The ONE writer of the approval policies table. A dedicated Lambda
      // rather than a grant on GovernanceUiResolverFn, so the large governance
      // UI function's role does not widen and a compromise of either does not
      // reach the other's tables. The worker (declared above) keeps a
      // read-only grant, so a worker cannot loosen the rules that bind it.
      // Role gate (decision d13e33a0 D4: admin writes, architect reads) and
      // the org check are in the handler; the schema directives are
      // defence-in-depth. Homed in this stack because both tables live here.
      const approvalPolicyResolverFn = new lambda.Function(
        this,
        "ApprovalPolicyResolverFn",
        {
          runtime: NODE_RUNTIME,
          architecture: LAMBDA_ARCHITECTURE,
          handler: "approval-policy-resolver.handler",
          code: lambda.Code.fromAsset("dist/lambda"),
          timeout: cdk.Duration.seconds(30),
          environment: {
            ENVIRONMENT: props.environment,
            APPROVAL_POLICIES_TABLE: approvalPoliciesTable.tableName,
            // writeAuditRow appends one ledger row per policy change.
            GOVERNANCE_LEDGER_TABLE: this.governanceLedgerTable.tableName,
            // Row TTL: the LEDGER_RETENTION_DAYS setting (CIT-649).
            ...ledgerRetentionEnv(),
          },
          logGroup: new logs.LogGroup(this, "ApprovalPolicyResolverFnLogs", {
            retention: logs.RetentionDays.ONE_WEEK,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
          }),
        },
      );
      // Explicit statements, deliberately NOT grantReadWriteData (which adds
      // Scan, UpdateItem and the batch actions). Get/Query read one org's rows
      // by key (the table has no index); Put/Delete are the conditional,
      // version-checked writes. No wildcard, no /index/* ARN.
      approvalPolicyResolverFn.addToRolePolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: [
            "dynamodb:GetItem",
            "dynamodb:Query",
            "dynamodb:PutItem",
            "dynamodb:DeleteItem",
          ],
          resources: [approvalPoliciesTable.tableArn],
        }),
      );
      // Append-only audit: PutItem on the ledger and nothing else.
      approvalPolicyResolverFn.addToRolePolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ["dynamodb:PutItem"],
          resources: [this.governanceLedgerTable.tableArn],
        }),
      );

      const approvalPolicyDataSourceRole = new iam.Role(
        this,
        "ApprovalPolicyDataSourceRole",
        { assumedBy: new iam.ServicePrincipal("appsync.amazonaws.com") },
      );
      approvalPolicyResolverFn.grantInvoke(approvalPolicyDataSourceRole);

      const approvalPolicyLambdaDataSource = new appsyncCfn.CfnDataSource(
        this,
        "ApprovalPolicyLambdaDataSource",
        {
          apiId: props.appSyncApi.apiId,
          name: "ApprovalPolicyLambdaDataSource",
          type: "AWS_LAMBDA",
          serviceRoleArn: approvalPolicyDataSourceRole.roleArn,
          lambdaConfig: {
            lambdaFunctionArn: approvalPolicyResolverFn.functionArn,
          },
        },
      );

      const approvalPolicyFields: ReadonlyArray<readonly [string, string]> = [
        ["Query", "listApprovalPolicies"],
        ["Mutation", "putApprovalPolicy"],
        ["Mutation", "deleteApprovalPolicy"],
      ];
      for (const [typeName, fieldName] of approvalPolicyFields) {
        const resolver = new appsyncCfn.CfnResolver(
          this,
          `ApprovalPolicy_${fieldName}_Resolver`,
          {
            apiId: props.appSyncApi.apiId,
            typeName,
            fieldName,
            dataSourceName: approvalPolicyLambdaDataSource.attrName,
            requestMappingTemplate: LAMBDA_REQUEST_MAPPING,
            responseMappingTemplate: LAMBDA_RESPONSE_MAPPING,
          },
        );
        resolver.addResourceDependency(approvalPolicyLambdaDataSource);
      }

      const governanceUiDataSourceRole = new iam.Role(
        this,
        "GovernanceUiDataSourceRole",
        {
          assumedBy: new iam.ServicePrincipal("appsync.amazonaws.com"),
        },
      );
      governanceUiResolverFn.grantInvoke(governanceUiDataSourceRole);

      const governanceUiLambdaDataSource = new appsyncCfn.CfnDataSource(
        this,
        "GovernanceUiLambdaDataSource",
        {
          apiId: props.appSyncApi.apiId,
          name: "GovernanceUiLambdaDataSource",
          type: "AWS_LAMBDA",
          serviceRoleArn: governanceUiDataSourceRole.roleArn,
          lambdaConfig: {
            lambdaFunctionArn: governanceUiResolverFn.functionArn,
          },
        },
      );

      const governanceUiResolverFields = [
        "getGovernanceMode",
        "listGovernanceFindings",
        "getGovernanceFinding",
        "getReconcilerStatus",
        "getRolloutReadiness",
        "getMismatchHeatmap",
        "getEscalationMetricSeries",
        // Wave 3.B: 10th resolver — `getDecisionTrace` on the Query type.
        // Same Lambda + data source as the other reads. The resolver
        // composes a finding's reason / scope / contract fields into the
        // engine's 8-step pipeline state for the tracer page.
        "getDecisionTrace",
        // Wave 4.A: 11th + 12th resolvers — `listAuthorityUnits` and
        // `listCompositionContracts` on the Query type. Read-only
        // projections of the authority graph, admin-only via the resolver
        // dispatch (defence in depth on top of the AppSync auth layer).
        "listAuthorityUnits",
        "listCompositionContracts",
        // Wave 4.B: 13th resolver — `getRevokeImpact` on the Query type.
        // Blast-radius approximation that scans the governance ledger
        // for permit findings where the supplied unitId was the matched
        // scope. No new IAM (already has Scan on the ledger). Admin-only
        // via the resolver dispatch.
        "getRevokeImpact",
        // Wave 4.C: 14th + 15th resolvers — `listConstitutionalLayers`
        // and `getConstitutionalRuleStats` on the Query type. Read-only
        // projection of the constitutional rule tree + per-rule
        // override statistics. Admin-only via the resolver dispatch.
        "listConstitutionalLayers",
        "getConstitutionalRuleStats",
        // Wave 4.D: 16th resolver — `listCaseLaw` on the Query type.
        // Read-only projection of the case-law timeline. Admin-only
        // via the resolver dispatch. Encode/revoke admin actions ship
        // in Wave 4.D.2 as additional Mutation-typed resolvers.
        "listCaseLaw",
      ];
      for (const fieldName of governanceUiResolverFields) {
        const resolver = new appsyncCfn.CfnResolver(
          this,
          `GovernanceUi_${fieldName}_Resolver`,
          {
            apiId: props.appSyncApi.apiId,
            typeName: "Query",
            fieldName,
            dataSourceName: governanceUiLambdaDataSource.attrName,
            requestMappingTemplate: LAMBDA_REQUEST_MAPPING,
            responseMappingTemplate: LAMBDA_RESPONSE_MAPPING,
          },
        );
        resolver.addResourceDependency(governanceUiLambdaDataSource);
      }

      // Wave 2.E: 8th resolver — `setGovernanceMode` on the Mutation type.
      // Mirrors the 7 query resolvers' shape with typeName flipped to
      // 'Mutation'. Kept as a separate CfnResolver entry rather than
      // expanding the loop because this is the only Mutation-typed
      // resolver wired by the governance UI Lambda; bundling it into the
      // generic loop above would force a typeName branch for one entry.
      const setGovernanceModeResolver = new appsyncCfn.CfnResolver(
        this,
        "GovernanceUi_setGovernanceMode_Resolver",
        {
          apiId: props.appSyncApi.apiId,
          typeName: "Mutation",
          fieldName: "setGovernanceMode",
          dataSourceName: governanceUiLambdaDataSource.attrName,
          requestMappingTemplate: LAMBDA_REQUEST_MAPPING,
          responseMappingTemplate: LAMBDA_RESPONSE_MAPPING,
        },
      );
      setGovernanceModeResolver.addResourceDependency(
        governanceUiLambdaDataSource,
      );

      // Wave 2.B.2: 9th resolver — `markReadinessCheckVerified` on the
      // Mutation type. Same Lambda data source as the queries because the
      // verification write piggybacks on the existing governance UI
      // resolver dispatch.
      const markReadinessCheckVerifiedResolver = new appsyncCfn.CfnResolver(
        this,
        "GovernanceUi_markReadinessCheckVerified_Resolver",
        {
          apiId: props.appSyncApi.apiId,
          typeName: "Mutation",
          fieldName: "markReadinessCheckVerified",
          dataSourceName: governanceUiLambdaDataSource.attrName,
          requestMappingTemplate: LAMBDA_REQUEST_MAPPING,
          responseMappingTemplate: LAMBDA_RESPONSE_MAPPING,
        },
      );
      markReadinessCheckVerifiedResolver.addResourceDependency(
        governanceUiLambdaDataSource,
      );

      // Wave 3.C: 10th resolver — `publishGovernanceFinding` on the
      // Mutation type. The mutation is `@aws_iam` only; the resolver
      // performs an additional defence-in-depth identity check and
      // returns the input as-is so the @aws_subscribe-driven
      // `onGovernanceFinding` subscription receives the right shape.
      const publishGovernanceFindingResolver = new appsyncCfn.CfnResolver(
        this,
        "GovernanceUi_publishGovernanceFinding_Resolver",
        {
          apiId: props.appSyncApi.apiId,
          typeName: "Mutation",
          fieldName: "publishGovernanceFinding",
          dataSourceName: governanceUiLambdaDataSource.attrName,
          requestMappingTemplate: LAMBDA_REQUEST_MAPPING,
          responseMappingTemplate: LAMBDA_RESPONSE_MAPPING,
        },
      );
      publishGovernanceFindingResolver.addResourceDependency(
        governanceUiLambdaDataSource,
      );

      // Wave 4.C.2: 11th, 12th, 13th Mutation-typed resolvers —
      // `addConstitutionalRule`, `updateConstitutionalRule`,
      // `deleteConstitutionalRule`. All three pipe through the same
      // governance UI Lambda data source; admin gating + the
      // acknowledgement check happen inside the resolver dispatch.
      const constitutionalRuleMutationFields: ReadonlyArray<string> = [
        "addConstitutionalRule",
        "updateConstitutionalRule",
        "deleteConstitutionalRule",
      ];
      for (const fieldName of constitutionalRuleMutationFields) {
        const resolver = new appsyncCfn.CfnResolver(
          this,
          `GovernanceUi_${fieldName}_Resolver`,
          {
            apiId: props.appSyncApi.apiId,
            typeName: "Mutation",
            fieldName,
            dataSourceName: governanceUiLambdaDataSource.attrName,
            requestMappingTemplate: LAMBDA_REQUEST_MAPPING,
            responseMappingTemplate: LAMBDA_RESPONSE_MAPPING,
          },
        );
        resolver.addResourceDependency(governanceUiLambdaDataSource);
      }

      // Wave 4.D.2: 14th, 15th, 16th Mutation-typed resolvers —
      // `revokeCaseLaw`, `unrevokeCaseLaw`, `updateCaseLawPrecedence`.
      // Same pattern as the constitutional rule editor: admin gating +
      // the verbatim acknowledgement check happen inside the resolver
      // dispatch. Each mutation is idempotent (revoke on an already-
      // revoked row no-ops with emittedEventDetailType=null).
      const caseLawMutationFields: ReadonlyArray<string> = [
        "revokeCaseLaw",
        "unrevokeCaseLaw",
        "updateCaseLawPrecedence",
      ];
      for (const fieldName of caseLawMutationFields) {
        const resolver = new appsyncCfn.CfnResolver(
          this,
          `GovernanceUi_${fieldName}_Resolver`,
          {
            apiId: props.appSyncApi.apiId,
            typeName: "Mutation",
            fieldName,
            dataSourceName: governanceUiLambdaDataSource.attrName,
            requestMappingTemplate: LAMBDA_REQUEST_MAPPING,
            responseMappingTemplate: LAMBDA_RESPONSE_MAPPING,
          },
        );
        resolver.addResourceDependency(governanceUiLambdaDataSource);
      }

      // Wave 4.E.A: 17th Query-typed resolver — `getAuthorityGraphHistorySettings`
      // (admin-only). Reads the SSM-backed settings + counts snapshots
      // within the retention window. Same Lambda data source as the
      // other governance UI reads.
      const getAuthorityGraphHistorySettingsResolver =
        new appsyncCfn.CfnResolver(
          this,
          "GovernanceUi_getAuthorityGraphHistorySettings_Resolver",
          {
            apiId: props.appSyncApi.apiId,
            typeName: "Query",
            fieldName: "getAuthorityGraphHistorySettings",
            dataSourceName: governanceUiLambdaDataSource.attrName,
            requestMappingTemplate: LAMBDA_REQUEST_MAPPING,
            responseMappingTemplate: LAMBDA_RESPONSE_MAPPING,
          },
        );
      getAuthorityGraphHistorySettingsResolver.addResourceDependency(
        governanceUiLambdaDataSource,
      );

      // Wave 4.E.B: 18th + 19th Query-typed resolvers (admin-only) —
      // `listAuthorityGraphSnapshots` and `getAuthorityGraphSnapshot`.
      // Back the time scrubber on the governance Graph page; both are
      // read-only and pipe through the same governance UI Lambda data
      // source.
      const wave4EbQueryFields: ReadonlyArray<string> = [
        "listAuthorityGraphSnapshots",
        "getAuthorityGraphSnapshot",
      ];
      for (const fieldName of wave4EbQueryFields) {
        const resolver = new appsyncCfn.CfnResolver(
          this,
          `GovernanceUi_${fieldName}_Resolver`,
          {
            apiId: props.appSyncApi.apiId,
            typeName: "Query",
            fieldName,
            dataSourceName: governanceUiLambdaDataSource.attrName,
            requestMappingTemplate: LAMBDA_REQUEST_MAPPING,
            responseMappingTemplate: LAMBDA_RESPONSE_MAPPING,
          },
        );
        resolver.addResourceDependency(governanceUiLambdaDataSource);
      }

      // Wave 4.E.A: 17th Mutation-typed resolver —
      // `updateAuthorityGraphHistorySettings` (admin-only). Writes the
      // SSM blob and emits a governance.authority-graph-history.config.changed
      // audit event (best-effort).
      const updateAuthorityGraphHistorySettingsResolver =
        new appsyncCfn.CfnResolver(
          this,
          "GovernanceUi_updateAuthorityGraphHistorySettings_Resolver",
          {
            apiId: props.appSyncApi.apiId,
            typeName: "Mutation",
            fieldName: "updateAuthorityGraphHistorySettings",
            dataSourceName: governanceUiLambdaDataSource.attrName,
            requestMappingTemplate: LAMBDA_REQUEST_MAPPING,
            responseMappingTemplate: LAMBDA_RESPONSE_MAPPING,
          },
        );
      updateAuthorityGraphHistorySettingsResolver.addResourceDependency(
        governanceUiLambdaDataSource,
      );

      // Wave 5.A: 27th Query-typed resolver — `getD4RetrospectiveReport`
      // (admin-only). Ports `arbiter/governance/d4_retrospective.py` to
      // an on-demand AppSync read with a 5-minute in-process cache.
      // Same Lambda + data source as the other governance UI reads;
      // no new IAM (the resolver Scans the existing governance ledger).
      const getD4RetrospectiveReportResolver = new appsyncCfn.CfnResolver(
        this,
        "GovernanceUi_getD4RetrospectiveReport_Resolver",
        {
          apiId: props.appSyncApi.apiId,
          typeName: "Query",
          fieldName: "getD4RetrospectiveReport",
          dataSourceName: governanceUiLambdaDataSource.attrName,
          requestMappingTemplate: LAMBDA_REQUEST_MAPPING,
          responseMappingTemplate: LAMBDA_RESPONSE_MAPPING,
        },
      );
      getD4RetrospectiveReportResolver.addResourceDependency(
        governanceUiLambdaDataSource,
      );

      // Wave 5.C.1: 28th Query-typed resolver — `getTrustPath`
      // (admin-only). Computes the IAM assume chain (Lambda exec role
      // → optional cross-account role → scoped role) for a target
      // resource (datastore / integration / agent). Same Lambda + data
      // source as the other governance UI reads; the IAM Get* + STS
      // grants are attached to the Lambda role above.
      const getTrustPathResolver = new appsyncCfn.CfnResolver(
        this,
        "GovernanceUi_getTrustPath_Resolver",
        {
          apiId: props.appSyncApi.apiId,
          typeName: "Query",
          fieldName: "getTrustPath",
          dataSourceName: governanceUiLambdaDataSource.attrName,
          requestMappingTemplate: LAMBDA_REQUEST_MAPPING,
          responseMappingTemplate: LAMBDA_RESPONSE_MAPPING,
        },
      );
      getTrustPathResolver.addResourceDependency(governanceUiLambdaDataSource);

      // Wave 5.C.1: 29th Query-typed resolver — `getResourceIamDrift`
      // (admin-only). Compares the recorded baseline IAM trust/policy
      // posture against the live IAM state for a target resource and
      // returns the diff. Same Lambda + data source as the other
      // governance UI reads; reuses the IAM Get* grants attached to
      // the Lambda role above.
      const getResourceIamDriftResolver = new appsyncCfn.CfnResolver(
        this,
        "GovernanceUi_getResourceIamDrift_Resolver",
        {
          apiId: props.appSyncApi.apiId,
          typeName: "Query",
          fieldName: "getResourceIamDrift",
          dataSourceName: governanceUiLambdaDataSource.attrName,
          requestMappingTemplate: LAMBDA_REQUEST_MAPPING,
          responseMappingTemplate: LAMBDA_RESPONSE_MAPPING,
        },
      );
      getResourceIamDriftResolver.addResourceDependency(
        governanceUiLambdaDataSource,
      );
    }

    // ============================================================
    // Wave 4.E.A — authority graph history (snapshot infrastructure)
    // ============================================================
    //
    // Default OFF. Operators opt in via the settings card on the
    // governance Graph page. The SSM parameter below is provisioned
    // with the safe-default JSON so the read path always finds a
    // well-formed value; the resolver still tolerates a missing
    // parameter by returning the same defaults inline. The scheduled
    // Lambda (see below) reads this parameter and either skips early
    // (`enabled: false`) or scans the four authority source tables
    // and writes a snapshot row.
    //
    // The snapshots table uses RemovalPolicy.DESTROY because snapshots
    // are reproducible from the source tables — RETAIN here would
    // orphan storage that has no off-stack restore value. TTL via
    // `expiresAt` enforces the operator-selected retention window.

    new ssm.StringParameter(this, "AuthorityGraphHistorySettingsParam", {
      parameterName: `/citadel/governance/authority-graph-history/${props.environment}`,
      stringValue: '{"enabled":false,"retentionDays":30,"captureMode":"daily"}',
      description:
        "Authority graph history settings (Wave 4.E.A). Default OFF. " +
        "JSON shape: {enabled, retentionDays, captureMode}.",
    });

    const governanceGraphSnapshotFn = new lambda.Function(
      this,
      "GovernanceGraphSnapshotFn",
      {
        runtime: NODE_RUNTIME,
        architecture: LAMBDA_ARCHITECTURE,
        handler: "governance-graph-snapshot.handler",
        code: lambda.Code.fromAsset("dist/lambda"),
        timeout: cdk.Duration.minutes(5),
        memorySize: 512,
        environment: {
          ENVIRONMENT: props.environment,
          AUTHORITY_GRAPH_HISTORY_PARAM: `/citadel/governance/authority-graph-history/${props.environment}`,
          AUTHORITY_UNITS_TABLE: this.authorityUnitsTable.tableName,
          COMPOSITION_CONTRACTS_TABLE: this.compositionContractsTable.tableName,
          CONSTITUTIONAL_LAYERS_TABLE: this.constitutionalLayersTable.tableName,
          CASE_LAW_TABLE: this.caseLawTable.tableName,
          GRAPH_SNAPSHOTS_TABLE: this.governanceGraphSnapshotsTable.tableName,
        },
        logGroup: new logs.LogGroup(this, "GovernanceGraphSnapshotFnLogs", {
          retention: logs.RetentionDays.ONE_WEEK,
          removalPolicy: cdk.RemovalPolicy.DESTROY,
        }),
        deadLetterQueueEnabled: true,
        deadLetterQueue: arbiterAsyncDlq,
      },
    );

    // SSM read scope — single exact ARN.
    governanceGraphSnapshotFn.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["ssm:GetParameter"],
        resources: [
          `arn:aws:ssm:${this.region}:${this.account}:parameter/citadel/governance/authority-graph-history/${props.environment}`,
        ],
      }),
    );

    // DDB scans on the four source tables — read-only.
    this.authorityUnitsTable.grantReadData(governanceGraphSnapshotFn);
    this.compositionContractsTable.grantReadData(governanceGraphSnapshotFn);
    this.constitutionalLayersTable.grantReadData(governanceGraphSnapshotFn);
    this.caseLawTable.grantReadData(governanceGraphSnapshotFn);

    // DDB write on the snapshots table.
    this.governanceGraphSnapshotsTable.grantWriteData(
      governanceGraphSnapshotFn,
    );

    // CloudWatch metrics — the handler writes only the
    // Citadel/Governance/GraphSnapshot namespace
    // (src/lambda/governance-graph-snapshot.ts). PutMetricData has no
    // resource-level scoping, so Resource must be "*"; the
    // cloudwatch:namespace condition narrows the grant to that namespace.
    governanceGraphSnapshotFn.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["cloudwatch:PutMetricData"],
        resources: ["*"],
        conditions: {
          StringEquals: {
            "cloudwatch:namespace": ["Citadel/Governance/GraphSnapshot"],
          },
        },
      }),
    );
    NagSuppressions.addResourceSuppressions(
      governanceGraphSnapshotFn.role!,
      [
        {
          id: "AwsSolutions-IAM5",
          reason:
            "cloudwatch:PutMetricData has no resource-level scoping, so " +
            "Resource must be *; the statement is narrowed by a " +
            "cloudwatch:namespace StringEquals condition to " +
            "Citadel/Governance/GraphSnapshot, the only namespace the " +
            "governance-graph-snapshot Lambda writes.",
          appliesTo: ["Resource::*"],
        },
      ],
      true,
    );

    // EventBridge schedule rule firing daily at 03:00 UTC. Same
    // schedule pattern as governance-mode-refresher (event-driven), but
    // here we use a cron expression because there's no triggering event
    // — the snapshot is intrinsically time-based.
    const governanceGraphSnapshotSchedule = new events.Rule(
      this,
      "GovernanceGraphSnapshotSchedule",
      {
        ruleName: `citadel-governance-graph-snapshot-${props.environment}`,
        description:
          "Triggers the governance-graph-snapshot Lambda daily at 03:00 UTC (Wave 4.E.A).",
        schedule: events.Schedule.cron({ hour: "3", minute: "0" }),
      },
    );
    governanceGraphSnapshotSchedule.addTarget(
      new targets.LambdaFunction(governanceGraphSnapshotFn),
    );

    // ============================================================
    // Capability brokers (CIT-783 framework, CIT-785 cap-http)
    // ============================================================
    //
    // One counters table for every broker, and the HTTP broker
    // citadel-cap-http-<env> behind an AWS_IAM function URL. The framework role
    // holds Query on IntegrationIdIndex, UpdateItem on the counters table and
    // PutItem on the ledger table, and nothing else. The HTTP broker adds one
    // grant: it reads the credential of an endpoint, and only a secret named
    // /citadel/integrations/<org>/cap-http/<name>. The organisation segment
    // cannot be pinned in IAM (one role serves every organisation), so the
    // handler pins it to the caller's own organisation before it asks
    // (src/capabilities/http/endpoints.ts). The stack sits here, not in the
    // backend stack: the backend template is removals-only under the split
    // gates, and this stack already owns the ledger table the brokers write.
    const capabilityCounters = new CapabilityCountersTable(
      this,
      "CapabilityCounters",
      { environment: props.environment },
    );
    new DocparseCapability(this, "CapDocparse", {
      environment: props.environment,
      arbiterRoot: ARBITER_ROOT,
      countersTable: capabilityCounters.table,
    });
    // CIT-786: the mail broker; with no CAP_MAIL_FROM_ADDRESS it holds no SES grant.
    new CapMailBroker(this, "CapMailBroker", {
      environment: props.environment,
      code: lambda.Code.fromAsset("dist/lambda"),
      countersTable: capabilityCounters.table,
      alarmTopic: operationalAlarmTopic,
      from: process.env.CAP_MAIL_FROM_ADDRESS,
    });
    const capHttpBroker = new CapabilityBroker(this, "CapHttpBroker", {
      environment: props.environment,
      capability: HTTP_CAPABILITY,
      code: lambda.Code.fromAsset("dist/lambda"),
      handler: "cap-http-broker.handler",
      countersTable: capabilityCounters.table,
      integrationsTableName: `citadel-integrations-${props.environment}`,
      governanceLedgerTableName: `citadel-governance-ledger-${props.environment}`,
    });
    // The handler pins a registered secret to this account and region.
    capHttpBroker.function.addEnvironment("ACCOUNT_ID", this.account);
    capHttpBroker.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["secretsmanager:GetSecretValue"],
        resources: [
          `arn:aws:secretsmanager:${this.region}:${this.account}:secret:/citadel/integrations/*/cap-http/*`,
        ],
      }),
    );
    new cdk.CfnOutput(this, "CapHttpBrokerUrl", {
      value: capHttpBroker.functionUrl.url,
      description:
        "Function URL of the cap-http broker (AWS_IAM; reach it by assuming the citadel-int-<id> role of an AWS_LAMBDA integration that names this function).",
    });

    // CIT-788: the MCP broker citadel-cap-mcp-<env>. An agent reaches a
    // customer-run MCP server (an IMAP mail server, say) through it: the agent
    // names a registered endpoint and one of its listed tools, and the broker
    // holds the credential. Its one extra grant is the same shape as cap-http's,
    // on a path of its own, so neither broker can read the other's secrets.
    const capMcpBroker = new CapabilityBroker(this, "CapMcpBroker", {
      environment: props.environment,
      capability: MCP_CAPABILITY,
      code: lambda.Code.fromAsset("dist/lambda"),
      handler: "cap-mcp-broker.handler",
      countersTable: capabilityCounters.table,
      integrationsTableName: `citadel-integrations-${props.environment}`,
      governanceLedgerTableName: `citadel-governance-ledger-${props.environment}`,
    });
    // The handler pins a registered secret to this account and region.
    capMcpBroker.function.addEnvironment("ACCOUNT_ID", this.account);
    capMcpBroker.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["secretsmanager:GetSecretValue"],
        resources: [
          `arn:aws:secretsmanager:${this.region}:${this.account}:secret:/citadel/integrations/*/cap-mcp/*`,
        ],
      }),
    );
    new cdk.CfnOutput(this, "CapMcpBrokerUrl", {
      value: capMcpBroker.functionUrl.url,
      description:
        "Function URL of the cap-mcp broker (AWS_IAM; reach it by assuming the citadel-int-<id> role of an AWS_LAMBDA integration that names this function).",
    });

    // ============================================================
    // Wave 4.E.A.2 — on-change snapshot Lambda (DDB streams → snapshot)
    // ============================================================
    //
    // Mirrors the scheduled GovernanceGraphSnapshotFn body but is
    // triggered by DynamoDB streams on the four authority source
    // tables (authorityUnits, compositionContracts, caseLaw,
    // constitutionalLayers) so a fresh snapshot row appears whenever
    // the authority graph mutates between the daily 03:00 UTC cron
    // runs. The scheduled Lambda continues to act as the
    // backfill/reconciliation path; this Lambda is purely the
    // change-driven path.
    //
    // Memory is 256MB (heavier than the 128MB fanout because the
    // handler runs four DynamoDB scans per invocation, lighter than
    // the 5-min schedule's 512MB because we don't backfill the full
    // history on each invocation). Timeout 1 minute is the upper
    // bound for four small scans.
    //
    // Filter criteria narrow the trigger to data-changing events
    // (INSERT / MODIFY / REMOVE). DynamoDB streams have no other
    // eventName values today, but explicit filtering future-proofs
    // against new event types and keeps the Lambda's invocation
    // count tied to actual graph mutations.

    const governanceGraphSnapshotOnChangeDLQ = new Queue(
      this,
      "GovernanceGraphSnapshotOnChangeDLQ",
      {
        queueName: `citadel-governance-graph-snapshot-on-change-dlq-${props.environment}`,
        retentionPeriod: cdk.Duration.days(14),
        encryption: cdk.aws_sqs.QueueEncryption.SQS_MANAGED,
        enforceSSL: true,
      },
    );
    // The DLQ is itself the dead-letter target for the four
    // EventSourceMappings; a DLQ for a DLQ would loop on its own
    // failures (same pattern as governanceFindingFanoutDLQ).
    NagSuppressions.addResourceSuppressions(
      governanceGraphSnapshotOnChangeDLQ,
      [
        {
          id: "AwsSolutions-SQS3",
          reason:
            "This queue IS the dead-letter destination for the " +
            "governance-graph-snapshot-on-change DDB stream " +
            "EventSourceMappings (one per authority source table). " +
            "A DLQ for a DLQ would loop on its own failures.",
        },
      ],
    );

    this.governanceGraphSnapshotOnChangeFn = new lambda.Function(
      this,
      "GovernanceGraphSnapshotOnChangeFn",
      {
        functionName: `citadel-governance-graph-snapshot-on-change-${props.environment}`,
        runtime: NODE_RUNTIME,
        architecture: LAMBDA_ARCHITECTURE,
        handler: "governance-graph-snapshot-on-change.handler",
        code: lambda.Code.fromAsset("dist/lambda"),
        timeout: cdk.Duration.minutes(1),
        memorySize: 256,
        environment: {
          ENVIRONMENT: props.environment,
          GRAPH_SNAPSHOTS_TABLE: this.governanceGraphSnapshotsTable.tableName,
          AUTHORITY_UNITS_TABLE: this.authorityUnitsTable.tableName,
          COMPOSITION_CONTRACTS_TABLE: this.compositionContractsTable.tableName,
          CONSTITUTIONAL_LAYERS_TABLE: this.constitutionalLayersTable.tableName,
          CASE_LAW_TABLE: this.caseLawTable.tableName,
        },
        logGroup: new logs.LogGroup(
          this,
          "GovernanceGraphSnapshotOnChangeFnLogs",
          {
            retention: logs.RetentionDays.ONE_WEEK,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
          },
        ),
      },
    );
    const governanceGraphSnapshotOnChangeFn =
      this.governanceGraphSnapshotOnChangeFn;

    // SSM read scope — single exact ARN, mirrors the scheduled Lambda.
    governanceGraphSnapshotOnChangeFn.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["ssm:GetParameter"],
        resources: [
          `arn:aws:ssm:${this.region}:${this.account}:parameter/citadel/governance/authority-graph-history/${props.environment}`,
        ],
      }),
    );

    // DDB scans on the four source tables — read-only.
    this.authorityUnitsTable.grantReadData(governanceGraphSnapshotOnChangeFn);
    this.compositionContractsTable.grantReadData(
      governanceGraphSnapshotOnChangeFn,
    );
    this.constitutionalLayersTable.grantReadData(
      governanceGraphSnapshotOnChangeFn,
    );
    this.caseLawTable.grantReadData(governanceGraphSnapshotOnChangeFn);

    // DDB write on the snapshots table.
    this.governanceGraphSnapshotsTable.grantWriteData(
      governanceGraphSnapshotOnChangeFn,
    );

    // CloudWatch metrics — the handler writes only the
    // Citadel/Governance/GraphSnapshot namespace
    // (src/lambda/governance-graph-snapshot-on-change.ts). PutMetricData has
    // no resource-level scoping, so Resource must be "*"; the
    // cloudwatch:namespace condition narrows the grant to that namespace.
    governanceGraphSnapshotOnChangeFn.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["cloudwatch:PutMetricData"],
        resources: ["*"],
        conditions: {
          StringEquals: {
            "cloudwatch:namespace": ["Citadel/Governance/GraphSnapshot"],
          },
        },
      }),
    );
    NagSuppressions.addResourceSuppressions(
      governanceGraphSnapshotOnChangeFn.role!,
      [
        {
          id: "AwsSolutions-IAM5",
          reason:
            "Two scoped wildcards on the on-change snapshot Lambda role: " +
            "(1) cloudwatch:PutMetricData has no resource-level scoping, so " +
            "Resource must be *; the statement is narrowed by a " +
            "cloudwatch:namespace StringEquals condition to " +
            "Citadel/Governance/GraphSnapshot. (2) DynamoDB stream ARNs include a timestamp suffix " +
            "that CFN cannot resolve at template time; the wildcards are " +
            "bounded to the four authority source-table stream sub-resources " +
            "via their tableArn prefixes, so no other table is reachable.",
          appliesTo: [
            "Resource::*",
            "Resource::<AuthorityUnitsTableC4FCD799.Arn>/stream/*",
            "Resource::<CompositionContractsTable03389A48.Arn>/stream/*",
            "Resource::<CaseLawTable6F50F1D2.Arn>/stream/*",
            "Resource::<ConstitutionalLayersTable20D1ED32.Arn>/stream/*",
          ],
        },
      ],
      true,
    );

    // DDB stream read permissions — one combined statement listing all
    // four source-table stream ARNs in the Resource array (mirrors the
    // governance-finding-fanout pattern at L1922 but bounded to four
    // table stream sub-resources rather than one). The /stream/*
    // suffix is unavoidable because the stream ARN includes a
    // timestamp suffix CFN cannot resolve at template time.
    governanceGraphSnapshotOnChangeFn.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          "dynamodb:DescribeStream",
          "dynamodb:GetRecords",
          "dynamodb:GetShardIterator",
          "dynamodb:ListStreams",
        ],
        resources: [
          `${this.authorityUnitsTable.tableArn}/stream/*`,
          `${this.compositionContractsTable.tableArn}/stream/*`,
          `${this.caseLawTable.tableArn}/stream/*`,
          `${this.constitutionalLayersTable.tableArn}/stream/*`,
        ],
      }),
    );

    // SendMessage on the DLQ — the EventSourceMappings need this for
    // their on-failure target.
    governanceGraphSnapshotOnChangeDLQ.grantSendMessages(
      governanceGraphSnapshotOnChangeFn,
    );

    // Four EventSourceMappings — one per authority source table.
    // batchSize 100 + maxBatchingWindow 5s amortises Lambda cold starts
    // across small change bursts; retryAttempts 2 gives three total
    // attempts before the DLQ catches a permanently broken event.
    // Filter criteria use three separate FilterCriteria entries
    // (INSERT/MODIFY/REMOVE) because lambda.FilterRule has no .or()
    // helper — multiple filter entries are OR'd at the EventSourceMapping
    // level per the Lambda filter-criteria spec.
    new lambda.EventSourceMapping(
      this,
      "GovernanceGraphSnapshotOnChangeAuthorityUnitsESM",
      {
        target: governanceGraphSnapshotOnChangeFn,
        eventSourceArn: this.authorityUnitsTable.tableStreamArn,
        startingPosition: lambda.StartingPosition.LATEST,
        batchSize: 100,
        maxBatchingWindow: cdk.Duration.seconds(5),
        retryAttempts: 2,
        onFailure: new cdk.aws_lambda_event_sources.SqsDlq(
          governanceGraphSnapshotOnChangeDLQ,
        ),
        filters: [
          lambda.FilterCriteria.filter({
            eventName: lambda.FilterRule.isEqual("INSERT"),
          }),
          lambda.FilterCriteria.filter({
            eventName: lambda.FilterRule.isEqual("MODIFY"),
          }),
          lambda.FilterCriteria.filter({
            eventName: lambda.FilterRule.isEqual("REMOVE"),
          }),
        ],
      },
    );

    new lambda.EventSourceMapping(
      this,
      "GovernanceGraphSnapshotOnChangeCompositionContractsESM",
      {
        target: governanceGraphSnapshotOnChangeFn,
        eventSourceArn: this.compositionContractsTable.tableStreamArn,
        startingPosition: lambda.StartingPosition.LATEST,
        batchSize: 100,
        maxBatchingWindow: cdk.Duration.seconds(5),
        retryAttempts: 2,
        onFailure: new cdk.aws_lambda_event_sources.SqsDlq(
          governanceGraphSnapshotOnChangeDLQ,
        ),
        filters: [
          lambda.FilterCriteria.filter({
            eventName: lambda.FilterRule.isEqual("INSERT"),
          }),
          lambda.FilterCriteria.filter({
            eventName: lambda.FilterRule.isEqual("MODIFY"),
          }),
          lambda.FilterCriteria.filter({
            eventName: lambda.FilterRule.isEqual("REMOVE"),
          }),
        ],
      },
    );

    new lambda.EventSourceMapping(
      this,
      "GovernanceGraphSnapshotOnChangeCaseLawESM",
      {
        target: governanceGraphSnapshotOnChangeFn,
        eventSourceArn: this.caseLawTable.tableStreamArn,
        startingPosition: lambda.StartingPosition.LATEST,
        batchSize: 100,
        maxBatchingWindow: cdk.Duration.seconds(5),
        retryAttempts: 2,
        onFailure: new cdk.aws_lambda_event_sources.SqsDlq(
          governanceGraphSnapshotOnChangeDLQ,
        ),
        filters: [
          lambda.FilterCriteria.filter({
            eventName: lambda.FilterRule.isEqual("INSERT"),
          }),
          lambda.FilterCriteria.filter({
            eventName: lambda.FilterRule.isEqual("MODIFY"),
          }),
          lambda.FilterCriteria.filter({
            eventName: lambda.FilterRule.isEqual("REMOVE"),
          }),
        ],
      },
    );

    new lambda.EventSourceMapping(
      this,
      "GovernanceGraphSnapshotOnChangeConstitutionalLayersESM",
      {
        target: governanceGraphSnapshotOnChangeFn,
        eventSourceArn: this.constitutionalLayersTable.tableStreamArn,
        startingPosition: lambda.StartingPosition.LATEST,
        batchSize: 100,
        maxBatchingWindow: cdk.Duration.seconds(5),
        retryAttempts: 2,
        onFailure: new cdk.aws_lambda_event_sources.SqsDlq(
          governanceGraphSnapshotOnChangeDLQ,
        ),
        filters: [
          lambda.FilterCriteria.filter({
            eventName: lambda.FilterRule.isEqual("INSERT"),
          }),
          lambda.FilterCriteria.filter({
            eventName: lambda.FilterRule.isEqual("MODIFY"),
          }),
          lambda.FilterCriteria.filter({
            eventName: lambda.FilterRule.isEqual("REMOVE"),
          }),
        ],
      },
    );

    // ============================================================
    // Wave 3.A — governance-mode propagation refresher
    // ============================================================
    //
    // EventBridge-triggered Lambda that listens for the
    // `governance.mode.transition` event emitted by the Wave 2.E
    // setGovernanceMode resolver. On each event it bumps the
    // MODE_GENERATION env var on every governance-aware Lambda via
    // UpdateFunctionConfiguration, forcing AWS Lambda to recycle warm
    // containers as in-flight requests finish. Container recycling
    // typically completes within 1–3 minutes under traffic; new
    // invocations after UpdateFunctionConfiguration returns use the
    // bumped MODE_GENERATION env var (and therefore re-fetch the SSM
    // mode on first read) immediately.
    //
    // The function-name list is supplied via GOVERNANCE_AWARE_FUNCTIONS
    // (JSON-encoded array). For Wave 3.A the only governance-aware
    // Lambda reading governance-flag.ts is governance-ui-resolver
    // itself; subsequent waves (Supervisor / worker-wrapper /
    // fabricator etc.) will extend the list as they adopt the helper.
    //
    // See `.kiro/specs/governance-ui/waves-2-5-roadmap.md` §3.5 for the
    // design + acceptance criteria.

    const governanceModeRefresherFn = new lambda.Function(
      this,
      "GovernanceModeRefresherFn",
      {
        runtime: NODE_RUNTIME,
        architecture: LAMBDA_ARCHITECTURE,
        handler: "governance-mode-refresher.handler",
        code: lambda.Code.fromAsset("dist/lambda"),
        timeout: cdk.Duration.seconds(60),
        environment: {
          ENVIRONMENT: props.environment,
          GOVERNANCE_AWARE_FUNCTIONS: JSON.stringify([
            // For Wave 3.A, the only Lambda reading governance-flag.ts is
            // governance-ui-resolver itself. As Supervisor /
            // worker-wrapper / fabricator etc. adopt the helper, add
            // their function names here.
            governanceUiResolverFn.functionName,
          ]),
        },
        logGroup: new logs.LogGroup(this, "GovernanceModeRefresherFnLogs", {
          retention: logs.RetentionDays.ONE_WEEK,
          removalPolicy: cdk.RemovalPolicy.DESTROY,
        }),
        deadLetterQueueEnabled: true,
        deadLetterQueue: arbiterAsyncDlq,
      },
    );

    // IAM: GetFunctionConfiguration + UpdateFunctionConfiguration scoped
    // to the exact ARNs of the governance-aware functions in the env-var
    // list above. As that list grows, add the corresponding ARNs here.
    governanceModeRefresherFn.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          "lambda:GetFunctionConfiguration",
          "lambda:UpdateFunctionConfiguration",
        ],
        resources: [
          governanceUiResolverFn.functionArn,
          // TODO(Wave 3.B+): add additional governance-aware Lambda ARNs
          // here as they adopt governance-flag.ts (Supervisor,
          // worker-wrapper, fabricator, etc.) and are appended to the
          // GOVERNANCE_AWARE_FUNCTIONS env var above.
        ],
      }),
    );

    // CloudWatch metrics — the refresher writes only the
    // Citadel/Governance/Refresher namespace
    // (src/lambda/governance-mode-refresher.ts). PutMetricData has no
    // resource-level scoping, so Resource must be "*"; the
    // cloudwatch:namespace condition narrows the grant to that namespace.
    governanceModeRefresherFn.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["cloudwatch:PutMetricData"],
        resources: ["*"],
        conditions: {
          StringEquals: {
            "cloudwatch:namespace": ["Citadel/Governance/Refresher"],
          },
        },
      }),
    );
    NagSuppressions.addResourceSuppressions(
      governanceModeRefresherFn.role!,
      [
        {
          id: "AwsSolutions-IAM5",
          reason:
            "cloudwatch:PutMetricData has no resource-level scoping, so " +
            "Resource must be *; the statement is narrowed by a " +
            "cloudwatch:namespace StringEquals condition to " +
            "Citadel/Governance/Refresher, the only namespace the " +
            "governance-mode-refresher Lambda writes (RefreshAttempt / " +
            "RefreshSuccess / RefreshFailure counters).",
          appliesTo: ["Resource::*"],
        },
      ],
      true,
    );

    // EventBridge rule on the agent event bus — fires on every
    // governance.mode.transition event emitted by setGovernanceMode.
    const governanceModeTransitionRule = new events.Rule(
      this,
      "GovernanceModeTransitionRule",
      {
        eventBus: props.agentEventBus,
        ruleName: `citadel-governance-mode-transition-${props.environment}`,
        description:
          "Triggers the governance-mode-refresher Lambda on every governance.mode.transition event.",
        eventPattern: {
          source: ["citadel.governance"],
          detailType: ["governance.mode.transition"],
        },
      },
    );
    governanceModeTransitionRule.addTarget(
      new targets.LambdaFunction(governanceModeRefresherFn),
    );

    // ============================================================
    // Wave 3.C — governance-finding fanout (DDB stream → AppSync)
    // ============================================================
    //
    // PATH A (DynamoDB streams) was selected over PATH B (EventBridge
    // emission from the Python ledger writer). Rationale:
    //   * governanceLedgerTable previously had no stream; adding
    //     `StreamSpecification` is an in-place CFN update (NO
    //     Replacement: True) per AWS::DynamoDB::Table update behaviour.
    //     `cdk synth` is inspected at deploy time to confirm.
    //   * The Python ledger writer stays untouched — the DDB write is
    //     the single authoritative event and the stream guarantees
    //     at-least-once delivery without a parallel `put_events` call
    //     that could partially fail mid-write.
    //   * Best-effort by design: Lambda failures surface as
    //     `Citadel/Governance/Fanout/PublishFailure` counts but never
    //     redrive the stream — the ledger row is already durable and
    //     the next-page poll on the Ledger UI surfaces the same
    //     finding.
    //
    // The fanout Lambda has only two grants beyond default Lambda
    // execution: `appsync:GraphQL` on the single mutation field, and
    // `cloudwatch:PutMetricData` on `*` (CloudWatch metrics has no
    // resource-level scoping). The latter is documented with a
    // NagSuppression citing namespace narrowing.
    //
    // The DLQ catches the rare cases where the Lambda itself crashes
    // (timeout, OOM, init failure) before the handler even runs;
    // per-record failures inside the handler are absorbed by the
    // best-effort metric and never propagate.

    if (props.appSyncApi) {
      // Dead-letter queue for stream events that cannot reach the
      // Lambda (init failures, throttling beyond retries). Not for
      // per-record errors — those are absorbed inside the handler and
      // metricised on PublishFailure.
      const governanceFindingFanoutDLQ = new Queue(
        this,
        "GovernanceFindingFanoutDLQ",
        {
          queueName: `citadel-governance-finding-fanout-dlq-${props.environment}`,
          retentionPeriod: cdk.Duration.days(14),
          encryption: cdk.aws_sqs.QueueEncryption.SQS_MANAGED,
          enforceSSL: true,
        },
      );
      // The DLQ is itself the dead-letter target for the
      // EventSourceMapping; suppressing AwsSolutions-SQS3 here is the
      // standard pattern (a DLQ for a DLQ would create an infinite
      // failure regress and accomplish nothing).
      NagSuppressions.addResourceSuppressions(governanceFindingFanoutDLQ, [
        {
          id: "AwsSolutions-SQS3",
          reason:
            "This queue IS the dead-letter destination for the " +
            "governance-finding-fanout DDB stream EventSourceMapping. " +
            "A DLQ for a DLQ would loop on its own failures.",
        },
      ]);

      const governanceFindingFanoutFn = new lambda.Function(
        this,
        "GovernanceFindingFanoutFn",
        {
          runtime: NODE_RUNTIME,
          architecture: LAMBDA_ARCHITECTURE,
          handler: "governance-finding-fanout.handler",
          code: lambda.Code.fromAsset("dist/lambda"),
          timeout: cdk.Duration.seconds(30),
          // Keep the Lambda small — it only signs + posts a single GraphQL
          // mutation per record. 256MB handles up to ~10 INSERT records
          // per batch comfortably.
          memorySize: 256,
          environment: {
            ENVIRONMENT: props.environment,
            APPSYNC_ENDPOINT: props.appSyncApi.graphqlUrl,
          },
          logGroup: new logs.LogGroup(this, "GovernanceFindingFanoutFnLogs", {
            retention: logs.RetentionDays.ONE_WEEK,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
          }),
        },
      );

      // appsync:GraphQL grant scoped to the single mutation field. The
      // ARN format `${apiArn}/types/Mutation/fields/<field>` is per
      // AppSync's IAM authorization spec — broader scopes (e.g. the
      // whole API arn) would let this Lambda call any other mutation,
      // which is unnecessary.
      governanceFindingFanoutFn.addToRolePolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ["appsync:GraphQL"],
          resources: [
            `${props.appSyncApi.arn}/types/Mutation/fields/publishGovernanceFinding`,
          ],
        }),
      );

      // CloudWatch PutMetricData has no resource-level scoping, so Resource
      // must be "*"; the cloudwatch:namespace condition narrows the grant to
      // the single namespace the handler writes
      // (src/lambda/governance-finding-fanout.ts).
      governanceFindingFanoutFn.addToRolePolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ["cloudwatch:PutMetricData"],
          resources: ["*"],
          conditions: {
            StringEquals: {
              "cloudwatch:namespace": ["Citadel/Governance/Fanout"],
            },
          },
        }),
      );
      NagSuppressions.addResourceSuppressions(
        governanceFindingFanoutFn.role!,
        [
          {
            id: "AwsSolutions-IAM5",
            reason:
              "cloudwatch:PutMetricData has no resource-level scoping, so " +
              "Resource must be *; the statement is narrowed by a " +
              "cloudwatch:namespace StringEquals condition to " +
              "Citadel/Governance/Fanout, the only namespace the " +
              "governance-finding-fanout Lambda writes (PublishFailure " +
              "counter).",
            appliesTo: ["Resource::*"],
          },
        ],
        true,
      );

      // DynamoDB stream → Lambda event source mapping. Filtered to
      // INSERT-only at the source level so MODIFY (TTL refresh, etc.)
      // and REMOVE (TTL expiry) events never reach the Lambda. BatchSize
      // 10 keeps cold-start overhead amortised; retryAttempts 2 is the
      // sweet spot — three total attempts before the DLQ catches a
      // permanently broken event.
      new lambda.EventSourceMapping(
        this,
        "GovernanceFindingFanoutEventSourceMapping",
        {
          target: governanceFindingFanoutFn,
          eventSourceArn: this.governanceLedgerTable.tableStreamArn,
          startingPosition: lambda.StartingPosition.LATEST,
          batchSize: 10,
          retryAttempts: 2,
          onFailure: new cdk.aws_lambda_event_sources.SqsDlq(
            governanceFindingFanoutDLQ,
          ),
          // EventSourceMapping FilterCriteria narrows the trigger to INSERT
          // events only. The handler also defensively checks
          // record.eventName so a future filter-criteria change (e.g.
          // backfill replay) doesn't accidentally project a MODIFY/REMOVE
          // row.
          filters: [
            lambda.FilterCriteria.filter({
              eventName: lambda.FilterRule.isEqual("INSERT"),
            }),
          ],
        },
      );

      // Grant the Lambda permission to read the DDB stream. CDK's
      // EventSourceMapping wires the trigger but does not implicitly
      // grant the read permission on the stream ARN — that requires
      // an explicit IAM statement.
      governanceFindingFanoutFn.addToRolePolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: [
            "dynamodb:DescribeStream",
            "dynamodb:GetRecords",
            "dynamodb:GetShardIterator",
            "dynamodb:ListStreams",
          ],
          resources: [`${this.governanceLedgerTable.tableArn}/stream/*`],
        }),
      );
      // The /stream/* suffix is unavoidable: the stream ARN includes a
      // timestamp suffix (e.g. /stream/2026-05-19T...) that CFN does
      // not surface at template time. The wildcard is bounded to the
      // single ledger table's stream sub-resource — broader scopes
      // (e.g. account-wide dynamodb:GetRecords) are not granted.
      NagSuppressions.addResourceSuppressions(
        governanceFindingFanoutFn.role!,
        [
          {
            id: "AwsSolutions-IAM5",
            reason:
              "DynamoDB stream ARNs include a timestamp suffix that CFN " +
              "cannot resolve at template time. The wildcard is bounded " +
              "to the governanceLedgerTable stream sub-resource via the " +
              "tableArn prefix; no other table is reachable.",
            appliesTo: [
              "Resource::<GovernanceLedgerTable6CB53D06.Arn>/stream/*",
            ],
          },
        ],
        true,
      );

      // SendMessage on the DLQ — the EventSourceMapping needs this for
      // its on-failure target.
      governanceFindingFanoutDLQ.grantSendMessages(governanceFindingFanoutFn);
    }
  }
}
