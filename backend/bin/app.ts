#!/usr/bin/env node
import "source-map-support/register";
import * as path from "path";
import { loadDotenvIfPresent } from "../lib/load-dotenv";

// Load backend/.env BEFORE any stack is constructed. Bundling (e.g. the
// arbiter's PythonFunction) runs inside this CDK app process — aws-cdk-lib
// invokes the container CLI from here — so CDK_DOCKER must be in
// process.env before that happens. A single-stack `cdk diff`/`synth` still
// synthesizes the whole app, so this must run unconditionally at module
// load, not per-stack. Load-if-absent only: never overrides a variable an
// operator or deploy.sh already exported. A missing file is a silent
// no-op (e.g. CI has no backend/.env).
loadDotenvIfPresent(path.join(__dirname, "..", "..", ".env"));

import * as cdk from "aws-cdk-lib";
// Registered via aws-cdk-lib's Validations.of(app).addPlugins(...)
// (cdk-nag v3 rewrote NagPacks as IPolicyValidationPlugin; see
// node_modules/cdk-nag/MIGRATION.md).
import { AwsSolutionsChecks } from "cdk-nag";
import { appLambdaSuppressions } from "../lib/nag-app-suppressions";
import {
  AppliesToAwareChecks,
  NagSuppressions,
} from "../lib/nag-suppressions-compat";
import { EnableLambdaTracing } from "../lib/tracing-aspect";
import { ServicesStack } from "../lib/services-stack";
import { BackendStack } from "../lib/backend-stack";
import { ArbiterStack } from "../lib/arbiter-stack";
import { EdgeStack } from "../lib/edge-stack";
import { FrontendStack } from "../lib/frontend-stack";
import { GatewayStack } from "../lib/gateway-stack";
import { GovernanceStack } from "../lib/governance-stack";
import { TelemetryStack } from "../lib/telemetry-stack";
import { ProjectsStack } from "../lib/projects-stack";
import { RegistryStack } from "../lib/registry-stack";
import {
  remediationMessage,
  resolveFrontendOrigin,
  shouldWarnOnPlaceholder,
} from "../lib/frontend-origin";
import { resolveAlarmDeliveryConfig } from "../lib/alarm-delivery";
import { resolveHostUrl } from "../lib/host-url";
import {
  applyGitProvenanceTags,
  resolveGitProvenance,
} from "../lib/git-provenance";

const app = new cdk.App();

const environment = process.env.ENVIRONMENT || "dev";
if (!environment) {
  throw new Error(
    "ENVIRONMENT variable must be set (test, dev, staging, or prod)",
  );
}

// ---------------------------------------------------------------------------
// Bundling-skip safety guard — fail BEFORE any stack is constructed.
// CITADEL_SKIP_BUNDLING is a unit-test convenience that replaces the real
// Docker build image with an inert placeholder.  It must never reach a
// real deployment: the placeholder produces non-functional Lambda assets.
// ---------------------------------------------------------------------------
if (process.env.CITADEL_SKIP_BUNDLING && environment !== "test") {
  throw new Error(
    "CITADEL_SKIP_BUNDLING is set but ENVIRONMENT is not 'test'. " +
      "Refusing to synthesise with a bundling-skip placeholder for " +
      `environment '${environment}'. ` +
      "Unset CITADEL_SKIP_BUNDLING or set ENVIRONMENT=test.",
  );
}

// HOST_URL: undefined when unset (the frontend stack then derives the
// CloudFront domain); a placeholder value fails the synth here (CIT-618).
const hostUrl = resolveHostUrl();

const env = {
  account: process.env.CDK_DEFAULT_ACCOUNT,
  region: process.env.CDK_DEFAULT_REGION || "ap-southeast-2",
};

const stackProps = {
  env,
  environment: environment,
};

// Alarm-delivery destination (email | slack | none) resolved ONCE here from
// backend/.env (loaded above) / CDK context, then passed down to the two
// alarm-topic-owning stacks — same "resolve in app, pass as prop" shape as
// frontendOrigin below. Resolution THROWS for prod-like environments when the
// destination is unset/placeholder (a muted alarm must not ship silently);
// for dev/test/CI an unset destination degrades to 'none' so this dev clone
// and CI (which have no/placeholder .env) still synth cleanly. The explicit
// ALARM_DELIVERY=none opt-out is honoured in dev/test; a prod-like
// environment refuses it unless ALARM_DELIVERY_NONE_ACK_UNTIL names a future
// date.
const alarmDelivery = resolveAlarmDeliveryConfig({
  environment,
  context: (key) => app.node.tryGetContext(key),
});

// Backend infrastructure stack (deployed first)
const backendStack = new BackendStack(app, `citadel-backend-${environment}`, {
  ...stackProps,
  description: `Backend infrastructure for Citadel - ${environment}`,
  alarmDelivery,
});

// Projects satellite stack — backend-stack-split phase 1 (decision 30e6d067).
// Owns the projects/conversations/documents/assessment/design-progress/
// planning/chatter domain, moved out of BackendStack. Depends on backend
// only, for the shared API/bus/tables/bucket/pool passed in as props;
// resolvers attach to BackendStack's AppSync API via the L1 cross-stack
// pattern (see projects-stack.ts).
const projectsStack = new ProjectsStack(
  app,
  `citadel-projects-${environment}`,
  {
    ...stackProps,
    description: `Projects domain satellite for Citadel - ${environment}`,
    appSyncApi: backendStack.appSyncApi,
    agentEventBus: backendStack.agentEventBus,
    projectsTable: backendStack.projectsTable,
    conversationsTable: backendStack.conversationsTable,
    agentStatusTable: backendStack.agentStatusTable,
    documentBucket: backendStack.documentBucket,
    idempotencyTable: backendStack.idempotencyTable,
    adrsTable: backendStack.adrsTable,
    executionSpecificationsTable: backendStack.executionSpecificationsTable,
    agentDesignAssessmentsTable: backendStack.agentDesignAssessmentsTable,
    userPool: backendStack.userPool,
    // Actionless-alarm wiring: the two ProjectResolver operational alarms
    // (moved here with the resolver) page to BackendStack's shared alarm
    // topic.
    alarmTopic: backendStack.alarmTopic,
    userOrgMembershipTable: backendStack.userOrgMembershipTable,
    organisationTable: backendStack.organisationTable,
  },
);
projectsStack.addStackDependency(backendStack);

// Registry satellite stack — backend-stack-split phase 2 (decision 30e6d067).
// Owns the registry/agent-import/fabricator-request/fabricator-queue/
// fabrication-event/app-CRUD-and-api-key domain, moved out of BackendStack.
// Depends on backend only, for the shared API/bus/tables/registry/pool/
// codeBucket passed in as props; resolvers attach to BackendStack's AppSync
// API via the same L1 cross-stack pattern as ProjectsStack. Instantiated
// before ServicesStack/GovernanceStack — no dependency on either — and
// before GatewayStack, which it does NOT depend on: the publishApp/
// unpublishApp resolvers (targeting a GatewayStack-owned function) stay in
// BackendStack (documented exclusion in registry-stack.ts), so no
// RegistryStack -> GatewayStack edge is introduced and ordering vs
// GatewayStack is a non-issue.
const registryStack = new RegistryStack(
  app,
  `citadel-registry-${environment}`,
  {
    ...stackProps,
    description: `Registry domain satellite for Citadel - ${environment}`,
    appSyncApi: backendStack.appSyncApi,
    agentEventBus: backendStack.agentEventBus,
    appsTable: backendStack.appsTable,
    workflowsTable: backendStack.workflowsTable,
    agentConfigTable: backendStack.agentConfigTable,
    modelCatalogTable: backendStack.modelCatalogTable,
    idempotencyTable: backendStack.idempotencyTable,
    userPool: backendStack.userPool,
    adrsTable: backendStack.adrsTable,
    organisationTable: backendStack.organisationTable,
    projectsTable: backendStack.projectsTable,
    userOrgMembershipTable: backendStack.userOrgMembershipTable,
    executionsTable: backendStack.executionsTable,
    agentMessageHandlerRoleArn: backendStack.agentMessageHandlerRoleArn,
  },
);
registryStack.addStackDependency(backendStack);

// Deterministic ARN of the arbiter worker wrapper Lambda (board task
// 10c3bf48, Slice 1). ArbiterStack is instantiated AFTER ServicesStack
// below and already depends on it (arbiterStack.addStackDependency(
// servicesStack)), so ServicesStack's ToolRunResolverFunction cannot take
// a direct construct reference to the worker without introducing a
// dependency cycle. Built from the worker's fixed `functionName`
// (`citadel-worker-wrapper-${environment}`, set in arbiter-stack.ts),
// mirroring the existing `publishHandlerArn`/`evalSamplingConfigResolverArn`
// deterministic-ARN pattern used elsewhere in this file for the same class
// of ordering constraint.
const workerWrapperFunctionArn = `arn:aws:lambda:${env.region}:${env.account}:function:citadel-worker-wrapper-${environment}`;

