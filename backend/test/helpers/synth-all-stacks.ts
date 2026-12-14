/**
 * Synthesizes the real BackendStack and the satellite stacks wired as
 * `bin/app.ts` wires them. Shared by the all-stacks env contract guard and
 * the ledger retention wiring test.
 *
 * Callers must run the asset scaffolding (`scaffoldBackendAssetDirs` and
 * friends) before importing this module, because the stacks resolve their
 * Lambda assets while they are constructed.
 */
import * as cdk from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { AwsSolutionsChecks } from "cdk-nag";
import { AppliesToAwareChecks } from "../../lib/nag-suppressions-compat";
import { ArbiterStack } from "../../lib/arbiter-stack";
import { BackendStack } from "../../lib/backend-stack";
import { GatewayStack } from "../../lib/gateway-stack";
import { GovernanceStack } from "../../lib/governance-stack";
import { RegistryStack } from "../../lib/registry-stack";
import { ServicesStack } from "../../lib/services-stack";
import { TelemetryStack } from "../../lib/telemetry-stack";

export type StackKey =
  "registry" | "services" | "governance" | "gateway" | "telemetry" | "arbiter";

// ---------------------------------------------------------------------------
// Fixture: real BackendStack + satellites wired as bin/app.ts wires them.
// ---------------------------------------------------------------------------

export const ENV = { account: "123456789012", region: "us-east-1" };
const DEFAULT_ENV = ENV;

export interface Synthesized {
  templates: Record<StackKey, Template>;
  backend: Template;
}

export interface SynthOptions {
  /** Pin the stacks to this account, as the CI synth does (CDK_DEFAULT_ACCOUNT). */
  account?: string;
  /** Register the AwsSolutions pack the way bin/app.ts does; findings throw on synth. */
  nag?: boolean;
}

export function synthAllStacks(options: SynthOptions = {}): Synthesized {
  const app = new cdk.App({ context: { "aws:cdk:bundling-stacks": [] } });
  if (options.nag) {
    cdk.Validations.of(app).addPlugins(
      new AppliesToAwareChecks(new AwsSolutionsChecks(app, { verbose: true })),
    );
  }
  const environment = "test";
  const ENV = {
    account: options.account ?? DEFAULT_ENV.account,
    region: DEFAULT_ENV.region,
  };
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
    executionsTable: backend.executionsTable,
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
    backend: Template.fromStack(backend),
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