// Services stack (depends on backend)
const servicesStack = new ServicesStack(
  app,
  `citadel-services-${environment}`,
  {
    ...stackProps,
    description: `Agent services for Citadel - ${environment}`,
    agentEventBus: backendStack.agentEventBus,
    documentBucket: backendStack.documentBucket,
    // AppSync handles so the intake runtime can call the 4 IAM-only intake
    // post-fabrication mutations over SigV4, and so ServicesStack can host the
    // backing intake-orchestration resolver via L1 cross-stack attachment
    // (conditionally wired in the stack).
    appSyncApiArn: backendStack.appSyncApi.arn,
    appSyncApiId: backendStack.appSyncApi.apiId,
    appSyncGraphqlUrl: backendStack.appSyncApi.graphqlUrl,
    // Cognito handles so the intake-orchestration resolver can resolve an
    // org-less project's organization from the project owner's
    // custom:organization attribute (AdminGetUser, scoped to this pool).
    userPoolId: backendStack.userPool.userPoolId,
    userPoolArn: backendStack.userPool.userPoolArn,
    // CIT-216: owner-org lookup now reads the membership table by the
    // owner's `sub` (AdminGetUser retained for username→sub mapping only).
    userOrgMembershipTable: backendStack.userOrgMembershipTable,
    // Board task 10c3bf48 (Slice 1): testTool's ToolRunResolverFunction
    // invokes the worker wrapper Lambda synchronously with this ARN.
    workerWrapperFunctionArn,
  },
);

// Governance stack — AI-Accelerated Modernization Governance.
// Depends on BackendStack for the GraphQL API, event bus, access-logs bucket
// and 6 governance DynamoDB tables. Kept separate from BackendStack so the
// governance surface (resolvers, KMS, S3, SSM, notifier rule) can be
// redeployed without cycling the data plane.
const governanceStack = new GovernanceStack(
  app,
  `citadel-governance-${environment}`,
  {
    ...stackProps,
    description: `Governance for Citadel - ${environment}`,
    appSyncApi: backendStack.appSyncApi,
    agentEventBus: backendStack.agentEventBus,
    accessLogsBucket: backendStack.accessLogsBucket,
    adrsTable: backendStack.adrsTable,
    adrReopenAttemptsTable: backendStack.adrReopenAttemptsTable,
    executionSpecificationsTable: backendStack.executionSpecificationsTable,
    interrogationRoundsTable: backendStack.interrogationRoundsTable,
    agentDesignAssessmentsTable: backendStack.agentDesignAssessmentsTable,
    programReviewsTable: backendStack.programReviewsTable,
    projectsTable: backendStack.projectsTable,
    evalSuitesTable: backendStack.evalSuitesTable,
    evalCasesTable: backendStack.evalCasesTable,
    evalRunsTable: backendStack.evalRunsTable,
    evalRunCaseResultsTable: backendStack.evalRunCaseResultsTable,
    evalBaselinesTable: backendStack.evalBaselinesTable,
    evalComparisonsTable: backendStack.evalComparisonsTable,
    evalComparisonConfigTable: backendStack.evalComparisonConfigTable,
    executionsTable: backendStack.executionsTable,
    conversationsTable: backendStack.conversationsTable,
    // Agent release bundles (slices 1-2, wiring in this slice): the
    // resolver ASSUMES the existing AgentReleaseWriterRole rather than
    // being granted grantReadWriteData — see governance-stack.ts's
    // AgentRelease Resolver section.
    agentReleasesTable: backendStack.agentReleasesTable,
    agentReleaseWriterRole: backendStack.agentReleaseWriterRole,
    // C14: eval-run-resolver reads the agent-config row by agentId to
    // verify the target's org matches the suite's org.
    agentConfigTable: backendStack.agentConfigTable,
    // Environment release pointer (follow-on to slices 1-2): separate
    // table + separate writer role from AgentReleasesTable above — see
    // backend-stack.ts's EnvironmentReleasePointersTable construction
    // site for why these must never share a grant.
    environmentReleasePointersTable:
      backendStack.environmentReleasePointersTable,
    environmentReleasePointerWriterRole:
      backendStack.environmentReleasePointerWriterRole,
    // Decision ada70113 (promotion policy becomes per-org config): the
    // admin resolver's OWN table + writer role — separate from
    // environmentReleasePointerWriterRole above, which carries only an
    // additional scoped GetItem statement for this same table (see
    // backend-stack.ts's construction site).
    promotionPolicyConfigTable: backendStack.promotionPolicyConfigTable,
    promotionPolicyConfigWriterRole:
      backendStack.promotionPolicyConfigWriterRole,
    // CIT-216: the release resolver's owner-org lookup reads the membership
    // table by the owner's `sub` (AdminGetUser retired).
    userOrgMembershipTable: backendStack.userOrgMembershipTable,
    // D6 — the auto-rollback evaluator's finding-write-failure alarm posts
    // to the shared SLO alarm topic so a committed-but-unrecorded rollback
    // pages. Now also REQUIRED (finding e396a7ee) — the governance-notifier's
    // durable CRITICAL-event SNS backstop posts to the same topic.
    alarmTopic: backendStack.alarmTopic,
    // Finding e396a7ee (design §6) — deep-link base for the notifier's SNS
    // message body. HOST_URL doubles as the governance UI base URL; absent
    // ⇒ the notifier degrades to a plain-text "not configured" note rather
    // than a broken link (never a hard failure).
    governanceUiBaseUrl: hostUrl,
  },
);

const arbiterStack = new ArbiterStack(app, `citadel-arbiter-${environment}`, {
  ...stackProps,
  description: `Arbiter infrastructure for Citadel - ${environment}`,
  // CIT-569: the governance ledger archive bucket logs its access here.
  accessLogsBucket: backendStack.accessLogsBucket,
  agentEventBus: backendStack.agentEventBus,
  agentConfigTable: backendStack.agentConfigTable,
  codeBucket: backendStack.codeBucket,
  workflowsTable: backendStack.workflowsTable,
  executionsTable: backendStack.executionsTable,
  fanoutFunction: backendStack.workflowProgressFanoutFunction,
  appSyncEndpoint: backendStack.appSyncApi.graphqlUrl,
  appsTable: backendStack.appsTable,
  // QT3-6: shared read-only access for fabricator + worker
  // dispatch-time spec-status validation.
  executionSpecificationsTable: backendStack.executionSpecificationsTable,
  // forward-compatible wiring for the fabricator's
  // design-assessment precondition gate.
  agentDesignAssessmentsTable: backendStack.agentDesignAssessmentsTable,
  // Wave 2b (fix/vender-org-scoping): the AgentCredentialVender Lambda
  // resolves declared dataStore/integration ids to their owning org
  // against these tables before granting any AssumeRole policy.
  dataStoresTable: backendStack.dataStoresTable,
  integrationsTable: backendStack.integrationsTable,
  // Governance UI Wave 1: the new governance-ui-resolver lives in
  // ArbiterStack (next to the ledger table) and attaches to BackendStack's
  // GraphQL API via the L1 CfnDataSource cross-stack pattern. Passing the
  // API + user pool ARN here keeps that wiring centralised in app.ts.
  appSyncApi: backendStack.appSyncApi,
  userPoolArn: backendStack.userPool.userPoolArn,
  // Release-aware dispatch (this story): read-only handles on the two
  // release tables so the Supervisor and Step Runner can resolve the
  // (org, agent, environment) pointer at dispatch time. Same tables
  // GovernanceStack's release resolver already reads from — passed here
  // too since ArbiterStack's Lambdas are a distinct set of principals with
  // their own, narrower (GetItem/Query-only) grant (see ArbiterStack's
  // agentReleasesTable/environmentReleasePointersTable prop doc comment).
  agentReleasesTable: backendStack.agentReleasesTable,
  environmentReleasePointersTable: backendStack.environmentReleasePointersTable,
  // Per-organisation enforcement mode (CIT-217 slice 2): the worker, step
  // runner and supervisor read an organisation's override from its row at
  // dispatch. ArbiterStack grants GetItem only, restricted to five
  // attributes so the `externalId` of EXTERNAL_ID# rows stays unreadable.
  // BackendStack is instantiated first, so a construct reference is safe.
  organisationTable: backendStack.organisationTable,
  // Smoke echo fixture invoke grant (board task 10c3bf48 Slice 2
  // follow-up): the seeded tool declares credentialMode: 'none', so the
  // worker invokes SmokeEchoLambdaFunction under its own execution role
  // rather than vended STS credentials — ArbiterStack grants
  // lambda:InvokeFunction scoped to exactly this function's ARN. A real
  // construct reference (not a deterministic-ARN string) is safe here:
  // ServicesStack is instantiated BEFORE ArbiterStack below and
  // ArbiterStack already depends on it
  // (arbiterStack.addStackDependency(servicesStack)). Undefined in prod,
  // where ServicesStack never constructs the fixture — the grant is
  // then simply skipped.
  smokeEchoLambdaFunction: servicesStack.smokeEchoLambdaFunction,
  // G3 — named org seam for release-aware dispatch. Resolved from env or
  // CDK context; defaults to 'Default' (the platform default organisation
  // used by the agent cache — 33 of 49 rows in dev) so the release gate
  // never runs with an empty org id. A synth-time warning fires when the
  // default is used so operators know to set RELEASE_DEFAULT_ORG_ID
  // explicitly for non-default orgs.
  releaseDefaultOrgId:
    process.env.RELEASE_DEFAULT_ORG_ID ??
    (app.node.tryGetContext("releaseDefaultOrgId") as string | undefined) ??
    "Default",
  // Actionless-alarm wiring: the six operational Lambda/DLQ alarms page to
  // BackendStack's shared alarm topic (the escalation topic keeps only the
  // governance OffFrontierEscalation alarm).
  alarmTopic: backendStack.alarmTopic,
  // Configurable external destination for the CMK-encrypted escalation topic
  // (resolved once above; see BackendStack for the same prop).
  alarmDelivery,
});

// Synth-time warning when the release org id falls back to 'Default'. The
// gate still works (the platform default org matches 33 of 49 agent cache
// rows), but operators deploying a non-default org should set the env var.
if (
  !process.env.RELEASE_DEFAULT_ORG_ID &&
  !app.node.tryGetContext("releaseDefaultOrgId")
) {
  cdk.Annotations.of(app).addWarning(
    "RELEASE_DEFAULT_ORG_ID is not set — defaulting to 'Default'. " +
      "Set the RELEASE_DEFAULT_ORG_ID environment variable or CDK context " +
      "key 'releaseDefaultOrgId' to target a specific organisation.",
  );
}

// Telemetry stack — invocation cost ledger + cost query API/budgets
// (dedicated bounded context per decision ab73ae1b; see
// docs/EVENTBRIDGE_CATALOG.md follow-up). Depends on backend only, for the
// shared bus + model catalog table (pricing read) + user pool (JWT
// authorizer for the cost query HttpApi). Instantiated BEFORE FrontendStack
// so `telemetryStack.costApiUrl` can be threaded into FrontendStackProps
// (pass 2) without a circular stack dependency.
//
// Deploy-time origin for the cost API's CORS config — sourced from env or
// CDK context, NOT the FrontendStack/CloudFront construct, to avoid a
// Telemetry<->Frontend circular stack dependency. Deliberately does NOT
// fall back to '*': this is a JWT-authorized API, and pairing a wildcard
// CORS origin with bearer-token auth is a broad-CORS anti-pattern. The
// fallback is a non-resolvable placeholder host instead — same
// "safe-to-synth, unsafe-to-actually-use" shape as `CDK_DEFAULT_ACCOUNT`
// being undefined for local synth. Real deployments MUST set
// FRONTEND_ORIGIN to the actual CloudFront/app origin.
//
// Resolution itself lives in lib/frontend-origin.ts (unit-testable, no CDK
// synth required). Placeholder use triggers a LOUD CDK Annotations warning
// (not a throw) for every environment except local/test: a hard throw would
// brick a fresh-account bootstrap deploy, since FrontendStack deploys AFTER
// TelemetryStack (see deploy.sh's dependency-order comment below) and so
// has no real origin to source on a first-ever deploy.
const frontendOriginResolution = resolveFrontendOrigin(
  process.env.FRONTEND_ORIGIN,
  app.node.tryGetContext("frontendOrigin") as string | undefined,
);
const frontendOrigin: string = frontendOriginResolution.origin;
if (
  frontendOriginResolution.isPlaceholder &&
  shouldWarnOnPlaceholder(environment)
) {
  cdk.Annotations.of(app).addWarningV2(
    "citadel:frontend-origin-placeholder",
    remediationMessage(environment),
  );
}

// Bedrock model-invocation log group name (operator opt-in feature,
// account-level, provisioned outside CDK). Left unset by default: the
// TelemetryStack treats an unconfigured log group as "Tier B inactive"
// and adds no IAM grant for it at all — see telemetry-stack.ts.
const bedrockInvocationLogGroupName: string | undefined =
  process.env.BEDROCK_INVOCATION_LOG_GROUP ||
  (app.node.tryGetContext("bedrockInvocationLogGroupName") as
    string | undefined);

// Git commit SHA at deploy time (design §4/§5 gap: "producerCommit needs
// COMMIT_SHA") — sourced from CI env (buildspec) or CDK context; left
// unset for local synth, which the replay envelope honestly reports as
// `producerCommit: null` rather than fabricating a value.
const commitSha: string | undefined =
  process.env.COMMIT_SHA ||
  (app.node.tryGetContext("commitSha") as string | undefined);

const telemetryStack = new TelemetryStack(
  app,
  `citadel-telemetry-${environment}`,
  {
    ...stackProps,
    description: `Model invocation cost telemetry for Citadel - ${environment}`,
    agentEventBus: backendStack.agentEventBus,
    modelCatalogTable: backendStack.modelCatalogTable,
    userPool: backendStack.userPool,
    frontendOrigin,
    bedrockInvocationLogGroupName,
    // Waterfall trace viewer (pass 1) — ownership resolution reads.
    // executionsTable/conversationsTable/projectsTable all live on
    // BackendStack (confirmed: backend-stack.ts declares all 3 as public
    // readonly dynamodb.Table fields), so no additional stack dependency
    // is introduced beyond the existing backendStack dependency below.
    executionsTable: backendStack.executionsTable,
    conversationsTable: backendStack.conversationsTable,
    projectsTable: backendStack.projectsTable,
    // Platform-health dashboard + alarms (decision ab73ae1b): reuse the
    // existing backend alarm topic (no new SNS topic) and the AppSync
    // API id for the A3 5XX alarm + dashboard API-health widgets.
    alarmTopic: backendStack.alarmTopic,
    appSyncApiId: backendStack.appSyncApi.apiId,
    // Execution replay package (CIT-026, pass 1) — additional read-only
    // source tables. workflowsTable/agentConfigTable/modelCatalogTable
    // live on BackendStack; executionSpecificationsTable lives on
    // BackendStack too (confirmed public readonly field, threaded into
    // ProjectsStack/GovernanceStack the same way above); governanceLedgerTable
    // lives on ArbiterStack. TelemetryStack already depends on
    // BackendStack (below); it gains no NEW stack dependency on
    // ArbiterStack from this since arbiterStack is declared after this
    // point in the file — see the addStackDependency call added below.
    workflowsTable: backendStack.workflowsTable,
    agentConfigTable: backendStack.agentConfigTable,
    executionSpecificationsTable: backendStack.executionSpecificationsTable,
    modelConfigTable: backendStack.modelConfigTable,
    governanceLedgerTable: arbiterStack.governanceLedgerTable,
    accessLogsBucket: backendStack.accessLogsBucket,
    commitSha,
    // CIT-103 Pass A: eval-run tables (from BackendStack) for
    // eval-case-scorer/eval-run-aggregator. No new stack dependency —
    // BackendStack is already a dependency below.
    evalCasesTable: backendStack.evalCasesTable,
    evalRunsTable: backendStack.evalRunsTable,
    evalRunCaseResultsTable: backendStack.evalRunCaseResultsTable,
    // Phase 2 (production sampling): admin-authored sampling config +
    // captured/scored production-sample tables (from BackendStack), plus
    // the shared idempotency table for eval-sampling-selector.ts's
    // IdempotencyGuard. No new stack dependency — BackendStack is already
    // a dependency below.
    evalSamplingConfigTable: backendStack.evalSamplingConfigTable,
    evalProdSamplesTable: backendStack.evalProdSamplesTable,
    idempotencyTable: backendStack.idempotencyTable,
  },
);
telemetryStack.addStackDependency(backendStack);
telemetryStack.addStackDependency(arbiterStack);

// Phase 2 (production sampling): cross-stack AppSync wiring for
// eval-sampling-config-resolver.ts, which lives in TelemetryStack (needs
// tables owned by BackendStack — see telemetry-stack.ts's section banner).
// Uses a DETERMINISTIC ARN (not telemetryStack.evalSamplingConfigResolverFunction
// directly) for the exact same reason publishHandlerArn below is
// deterministic rather than a construct reference: TelemetryStack already
// depends on BackendStack (telemetryStack.addStackDependency(backendStack)
// above), so a construct-level backendStack -> telemetryStack reference
// here would create a cyclic stack dependency. The Lambda's functionName
// is already fixed (`citadel-eval-sampling-config-resolver-${environment}`),
// so the ARN is fully known at synth time without an actual reference.
const evalSamplingConfigResolverArn = `arn:aws:lambda:${env.region}:${env.account}:function:citadel-eval-sampling-config-resolver-${environment}`;
backendStack.addEvalSamplingConfigResolvers(evalSamplingConfigResolverArn);

// Board task 4cc234d1: cross-stack AppSync wiring for
// platform-health-resolver.ts, which now lives in TelemetryStack (moved
// from BackendStack to satisfy the backend-stack-split removals-only
// policy). Same deterministic-ARN rationale as
// evalSamplingConfigResolverArn above — TelemetryStack already depends on
// BackendStack, so a construct-level reference back would be cyclic.
const platformHealthResolverArn = `arn:aws:lambda:${env.region}:${env.account}:function:citadel-platform-health-resolver-${environment}`;
backendStack.addPlatformHealthResolver(platformHealthResolverArn);

// Edge stack (CIT-570, decision f73e9c30 Q3 option A): the CLOUDFRONT-scoped
// WAFv2 web ACL, which AWS only allows in us-east-1. It has no dependencies,
// so FrontendStack can read its ARN without a cycle. The ARN crosses regions
// through CDK `crossRegionReferences` (an SSM-backed export written in
// us-east-1 and read by a custom resource in the frontend's region) rather
// than a bare SSM parameter lookup, because the ACL id is generated by WAF
// and cannot be named deterministically (unlike the Lambda ARNs above).
// `crossRegionReferences` must be set on BOTH stacks. When the app deploys
// to us-east-1 itself, the same code produces an ordinary cross-stack export.
const edgeStack = new EdgeStack(app, `citadel-edge-${environment}`, {
  env: { account: env.account, region: "us-east-1" },
  environment,
  description: `Edge protection (CloudFront WAF) for Citadel - ${environment}`,
  crossRegionReferences: true,
});

// Frontend hosting stack
const frontendStack = new FrontendStack(
  app,
  `citadel-frontend-${environment}`,
  {
    ...stackProps,
    crossRegionReferences: true,
    webAclArn: edgeStack.webAclArn,
    description: `Frontend hosting infrastructure - ${environment}`,
    appSyncApi: backendStack.appSyncApi,
    userPool: backendStack.userPool,
    agentEventBus: backendStack.agentEventBus,
    // Cost query HttpApi endpoint (TelemetryStack, pass 1) — threaded into
    // aws-exports.json as `aws_cost_api_url` (pass 2). TelemetryStack is
    // instantiated above, so this is a straightforward same-app
    // export/import — no circular dependency.
    costApiUrl: telemetryStack.costApiUrl,
    // CIT-618: validated HOST_URL; undefined keeps the CloudFront fallback.
    hostUrl,
  },
);
frontendStack.addStackDependency(telemetryStack);
frontendStack.addStackDependency(edgeStack);

// Gateway stack (depends on backend — receives shared resources)
const gatewayStack = new GatewayStack(app, `citadel-gateway-${environment}`, {
  ...stackProps,
  description: `App Publishing Gateway for Citadel - ${environment}`,
  appsTable: backendStack.appsTable,
  eventBus: backendStack.agentEventBus,
  idempotencyTable: backendStack.idempotencyTable,
  agentConfigTable: backendStack.agentConfigTable,
  organisationTable: backendStack.organisationTable,
  projectsTable: backendStack.projectsTable,
});

// Telemetry stack has already been instantiated above (before FrontendStack)
// so its costApiUrl can be threaded into FrontendStackProps in pass 2
// without a circular dependency.

// Add dependencies
servicesStack.addStackDependency(backendStack);
governanceStack.addStackDependency(backendStack);
arbiterStack.addStackDependency(servicesStack);
frontendStack.addStackDependency(arbiterStack);
gatewayStack.addStackDependency(backendStack);

// Wire publish handler from GatewayStack as AppSync data source in BackendStack
// Uses deterministic ARN to avoid circular cross-stack dependency
const publishHandlerArn = `arn:aws:lambda:${env.region}:${env.account}:function:citadel-app-publish-handler-${environment}`;
backendStack.addPublishHandlerResolvers(publishHandlerArn);

// Note: Backend stack will be updated after services stack to get the gateway ID
// This creates a circular dependency that CDK will handle by deploying in two phases

// Tracing foundation — EnableLambdaTracing Aspect (architect task
// 5459301e-1e7b-4bfd-bccb-b106aba2748c). Orchestrator scope amendment: apply
// to every Lambda-bearing stack, not just backend+arbiter as the original
// design proposed — the acceptance path's chat resolvers live in
// citadel-projects post-split, so projects/registry/services/governance/
// telemetry/gateway all need coverage too. FrontendStack is intentionally
// excluded: its one Lambda (UpdateEmailTemplatesFunction) already sets
// `tracing: Tracing.ACTIVE` directly and is a one-shot custom-resource
// trigger, not on any traced request path.
for (const lambdaBearingStack of [
  backendStack,
  projectsStack,
  registryStack,
  servicesStack,
  governanceStack,
  arbiterStack,
  telemetryStack,
  gatewayStack,
]) {
  cdk.Aspects.of(lambdaBearingStack).add(new EnableLambdaTracing());
}

// O-06: Tagging strategy — apply consistent tags across all stacks
cdk.Tags.of(app).add("Project", "Citadel");
cdk.Tags.of(app).add("Environment", environment);
cdk.Tags.of(app).add("Team", "platform");
cdk.Tags.of(app).add("CostCenter", "citadel");
cdk.Tags.of(app).add("ManagedBy", "cdk");

// CIT-215: Deployment provenance — GitSha / GitRef tags on every stack.
// Resolved from CDK context `gitSha`/`gitRef` (passed by deploy.sh via
// `--context gitSha=$(git rev-parse HEAD)`), falling back to env
// CITADEL_GIT_SHA / CITADEL_GIT_REF, else `unknown`. Never shells out to git
// and never throws, so synth stays deterministic and CI without .git works.
// Read the tag back with
//   aws cloudformation describe-stacks --stack-name <stack> --query 'Stacks[0].Tags'
// then answer "is fix X deployed?" with `git merge-base --is-ancestor <fix> <GitSha>`.
applyGitProvenanceTags(
  app,
  resolveGitProvenance({ context: (key) => app.node.tryGetContext(key) }),
);

// cdk-nag: AwsSolutions pack. Errors fail `cdk synth`. Escape hatch: -c nag=false
if (app.node.tryGetContext("nag") !== "false") {
  // writeSuppressionsToCloudFormation is deliberately OFF: the compat
  // shim (lib/nag-suppressions-compat.ts) already writes `cdk_nag`
  // metadata directly, scoped to exactly the resources each call site
  // targets — matching v2's own behavior byte-for-byte. Enabling cdk-nag
  // v3's own WriteNagSuppressionsToCloudFormationAspect here would ALSO
  // run (it walks every CfnResource and copies every ancestor's
  // acknowledgment onto it), producing a strictly larger, divergent
  // metadata set. See the shim's module doc comment for the measured
  // before/after diff that caught this.
  // AppliesToAwareChecks (CIT-571) makes `appliesTo` real: a suppression that
  // names findings silences only those, so a new Resource::* grant fails
  // synth even though a stack-wide IAM5 suppression exists.
  cdk.Validations.of(app).addPlugins(
    new AppliesToAwareChecks(new AwsSolutionsChecks(app, { verbose: true })),
  );

  // Framework-generated constructs (CDK-owned). Scoped to exact paths, not stack-wide.
  const frameworkSuppressions = [
    {
      id: "AwsSolutions-IAM4",
      reason:
        "CDK framework Lambda uses AWSLambdaBasicExecutionRole; not controlled by application code.",
      appliesTo: [
        "Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole",
      ],
    },
    {
      id: "AwsSolutions-IAM5",
      reason:
        "CDK framework Lambda uses wildcards against CloudWatch Logs and CDK asset bucket; not controlled by application code. Resource::* is the LogRetention function's logs:PutRetentionPolicy/DeleteRetentionPolicy (the log group is created at deploy time) and the BucketDeployment function's cloudfront:CreateInvalidation/GetInvalidation.",
      appliesTo: ["Resource::*"],
    },
    {
      id: "AwsSolutions-L1",
      reason:
        "CDK framework manages this Lambda runtime version; will update on next CDK bump.",
    },
  ];
  const frameworkPaths: Array<[cdk.Stack, string]> = [
    [
      backendStack,
      `/${backendStack.stackName}/LogRetentionaae0aa3c5b4d4f87b02d85b201efdd8a`,
    ],
    // Singleton Lambda behind AwsCustomResource (RoleGateModeSeed,
    // LiveMembershipModeSeed).
    [
      backendStack,
      `/${backendStack.stackName}/AWS679f53fac002430cb0da5b7982bd2287`,
    ],
    // Singleton Lambda behind AwsCustomResource (GovernanceEnforceSeed,
    // GovernanceEffectiveAtSeed; CIT-558).
    [
      governanceStack,
      `/${governanceStack.stackName}/AWS679f53fac002430cb0da5b7982bd2287`,
    ],
    [
      servicesStack,
      `/${servicesStack.stackName}/Custom::CDKBucketDeployment8693BB64968944B69AAFB0CC9EB8756C`,
    ],
    [
      servicesStack,
      `/${servicesStack.stackName}/BucketNotificationsHandler050a0587b7544547bf325f094a3db834`,
    ],
    [
      servicesStack,
      `/${servicesStack.stackName}/AWS679f53fac002430cb0da5b7982bd2287`,
    ],
    [
      frontendStack,
      `/${frontendStack.stackName}/Custom::CDKBucketDeployment8693BB64968944B69AAFB0CC9EB8756C`,
    ],
  ];
  for (const [stack, path] of frameworkPaths) {
    NagSuppressions.addResourceSuppressionsByPath(
      stack,
      path,
      frameworkSuppressions,
      true,
    );
  }

  for (const stack of [
    backendStack,
    projectsStack,
    registryStack,
    servicesStack,
    arbiterStack,
    frontendStack,
    gatewayStack,
    governanceStack,
    telemetryStack,
  ]) {
    NagSuppressions.addStackSuppressions(stack, appLambdaSuppressions, true);
  }

  // SMG4 — renewed with a reason, not closed (CIT-570). Neither secret can be
  // rotated by a plain Secrets Manager rotation schedule:
  //  - AdminPasswordSecret holds only the TEMPORARY password the seed Lambda
  //    gives the first admin. Cognito forces a change at first sign-in, so the
  //    stored value stops being a credential then, and rotating the secret
  //    would not change any Cognito password.
  //  - GatewayOAuthSecret mirrors the Cognito app client secret that
  //    CognitoSecretSync copies in at create time. Rotating it means rotating
  //    the app client secret and updating its consumers together; no such
  //    Lambda exists.
  NagSuppressions.addResourceSuppressionsByPath(
    backendStack,
    `/${backendStack.stackName}/AdminPasswordSecret/Resource`,
    [
      {
        id: "AwsSolutions-SMG4",
        reason:
          "Holds only the temporary password for the seeded admin; Cognito forces a change at first sign-in, so the stored value is spent after that and rotating the secret would change no Cognito password. The operator overwrites the spent value with a tombstone after first sign-in (docs/DEPLOYMENT.md, After the first sign-in, tombstone the spent value). Tracked: AAF-NAG-SMG4-rotation. reviewBy: 2027-03-31.",
      },
    ],
  );
  NagSuppressions.addResourceSuppressionsByPath(
    servicesStack,
    `/${servicesStack.stackName}/GatewayOAuthSecret/Resource`,
    [
      {
        id: "AwsSolutions-SMG4",
        reason:
          "Mirrors the Cognito app client secret that CognitoSecretSync copies in at create time. The Confluence path that reads it is Disabled (CfnOutput ConfluenceIntegrationStatus), and Cognito cannot regenerate an app client secret, so rotation means creating a new app client and updating its consumers together; no rotation Lambda for that exists. Tracked: AAF-NAG-SMG4-rotation. reviewBy: 2027-03-31.",
      },
    ],
  );

  // IAM5 — Cognito smsRole requires sns:Publish on * (any phone number). AWS-documented pattern.
  NagSuppressions.addResourceSuppressionsByPath(
    backendStack,
    `/${backendStack.stackName}/UserPool/smsRole/Resource`,
    [
      {
        id: "AwsSolutions-IAM5",
        reason:
          "Cognito smsRole must grant sns:Publish on Resource::* to send SMS MFA codes to arbitrary phone numbers. AWS-standard pattern.",
        appliesTo: ["Resource::*"],
      },
    ],
  );

  // S1 — access logs bucket itself has no logging (avoid recursion).
  const accessLogsSuppression = [
    {
      id: "AwsSolutions-S1",
      reason:
        "Access logs bucket; enabling its own access logging would recurse.",
    },
  ];
  NagSuppressions.addResourceSuppressionsByPath(
    backendStack,
    `/${backendStack.stackName}/AccessLogsBucket/Resource`,
    accessLogsSuppression,
  );
  NagSuppressions.addResourceSuppressionsByPath(
    servicesStack,
    `/${servicesStack.stackName}/AccessLogsBucket/Resource`,
    accessLogsSuppression,
  );
  NagSuppressions.addResourceSuppressionsByPath(
    frontendStack,
    `/${frontendStack.stackName}/AccessLogsBucket/Resource`,
    accessLogsSuppression,
  );
  NagSuppressions.addResourceSuppressionsByPath(
    frontendStack,
    `/${frontendStack.stackName}/CloudFrontLogsBucket/Resource`,
    accessLogsSuppression,
  );

  // COG8 — Cognito threat protection needs FeaturePlan.PLUS, which adds a
  // per-MAU cost. Owner decision 2026-12-08: both pools stay on ESSENTIALS.
  // The decision, the cost of Plus and how to switch are recorded in
  // docs/DEPLOYMENT.md ("Edge hardening decisions", "Cognito Plus (not
  // enabled)"). Tracked: AAF-NAG-COG8-plus.
  const cog8Suppression = [
    {
      id: "AwsSolutions-COG8",
      reason:
        "Owner decision 2026-12-08: both pools stay on the Essentials feature plan (FeaturePlan.ESSENTIALS) because threat protection needs FeaturePlan.PLUS (per-MAU cost). The WAF on the CloudFront distribution does not cover Cognito endpoints, so this is an accepted gap recorded in docs/DEPLOYMENT.md (Edge hardening decisions, Cognito Plus (not enabled)). Review before self sign-up opens. Tracked: AAF-NAG-COG8-plus. reviewBy: 2027-03-31.",
    },
  ];
  NagSuppressions.addResourceSuppressionsByPath(
    backendStack,
    `/${backendStack.stackName}/UserPool/Resource`,
    cog8Suppression,
  );
  NagSuppressions.addResourceSuppressionsByPath(
    servicesStack,
    `/${servicesStack.stackName}/GatewayUserPool/Resource`,
    cog8Suppression,
  );

  // IAM5 Resource::* — residual after narrowing sts:AssumeRole to citadel-*.
  // sts:GetCallerIdentity and similar account-scoped admin/Bedrock/Cognito/Lambda
  // management actions cannot be resource-scoped per AWS IAM. Each path listed
  // below has been individually reviewed. Tracked: AAF-NAG-IAM5-star. reviewBy: 2027-03-31.
  const resourceStarSuppression = [
    {
      id: "AwsSolutions-IAM5",
      reason:
        "sts:GetCallerIdentity and similar account-scoped admin actions (Bedrock inference discovery, Cognito listing, Lambda management) have no resource-level support per AWS IAM. sts:AssumeRole narrowed separately. Tracked: AAF-NAG-IAM5-star. reviewBy: 2027-03-31.",
      appliesTo: ["Resource::*"],
    },
  ];
  const resourceStarPaths: Array<[cdk.Stack, string]> = [
    [
      projectsStack,
      "DocumentUploadResolverFunction/ServiceRole/DefaultPolicy/Resource",
    ],
    [
      backendStack,
      "IntegrationResolverFunction/ServiceRole/DefaultPolicy/Resource",
    ],
    [
      backendStack,
      "AgentMessageHandlerFunction/ServiceRole/DefaultPolicy/Resource",
    ],
    [
      backendStack,
      "DataStoreResolverFunction/ServiceRole/DefaultPolicy/Resource",
    ],
    [servicesStack, "CognitoSecretHandler/ServiceRole/DefaultPolicy/Resource"],
    [servicesStack, "HldPdfGenerator/ServiceRole/DefaultPolicy/Resource"],
    [
      servicesStack,
      "HldPdfCreatedNotifierV2/ServiceRole/DefaultPolicy/Resource",
    ],
    [servicesStack, "HealthMonitorFunction/ServiceRole/DefaultPolicy/Resource"],
    // Phase 1 server-side ingestion: residual Resource::* is only the
    // un-scopable xray:Put* (tracing ACTIVE) + cloudwatch:PutMetricData
    // (namespace-conditioned to Citadel/DocumentIngestion). All
    // bedrock/dynamodb/events/ssm grants are resource-scoped.
    [
      servicesStack,
      "DocumentIngestStartFunction/ServiceRole/DefaultPolicy/Resource",
    ],
    [
      servicesStack,
      "DocumentIngestPollerFunction/ServiceRole/DefaultPolicy/Resource",
    ],
    [
      servicesStack,
      "AgentIntakeSingleRuntime/ExecutionRole/DefaultPolicy/Resource",
    ],
    [arbiterStack, "AgentCredentialVender/ServiceRole/DefaultPolicy/Resource"],
    [arbiterStack, "WorkerAgentWrapper/ServiceRole/DefaultPolicy/Resource"],
    [
      frontendStack,
      "UpdateEmailTemplatesFunction/ServiceRole/DefaultPolicy/Resource",
    ],
    [gatewayStack, "AppPublishHandler/ServiceRole/DefaultPolicy/Resource"],
    [
      backendStack,
      "RegistryProvisionerFunction/ServiceRole/DefaultPolicy/Resource",
    ],
    [
      registryStack,
      "RegistryAgentRecordResolverFunction/ServiceRole/DefaultPolicy/Resource",
    ],
    // Board task 10c3bf48: residual Resource::* on ToolRunResolverFunction
    // is only the un-scopable xray:PutTraceSegments/PutTelemetryRecords
    // from `tracing: lambda.Tracing.ACTIVE` (services-stack.ts) — the
    // registry grant is resource-scoped (see registryArnPaths below) and
    // lambda:InvokeFunction is scoped to the worker wrapper's exact ARN.
    [
      servicesStack,
      "ToolRunResolverFunction/ServiceRole/DefaultPolicy/Resource",
    ],
    // Production evidence 2026-11-20T05:27Z: residual Resource::* is only
    // the un-scopable cloudwatch:PutMetricData (registry-stack.ts),
    // namespace-conditioned to "RegistrySync" in code so the SyncFailure
    // alarm metric can land instead of logging AccessDenied. The
    // agent-registry grant is resource-scoped separately (registryArnPaths
    // below).
    [registryStack, "RegistrySyncLambda/ServiceRole/DefaultPolicy/Resource"],
  ];
  for (const [stack, path] of resourceStarPaths) {
    NagSuppressions.addResourceSuppressionsByPath(
      stack,
      `/${stack.stackName}/${path}`,
      resourceStarSuppression,
    );
  }

  // IAM5 — US-IMP lazy trust-path. The agent-config-resolver performs
  // READ-ONLY IAM introspection of an imported agent's operator-supplied
  // invocation.roleArn during activation. That role is not citadel-prefixed
  // (and may be cross-account), so the grants are scoped to THIS account's
  // role/* and policy/* IAM namespace (account-scoped, never bare Resource::*).
  NagSuppressions.addResourceSuppressionsByPath(
    backendStack,
    `/${backendStack.stackName}/AgentConfigResolverFunction/ServiceRole/DefaultPolicy/Resource`,
    [
      {
        id: "AwsSolutions-IAM5",
        reason:
          "Lazy trust-path activation issues read-only IAM introspection " +
          "(iam:GetRole/GetRolePolicy/ListRolePolicies/ListAttachedRolePolicies/" +
          "GetPolicy/GetPolicyVersion) on an imported agent's operator-supplied " +
          "invocation.roleArn, which is not citadel-prefixed. Scoped to this " +
          "account's role/* and policy/* namespace (account-scoped, not bare *); " +
          "GetPolicy/GetPolicyVersion additionally cover the AWS-managed " +
          "policy/* namespace (arn:aws:iam::aws:policy/*) so an attached " +
          "managed policy can be read; no write or assume granted. " +
          "Tracked: AAF-NAG-IAM5-trustpath.",
        appliesTo: [
          { regex: "/^Resource::arn:aws:iam::.*:role\\/\\*$/g" },
          { regex: "/^Resource::arn:aws:iam::.*:policy\\/\\*$/g" },
        ],
      },
    ],
  );

  // IAM5 — Phase-2 cross-account trust-path. When an imported agent's
  // invocation.roleArn is cross-account and the operator supplied a
  // READ-ONLY invocation.analysisRoleArn, the agent-config-resolver
  // assumes that analysis role to run read-only IAM introspection in
  // the role's home account. The analysis role is operator-supplied
  // and may live in ANY account, so sts:AssumeRole is scoped to the
  // cross-account IAM role namespace (arn:aws:iam::*:role/*) rather
  // than this account; the externalId is the runtime confused-deputy
  // control. Additive to the read-only introspection suppression above.
  NagSuppressions.addResourceSuppressionsByPath(
    backendStack,
    `/${backendStack.stackName}/AgentConfigResolverFunction/ServiceRole/DefaultPolicy/Resource`,
    [
      {
        id: "AwsSolutions-IAM5",
        reason:
          "cross-account read-only analysis-role assume for trust-path; " +
          "wildcard account is required (operator-supplied target role may live in any account); " +
          "IAM-enforced: the grant carries a Null sts:ExternalId=false condition, so an assume " +
          "without an ExternalId is denied; target role must trust Citadel under that ExternalId",
        appliesTo: [{ regex: "/^Resource::arn:aws:iam::\\*:role\\/\\*$/g" }],
      },
    ],
  );

  // IAM5 — CIT-689: the handler's AgentCore invoke grant. The runtime id comes
  // from SSM or from an imported agent's record at run time, so the id segment
  // stays a wildcard. The account is fixed to this account (a cross-account
  // runtime is reached through the assumed invoke role above, not this grant).
  // The region stays a wildcard because an imported same-account runtime can be
  // in another region (InvokeAgentRuntime takes the region from the agent's
  // record, agent-message-handler.ts sendMessageToAgentCore).
  NagSuppressions.addResourceSuppressionsByPath(
    backendStack,
    `/${backendStack.stackName}/AgentMessageHandlerFunction/ServiceRole/DefaultPolicy/Resource`,
    [
      {
        id: "AwsSolutions-IAM5",
        reason:
          "bedrock-agentcore:InvokeAgentRuntime only, on runtime ARNs of this account. " +
          "The runtime id is read from SSM or an imported agent record at run time, so it cannot be named at synth time. " +
          "The region is a wildcard because an imported same-account runtime can sit in another region. " +
          "Cross-account runtimes are invoked through the assumed invoke role, not through this statement. " +
          "Tracked: CIT-689.",
        appliesTo: [
          {
            regex:
              "/^Resource::arn:aws:bedrock-agentcore:\\*:.*:runtime\\/\\*$/g",
          },
        ],
      },
    ],
  );

  // IAM5 — CIT-689: the intake runtime's model invoke grant. Region is a
  // wildcard because a cross-region inference profile routes to the model in
  // other regions, so the foundation-model ARN of the profile's target is not
  // in this stack's region. The model families (anthropic.claude-*, amazon.*)
  // match the other model-invoking roles in arbiter-stack.ts; the profile
  // wildcard is limited to this account's inference profiles.
  NagSuppressions.addResourceSuppressionsByPath(
    servicesStack,
    `/${servicesStack.stackName}/AgentIntakeSingleRuntime/ExecutionRole/DefaultPolicy/Resource`,
    [
      {
        id: "AwsSolutions-IAM5",
        reason:
          "bedrock:InvokeModel and InvokeModelWithResponseStream on anthropic.claude-* and amazon.* foundation models and on this account's inference profiles. " +
          "The model id is chosen by the operator in the model catalog, so the version suffix is a wildcard. " +
          "The region is a wildcard because a cross-region inference profile routes to the model in other regions. " +
          "Tracked: CIT-689.",
        appliesTo: [
          {
            regex:
              "/^Resource::arn:aws:bedrock:\\*::foundation-model\\/.+\\*$/g",
          },
          {
            regex:
              "/^Resource::arn:aws:bedrock:\\*:.*:inference-profile\\/\\*$/g",
          },
        ],
      },
    ],
  );

  // IAM5 — Phase-2 cross-account INVOKE. When an imported agent's
  // invocation.roleArn is cross-account, the agent-message-handler
  // assumes that operator-supplied invoke role (externalId-gated) and
  // runs the AWS-native protocol invoke under the assumed credentials.
  // The invoke role is operator-supplied and may live in ANY account,
  // so sts:AssumeRole is scoped to the cross-account IAM role namespace
  // (arn:aws:iam::*:role/*) rather than this account; the externalId is
  // the runtime confused-deputy control. Additive to the Resource::*
  // suppression already registered for this role above.
  NagSuppressions.addResourceSuppressionsByPath(
    backendStack,
    `/${backendStack.stackName}/AgentMessageHandlerFunction/ServiceRole/DefaultPolicy/Resource`,
    [
      {
        id: "AwsSolutions-IAM5",
        reason:
          "cross-account invoke-role assume for imported agents; " +
          "wildcard account is required (operator-supplied target role may live in any account); " +
          "IAM-enforced: the grant carries a Null sts:ExternalId=false condition, so an assume " +
          "without an ExternalId is denied; target role must trust Citadel under that ExternalId",
        appliesTo: [{ regex: "/^Resource::arn:aws:iam::\\*:role\\/\\*$/g" }],
      },
    ],
  );

  // IAM5 — Query.getPlatformAlarms (board task 4cc234d1). cloudwatch:DescribeAlarms
  // does not support resource-level permissions (CloudWatch alarms are not
  // ARN-scopable for Describe* actions) — AWS IAM evidence:
  // https://docs.aws.amazon.com/service-authorization/latest/reference/list_amazoncloudwatch.html
  // Resource "*" is the only valid grant for this action; reads are further
  // narrowed at call time by AlarmNamePrefix="citadel-" and the resolver is
  // admin-gated (isAdminFromEvent). No sqs:GetQueueAttributes or other
  // permission is granted to this function. Moved here from BackendStack
  // alongside the Lambda itself (board task 4cc234d1, backend-stack-split
  // removals-only policy) — same IAM statement, same suppression reason.
  NagSuppressions.addResourceSuppressionsByPath(
    telemetryStack,
    `/${telemetryStack.stackName}/PlatformHealthResolverFunction/ServiceRole/DefaultPolicy/Resource`,
    [
      {
        id: "AwsSolutions-IAM5",
        reason:
          "cloudwatch:DescribeAlarms has no resource-level permissions (not " +
          'ARN-scopable); Resource "*" is the only valid grant. Narrowed at ' +
          "call time by AlarmNamePrefix; resolver is admin-gated.",
        appliesTo: [{ regex: "/^Resource::\\*$/g" }],
      },
    ],
  );

  // IAM5 — ProvisionerRoleSweeperFunction (CIT-602, TelemetryStack: the backend
  // stack is being split and must not gain resources). iam:ListRoles has no
  // resource-level scoping, so it needs Resource::* (the sweeper filters the
  // listing by name prefix in code); every other IAM action is scoped to the
  // transient provisioner role family citadel-ds-prov-*. cloudwatch:PutMetricData
  // has no resource-level scoping either and is narrowed by a cloudwatch:namespace
  // StringEquals condition to Citadel/Reconciler. Named here so no other function
  // is covered.
  NagSuppressions.addResourceSuppressionsByPath(
    telemetryStack,
    `/${telemetryStack.stackName}/ProvisionerRoleSweeperFunction/ServiceRole/DefaultPolicy/Resource`,
    [
      {
        id: "AwsSolutions-IAM5",
        reason:
          "iam:ListRoles supports no resource-level scoping, so Resource must be *; the sweeper keeps only roles named citadel-ds-prov-*. The delete, detach and read actions are scoped to arn:aws:iam::<account>:role/citadel-ds-prov-*, the transient provisioner role family; no role-minting action is granted. cloudwatch:PutMetricData has no resource-level scoping and is narrowed by a cloudwatch:namespace StringEquals condition to Citadel/Reconciler.",
        appliesTo: [
          "Resource::*",
          {
            regex:
              "/^Resource::arn:aws:iam::(<AWS::AccountId>|[0-9]{12}):role\\/citadel-ds-prov-\\*$/g",
          },
        ],
      },
    ],
  );

  // CloudFront — CFR2 (WAF, now attached from the us-east-1 EdgeStack) and
  // CFR7 (OAI, now OAC) are fixed, so their suppressions are gone (CIT-570).
  // The two that remain cannot be met in code today.
  NagSuppressions.addResourceSuppressionsByPath(
    frontendStack,
    `/${frontendStack.stackName}/FrontendDistribution`,
    [
      {
        id: "AwsSolutions-CFR1",
        reason:
          "Geo restriction is not applied: the allowed countries differ per deployment, so no list can be set in code. The EdgeStack web ACL adds IP-reputation and per-IP rate rules. Tracked: AAF-NAG-CFR1. reviewBy: 2027-03-31.",
      },
      {
        id: "AwsSolutions-CFR4",
        reason:
          "The default *.cloudfront.net certificate pins the viewer protocol to TLSv1 regardless of minimumProtocolVersion; clearing it needs an ACM certificate and a custom domain (CIT-327, a DNS decision). minimumProtocolVersion is already TLSv1.2_2021, so a custom certificate takes effect when attached. Tracked: AAF-NAG-CFR4. reviewBy: 2027-03-31.",
      },
    ],
  );

  // SQS3 — RegistrySyncDLQ is itself a dead-letter queue; adding a DLQ to a DLQ is unnecessary.
  NagSuppressions.addResourceSuppressionsByPath(
    registryStack,
    `/${registryStack.stackName}/RegistrySyncDLQ/Resource`,
    [
      {
        id: "AwsSolutions-SQS3",
        reason:
          "RegistrySyncDLQ is itself a dead-letter queue for the RegistrySyncLambda event source. Adding a DLQ to a DLQ is unnecessary.",
      },
    ],
  );

  // IAM5 — RegistryProvisionerFunction needs SLR wildcard for agent-registry service-linked role creation.
  // GA namespace migration: service principal moved from
  // bedrock-agentcore.amazonaws.com to agent-registry.amazonaws.com for the
  // registry-specific service-linked role (see backend-stack.ts).
  NagSuppressions.addResourceSuppressionsByPath(
    backendStack,
    `/${backendStack.stackName}/RegistryProvisionerFunction/ServiceRole/DefaultPolicy/Resource`,
    [
      {
        id: "AwsSolutions-IAM5",
        reason:
          "iam:CreateServiceLinkedRole requires wildcard on the SLR path. Scoped to agent-registry.amazonaws.com service only.",
        appliesTo: [
          "Resource::arn:aws:iam::*:role/aws-service-role/agent-registry.amazonaws.com/*",
        ],
      },
    ],
  );

  // IAM5 — cloudwatch:PutMetricData has no resource-level scoping, so Resource
  // must be *. Each statement is narrowed by a cloudwatch:namespace
  // StringEquals condition to the namespaces the function writes (CIT-571:
  // named here instead of riding on the bare stack-wide IAM5 acknowledgement).
  const putMetricDataPaths: Array<[string, string]> = [
    ["ReconcileAppsMetaScheduledFunction", "Citadel/Reconciler"],
    ["AgentConfigResolverFunction", "Citadel/Resolvers"],
    ["ToolConfigResolverFunction", "Citadel/Resolvers"],
    ["ExecutionResolverFunction", "Citadel/Workflows and Citadel/Resolvers"],
    ["WorkflowProgressFanoutFunction", "Citadel/Workflows"],
  ];
  for (const [fn, namespaces] of putMetricDataPaths) {
    NagSuppressions.addResourceSuppressionsByPath(
      backendStack,
      `/${backendStack.stackName}/${fn}/ServiceRole/DefaultPolicy/Resource`,
      [
        {
          id: "AwsSolutions-IAM5",
          reason:
            "cloudwatch:PutMetricData has no resource-level scoping, so Resource must be *; the statement is narrowed by a cloudwatch:namespace StringEquals condition to " +
            namespaces +
            ", the only namespaces the function writes.",
          appliesTo: ["Resource::*"],
        },
      ],
    );
  }

  // IAM5 — role-name wildcards on the vended role families (citadel-agent-*,
  // citadel-ds-*, citadel-int-*). They were allowed stack-wide by a pattern in
  // appLambdaSuppressions, so any function in any stack could add one without
  // synth noticing. Each function that holds one is named here with the
  // families it may name (CIT-571); a new function, or a function that widens
  // to another family, fails synth.
  const roleFamilyPaths: Array<[cdk.Stack, string, string[]]> = [
    [arbiterStack, "AgentCredentialVender", ["agent"]],
    [arbiterStack, "WorkerAgentWrapper", ["agent"]],
    [arbiterStack, "GovernanceUiResolverFn", ["agent", "ds", "int"]],
    [backendStack, "DataStoreResolverFunction", ["ds"]],
    // CIT-782: the integration resolver mints and manages citadel-int-* roles
    // and the gateway registration handler deletes them.
    [backendStack, "IntegrationResolverFunction", ["int"]],
    [backendStack, "GatewayRegistrationHandler", ["int"]],
    // CIT-218: the import resolver mints and manages citadel-imp-* roles and
    // assumes them for a test or probe; the agent configuration resolver
    // deletes them with the record; the message handler assumes them.
    [registryStack, "AgentImportResolverFunction", ["imp"]],
    [backendStack, "AgentConfigResolverFunction", ["imp"]],
    [backendStack, "AgentMessageHandlerFunction", ["imp"]],
    [gatewayStack, "AppPublishHandler", ["agent"]],
    [servicesStack, "HealthMonitorFunction", ["ds"]],
  ];
  for (const [stack, fn, families] of roleFamilyPaths) {
    NagSuppressions.addResourceSuppressionsByPath(
      stack,
      `/${stack.stackName}/${fn}/ServiceRole/DefaultPolicy/Resource`,
      [
        {
          id: "AwsSolutions-IAM5",
          reason:
            "Role-name wildcard on the platform-vended role families " +
            families.map((f) => `citadel-${f}-*`).join(", ") +
            " in this account (sts:AssumeRole / iam:GetRole style grants whose target role id is generated at runtime). The family list is the one this function uses; another family fails synth.",
          appliesTo: [
            {
              regex: `/^Resource::arn:aws:iam::(<AWS::AccountId>|[0-9]{12}):role\\/citadel-(${families.join("|")})-\\*$/g`,
            },
          ],
        },
      ],
    );
  }

  // IAM5 — the integration resolver's one read on the platform brokers' function
  // URLs (CIT-813). `lambda:GetFunctionUrlConfig` on citadel-cap-*-<env> names
  // the broker functions of this account, region and environment; the
  // wildcard is the broker name. Only that function holds it.
  NagSuppressions.addResourceSuppressionsByPath(
    backendStack,
    `/${backendStack.stackName}/IntegrationResolverFunction/ServiceRole/DefaultPolicy/Resource`,
    [
      {
        id: "AwsSolutions-IAM5",
        reason:
          "lambda:GetFunctionUrlConfig on the platform capability brokers (citadel-cap-*-<environment>) in this account and region. The wildcard is the broker name; the action is a read and the integration resolver holds no invoke action on them.",
        appliesTo: [
          {
            regex:
              "/^Resource::arn:aws:lambda:[a-z0-9-]+:([0-9]{12}|<AWS::AccountId>):function:citadel-cap-\\*-[a-z0-9]+$/g",
          },
        ],
      },
    ],
  );

  // IAM5 — the credential vender's one read on the platform brokers' function
  // URLs (CIT-826). `lambda:GetFunctionUrlConfig` on citadel-cap-*-<env> names
  // the broker functions of this account, region and environment; the
  // wildcard is the broker name. The vender reads the URL of a broker that an
  // agent declares and returns it with the vend. Only that function holds it,
  // and it holds no invoke action on a broker.
  NagSuppressions.addResourceSuppressionsByPath(
    arbiterStack,
    `/${arbiterStack.stackName}/AgentCredentialVender/ServiceRole/DefaultPolicy/Resource`,
    [
      {
        id: "AwsSolutions-IAM5",
        reason:
          "lambda:GetFunctionUrlConfig on the platform capability brokers (citadel-cap-*-<environment>) in this account and region. The wildcard is the broker name; the action is a read and the credential vender holds no invoke action on them.",
        appliesTo: [
          {
            regex:
              "/^Resource::arn:aws:lambda:[a-z0-9-]+:([0-9]{12}|<AWS::AccountId>):function:citadel-cap-\\*-[a-z0-9]+$/g",
          },
        ],
      },
    ],
  );

  // IAM5 — Registry ARN wildcards for AgentCore registry CRUD operations.
  //
  // appliesTo regex covers TWO token shapes for the same underlying
  // resource (the AgentCore registry ARN's wildcard sub-resources):
  //   1. <AgentCoreRegistry.RegistryArn>/* — direct construct reference,
  //      used only in BackendStack (where the registry is created).
  //   2. <SsmParameterValue...Parameter>/* or <...SsmLookupParameter>/* —
  //      every OTHER stack resolves the registry ARN via SSM
  //      (valueForStringParameter or fromStringParameterName) rather than
  //      a cross-stack construct reference, per the registry-id-via-ssm
  //      migration (commits 2626249, 727133b) — this was already the case
  //      before this branch's dependency-cycle fix and was previously
  //      masked because synth never reached the cdk-nag pass. Same
  //      resource (the registry ARN's sub-resources), same suppression
  //      reasoning, just a different token shape depending on how the
  //      value entered the stack.
  const registryArnSuppression = [
    {
      id: "AwsSolutions-IAM5",
      reason:
        "AgentCore registry operations require wildcard on registry ARN sub-resources (agents, tools, versions). Scoped to the specific registry ARN, however it was resolved into the stack (direct construct reference or SSM parameter lookup).",
      appliesTo: [
        {
          regex:
            "/^Resource::<AgentCoreRegistry\\.RegistryArn>\\/(\\*|record\\/\\*)$/g",
        },
        {
          regex:
            "/^Resource::<[A-Za-z0-9]*SsmParameterValue[A-Za-z0-9]*Parameter>\\/\\*$/g",
        },
        {
          regex: "/^Resource::<[A-Za-z0-9]*SsmLookupParameter>\\/\\*$/g",
        },
      ],
    },
  ];
  const registryArnPaths: Array<[cdk.Stack, string]> = [
    [registryStack, "RegistrySyncLambda/ServiceRole/DefaultPolicy/Resource"],
    [
      backendStack,
      "AgentConfigResolverFunction/ServiceRole/DefaultPolicy/Resource",
    ],
    [
      registryStack,
      "AgentImportResolverFunction/ServiceRole/DefaultPolicy/Resource",
    ],
    [
      backendStack,
      "ToolConfigResolverFunction/ServiceRole/DefaultPolicy/Resource",
    ],
    [arbiterStack, "FabricatorAgent/ServiceRole/DefaultPolicy/Resource"],
    [arbiterStack, "SupervisorAgent/ServiceRole/DefaultPolicy/Resource"],
    [arbiterStack, "WorkerAgentWrapper/ServiceRole/DefaultPolicy/Resource"],
    [arbiterStack, "GovernanceUiResolverFn/ServiceRole/DefaultPolicy/Resource"],
    [
      arbiterStack,
      "SeedAgentConfigFunction/ServiceRole/DefaultPolicy/Resource",
    ],
    [
      registryStack,
      "RegistryAgentRecordResolverFunction/ServiceRole/DefaultPolicy/Resource",
    ],
    [
      backendStack,
      "ReconcileAppsMetaScheduledFunction/ServiceRole/DefaultPolicy/Resource",
    ],
    // Workflow and execution resolvers read the registry record for the app
    // ACL (utils/write-gate.ts); the conversation and document-upload
    // resolvers read it to resolve the agent behind a conversation or an
    // upload. GetRegistryRecord only, scoped to the registry ARN + its
    // records. Previously covered by the bare stack-wide IAM5 acknowledgement
    // (CIT-571).
    [
      backendStack,
      "WorkflowResolverFunction/ServiceRole/DefaultPolicy/Resource",
    ],
    [
      backendStack,
      "ExecutionResolverFunction/ServiceRole/DefaultPolicy/Resource",
    ],
    [
      projectsStack,
      "ConversationResolverFunction/ServiceRole/DefaultPolicy/Resource",
    ],
    [
      projectsStack,
      "DocumentUploadResolverFunction/ServiceRole/DefaultPolicy/Resource",
    ],
    // Tier-3 agent import (B1): the manifest RESULT handler reads the
    // DRAFT import record and updates only its custom metadata
    // (GetRegistryRecord + UpdateRegistryRecord), scoped to the
    // registry ARN + its records (<AgentCoreRegistry.RegistryArn>/*).
    [
      registryStack,
      "AgentImportManifestResultHandler/ServiceRole/DefaultPolicy/Resource",
    ],
    [
      servicesStack,
      "AgentIntakeSingleRuntime/ExecutionRole/DefaultPolicy/Resource",
    ],
    // Intake post-fabrication orchestration resolver: registry record
    // CRUD-without-delete (activation status transitions + app record
    // creation), scoped to the registry ARN + its records.
    [
      servicesStack,
      "IntakeOrchestrationResolverFunction/ServiceRole/DefaultPolicy/Resource",
    ],
    // AgentReleaseWriterRole (backend-stack.ts): assumed by
    // AgentReleaseResolverFunction (governance-stack.ts) to read the
    // AgentCore registry record being released via GetRegistryRecord
    // only. Not a fresh per-function ServiceRole — the shared, hand-named
    // writer role — so its DefaultPolicy lives under backendStack.
    // Both the registry-read grant and the evalSuitesTable UpdateItem
    // grant on the shared writer role are attached via
    // addToPrincipalPolicy directly on agentReleaseWriterRole (imported
    // from BackendStack), so both statements inline onto this single
    // DefaultPolicy path — no separate GovernanceStack-hosted iam.Policy
    // resource exists for either grant.
    [backendStack, "AgentReleaseWriterRole/DefaultPolicy/Resource"],
    // Publish handler owner gate (finding 13a58234): GetRegistryRecord
    // only, scoped to the registry ARN + its records, to fetch the app's
    // manifest for the owner-role check before any provisioning/teardown.
    [gatewayStack, "AppPublishHandler/ServiceRole/DefaultPolicy/Resource"],
    // Agent-code org/role gate (finding 1a9181a4): GetRegistryRecord
    // only, scoped to the registry ARN + its records, to fetch the
    // agent's Registry record for the org reconciliation check before any
    // S3/DynamoDB access. Same shape as the publish handler's grant above.
    [
      registryStack,
      "AgentCodeResolverFunction/ServiceRole/DefaultPolicy/Resource",
    ],
    // SeedSmokeEchoToolFunction (services-stack.ts, every environment):
    // Create + Get + List + Update + SubmitForApproval to seed the smoke
    // echo tool in the AgentCore registry. Update is used only on a record
    // that carries the seeder's own fixture marker.
    [
      servicesStack,
      "SeedSmokeEchoToolFunction/ServiceRole/DefaultPolicy/Resource",
    ],
    // Board task 10c3bf48: ToolRunResolverFunction's registry grant was
    // narrowed to GetRegistryRecord only (ListRegistryRecords removed —
    // resolveToolConfig's registry path never calls it, see
    // services-stack.ts). The residual /* wildcard is the record
    // sub-resource GetRegistryRecord always addresses; registryArn itself
    // comes from SSM, so this grants read on exactly one registry.
    [
      servicesStack,
      "ToolRunResolverFunction/ServiceRole/DefaultPolicy/Resource",
    ],
  ];
  for (const [stack, path] of registryArnPaths) {
    NagSuppressions.addResourceSuppressionsByPath(
      stack,
      `/${stack.stackName}/${path}`,
      registryArnSuppression,
    );
  }

  // IAM5 — AgentImportResolverFunction discovery policy
  // (buildImportDiscoveryPolicy) grants read-only List/Describe/Get
  // across the phase-1 substrates with Resource '*', which those
  // List/Describe APIs do not support resource-level scoping for.
  // Additive to the registry-ARN suppression already registered for
  // this role above.
  NagSuppressions.addResourceSuppressionsByPath(
    registryStack,
    `/${registryStack.stackName}/AgentImportResolverFunction/ServiceRole/DefaultPolicy/Resource`,
    [
      {
        id: "AwsSolutions-IAM5",
        reason: "read-only discovery list/describe requires * resource",
        appliesTo: ["Resource::*"],
      },
    ],
  );

  // IAM5 — US-IMP-018 ECS source adapter endpoint resolution. The ECS
  // discovery substrate resolves a service's HTTP endpoint via
  // read-only ecs:ListClusters/ListServices/DescribeServices/
  // DescribeTaskDefinition (granted by buildImportDiscoveryPolicy) plus
  // read-only elasticloadbalancing:DescribeTargetGroups/
  // DescribeLoadBalancers. These List/Describe APIs have no
  // resource-level scoping, so they require Resource '*'. Additive to
  // the discovery suppression registered just above; read-only only.
  NagSuppressions.addResourceSuppressionsByPath(
    registryStack,
    `/${registryStack.stackName}/AgentImportResolverFunction/ServiceRole/DefaultPolicy/Resource`,
    [
      {
        id: "AwsSolutions-IAM5",
        reason: "read-only ECS/ELB discovery requires * resource",
        appliesTo: ["Resource::*"],
      },
    ],
  );

  // IAM5 — Phase-2 cross-account INVOKE for the import resolver. When
  // an import candidate's invocation.roleArn is cross-account, the
  // admin/architect-gated testImportedAgent / probeAgentCandidate
  // dry-run assumes that operator-supplied invoke role (externalId-
  // gated) and runs the AWS-native protocol invoke under the assumed
  // credentials. The invoke role is operator-supplied and may live in
  // ANY account, so sts:AssumeRole is scoped to the cross-account IAM
  // role namespace (arn:aws:iam::*:role/*) rather than this account;
  // the externalId is the runtime confused-deputy control. Additive to
  // the discovery + test-invoke suppressions already registered for
  // this role above.
  NagSuppressions.addResourceSuppressionsByPath(
    registryStack,
    `/${registryStack.stackName}/AgentImportResolverFunction/ServiceRole/DefaultPolicy/Resource`,
    [
      {
        id: "AwsSolutions-IAM5",
        reason:
          "cross-account invoke-role assume for imported-agent test/probe; " +
          "externalId-gated; operator-supplied target role must trust Citadel",
        appliesTo: [{ regex: "/^Resource::arn:aws:iam::\\*:role\\/\\*$/g" }],
      },
    ],
  );

  // IAM5 — AgentCodeResolverFunction's S3 grant on the code bucket's agents/*
  // prefix (read/write/list agent code artifacts). The base bucket ARN grant
  // (list) plus the agents/* prefix grant (get/put/version) is the same
  // narrowing pattern the generic appLambdaSuppressions S3-prefix regex
  // (`Resource::arn:aws:s3:::.+\/\*$`) already covers for LITERAL ARN
  // strings — this one is a CDK token reference (`<CodeBucketFF4C7AD6.Arn>
  // /agents/*`), which the literal-string regex does not match. Same IAM5
  // category, same narrowing rationale (prefix-scoped, not bucket-wide *).
  NagSuppressions.addResourceSuppressionsByPath(
    registryStack,
    `/${registryStack.stackName}/AgentCodeResolverFunction/ServiceRole/DefaultPolicy/Resource`,
    [
      {
        id: "AwsSolutions-IAM5",
        reason:
          "S3 grant scoped to the code bucket's agents/* prefix (CDK token " +
          "resource, not a literal ARN string) for get/put/version/list of " +
          "agent code artifacts. Narrow prefix, not bucket-wide wildcard.",
        appliesTo: [
          {
            regex: "/^Resource::<CodeBucket[A-F0-9]+\\.Arn>\\/agents\\/\\*$/g",
          },
        ],
      },
    ],
  );
}
