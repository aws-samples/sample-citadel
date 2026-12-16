/**
 * The move manifest — the single source of truth for "what has moved out of
 * the backend stack, to where, and why".
 *
 * Phase 1 (decision 30e6d067): the projects / conversations / documents /
 * assessment / design-progress / planning / chatter domain moved from
 * BackendStack to CitadelProjectsStack.
 *
 * Phase 2 (decision 30e6d067, this stage): the registry / agent-import /
 * fabricator-request / fabricator-queue / fabrication-event / app-CRUD-
 * and-api-key domain moved from BackendStack to CitadelRegistryStack.
 * gateway-registration-handler and agent-config-resolver were NOT moved
 * this phase (see registry-stack.ts's file-header EXCLUSIONS section for
 * reasons); publishApp/unpublishApp resolvers (targeting a GatewayStack-
 * owned function) also stay in BackendStack, documented the same way.
 *
 * Every entry below was derived directly from a diff between the committed
 * pre-split baseline (`split-baseline/citadel-backend-dev.json`) and a
 * fresh synth of citadel-backend-dev + citadel-projects-dev +
 * citadel-registry-dev after each move — not hand-typed. Re-derive with the
 * same diff if the moved Lambdas' construct IDs ever change.
 */
import { AllowlistEntry } from "./rails/rail1-removals-only";
import { MovedLambdaMapping } from "./rails/rail6-iam-equivalence";
import { MovedResolverMapping } from "./rails/rail7-resolver-equivalence";
import { NormalizedPolicyStatement } from "./types";

/** Logical IDs the removals-only diff (rail 1) is allowed to see disappear from backend, with justification. */
export const REMOVAL_ALLOWLIST: AllowlistEntry[] = [
  // --- Lambda functions (14) ---
  {
    logicalId: "ProjectResolverFunction1AB69E16",
    justification:
      "Moved to CitadelProjectsStack (phase 1, decision 30e6d067).",
  },
  {
    logicalId: "ProjectResolverFunctionLogsC65D0DC1",
    justification: "LogGroup of ProjectResolverFunction; moved with it.",
  },
  {
    logicalId: "ProjectResolverFunctionServiceRoleD35F2FBB",
    justification: "Execution role of ProjectResolverFunction; moved with it.",
  },
  {
    logicalId: "ProjectResolverFunctionServiceRoleDefaultPolicy75B6E5A1",
    justification:
      "DefaultPolicy of ProjectResolverFunction's role; moved with it.",
  },
  {
    logicalId: "ConversationResolverFunctionA84FB482",
    justification:
      "Moved to CitadelProjectsStack (phase 1, decision 30e6d067).",
  },
  {
    logicalId: "ConversationResolverFunctionLogs1A830C4B",
    justification: "LogGroup of ConversationResolverFunction; moved with it.",
  },
  {
    logicalId: "ConversationResolverFunctionServiceRoleF6A23AA5",
    justification:
      "Execution role of ConversationResolverFunction; moved with it.",
  },
  {
    logicalId: "ConversationResolverFunctionServiceRoleDefaultPolicy017815CF",
    justification:
      "DefaultPolicy of ConversationResolverFunction's role; moved with it.",
  },
  {
    logicalId: "AgentResolverFunctionEF491ADF",
    justification:
      "Moved to CitadelProjectsStack (phase 1, decision 30e6d067).",
  },
  {
    logicalId: "AgentResolverFunctionLogs14A0600B",
    justification: "LogGroup of AgentResolverFunction; moved with it.",
  },
  {
    logicalId: "AgentResolverFunctionServiceRole5824F55A",
    justification: "Execution role of AgentResolverFunction; moved with it.",
  },
  {
    logicalId: "AgentResolverFunctionServiceRoleDefaultPolicy23EF618E",
    justification:
      "DefaultPolicy of AgentResolverFunction's role; moved with it.",
  },
  {
    logicalId: "DocumentUploadResolverFunction905C268F",
    justification:
      "Moved to CitadelProjectsStack (phase 1, decision 30e6d067).",
  },
  {
    logicalId: "DocumentUploadResolverFunctionLogsC5B9C38B",
    justification: "LogGroup of DocumentUploadResolverFunction; moved with it.",
  },
  {
    logicalId: "DocumentUploadResolverFunctionServiceRole31545179",
    justification:
      "Execution role of DocumentUploadResolverFunction; moved with it.",
  },
  {
    logicalId: "DocumentUploadResolverFunctionServiceRoleDefaultPolicy4277A959",
    justification:
      "DefaultPolicy of DocumentUploadResolverFunction's role; moved with it.",
  },
  {
    logicalId: "DocumentResolverFunctionADF84905",
    justification:
      "Moved to CitadelProjectsStack (phase 1, decision 30e6d067).",
  },
  {
    logicalId: "DocumentResolverFunctionLogs55EED230",
    justification: "LogGroup of DocumentResolverFunction; moved with it.",
  },
  {
    logicalId: "DocumentResolverFunctionServiceRole185574A3",
    justification: "Execution role of DocumentResolverFunction; moved with it.",
  },
  {
    logicalId: "DocumentResolverFunctionServiceRoleDefaultPolicy4635269E",
    justification:
      "DefaultPolicy of DocumentResolverFunction's role; moved with it.",
  },
  {
    logicalId: "ChatterPublisherFunction40B50CEA",
    justification:
      "Moved to CitadelProjectsStack (phase 1, decision 30e6d067).",
  },
  {
    logicalId: "ChatterPublisherFunctionLogs703E6915",
    justification: "LogGroup of ChatterPublisherFunction; moved with it.",
  },
  {
    logicalId: "ChatterPublisherFunctionServiceRoleBD9E5EE0",
    justification: "Execution role of ChatterPublisherFunction; moved with it.",
  },
  {
    logicalId: "ChatterPublisherFunctionServiceRoleDefaultPolicy3ACB2AD8",
    justification:
      "DefaultPolicy of ChatterPublisherFunction's role; moved with it.",
  },
  {
    logicalId: "ChatterResolverFunction3B170D4D",
    justification:
      "Moved to CitadelProjectsStack (phase 1, decision 30e6d067).",
  },
  {
    logicalId: "ChatterResolverFunctionLogsAC2AD360",
    justification: "LogGroup of ChatterResolverFunction; moved with it.",
  },
  {
    logicalId: "ChatterResolverFunctionServiceRole5E890AE9",
    justification:
      "Execution role of ChatterResolverFunction (no DefaultPolicy — no addToRolePolicy calls); moved with it.",
  },
  {
    logicalId: "ProjectProgressUpdater66E18062",
    justification:
      "Moved to CitadelProjectsStack (phase 1, decision 30e6d067).",
  },
  {
    logicalId: "ProjectProgressUpdaterLogs9A56750A",
    justification: "LogGroup of ProjectProgressUpdater; moved with it.",
  },
  {
    logicalId: "ProjectProgressUpdaterServiceRoleC9BF95C7",
    justification: "Execution role of ProjectProgressUpdater; moved with it.",
  },
  {
    logicalId: "ProjectProgressUpdaterServiceRoleDefaultPolicyA81D2263",
    justification:
      "DefaultPolicy of ProjectProgressUpdater's role; moved with it.",
  },
  {
    logicalId: "AssessmentCompletionNotifierF2243F8D",
    justification:
      "Moved to CitadelProjectsStack (phase 1, decision 30e6d067).",
  },
  {
    logicalId: "AssessmentCompletionNotifierLogsE93BC728",
    justification: "LogGroup of AssessmentCompletionNotifier; moved with it.",
  },
  {
    logicalId: "AssessmentCompletionNotifierServiceRole17069A96",
    justification:
      "Execution role of AssessmentCompletionNotifier; moved with it.",
  },
  {
    logicalId: "AssessmentCompletionNotifierServiceRoleDefaultPolicy0D48BA2B",
    justification:
      "DefaultPolicy of AssessmentCompletionNotifier's role; moved with it.",
  },
  {
    logicalId: "AssessmentCompletionResolverFunction01CCC17D",
    justification:
      "Moved to CitadelProjectsStack (phase 1, decision 30e6d067).",
  },
  {
    logicalId: "AssessmentCompletionResolverFunctionLogsADA7B248",
    justification:
      "LogGroup of AssessmentCompletionResolverFunction; moved with it.",
  },
  {
    logicalId: "AssessmentCompletionResolverFunctionServiceRole09A608DC",
    justification:
      "Execution role of AssessmentCompletionResolverFunction (no DefaultPolicy); moved with it.",
  },
  {
    logicalId: "AssessmentProgressResolverFunctionC05492C6",
    justification:
      "Moved to CitadelProjectsStack (phase 1, decision 30e6d067).",
  },
  {
    logicalId: "AssessmentProgressResolverFunctionLogsC1A7E017",
    justification:
      "LogGroup of AssessmentProgressResolverFunction; moved with it.",
  },
  {
    logicalId: "AssessmentProgressResolverFunctionServiceRole799D9B79",
    justification:
      "Execution role of AssessmentProgressResolverFunction; moved with it.",
  },
  {
    logicalId:
      "AssessmentProgressResolverFunctionServiceRoleDefaultPolicy0F187242",
    justification:
      "DefaultPolicy of AssessmentProgressResolverFunction's role; moved with it.",
  },
  {
    logicalId: "DesignProgressNotifier61A5E671",
    justification:
      "Moved to CitadelProjectsStack (phase 1, decision 30e6d067).",
  },
  {
    logicalId: "DesignProgressNotifierLogsD652E6CB",
    justification: "LogGroup of DesignProgressNotifier; moved with it.",
  },
  {
    logicalId: "DesignProgressNotifierServiceRole1321C778",
    justification: "Execution role of DesignProgressNotifier; moved with it.",
  },
  {
    logicalId: "DesignProgressNotifierServiceRoleDefaultPolicyC0A04D28",
    justification:
      "DefaultPolicy of DesignProgressNotifier's role; moved with it.",
  },
  {
    logicalId: "DesignProgressResolverFunctionCDC01114",
    justification:
      "Moved to CitadelProjectsStack (phase 1, decision 30e6d067).",
  },
  {
    logicalId: "DesignProgressResolverFunctionLogs12C92D91",
    justification: "LogGroup of DesignProgressResolverFunction; moved with it.",
  },
  {
    logicalId: "DesignProgressResolverFunctionServiceRoleD95F9C64",
    justification:
      "Execution role of DesignProgressResolverFunction (no DefaultPolicy); moved with it.",
  },
  {
    logicalId: "GenerateReportUrlFunction63D5CCD0",
    justification:
      "Moved to CitadelProjectsStack (phase 1, decision 30e6d067).",
  },
  {
    logicalId: "GenerateReportUrlFunctionLogs3A7D33F3",
    justification: "LogGroup of GenerateReportUrlFunction; moved with it.",
  },
  {
    logicalId: "GenerateReportUrlFunctionServiceRole5330DB34",
    justification:
      "Execution role of GenerateReportUrlFunction; moved with it.",
  },
  {
    logicalId: "GenerateReportUrlFunctionServiceRoleDefaultPolicyA9D4C228",
    justification:
      "DefaultPolicy of GenerateReportUrlFunction's role; moved with it.",
  },
  // --- EventBridge rules + their auto-generated Lambda invoke permissions (4 rules) ---
  {
    logicalId: "ChatterRule264A0546",
    justification: "Targets ChatterPublisherFunction only; moved with it.",
  },
  {
    logicalId:
      "ChatterRuleAllowEventRulecitadelbackenddevChatterPublisherFunction37FCEB3EBE70000E",
    justification:
      "Auto-generated Lambda::Permission for ChatterRule's target; moved with it.",
  },
  {
    logicalId: "ProgressUpdateRule1132E7FE",
    justification: "Targets ProjectProgressUpdater only; moved with it.",
  },
  {
    logicalId:
      "ProgressUpdateRuleAllowEventRulecitadelbackenddevProjectProgressUpdaterE26B1FC232D7AEB6",
    justification:
      "Auto-generated Lambda::Permission for ProgressUpdateRule's target; moved with it.",
  },
  {
    logicalId: "AssessmentCompletionRule184CD45C",
    justification: "Targets AssessmentCompletionNotifier only; moved with it.",
  },
  {
    logicalId:
      "AssessmentCompletionRuleAllowEventRulecitadelbackenddevAssessmentCompletionNotifier86C7D303E464C82A",
    justification:
      "Auto-generated Lambda::Permission for AssessmentCompletionRule's target; moved with it.",
  },
  {
    logicalId: "DesignProgressRule4722B2BE",
    justification: "Targets DesignProgressNotifier only; moved with it.",
  },
  {
    logicalId:
      "DesignProgressRuleAllowEventRulecitadelbackenddevDesignProgressNotifierC92BAAEF4E3FBB11",
    justification:
      "Auto-generated Lambda::Permission for DesignProgressRule's target; moved with it.",
  },
  // --- AppSync DataSources + their service roles (10 Lambda DS + 3 dead DynamoDB DS) ---
  {
    logicalId: "AgenticAIApiProjectLambdaDataSource3B8E595B",
    justification:
      "DataSource for moved project resolvers; recreated as ProjectLambdaDataSource in CitadelProjectsStack.",
  },
  {
    logicalId: "AgenticAIApiProjectLambdaDataSourceServiceRoleFDD9E507",
    justification: "Service role of ProjectLambdaDataSource; moved with it.",
  },
  {
    logicalId:
      "AgenticAIApiProjectLambdaDataSourceServiceRoleDefaultPolicyF015540F",
    justification:
      "DefaultPolicy of ProjectLambdaDataSource's role; moved with it.",
  },
  {
    logicalId: "AgenticAIApiConversationLambdaDataSource0F5CEA1A",
    justification:
      "DataSource for moved conversation resolvers; recreated in CitadelProjectsStack.",
  },
  {
    logicalId: "AgenticAIApiConversationLambdaDataSourceServiceRole083029CC",
    justification:
      "Service role of ConversationLambdaDataSource; moved with it.",
  },
  {
    logicalId:
      "AgenticAIApiConversationLambdaDataSourceServiceRoleDefaultPolicy22411EBC",
    justification:
      "DefaultPolicy of ConversationLambdaDataSource's role; moved with it.",
  },
  {
    logicalId: "AgenticAIApiAgentLambdaDataSourceDA63EBDA",
    justification:
      "DataSource for moved getAgentStatus resolver; recreated in CitadelProjectsStack.",
  },
  {
    logicalId: "AgenticAIApiAgentLambdaDataSourceServiceRoleBF5FEDBE",
    justification: "Service role of AgentLambdaDataSource; moved with it.",
  },
  {
    logicalId:
      "AgenticAIApiAgentLambdaDataSourceServiceRoleDefaultPolicyF10F15C6",
    justification:
      "DefaultPolicy of AgentLambdaDataSource's role; moved with it.",
  },
  {
    logicalId: "AgenticAIApiDocumentUploadLambdaDataSource4BC80711",
    justification:
      "DataSource for moved document-upload resolvers; recreated in CitadelProjectsStack.",
  },
  {
    logicalId: "AgenticAIApiDocumentUploadLambdaDataSourceServiceRole5B0EFE97",
    justification:
      "Service role of DocumentUploadLambdaDataSource; moved with it.",
  },
  {
    logicalId:
      "AgenticAIApiDocumentUploadLambdaDataSourceServiceRoleDefaultPolicy1A76D465",
    justification:
      "DefaultPolicy of DocumentUploadLambdaDataSource's role; moved with it.",
  },
  {
    logicalId: "AgenticAIApiDocumentLambdaDataSource49614661",
    justification:
      "DataSource for moved document resolvers; recreated in CitadelProjectsStack.",
  },
  {
    logicalId: "AgenticAIApiDocumentLambdaDataSourceServiceRole6C3C0E9B",
    justification: "Service role of DocumentLambdaDataSource; moved with it.",
  },
  {
    logicalId:
      "AgenticAIApiDocumentLambdaDataSourceServiceRoleDefaultPolicy24047825",
    justification:
      "DefaultPolicy of DocumentLambdaDataSource's role; moved with it.",
  },
  {
    logicalId: "AgenticAIApiChatterLambdaDataSource7A18574D",
    justification:
      "DataSource for moved publishChatter resolver; recreated in CitadelProjectsStack.",
  },
  {
    logicalId: "AgenticAIApiChatterLambdaDataSourceServiceRole8B68A612",
    justification: "Service role of ChatterLambdaDataSource; moved with it.",
  },
  {
    logicalId:
      "AgenticAIApiChatterLambdaDataSourceServiceRoleDefaultPolicy4BCA5365",
    justification:
      "DefaultPolicy of ChatterLambdaDataSource's role; moved with it.",
  },
  {
    logicalId: "AgenticAIApiAssessmentCompletionLambdaDataSourceD6ED942E",
    justification:
      "DataSource for moved publishAssessmentCompletion resolver; recreated in CitadelProjectsStack.",
  },
  {
    logicalId:
      "AgenticAIApiAssessmentCompletionLambdaDataSourceServiceRole1C2C5431",
    justification:
      "Service role of AssessmentCompletionLambdaDataSource; moved with it.",
  },
  {
    logicalId:
      "AgenticAIApiAssessmentCompletionLambdaDataSourceServiceRoleDefaultPolicy41FDCE83",
    justification:
      "DefaultPolicy of AssessmentCompletionLambdaDataSource's role; moved with it.",
  },
  {
    logicalId: "AgenticAIApiAssessmentProgressLambdaDataSourceD3E4191F",
    justification:
      "DataSource for moved getAssessmentProgress resolver; recreated in CitadelProjectsStack.",
  },
  {
    logicalId:
      "AgenticAIApiAssessmentProgressLambdaDataSourceServiceRole34F91CE6",
    justification:
      "Service role of AssessmentProgressLambdaDataSource; moved with it.",
  },
  {
    logicalId:
      "AgenticAIApiAssessmentProgressLambdaDataSourceServiceRoleDefaultPolicy9D219235",
    justification:
      "DefaultPolicy of AssessmentProgressLambdaDataSource's role; moved with it.",
  },
  {
    logicalId: "AgenticAIApiDesignProgressLambdaDataSource0B9C4AAA",
    justification:
      "DataSource for moved publishDesignProgress resolver; recreated in CitadelProjectsStack.",
  },
  {
    logicalId: "AgenticAIApiDesignProgressLambdaDataSourceServiceRole7F0D9227",
    justification:
      "Service role of DesignProgressLambdaDataSource; moved with it.",
  },
  {
    logicalId:
      "AgenticAIApiDesignProgressLambdaDataSourceServiceRoleDefaultPolicy9255715C",
    justification:
      "DefaultPolicy of DesignProgressLambdaDataSource's role; moved with it.",
  },
  {
    logicalId: "AgenticAIApiGenerateReportUrlDataSource2BEEB1F4",
    justification:
      "DataSource for moved generateReportDownloadUrl resolver; recreated in CitadelProjectsStack.",
  },
  {
    logicalId: "AgenticAIApiGenerateReportUrlDataSourceServiceRoleC36FF3A0",
    justification:
      "Service role of GenerateReportUrlDataSource; moved with it.",
  },
  {
    logicalId:
      "AgenticAIApiGenerateReportUrlDataSourceServiceRoleDefaultPolicyF85F1259",
    justification:
      "DefaultPolicy of GenerateReportUrlDataSource's role; moved with it.",
  },
  {
    logicalId: "AgenticAIApiProjectsDataSourceA5D879B8",
    justification:
      "Unused DynamoDB DataSource (never had a resolver attached in the pre-split baseline either); dropped rather than recreated, since it served no field.",
  },
  {
    logicalId: "AgenticAIApiProjectsDataSourceServiceRoleB722A09A",
    justification:
      "Service role of the unused ProjectsDataSource; dropped with it.",
  },
  {
    logicalId: "AgenticAIApiProjectsDataSourceServiceRoleDefaultPolicy97526FA2",
    justification:
      "DefaultPolicy of the unused ProjectsDataSource's role; dropped with it.",
  },
  {
    logicalId: "AgenticAIApiConversationsDataSource50154233",
    justification:
      "Unused DynamoDB DataSource (never had a resolver attached in the pre-split baseline either); dropped rather than recreated, since it served no field.",
  },
  {
    logicalId: "AgenticAIApiConversationsDataSourceServiceRoleDA8EEF07",
    justification:
      "Service role of the unused ConversationsDataSource; dropped with it.",
  },
  {
    logicalId:
      "AgenticAIApiConversationsDataSourceServiceRoleDefaultPolicy29CD7256",
    justification:
      "DefaultPolicy of the unused ConversationsDataSource's role; dropped with it.",
  },
  {
    logicalId: "AgenticAIApiAgentStatusDataSourceC16782E0",
    justification:
      "Unused DynamoDB DataSource (never had a resolver attached in the pre-split baseline either); dropped rather than recreated, since it served no field.",
  },
  {
    logicalId: "AgenticAIApiAgentStatusDataSourceServiceRole955C06E5",
    justification:
      "Service role of the unused AgentStatusDataSource; dropped with it.",
  },
  {
    logicalId:
      "AgenticAIApiAgentStatusDataSourceServiceRoleDefaultPolicy2E87E1F4",
    justification:
      "DefaultPolicy of the unused AgentStatusDataSource's role; dropped with it.",
  },
  // --- AppSync Resolvers (23) ---
  {
    logicalId: "AgenticAIApiGetProjectResolverEA8B2F67",
    justification: "Moved to CitadelProjectsStack as GetProjectResolver.",
  },
  {
    logicalId: "AgenticAIApiListProjectsResolver3F1F1150",
    justification: "Moved to CitadelProjectsStack as ListProjectsResolver.",
  },
  {
    logicalId: "AgenticAIApiCreateProjectResolver15C9890E",
    justification: "Moved to CitadelProjectsStack as CreateProjectResolver.",
  },
  {
    logicalId: "AgenticAIApiUpdateProjectResolver8D527D4B",
    justification: "Moved to CitadelProjectsStack as UpdateProjectResolver.",
  },
  {
    logicalId: "AgenticAIApiUploadDocumentResolverA75B2DE0",
    justification: "Moved to CitadelProjectsStack as UploadDocumentResolver.",
  },
  {
    logicalId: "AgenticAIApiGetAgentStatusResolverE4790BA2",
    justification: "Moved to CitadelProjectsStack as GetAgentStatusResolver.",
  },
  {
    logicalId: "AgenticAIApiGetConversationHistoryResolverA891E8EE",
    justification:
      "Moved to CitadelProjectsStack as GetConversationHistoryResolver.",
  },
  {
    logicalId: "AgenticAIApiSendMessageResolver7BECC9D3",
    justification: "Moved to CitadelProjectsStack as SendMessageResolver.",
  },
  {
    logicalId: "AgenticAIApiPublishConversationMessageResolverB0BE2EEB",
    justification:
      "Moved to CitadelProjectsStack as PublishConversationMessageResolver.",
  },
  {
    logicalId: "AgenticAIApiSendMessageToAgentResolver2E8BB9BA",
    justification:
      "Moved to CitadelProjectsStack as SendMessageToAgentResolver.",
  },
  {
    logicalId: "AgenticAIApiGenerateDocumentUploadUrlResolver1710E567",
    justification:
      "Moved to CitadelProjectsStack as GenerateDocumentUploadUrlResolver.",
  },
  {
    logicalId: "AgenticAIApiGetDocumentIngestionStatusResolver1273B9A6",
    justification:
      "Moved to CitadelProjectsStack as GetDocumentIngestionStatusResolver.",
  },
  {
    logicalId: "AgenticAIApiListProjectDocumentsResolver8233808C",
    justification:
      "Moved to CitadelProjectsStack as ListProjectDocumentsResolver.",
  },
  {
    logicalId: "AgenticAIApiDeleteDocumentResolver2EFF3AED",
    justification: "Moved to CitadelProjectsStack as DeleteDocumentResolver.",
  },
  {
    logicalId: "AgenticAIApiGetProjectDocumentResolver980F0E28",
    justification:
      "Moved to CitadelProjectsStack as GetProjectDocumentResolver.",
  },
  {
    logicalId: "AgenticAIApiListDocumentVersionsResolver3F603C9D",
    justification:
      "Moved to CitadelProjectsStack as ListDocumentVersionsResolver.",
  },
  {
    logicalId: "AgenticAIApiGetDocumentVersionResolver9FF311AD",
    justification:
      "Moved to CitadelProjectsStack as GetDocumentVersionResolver.",
  },
  {
    logicalId: "AgenticAIApiGenerateDocumentPdfResolver31C667B1",
    justification:
      "Moved to CitadelProjectsStack as GenerateDocumentPdfResolver.",
  },
  {
    logicalId: "AgenticAIApiPublishChatterResolverD144FAF4",
    justification: "Moved to CitadelProjectsStack as PublishChatterResolver.",
  },
  {
    logicalId: "AgenticAIApiPublishAssessmentCompletionResolver7D8B1F67",
    justification:
      "Moved to CitadelProjectsStack as PublishAssessmentCompletionResolver.",
  },
  {
    logicalId: "AgenticAIApiGetAssessmentProgressResolver9ECD99A8",
    justification:
      "Moved to CitadelProjectsStack as GetAssessmentProgressResolver.",
  },
  {
    logicalId: "AgenticAIApiPublishDesignProgressResolver4D37FB3B",
    justification:
      "Moved to CitadelProjectsStack as PublishDesignProgressResolver.",
  },
  {
    logicalId: "AgenticAIApiGenerateReportDownloadUrlResolver498E58D8",
    justification:
      "Moved to CitadelProjectsStack as GenerateReportDownloadUrlResolver.",
  },
  // --- CloudWatch Alarms (2, followed ProjectResolverFunction) ---
  {
    logicalId: "ProjectResolverErrorAlarm6D4A121B",
    justification:
      "Alarm on ProjectResolverFunction; recreated in CitadelProjectsStack as ProjectResolverErrorAlarm.",
  },
  {
    logicalId: "ProjectResolverThrottleAlarmD3F0F4B5",
    justification:
      "Alarm on ProjectResolverFunction; recreated in CitadelProjectsStack as ProjectResolverThrottleAlarm.",
  },

  // --- AppSync 5xx alarm relocation (decision ab73ae1b) ---
  {
    logicalId: "AppSync5xxAlarm67B161CE",
    justification:
      "Decision ab73ae1b: moved to TelemetryStack (telemetry-stack.ts:2213, " +
      "platform-health SLO suite) as a strict superset alarm (SNS action, " +
      "tighter threshold) owning the physical name " +
      "citadel-appsync-5xx-<env>. Both stacks declaring the identical " +
      "alarmName broke deploys (AWS::EarlyValidation::ResourceExistenceCheck " +
      "on second deploy); no monitoring loss, since TelemetryStack's " +
      "definition is a superset. Guarded by " +
      "backend/test/duplicate-alarm-name-guard.test.ts. Not a stateful " +
      "type (CloudWatch::Alarm), so allowlisting fully satisfies rail 1. " +
      "See backend-stack.ts:3151 for the removal comment.",
  },

  // ═══════════════════════════════════════════════════════════════════════
  // Phase 2 (decision 30e6d067, this stage): the registry / agent-import /
  // fabricator-request / fabricator-queue / fabrication-event / app-CRUD-
  // and-api-key domain moved from BackendStack to CitadelRegistryStack.
  // Derived the same way as phase 1 — diff between the committed baseline
  // and a fresh synth of citadel-backend-dev + citadel-registry-dev.
  // ═══════════════════════════════════════════════════════════════════════

  // --- E19 phase-1 registry exports (decision 06077146): registry ARN/ID now resolved via SSM ---
  {
    logicalId: "AgentCoreRegistryArn",
    justification:
      "Retained only during E19 phase 1; consumers now read the registry id/arn from SSM (finding 8b7ee8af, decision 06077146).",
  },
  {
    logicalId: "AgentCoreRegistryId",
    justification:
      "Retained only during E19 phase 1; consumers now read the registry id/arn from SSM (finding 8b7ee8af, decision 06077146).",
  },
  {
    logicalId: "ExportsOutputFnGetAttAgentCoreRegistryRegistryArn635B1025",
    justification:
      "Retained only during E19 phase 1; consumers now read the registry id/arn from SSM (finding 8b7ee8af, decision 06077146).",
  },
  {
    logicalId: "ExportsOutputFnGetAttAgentCoreRegistryRegistryId501C916F",
    justification:
      "Retained only during E19 phase 1; consumers now read the registry id/arn from SSM (finding 8b7ee8af, decision 06077146).",
  },

  // --- CIT-207: Cognito UserPoolClient id now resolved via SSM ---
  {
    logicalId: "UserPoolClientIdExport",
    justification:
      "CIT-207: duplicate explicit export of the Cognito UserPoolClient id " +
      "(0 importers — RUNBOOK.md reads the plain UserPoolClientId output, " +
      "not this export). Frontend/telemetry now resolve the client id via " +
      "SSM (/citadel/<env>/cognito/client-id) instead of Fn::ImportValue.",
  },

  // --- CIT-207 phase 2: drop the auto-export keep-alive now that consumers read SSM ---
  {
    logicalId: "ExportsOutputRefUserPoolClient2F5918F753847A55",
    justification:
      "CIT-207 phase 2: auto-generated export of the Cognito " +
      "UserPoolClient id, retained via exportValue during phase 1 while " +
      "frontend/telemetry importers migrated to the SSM parameter " +
      "(/citadel/<env>/cognito/client-id). Phase 1 is now live everywhere, " +
      "so the exportValue keep-alive is removed (mirrors the registry " +
      "exports allowlisted in phase 2, commit 0904aa2/eaa8e17).",
  },

  // --- Lambda functions (7 clusters, 4 CFN each: fn, log group, role, policy) ---
  {
    logicalId: "AgentImportResolverFunctionE5B20F94",
    justification:
      "Moved to CitadelRegistryStack (phase 2, decision 30e6d067).",
  },
  {
    logicalId: "AgentImportResolverFunctionLogsDAFF048F",
    justification: "LogGroup of AgentImportResolverFunction; moved with it.",
  },
  {
    logicalId: "AgentImportResolverFunctionServiceRole079601F5",
    justification:
      "Execution role of AgentImportResolverFunction; moved with it.",
  },
  {
    logicalId: "AgentImportResolverFunctionServiceRoleDefaultPolicy48899C8B",
    justification:
      "DefaultPolicy of AgentImportResolverFunction's role; moved with it.",
  },
  {
    logicalId: "AgentImportManifestResultHandlerAC7A0B8E",
    justification:
      "Moved to CitadelRegistryStack (phase 2, decision 30e6d067).",
  },
  {
    logicalId: "AgentImportManifestResultHandlerLogs33C7F708",
    justification:
      "LogGroup of AgentImportManifestResultHandler; moved with it.",
  },
  {
    logicalId: "AgentImportManifestResultHandlerServiceRole3DEB3E3F",
    justification:
      "Execution role of AgentImportManifestResultHandler; moved with it.",
  },
  {
    logicalId:
      "AgentImportManifestResultHandlerServiceRoleDefaultPolicy8E6A2C14",
    justification:
      "DefaultPolicy of AgentImportManifestResultHandler's role; moved with it.",
  },
  {
    logicalId: "AgentCodeResolverFunction720FFFB6",
    justification:
      "Moved to CitadelRegistryStack (phase 2, decision 30e6d067).",
  },
  {
    logicalId: "AgentCodeResolverFunctionLogs4FD4D0A2",
    justification: "LogGroup of AgentCodeResolverFunction; moved with it.",
  },
  {
    logicalId: "AgentCodeResolverFunctionServiceRoleD2F7BE23",
    justification:
      "Execution role of AgentCodeResolverFunction; moved with it.",
  },
  {
    logicalId: "AgentCodeResolverFunctionServiceRoleDefaultPolicyF9A56B5F",
    justification:
      "DefaultPolicy of AgentCodeResolverFunction's role; moved with it.",
  },
  {
    logicalId: "FabricatorRequestResolverFunctionBCCF3ABD",
    justification:
      "Moved to CitadelRegistryStack (phase 2, decision 30e6d067).",
  },
  {
    logicalId: "FabricatorRequestResolverFunctionLogsB7EB3A42",
    justification:
      "LogGroup of FabricatorRequestResolverFunction; moved with it.",
  },
  {
    logicalId: "FabricatorRequestResolverFunctionServiceRoleA672CCA1",
    justification:
      "Execution role of FabricatorRequestResolverFunction; moved with it.",
  },
  {
    logicalId:
      "FabricatorRequestResolverFunctionServiceRoleDefaultPolicy142FDFD7",
    justification:
      "DefaultPolicy of FabricatorRequestResolverFunction's role; moved with it.",
  },
  {
    logicalId: "FabricatorQueueResolverFunctionE2D38CA8",
    justification:
      "Moved to CitadelRegistryStack (phase 2, decision 30e6d067).",
  },
  {
    logicalId: "FabricatorQueueResolverFunctionLogs906F666F",
    justification:
      "LogGroup of FabricatorQueueResolverFunction; moved with it.",
  },
  {
    logicalId: "FabricatorQueueResolverFunctionServiceRole88E78362",
    justification:
      "Execution role of FabricatorQueueResolverFunction; moved with it.",
  },
  {
    logicalId:
      "FabricatorQueueResolverFunctionServiceRoleDefaultPolicy9DFE3201",
    justification:
      "DefaultPolicy of FabricatorQueueResolverFunction's role; moved with it.",
  },
  {
    logicalId: "FabricationEventHandlerFunctionA425E3C0",
    justification:
      "Moved to CitadelRegistryStack (phase 2, decision 30e6d067).",
  },
  {
    logicalId: "FabricationEventHandlerFunctionLogs8701156E",
    justification:
      "LogGroup of FabricationEventHandlerFunction; moved with it.",
  },
  {
    logicalId: "FabricationEventHandlerFunctionServiceRole2C1FA004",
    justification:
      "Execution role of FabricationEventHandlerFunction; moved with it.",
  },
  {
    logicalId:
      "FabricationEventHandlerFunctionServiceRoleDefaultPolicyDE9EB2EF",
    justification:
      "DefaultPolicy of FabricationEventHandlerFunction's role; moved with it.",
  },
  {
    logicalId: "RegistryAgentRecordResolverFunction5D7EA0BC",
    justification:
      "Moved to CitadelRegistryStack (phase 2, decision 30e6d067). Keeps its " +
      "deterministic functionName (citadel-registry-agent-record-resolver-<env>) " +
      "in the satellite — the only moved function in this phase that is not " +
      "auto-named, since it was already deterministically named in the baseline.",
  },
  {
    logicalId: "RegistryAgentRecordResolverFunctionLogs25CD0897",
    justification:
      "LogGroup of RegistryAgentRecordResolverFunction; moved with it.",
  },
  {
    logicalId: "RegistryAgentRecordResolverFunctionServiceRoleB465E208",
    justification:
      "Execution role of RegistryAgentRecordResolverFunction; moved with it.",
  },
  {
    logicalId:
      "RegistryAgentRecordResolverFunctionServiceRoleDefaultPolicy27F40C93",
    justification:
      "DefaultPolicy of RegistryAgentRecordResolverFunction's role; moved with it.",
  },
  // --- Registry sync Lambda + its rule/DLQ (not a resolver-serving fn) ---
  {
    logicalId: "RegistrySyncLambdaC145524B",
    justification:
      "Moved to CitadelRegistryStack (phase 2, decision 30e6d067).",
  },
  {
    logicalId: "RegistrySyncLambdaLogsB9C7EC7F",
    justification: "LogGroup of RegistrySyncLambda; moved with it.",
  },
  {
    logicalId: "RegistrySyncLambdaServiceRoleB56E9F10",
    justification: "Execution role of RegistrySyncLambda; moved with it.",
  },
  {
    logicalId: "RegistrySyncLambdaServiceRoleDefaultPolicy81D64F97",
    justification: "DefaultPolicy of RegistrySyncLambda's role; moved with it.",
  },
  {
    logicalId: "RegistrySyncRuleE4DF9965",
    justification: "Targets RegistrySyncLambda only; moved with it.",
  },
  {
    logicalId:
      "RegistrySyncRuleAllowEventRulecitadelbackenddevRegistrySyncLambda2FD0F1C48FD5EDF2",
    justification:
      "Auto-generated Lambda::Permission for RegistrySyncRule's target; moved with it.",
  },
  {
    logicalId: "RegistrySyncDLQFB920991",
    justification:
      "Dead-letter queue for RegistrySyncLambda's EventBridge target; moved with it.",
  },
  {
    logicalId: "RegistrySyncDLQPolicyCBFB114B",
    justification: "Queue policy of RegistrySyncDLQ; moved with it.",
  },
  // --- EventBridge rules + auto-generated Lambda invoke permissions (2 rules) ---
  {
    logicalId: "AgentImportManifestResultRule30ACE2BF",
    justification:
      "Targets AgentImportManifestResultHandler only; moved with it.",
  },
  {
    logicalId:
      "AgentImportManifestResultRuleAllowEventRulecitadelbackenddevAgentImportManifestResultHandler778E32F2467C753E",
    justification:
      "Auto-generated Lambda::Permission for AgentImportManifestResultRule's target; moved with it.",
  },
  {
    logicalId: "FabricationEventRuleC8C213DE",
    justification:
      "Targets FabricationEventHandlerFunction only; moved with it. Left in " +
      "BackendStack during phase 1 specifically because its target function " +
      "moves here, in phase 2.",
  },
  {
    logicalId:
      "FabricationEventRuleAllowEventRulecitadelbackenddevFabricationEventHandlerFunctionB1717AEE49C3388A",
    justification:
      "Auto-generated Lambda::Permission for FabricationEventRule's target; moved with it.",
  },
  // --- AppSync DataSources + their service roles (6 Lambda DS) ---
  {
    logicalId: "AgenticAIApiAgentImportLambdaDataSource8A5EDBB8",
    justification:
      "DataSource for moved AgentImport resolvers; recreated as AgentImportLambdaDataSource in CitadelRegistryStack.",
  },
  {
    logicalId: "AgenticAIApiAgentImportLambdaDataSourceServiceRole753E40F4",
    justification:
      "Service role of AgentImportLambdaDataSource; moved with it.",
  },
  {
    logicalId:
      "AgenticAIApiAgentImportLambdaDataSourceServiceRoleDefaultPolicy8DF04456",
    justification:
      "DefaultPolicy of AgentImportLambdaDataSource's role; moved with it.",
  },
  {
    logicalId: "AgenticAIApiAgentCodeLambdaDataSourceC71C6DFB",
    justification:
      "DataSource for moved AgentCode resolvers; recreated as AgentCodeLambdaDataSource in CitadelRegistryStack.",
  },
  {
    logicalId: "AgenticAIApiAgentCodeLambdaDataSourceServiceRoleDC7BC345",
    justification: "Service role of AgentCodeLambdaDataSource; moved with it.",
  },
  {
    logicalId:
      "AgenticAIApiAgentCodeLambdaDataSourceServiceRoleDefaultPolicy28AE0658",
    justification:
      "DefaultPolicy of AgentCodeLambdaDataSource's role; moved with it.",
  },
  {
    logicalId: "AgenticAIApiFabricatorRequestLambdaDataSource14885F51",
    justification:
      "DataSource for moved fabricator-request resolvers; recreated as FabricatorRequestLambdaDataSource in CitadelRegistryStack.",
  },
  {
    logicalId:
      "AgenticAIApiFabricatorRequestLambdaDataSourceServiceRole77597578",
    justification:
      "Service role of FabricatorRequestLambdaDataSource; moved with it.",
  },
  {
    logicalId:
      "AgenticAIApiFabricatorRequestLambdaDataSourceServiceRoleDefaultPolicyA8DE0203",
    justification:
      "DefaultPolicy of FabricatorRequestLambdaDataSource's role; moved with it.",
  },
  {
    logicalId: "AgenticAIApiFabricatorQueueLambdaDataSource0B0CBA20",
    justification:
      "DataSource for moved getFabricatorQueue resolver; recreated as FabricatorQueueLambdaDataSource in CitadelRegistryStack.",
  },
  {
    logicalId: "AgenticAIApiFabricatorQueueLambdaDataSourceServiceRole0ED2B05B",
    justification:
      "Service role of FabricatorQueueLambdaDataSource; moved with it.",
  },
  {
    logicalId:
      "AgenticAIApiFabricatorQueueLambdaDataSourceServiceRoleDefaultPolicyE7DDBD64",
    justification:
      "DefaultPolicy of FabricatorQueueLambdaDataSource's role; moved with it.",
  },
  {
    logicalId: "AgenticAIApiFabricationEventLambdaDataSourceCE69D09B",
    justification:
      "DataSource for moved publishFabricationEvent resolver; replaced in CitadelRegistryStack by the NONE-type FabricationEventNoneDataSource (CIT-515).",
  },
  {
    logicalId:
      "AgenticAIApiFabricationEventLambdaDataSourceServiceRole0EF3972F",
    justification:
      "Service role of FabricationEventLambdaDataSource; moved with it.",
  },
  {
    logicalId:
      "AgenticAIApiFabricationEventLambdaDataSourceServiceRoleDefaultPolicy157A43E8",
    justification:
      "DefaultPolicy of FabricationEventLambdaDataSource's role; moved with it.",
  },
  {
    logicalId: "AgenticAIApiRegistryAgentRecordLambdaDataSourceF0EF0666",
    justification:
      "DataSource for the 28-field registry-agent-record resolver; recreated as RegistryAgentRecordLambdaDataSource in CitadelRegistryStack.",
  },
  {
    logicalId:
      "AgenticAIApiRegistryAgentRecordLambdaDataSourceServiceRoleDB2B26E3",
    justification:
      "Service role of RegistryAgentRecordLambdaDataSource; moved with it.",
  },
  {
    logicalId:
      "AgenticAIApiRegistryAgentRecordLambdaDataSourceServiceRoleDefaultPolicy976E3B9A",
    justification:
      "DefaultPolicy of RegistryAgentRecordLambdaDataSource's role; moved with it.",
  },
  // --- AppSync Resolvers (39) ---
  {
    logicalId: "AgenticAIApiImportAgentResolver18D4DC83",
    justification: "Moved to CitadelRegistryStack as ImportAgentResolver.",
  },
  {
    logicalId: "AgenticAIApiAttestAgentImportResolverDF2A989D",
    justification:
      "Moved to CitadelRegistryStack as AttestAgentImportResolver.",
  },
  {
    logicalId: "AgenticAIApiDiscoverAgentsResolver979B354A",
    justification: "Moved to CitadelRegistryStack as DiscoverAgentsResolver.",
  },
  {
    logicalId: "AgenticAIApiDescribeAgentCandidateResolverB33253A4",
    justification:
      "Moved to CitadelRegistryStack as DescribeAgentCandidateResolver.",
  },
  {
    logicalId: "AgenticAIApiTestImportedAgentResolver5D05A3FE",
    justification:
      "Moved to CitadelRegistryStack as TestImportedAgentResolver.",
  },
  {
    logicalId: "AgenticAIApiProbeAgentCandidateResolverEC03C31D",
    justification:
      "Moved to CitadelRegistryStack as ProbeAgentCandidateResolver.",
  },
  {
    logicalId: "AgenticAIApiProbeImportReachabilityResolverF1E2801F",
    justification:
      "Moved to CitadelRegistryStack as ProbeImportReachabilityResolver.",
  },
  {
    logicalId: "AgenticAIApiProposeAgentManifestTier3Resolver7FA15006",
    justification:
      "Moved to CitadelRegistryStack as ProposeAgentManifestTier3Resolver.",
  },
  {
    logicalId: "AgenticAIApiAcceptProposedManifestTier3Resolver6B5376BB",
    justification:
      "Moved to CitadelRegistryStack as AcceptProposedManifestTier3Resolver.",
  },
  {
    logicalId: "AgenticAIApiPublishImportToGatewayResolver36C8E28E",
    justification:
      "Moved to CitadelRegistryStack as PublishImportToGatewayResolver.",
  },
  {
    logicalId: "AgenticAIApiUnpublishImportFromGatewayResolverA95B0229",
    justification:
      "Moved to CitadelRegistryStack as UnpublishImportFromGatewayResolver.",
  },
  {
    logicalId: "AgenticAIApiGetAgentCodeResolverC63C1519",
    justification: "Moved to CitadelRegistryStack as GetAgentCodeResolver.",
  },
  {
    logicalId: "AgenticAIApiUpdateAgentCodeResolver6EAE7F99",
    justification: "Moved to CitadelRegistryStack as UpdateAgentCodeResolver.",
  },
  {
    logicalId: "AgenticAIApiRequestAgentCreationResolver45590254",
    justification:
      "Moved to CitadelRegistryStack as RequestAgentCreationResolver.",
  },
  {
    logicalId: "AgenticAIApiRequestToolCreationResolver8588C4BC",
    justification:
      "Moved to CitadelRegistryStack as RequestToolCreationResolver.",
  },
  {
    logicalId: "AgenticAIApiGetFabricatorQueueResolver99A2754B",
    justification:
      "Moved to CitadelRegistryStack as GetFabricatorQueueResolver.",
  },
  {
    logicalId: "AgenticAIApiPublishFabricationEventResolver8E74BC3F",
    justification:
      "Moved to CitadelRegistryStack as PublishFabricationEventResolver.",
  },
  {
    logicalId: "AgenticAIApiGetAppResolver5424C672",
    justification: "Moved to CitadelRegistryStack as GetAppResolver.",
  },
  {
    logicalId: "AgenticAIApiListAppsResolverB92B8C88",
    justification: "Moved to CitadelRegistryStack as ListAppsResolver.",
  },
  {
    logicalId: "AgenticAIApiCreateAppResolverE50F85FD",
    justification: "Moved to CitadelRegistryStack as CreateAppResolver.",
  },
  {
    logicalId: "AgenticAIApiUpdateAppResolver538DD59F",
    justification: "Moved to CitadelRegistryStack as UpdateAppResolver.",
  },
  {
    logicalId: "AgenticAIApiDeleteAppResolver9A463411",
    justification: "Moved to CitadelRegistryStack as DeleteAppResolver.",
  },
  {
    logicalId: "AgenticAIApiBindWorkflowToAppResolverD0843AB8",
    justification:
      "Moved to CitadelRegistryStack as BindWorkflowToAppResolver.",
  },
  {
    logicalId: "AgenticAIApiUnbindWorkflowFromAppResolver3133738D",
    justification:
      "Moved to CitadelRegistryStack as UnbindWorkflowFromAppResolver.",
  },
  {
    logicalId: "AgenticAIApiUpdateAgentBindingResolverC80D5608",
    justification:
      "Moved to CitadelRegistryStack as UpdateAgentBindingResolver.",
  },
  {
    logicalId: "AgenticAIApiAddAppComponentResolverB8A446B4",
    justification: "Moved to CitadelRegistryStack as AddAppComponentResolver.",
  },
  {
    logicalId: "AgenticAIApiRemoveAppComponentResolverF6B9A4CD",
    justification:
      "Moved to CitadelRegistryStack as RemoveAppComponentResolver.",
  },
  {
    logicalId: "AgenticAIApiSetAppConfigSchemaResolver56CF4186",
    justification:
      "Moved to CitadelRegistryStack as SetAppConfigSchemaResolver.",
  },
  {
    logicalId: "AgenticAIApiSetAppConfigValuesResolverDB2149F4",
    justification:
      "Moved to CitadelRegistryStack as SetAppConfigValuesResolver.",
  },
  {
    logicalId: "AgenticAIApiPublishAppStatusEventResolver5DE69E7B",
    justification:
      "Moved to CitadelRegistryStack as PublishAppStatusEventResolver.",
  },
  {
    logicalId: "AgenticAIApiCreateAppApiKeyResolverCAA23E27",
    justification: "Moved to CitadelRegistryStack as CreateAppApiKeyResolver.",
  },
  {
    logicalId: "AgenticAIApiRevokeAppApiKeyResolverB88C6619",
    justification: "Moved to CitadelRegistryStack as RevokeAppApiKeyResolver.",
  },
  {
    logicalId: "AgenticAIApiRotateAppApiKeyResolverD4039849",
    justification: "Moved to CitadelRegistryStack as RotateAppApiKeyResolver.",
  },
  {
    logicalId: "AgenticAIApiListAppApiKeysResolverC3BC1C96",
    justification: "Moved to CitadelRegistryStack as ListAppApiKeysResolver.",
  },
  {
    logicalId: "AgenticAIApiSetAppAuthConfigResolver8C6D30A5",
    justification: "Moved to CitadelRegistryStack as SetAppAuthConfigResolver.",
  },
  {
    logicalId: "AgenticAIApiGrantAppAccessResolver951B96B9",
    justification: "Moved to CitadelRegistryStack as GrantAppAccessResolver.",
  },
  {
    logicalId: "AgenticAIApiRevokeAppAccessResolverCBB2ED0B",
    justification: "Moved to CitadelRegistryStack as RevokeAppAccessResolver.",
  },
  {
    logicalId: "AgenticAIApiListAppAccessEntriesResolver5107E67D",
    justification:
      "Moved to CitadelRegistryStack as ListAppAccessEntriesResolver.",
  },
  {
    logicalId: "AgenticAIApiGetAppMetricsResolverCD9FD173",
    justification: "Moved to CitadelRegistryStack as GetAppMetricsResolver.",
  },
  {
    logicalId: "AgenticAIApiChangePasswordResolver0E627B6A",
    justification:
      "Removed: self-service password change moved to frontend via Cognito " +
      "ChangePassword API (Amplify updatePassword). Backend mutation removed " +
      "because it used AdminSetUserPassword without proving the current " +
      "password — a privilege escalation vector.",
  },
];

/** Resolver fields moved to a satellite stack, for rail 3 parity + rail 7 equivalence. Dev-suffixed; use movedResolversFor(environment) or the MOVED_RESOLVERS alias below. */
const MOVED_RESOLVERS_DEV: MovedResolverMapping[] = [
  { fieldKey: "Query.getProject", satelliteStackName: "citadel-projects-dev" },
  {
    fieldKey: "Query.listProjects",
    satelliteStackName: "citadel-projects-dev",
  },
  {
    fieldKey: "Mutation.createProject",
    satelliteStackName: "citadel-projects-dev",
  },
  {
    fieldKey: "Mutation.updateProject",
    satelliteStackName: "citadel-projects-dev",
  },
  {
    fieldKey: "Mutation.uploadDocument",
    satelliteStackName: "citadel-projects-dev",
  },
  {
    fieldKey: "Query.getAgentStatus",
    satelliteStackName: "citadel-projects-dev",
  },
  {
    fieldKey: "Query.getConversationHistory",
    satelliteStackName: "citadel-projects-dev",
  },
  {
    fieldKey: "Mutation.sendMessage",
    satelliteStackName: "citadel-projects-dev",
  },
  {
    fieldKey: "Mutation.publishConversationMessage",
    satelliteStackName: "citadel-projects-dev",
  },
  {
    fieldKey: "Mutation.sendMessageToAgent",
    satelliteStackName: "citadel-projects-dev",
  },
  {
    fieldKey: "Mutation.generateDocumentUploadUrl",
    satelliteStackName: "citadel-projects-dev",
  },
  {
    fieldKey: "Query.getDocumentIngestionStatus",
    satelliteStackName: "citadel-projects-dev",
  },
  {
    fieldKey: "Query.listProjectDocuments",
    satelliteStackName: "citadel-projects-dev",
  },
  {
    fieldKey: "Mutation.deleteDocument",
    satelliteStackName: "citadel-projects-dev",
  },
  {
    fieldKey: "Query.getProjectDocument",
    satelliteStackName: "citadel-projects-dev",
  },
  {
    fieldKey: "Query.listDocumentVersions",
    satelliteStackName: "citadel-projects-dev",
  },
  {
    fieldKey: "Query.getDocumentVersion",
    satelliteStackName: "citadel-projects-dev",
  },
  {
    fieldKey: "Mutation.generateDocumentPdf",
    satelliteStackName: "citadel-projects-dev",
  },
  {
    fieldKey: "Mutation.publishChatter",
    satelliteStackName: "citadel-projects-dev",
  },
  {
    fieldKey: "Mutation.publishAssessmentCompletion",
    satelliteStackName: "citadel-projects-dev",
  },
  {
    fieldKey: "Query.getAssessmentProgress",
    satelliteStackName: "citadel-projects-dev",
  },
  {
    fieldKey: "Mutation.publishDesignProgress",
    satelliteStackName: "citadel-projects-dev",
  },
  {
    fieldKey: "Query.generateReportDownloadUrl",
    satelliteStackName: "citadel-projects-dev",
  },

  // Phase 2 (decision 30e6d067)
  {
    fieldKey: "Mutation.importAgent",
    satelliteStackName: "citadel-registry-dev",
  },
  {
    fieldKey: "Mutation.attestAgentImport",
    satelliteStackName: "citadel-registry-dev",
  },
  {
    fieldKey: "Query.discoverAgents",
    satelliteStackName: "citadel-registry-dev",
  },
  {
    fieldKey: "Query.describeAgentCandidate",
    satelliteStackName: "citadel-registry-dev",
  },
  {
    fieldKey: "Mutation.testImportedAgent",
    satelliteStackName: "citadel-registry-dev",
  },
  {
    fieldKey: "Mutation.probeAgentCandidate",
    satelliteStackName: "citadel-registry-dev",
  },
  {
    fieldKey: "Mutation.probeImportReachability",
    satelliteStackName: "citadel-registry-dev",
  },
  {
    fieldKey: "Mutation.proposeAgentManifestTier3",
    satelliteStackName: "citadel-registry-dev",
  },
  {
    fieldKey: "Mutation.acceptProposedManifestTier3",
    satelliteStackName: "citadel-registry-dev",
  },
  {
    fieldKey: "Mutation.publishImportToGateway",
    satelliteStackName: "citadel-registry-dev",
  },
  {
    fieldKey: "Mutation.unpublishImportFromGateway",
    satelliteStackName: "citadel-registry-dev",
  },
  {
    fieldKey: "Query.getAgentCode",
    satelliteStackName: "citadel-registry-dev",
  },
  {
    fieldKey: "Mutation.updateAgentCode",
    satelliteStackName: "citadel-registry-dev",
  },
  {
    fieldKey: "Mutation.requestAgentCreation",
    satelliteStackName: "citadel-registry-dev",
  },
  {
    fieldKey: "Mutation.requestToolCreation",
    satelliteStackName: "citadel-registry-dev",
  },
  {
    fieldKey: "Query.getFabricatorQueue",
    satelliteStackName: "citadel-registry-dev",
  },
  // Mutation.publishFabricationEvent is deliberately NOT listed (CIT-515):
  // it moved to citadel-registry-dev with the rest of this group, but its
  // data source then changed from the EventBridge-target Lambda (which
  // returned void when AppSync invoked it, so the mutation result was null
  // and onFabricationEvent subscribers received nothing) to a NONE-type
  // echo, FabricationEventNoneDataSource. Rail 7 compares moved resolvers
  // byte-for-byte with the baseline, so a deliberate behaviour fix cannot be
  // listed here. Rail 3 still pins that the field exists in exactly one
  // stack, and registry-stack.test.ts pins the NONE data source and the
  // echo templates.
  { fieldKey: "Query.getApp", satelliteStackName: "citadel-registry-dev" },
  { fieldKey: "Query.listApps", satelliteStackName: "citadel-registry-dev" },
  {
    fieldKey: "Mutation.createApp",
    satelliteStackName: "citadel-registry-dev",
  },
  {
    fieldKey: "Mutation.updateApp",
    satelliteStackName: "citadel-registry-dev",
  },
  {
    fieldKey: "Mutation.deleteApp",
    satelliteStackName: "citadel-registry-dev",
  },
  {
    fieldKey: "Mutation.bindWorkflowToApp",
    satelliteStackName: "citadel-registry-dev",
  },
  {
    fieldKey: "Mutation.unbindWorkflowFromApp",
    satelliteStackName: "citadel-registry-dev",
  },
  {
    fieldKey: "Mutation.updateAgentBinding",
    satelliteStackName: "citadel-registry-dev",
  },
  {
    fieldKey: "Mutation.addAppComponent",
    satelliteStackName: "citadel-registry-dev",
  },
  {
    fieldKey: "Mutation.removeAppComponent",
    satelliteStackName: "citadel-registry-dev",
  },
  {
    fieldKey: "Mutation.setAppConfigSchema",
    satelliteStackName: "citadel-registry-dev",
  },
  {
    fieldKey: "Mutation.setAppConfigValues",
    satelliteStackName: "citadel-registry-dev",
  },
  {
    fieldKey: "Mutation.publishAppStatusEvent",
    satelliteStackName: "citadel-registry-dev",
  },
  {
    fieldKey: "Mutation.createAppApiKey",
    satelliteStackName: "citadel-registry-dev",
  },
  {
    fieldKey: "Mutation.revokeAppApiKey",
    satelliteStackName: "citadel-registry-dev",
  },
  {
    fieldKey: "Mutation.rotateAppApiKey",
    satelliteStackName: "citadel-registry-dev",
  },
  {
    fieldKey: "Query.listAppApiKeys",
    satelliteStackName: "citadel-registry-dev",
  },
  {
    fieldKey: "Mutation.setAppAuthConfig",
    satelliteStackName: "citadel-registry-dev",
  },
  {
    fieldKey: "Mutation.grantAppAccess",
    satelliteStackName: "citadel-registry-dev",
  },
  {
    fieldKey: "Mutation.revokeAppAccess",
    satelliteStackName: "citadel-registry-dev",
  },
  {
    fieldKey: "Query.listAppAccessEntries",
    satelliteStackName: "citadel-registry-dev",
  },
  {
    fieldKey: "Query.getAppMetrics",
    satelliteStackName: "citadel-registry-dev",
  },
];

/** Lambda logical-ID name-mapping (backend baseline -> satellite) for rail 6 IAM equivalence. Dev-suffixed; use movedLambdaRolesFor(environment) or the MOVED_LAMBDA_ROLES alias below. */
const MOVED_LAMBDA_ROLES_DEV: MovedLambdaMapping[] = [
  {
    baselineLogicalId: "ProjectResolverFunction1AB69E16",
    satelliteLogicalId: "ProjectResolverFunction1AB69E16",
    satelliteStackName: "citadel-projects-dev",
  },
  {
    baselineLogicalId: "ConversationResolverFunctionA84FB482",
    satelliteLogicalId: "ConversationResolverFunctionA84FB482",
    satelliteStackName: "citadel-projects-dev",
  },
  {
    baselineLogicalId: "AgentResolverFunctionEF491ADF",
    satelliteLogicalId: "AgentResolverFunctionEF491ADF",
    satelliteStackName: "citadel-projects-dev",
  },
  {
    baselineLogicalId: "DocumentUploadResolverFunction905C268F",
    satelliteLogicalId: "DocumentUploadResolverFunction905C268F",
    satelliteStackName: "citadel-projects-dev",
  },
  {
    baselineLogicalId: "DocumentResolverFunctionADF84905",
    satelliteLogicalId: "DocumentResolverFunctionADF84905",
    satelliteStackName: "citadel-projects-dev",
  },
  {
    baselineLogicalId: "ChatterPublisherFunction40B50CEA",
    satelliteLogicalId: "ChatterPublisherFunction40B50CEA",
    satelliteStackName: "citadel-projects-dev",
  },
  {
    baselineLogicalId: "ChatterResolverFunction3B170D4D",
    satelliteLogicalId: "ChatterResolverFunction3B170D4D",
    satelliteStackName: "citadel-projects-dev",
  },
  {
    baselineLogicalId: "ProjectProgressUpdater66E18062",
    satelliteLogicalId: "ProjectProgressUpdater66E18062",
    satelliteStackName: "citadel-projects-dev",
  },
  {
    baselineLogicalId: "AssessmentCompletionNotifierF2243F8D",
    satelliteLogicalId: "AssessmentCompletionNotifierF2243F8D",
    satelliteStackName: "citadel-projects-dev",
  },
  {
    baselineLogicalId: "AssessmentCompletionResolverFunction01CCC17D",
    satelliteLogicalId: "AssessmentCompletionResolverFunction01CCC17D",
    satelliteStackName: "citadel-projects-dev",
  },
  {
    baselineLogicalId: "AssessmentProgressResolverFunctionC05492C6",
    satelliteLogicalId: "AssessmentProgressResolverFunctionC05492C6",
    satelliteStackName: "citadel-projects-dev",
  },
  {
    baselineLogicalId: "DesignProgressNotifier61A5E671",
    satelliteLogicalId: "DesignProgressNotifier61A5E671",
    satelliteStackName: "citadel-projects-dev",
  },
  {
    baselineLogicalId: "DesignProgressResolverFunctionCDC01114",
    satelliteLogicalId: "DesignProgressResolverFunctionCDC01114",
    satelliteStackName: "citadel-projects-dev",
  },
  {
    baselineLogicalId: "GenerateReportUrlFunction63D5CCD0",
    satelliteLogicalId: "GenerateReportUrlFunction63D5CCD0",
    satelliteStackName: "citadel-projects-dev",
  },

  // Phase 2 (decision 30e6d067) — logical IDs are identical baseline<->
  // satellite (same construct ID, different stack), except
  // RegistryAgentRecordResolverFunction which keeps functionName pinning.
  {
    baselineLogicalId: "AgentImportResolverFunctionE5B20F94",
    satelliteLogicalId: "AgentImportResolverFunctionE5B20F94",
    satelliteStackName: "citadel-registry-dev",
  },
  {
    baselineLogicalId: "AgentImportManifestResultHandlerAC7A0B8E",
    satelliteLogicalId: "AgentImportManifestResultHandlerAC7A0B8E",
    satelliteStackName: "citadel-registry-dev",
  },
  {
    baselineLogicalId: "AgentCodeResolverFunction720FFFB6",
    satelliteLogicalId: "AgentCodeResolverFunction720FFFB6",
    satelliteStackName: "citadel-registry-dev",
  },
  {
    baselineLogicalId: "FabricatorRequestResolverFunctionBCCF3ABD",
    satelliteLogicalId: "FabricatorRequestResolverFunctionBCCF3ABD",
    satelliteStackName: "citadel-registry-dev",
  },
  {
    baselineLogicalId: "FabricatorQueueResolverFunctionE2D38CA8",
    satelliteLogicalId: "FabricatorQueueResolverFunctionE2D38CA8",
    satelliteStackName: "citadel-registry-dev",
  },
  {
    baselineLogicalId: "FabricationEventHandlerFunctionA425E3C0",
    satelliteLogicalId: "FabricationEventHandlerFunctionA425E3C0",
    satelliteStackName: "citadel-registry-dev",
  },
  {
    baselineLogicalId: "RegistryAgentRecordResolverFunction5D7EA0BC",
    satelliteLogicalId: "RegistryAgentRecordResolverFunction5D7EA0BC",
    satelliteStackName: "citadel-registry-dev",
  },
  {
    baselineLogicalId: "RegistrySyncLambdaC145524B",
    satelliteLogicalId: "RegistrySyncLambdaC145524B",
    satelliteStackName: "citadel-registry-dev",
  },
];

/** Satellite stack names participating in the split, for rail 3's merged-set computation. Dev-suffixed; use satelliteStackNamesFor(environment) or the SATELLITE_STACK_NAMES alias below. */
const SATELLITE_STACK_NAMES_DEV: string[] = [
  "citadel-projects-dev",
  "citadel-registry-dev",
];

/**
 * Environment-suffix derivation (finding: move-manifest.ts hardcoded the
 * `-dev` suffix on every satellite stack name and MOVED_RESOLVERS /
 * MOVED_LAMBDA_ROLES key, so a gate run with ENVIRONMENT=test silently
 * diffed a fresh test-env synth against dev-suffixed manifest data —
 * producing large spurious rail 3/6/7 "violations" indistinguishable from
 * real baseline staleness, which decision 453d1acc forbids fixing by
 * regenerating the committed baseline).
 *
 * Full parameterisation of every literal in this file (including the
 * account/region-scoped ALLOWED_SATELLITE_ADDED_STATEMENTS ARNs, which are
 * baseline comparison data captured from one real `dev` synth, not stack
 * names) is not safely feasible in this change. Instead:
 *   - The three stack-name-bearing manifests below are now DERIVED from a
 *     given environment via a plain string substitution of the `-dev`
 *     suffix, so "dev" and "test" (and any other value) both produce a
 *     correctly-suffixed manifest.
 *   - assertDevOnlyGateEnvironment() is the loud guard: every gate
 *     entrypoint (run-rails.ts, split-gates.sh) calls it immediately after
 *     parsing the requested environment and BEFORE touching any
 *     baseline/cdk.out file, so a non-dev run fails fast with an explicit
 *     message instead of silently producing misleading rail output.
 */

/** Replace the literal `-dev` suffix on every dev-pinned stack name with the given environment's suffix. */
function withEnvironmentSuffix(
  devStackName: string,
  environment: string,
): string {
  if (!devStackName.endsWith("-dev")) {
    return devStackName;
  }
  return `${devStackName.slice(0, -"-dev".length)}-${environment}`;
}

/** Satellite stack names participating in the split, for rail 3's merged-set computation, suffixed for the given environment (default "dev"). */
export function satelliteStackNamesFor(environment: string = "dev"): string[] {
  return SATELLITE_STACK_NAMES_DEV.map((name) =>
    withEnvironmentSuffix(name, environment),
  );
}

/** Resolver fields moved to a satellite stack, for rail 3 parity + rail 7 equivalence, suffixed for the given environment (default "dev"). */
export function movedResolversFor(
  environment: string = "dev",
): MovedResolverMapping[] {
  return MOVED_RESOLVERS_DEV.map((entry) => ({
    ...entry,
    satelliteStackName: withEnvironmentSuffix(
      entry.satelliteStackName,
      environment,
    ),
  }));
}

/** Lambda logical-ID name-mapping (backend baseline -> satellite) for rail 6 IAM equivalence, suffixed for the given environment (default "dev"). */
export function movedLambdaRolesFor(
  environment: string = "dev",
): MovedLambdaMapping[] {
  return MOVED_LAMBDA_ROLES_DEV.map((entry) => ({
    ...entry,
    satelliteStackName: withEnvironmentSuffix(
      entry.satelliteStackName,
      environment,
    ),
  }));
}

/**
 * Loud guard for every split-gates entrypoint: the move manifest's
 * account/region-scoped baseline-comparison data (ALLOWED_SATELLITE_ADDED_STATEMENTS)
 * was captured from a single real `dev` synth and is not safely derivable
 * for other environments, so only `dev` gate runs are supported. Call this
 * immediately after parsing the requested environment, before any
 * baseline/cdk.out file lookup — a failure here must never be mistaken for
 * baseline staleness.
 */
export function assertDevOnlyGateEnvironment(environment: string): void {
  if (environment !== "dev") {
    throw new Error(
      `split-gates: test-env runs are unsupported for environment "${environment}" ` +
        `(only "dev" is supported). Any rail violations you might see for a non-dev ` +
        `environment are NOT baseline staleness — do not regenerate the committed ` +
        `baseline (decision 453d1acc). The move manifest's per-Lambda allowed-added-` +
        `statement data (ALLOWED_SATELLITE_ADDED_STATEMENTS) was captured from a single ` +
        `real "dev" synth and has no equivalent for other environments.`,
    );
  }
}

/** @deprecated Use satelliteStackNamesFor(environment) for non-dev environments; this alias is pinned to "dev" for backward compatibility. */
export const SATELLITE_STACK_NAMES: string[] = satelliteStackNamesFor("dev");

/** @deprecated Use movedResolversFor(environment) for non-dev environments; this alias is pinned to "dev" for backward compatibility. */
export const MOVED_RESOLVERS: MovedResolverMapping[] = movedResolversFor("dev");

/** @deprecated Use movedLambdaRolesFor(environment) for non-dev environments; this alias is pinned to "dev" for backward compatibility. */
export const MOVED_LAMBDA_ROLES: MovedLambdaMapping[] =
  movedLambdaRolesFor("dev");

/**
 * Rail 3 has no addition-allowlist mechanism of its own (unlike rail 1's
 * `ADDITION_ALLOWLIST`) — resolver-parity baseline drift for legitimate new
 * fields must be expected explicitly here, mirroring rail 1's allowlist
 * shape and justification-comment convention. Every field below corresponds
 * 1:1 to an `ADDITION_ALLOWLIST` resolver entry above (decision 453d1acc:
 * allowlist route, do not regenerate the baseline). Adding an entry here
 * does NOT weaken rail 3's other checks — MISSING baseline fields and
 * DOUBLE-ATTACH still violate; this only exempts the exact field keys
 * listed from the "extra"/unexpected-new-field check.
 */
export const EXPECTED_NEW_FIELDS: AllowlistEntry[] = [
  {
    logicalId: "Query.organizationExternalId",
    justification:
      "Organisation-minted STS external id: admin-only read (directive + " +
      "requireAdmin), minted on first read. See ADDITION_ALLOWLIST entry " +
      "AgenticAIApiOrganizationExternalIdResolver77533F43.",
  },
  {
    logicalId: "Organization.externalId",
    justification:
      "Admin-only field resolver for the organisation's STS external id on " +
      "the Organization type. See ADDITION_ALLOWLIST entry " +
      "AgenticAIApiOrganizationExternalIdFieldResolver77C87706.",
  },
  {
    logicalId: "Query.organizationTrustPolicy",
    justification:
      "Admin-only (directive + requireAdmin) organisation trust policy: the " +
      "cross-account hop execution roles plus the organisation's STS " +
      "external id. See ADDITION_ALLOWLIST entry " +
      "AgenticAIApiOrganizationTrustPolicyResolverDD073919.",
  },
  {
    logicalId: "Query.getPlatformAlarms",
    justification:
      "Board task 4cc234d1: admin-only, read-only platform alarm state. " +
      "Resolver hosted cross-stack from BackendStack (see ADDITION_ALLOWLIST " +
      "entry AgenticAIApiGetPlatformAlarmsResolver10C376FC) on a Lambda now " +
      "owned by CitadelTelemetryStack. Previously a BackendStack-only field; " +
      "this exemption is for rail 3's merged-set check, not a template " +
      "removal/addition (rail 1 already covers the backend-side resolver " +
      "addition separately).",
  },
  {
    logicalId: "Mutation.resumeExecution",
    justification:
      "StepRunner resume resolver — see ADDITION_ALLOWLIST entry " +
      "AgenticAIApiResumeExecutionResolver38379257.",
  },
  {
    logicalId: "Mutation.unpublishWorkflow",
    justification:
      "Board task 420080db: unpublishWorkflow mutation — see " +
      "ADDITION_ALLOWLIST entry AgenticAIApiUnpublishWorkflowResolver5FB2CB86.",
  },
  {
    logicalId: "Mutation.setEvalSamplingConfig",
    justification:
      "Decision d36fbbf7: eval-sampling AppSync wiring — see " +
      "ADDITION_ALLOWLIST entry AgenticAIApiSetEvalSamplingConfigResolver7000B62F.",
  },
  {
    logicalId: "Query.getEvalSamplingConfig",
    justification:
      "Decision d36fbbf7: eval-sampling AppSync wiring — see " +
      "ADDITION_ALLOWLIST entry AgenticAIApiGetEvalSamplingConfigResolver9D568E32.",
  },
  {
    logicalId: "Query.listEvalProdSamples",
    justification:
      "Decision d36fbbf7: eval-sampling AppSync wiring — see " +
      "ADDITION_ALLOWLIST entry AgenticAIApiListEvalProdSamplesResolverFF0E4413.",
  },
  {
    logicalId: "Query.listAvailableDataSources",
    justification:
      "Finding 0018a6d7: see ADDITION_ALLOWLIST entry " +
      "AgenticAIApiListAvailableDataSourcesResolverF6DE4B81.",
  },
  {
    logicalId: "Query.listIntegrationOperations",
    justification:
      "Finding 0018a6d7: see ADDITION_ALLOWLIST entry " +
      "AgenticAIApiListIntegrationOperationsResolver737538A7.",
  },
  {
    logicalId: "Mutation.updateAgentStatus",
    justification:
      "Finding 0018a6d7: UpdateAgentStatusResolver added in " +
      "citadel-projects-dev (projects-stack.ts) on the existing " +
      "AgentLambdaDataSource, same handler (agent-resolver.ts) and same " +
      "project-membership/org check as its already-wired sibling " +
      "Query.getAgentStatus. Not a backend-template addition (rail 1 " +
      "doesn't see it) but rail 3's merged-set check spans all stacks, so " +
      "it needs the same expected-new-field exemption.",
  },
  {
    logicalId: "Subscription.onChatter",
    justification:
      "Wave-2a tenancy fix (finding 87a171ad section A): onChatter gained " +
      "an orgId: ID! argument and an explicit connect-time authorization " +
      "resolver (OnChatterSubscriptionAuthorizerResolver, " +
      "chatter-subscription-authorizer.ts) in citadel-projects-dev. " +
      "Previously this field had NO CfnResolver at all — it relied solely " +
      "on the implicit @aws_subscribe(mutations:[...]) wiring, which never " +
      "appears in the resolvers baseline. Attaching an explicit resolver " +
      "is a genuinely new Subscription.onChatter key in the merged " +
      "resolver set; not a backend-template addition (rail 1 doesn't see " +
      "it, satellite-only).",
  },
  {
    logicalId: "Subscription.onFabricationEvent",
    justification:
      "Wave-2a tenancy fix (finding 87a171ad section A): same rationale " +
      "as Subscription.onChatter above, mirrored for onFabricationEvent " +
      "via OnFabricationEventSubscriptionAuthorizerResolver in " +
      "citadel-registry-dev.",
  },
  {
    logicalId: "Subscription.onDesignProgress",
    justification:
      "Finding 195b2a58 item b: onDesignProgress gained an explicit " +
      "connect-time authorization resolver " +
      "(OnDesignProgressSubscriptionAuthorizerResolver, " +
      "design-progress-subscription-authorizer.ts) in citadel-projects-dev, " +
      "reconciling the requested projectId against the caller via the " +
      "shared assertProjectAccess gate. Previously this field had NO " +
      "CfnResolver at all — it relied solely on the implicit " +
      "@aws_subscribe(mutations:[...]) wiring, which never appears in the " +
      "resolvers baseline. Same shape as the Subscription.onChatter " +
      "exemption above (satellite-only addition; rail 1 doesn't see it).",
  },
  {
    logicalId: "Query.listPendingApprovals",
    justification: "Pending approvals queue for administrators.",
  },
  {
    logicalId: "Query.getTagPolicy",
    justification: "CIT-042: Organisation tag policy read (member or admin).",
  },
  {
    logicalId: "Mutation.updateTagPolicy",
    justification: "CIT-042: Administrator-only tag policy editor.",
  },
  {
    logicalId: "Mutation.pauseExecution",
    justification:
      "Execution approval API: see ADDITION_ALLOWLIST entry " +
      "AgenticAIApiPauseExecutionResolver4601AFED.",
  },
  {
    logicalId: "Mutation.approveExecution",
    justification:
      "Execution approval API: see ADDITION_ALLOWLIST entry " +
      "AgenticAIApiApproveExecutionResolverCDDF9ECC.",
  },
  {
    logicalId: "Mutation.testTool",
    justification:
      "Wiring fix: ToolSandboxFunction (services-stack.ts) now attached " +
      "to BackendStack's AppSync API via L1 CfnDataSource/CfnResolver. " +
      "Admin/architect-only (tool:execute permission gate in " +
      "tool-sandbox.ts), org-scoped (finding 615aa5bb). Satellite-only " +
      "addition (citadel-services-dev); rail 1 doesn't see it.",
  },
  {
    logicalId: "Mutation.denyExecution",
    justification:
      "Execution approval API: see ADDITION_ALLOWLIST entry " +
      "AgenticAIApiDenyExecutionResolver0902D82B.",
  },
  {
    logicalId: "Query.listAwaitingApprovals",
    justification:
      "Execution approval API: see ADDITION_ALLOWLIST entry " +
      "AgenticAIApiListAwaitingApprovalsResolver03BFE76A.",
  },
  {
    logicalId: "Mutation.recordIntakeConsent",
    justification:
      "Intake consent gate (sec/intake-consent-gate): Cognito-auth " +
      "mutation for writing short-lived consent records before privileged " +
      "post-fabrication actions. Wired in citadel-projects-dev " +
      "(projects-stack.ts). Not a backend-template addition.",
  },

  // ═══════════════════════════════════════════════════════════════════════
  // CIT-253 — Connect-time subscription authorization for 6 previously
  // ungated fields. 4 wired in citadel-projects-dev (project-keyed, via
  // assertProjectAccess), 2 wired in citadel-backend-dev (execution/app
  // lookup + assertRowOrg). Logical IDs from `cdk synth`.
  // ═══════════════════════════════════════════════════════════════════════
  {
    logicalId: "Subscription.onAgentStatusUpdate",
    justification:
      "CIT-253: connect-time authorization resolver for " +
      "onAgentStatusUpdate(projectId) in citadel-projects-dev " +
      "(project-subscription-authorizer.ts, assertProjectAccess gate). " +
      "Previously this field had NO CfnResolver. Satellite-only addition.",
  },
  {
    logicalId: "Subscription.onConversationMessage",
    justification:
      "CIT-253: connect-time authorization resolver for " +
      "onConversationMessage(projectId) in citadel-projects-dev. " +
      "Same handler and rationale as Subscription.onAgentStatusUpdate.",
  },
  {
    logicalId: "Subscription.onProjectProgress",
    justification:
      "CIT-253: connect-time authorization resolver for " +
      "onProjectProgress(projectId) in citadel-projects-dev. " +
      "Same handler and rationale as Subscription.onAgentStatusUpdate.",
  },
  {
    logicalId: "Subscription.onAssessmentCompleted",
    justification:
      "CIT-253: connect-time authorization resolver for " +
      "onAssessmentCompleted(projectId) in citadel-projects-dev. " +
      "Same handler and rationale as Subscription.onAgentStatusUpdate.",
  },
  {
    logicalId: "Subscription.onWorkflowProgress",
    justification:
      "CIT-253: connect-time authorization resolver for " +
      "onWorkflowProgress(executionId) in citadel-backend-dev " +
      "(backend-subscription-authorizer.ts, execution lookup + " +
      "assertRowOrg gate). See ADDITION_ALLOWLIST entry " +
      "AgenticAIApiOnWorkflowProgressSubscriptionAuthorizerResolver66CD72C6.",
  },
  {
    logicalId: "Subscription.onAppStatusChange",
    justification:
      "CIT-253: connect-time authorization resolver for " +
      "onAppStatusChange(appId) in citadel-backend-dev " +
      "(backend-subscription-authorizer.ts, app lookup + assertRowOrg " +
      "gate). See ADDITION_ALLOWLIST entry " +
      "AgenticAIApiOnAppStatusChangeSubscriptionAuthorizerResolver27AF0234.",
  },
  {
    logicalId: "Mutation.setOrganizationEnforcementMode",
    justification:
      "Decision 5e1498bc: see ADDITION_ALLOWLIST entry " +
      "AgenticAIApiSetOrganizationEnforcementModeResolver980916F1.",
  },
  {
    logicalId: "Mutation.setOrganizationTrustedAccounts",
    justification:
      "CIT-573 (decision f73e9c30): see ADDITION_ALLOWLIST entry " +
      "AgenticAIApiSetOrganizationTrustedAccountsResolverC9E6EDD6.",
  },
  {
    logicalId: "Mutation.setOrganizationTrustedRoleArns",
    justification:
      "CIT-651 (decision 46079079): see ADDITION_ALLOWLIST entry " +
      "AgenticAIApiSetOrganizationTrustedRoleArnsResolver3116D99B.",
  },
  {
    logicalId: "Mutation.invalidateUserSubscriptions",
    justification:
      "CIT-463: IAM-only mutation that force-closes a user's open onChatter " +
      "and onFabricationEvent subscriptions when their membership changes. " +
      "NONE data source and resolver live in CitadelProjectsStack (a rail 1 " +
      "backend-template addition is therefore not involved).",
  },
  {
    logicalId: "Mutation.reconcileIntegration",
    justification:
      "CIT-600: see ADDITION_ALLOWLIST entry " +
      "AgenticAIApiReconcileIntegrationResolverF948F31B.",
  },
];

/**
 * CIT-125 slice A — the one deliberate, justified addition to the backend
 * template this stage allows: the shared per-stack async DLQ
 * (`BackendAsyncDlq`) and its auto-generated `QueuePolicy`. Every other new
 * logical ID added to citadel-backend-<env> still fails rail 1
 * (removals-only guarantee preserved). Logical IDs below are the CDK
 * auto-generated construct IDs for `new sqs.Queue(this, "BackendAsyncDlq",
 * ...)` in backend-stack.ts — re-derive from a fresh synth diff if the
 * construct ID or its position in the construct tree ever changes.
 */
export const ADDITION_ALLOWLIST: AllowlistEntry[] = [
  // ═══════════════════════════════════════════════════════════════════════
  // Organisation-minted STS external id (2 resolver additions). Both hang on
  // the existing OrganizationLambdaDataSource (organization-resolver.ts) and
  // are admin-only (schema directive + requireAdmin in the dispatch case).
  // Citadel, not the tenant, now chooses the external id it presents on every
  // cross-account role hop. No existing resource changes.
  // ═══════════════════════════════════════════════════════════════════════
  {
    logicalId: "AgenticAIApiOrganizationExternalIdResolver77533F43",
    justification:
      "Query.organizationExternalId on the existing " +
      "OrganizationLambdaDataSource; admin-only read that mints the " +
      "organisation's external id on first read (write-once).",
  },
  {
    logicalId: "AgenticAIApiOrganizationExternalIdFieldResolver77C87706",
    justification:
      "Organization.externalId field resolver on the existing " +
      "OrganizationLambdaDataSource; admin-only, same gate as " +
      "Query.organizationExternalId.",
  },
  // ═══════════════════════════════════════════════════════════════════════
  // Organisation trust policy: the hop execution roles a customer trusts.
  // One resolver addition on the existing OrganizationLambdaDataSource and
  // one SSM parameter per hop whose Lambda stays in BackendStack (the four
  // import hops run in CitadelRegistryStack and are published there). The
  // organisation resolver also gains env CROSS_ACCOUNT_HOPS_PARAMETER_PATH
  // and a ssm:GetParametersByPath grant scoped to that path and its
  // children; both change an existing, unmoved function in place.
  // ═══════════════════════════════════════════════════════════════════════
  {
    logicalId: "AgenticAIApiOrganizationTrustPolicyResolverDD073919",
    justification:
      "Query.organizationTrustPolicy on the existing " +
      "OrganizationLambdaDataSource; admin-only, mints the organisation's " +
      "external id on first read (same write-once path as " +
      "Query.organizationExternalId).",
  },
  {
    logicalId: "CrossAccountHopDatastoreParam0D282981",
    justification:
      "SSM parameter /citadel/<env>/cross-account-hops/datastore: the " +
      "execution role ARN of the datastore resolver. CloudFormation-managed " +
      "(derived value); read by organizationTrustPolicy.",
  },
  {
    logicalId: "CrossAccountHopImportInvokeParam0DE3BEE7",
    justification:
      "SSM parameter /citadel/<env>/cross-account-hops/import-invoke: the " +
      "execution role ARN of the agent message handler. CloudFormation-" +
      "managed (derived value); read by organizationTrustPolicy.",
  },
  {
    logicalId: "CrossAccountHopImportAttestParamB9F8CA29",
    justification:
      "SSM parameter /citadel/<env>/cross-account-hops/import-attest: the " +
      "execution role ARN of the agent config resolver. CloudFormation-" +
      "managed (derived value); read by organizationTrustPolicy.",
  },
  // Role gate enforcement-mode seed (utils/write-gate.ts, decision 78894f36).
  // The parameter /citadel/authz/role-gate/<env> is no longer a
  // CloudFormation-managed AWS::SSM::Parameter (CFN reapplies a managed
  // parameter's Value on any property change and would revert an operator's
  // `strict`). BackendStack instead seeds it ONLY WHEN ABSENT through an
  // AwsCustomResource (Create-only ssm:PutParameter, Overwrite=false,
  // ParameterAlreadyExists ignored, no Update/Delete call). The parameter is
  // consumed by the workflow, tool-config and execution resolvers here and by
  // the project resolver in CitadelProjectsStack. Logical IDs confirmed via a
  // live `bash scripts/split-gates.sh dev` run. The legacy
  // RoleGateModeParamB1A0BC29 entry is gone: that resource was removed.
  {
    logicalId: "RoleGateModeSeed5DFCDF9E",
    justification:
      "Seed-if-absent custom resource for the role-gate mode parameter: " +
      "Create-only PutParameter with Overwrite=false, so a deploy never " +
      "changes an existing value. Additive.",
  },
  {
    logicalId: "RoleGateModeSeedCustomResourcePolicy5D1925B1",
    justification:
      "Inline policy of the AwsCustomResource singleton role: " +
      "ssm:PutParameter on the one role-gate parameter ARN, no wildcard.",
  },
  {
    logicalId: "AWS679f53fac002430cb0da5b7982bd2287ServiceRoleC1EA0FF2",
    justification:
      "Service role of the CDK AwsCustomResource singleton Lambda that runs " +
      "the role-gate seed. Framework-owned (nag-suppressed in bin/app.ts).",
  },
  {
    logicalId: "AWS679f53fac002430cb0da5b7982bd22872D164C4C",
    justification:
      "CDK AwsCustomResource singleton Lambda that runs the role-gate seed. " +
      "Framework-owned, no application code (nag-suppressed in bin/app.ts).",
  },
  // Live membership check enforcement-mode SSM parameter (CIT-463,
  // utils/live-membership-mode.ts). Separate from the role gate so the two
  // flip independently. CIT-558: it is no longer a CloudFormation-managed
  // AWS::SSM::Parameter (the former LiveMembershipModeParam75C2298F entry is
  // gone: that resource was removed, and CFN would revert an operator's
  // `strict` on a redeploy). BackendStack seeds it ONLY WHEN ABSENT through
  // lib/create-only-ssm-seed.ts, the same shape as RoleGateModeSeed above.
  // Logical IDs confirmed via a live `bash scripts/split-gates.sh dev` run.
  {
    logicalId: "LiveMembershipModeSeed30CBCD29",
    justification:
      "Seed-if-absent custom resource for the live-membership mode " +
      "parameter: Create-only PutParameter with Overwrite=false, so a deploy " +
      "never changes an existing value. Additive (CIT-558).",
  },
  {
    logicalId: "LiveMembershipModeSeedCustomResourcePolicy4225BE23",
    justification:
      "Inline policy of the AwsCustomResource singleton role: " +
      "ssm:PutParameter on the one live-membership parameter ARN, no " +
      "wildcard (CIT-558).",
  },
  // ═══════════════════════════════════════════════════════════════════════
  // Board task 4cc234d1 — Query.getPlatformAlarms cross-stack AppSync
  // wiring. platform-health-resolver.ts's Lambda now lives in
  // CitadelTelemetryStack (moved out of BackendStack to satisfy the
  // removals-only policy); BackendStack still owns the AppSync API, so it
  // hosts the data source + resolver via addPlatformHealthResolver(), same
  // cross-stack pattern as the eval-sampling-config wiring below. Logical
  // IDs confirmed via a live `npm run split:gates -- dev` run, not
  // hand-typed.
  // ═══════════════════════════════════════════════════════════════════════
  {
    logicalId: "AgenticAIApiPlatformHealthLambdaDataSource95EBEDCE",
    justification:
      "Board task 4cc234d1: Lambda data source for " +
      "platform-health-resolver.ts, now imported by ARN from " +
      "CitadelTelemetryStack (addPlatformHealthResolver).",
  },
  {
    logicalId: "AgenticAIApiPlatformHealthLambdaDataSourceServiceRole5095713A",
    justification:
      "Board task 4cc234d1: service role for " +
      "PlatformHealthLambdaDataSource; added with it.",
  },
  {
    logicalId:
      "AgenticAIApiPlatformHealthLambdaDataSourceServiceRoleDefaultPolicy13C93004",
    justification:
      "Board task 4cc234d1: DefaultPolicy of " +
      "PlatformHealthLambdaDataSource's role; added with it.",
  },
  {
    logicalId: "AgenticAIApiGetPlatformAlarmsResolver10C376FC",
    justification:
      "Board task 4cc234d1: Query.getPlatformAlarms resolver on " +
      "PlatformHealthLambdaDataSource, wired from BackendStack onto the " +
      "cross-stack-imported CitadelTelemetryStack Lambda.",
  },
  {
    logicalId: "BackendAsyncDlqB9955E40",
    justification:
      "CIT-125 slice A: shared per-stack async DLQ (function-level " +
      "DeadLetterConfig) for the 7 previously-unprotected backend " +
      "EventBridge Lambda consumers. Additive-only — no existing " +
      "resource changes. Logical ID confirmed via `cdk synth " +
      "citadel-backend-dev` (backend-stack.ts's `new sqs.Queue(this, " +
      '"BackendAsyncDlq", ...)`).',
  },
  {
    logicalId: "BackendAsyncDlqPolicy30F9D1E2",
    justification:
      "Auto-generated SQS QueuePolicy for BackendAsyncDlq (enforceSSL); " +
      "moves with the queue. Logical ID confirmed via the same synth.",
  },

  // ═══════════════════════════════════════════════════════════════════════
  // CIT-101 — Eval/Release/Promotion platform. 23 legitimate additions
  // landed on main between the Jul-25 baseline capture and this
  // reconciliation stage (decision 453d1acc: allowlist route, do not
  // regenerate the baseline). Construct block backend-stack.ts:3283–3812;
  // source comments there tag these tables "release evidence, governed
  // like ExecutionSpecifications: RETAIN + deletionProtection + PITR".
  // Logical IDs confirmed via a live `cdk synth citadel-backend-dev` +
  // `npm run split:gates` run, not hand-typed.
  // ═══════════════════════════════════════════════════════════════════════
  {
    logicalId: "EvalSuitesTableCD7FA97A",
    justification: "CIT-101: eval/release platform — EvalSuites table.",
  },
  {
    logicalId: "EvalCasesTable5ACF1009",
    justification: "CIT-101: eval/release platform — EvalCases table.",
  },
  {
    logicalId: "EvalRunsTable1462273E",
    justification: "CIT-101: eval/release platform — EvalRuns table.",
  },
  {
    logicalId: "EvalRunCaseResultsTable961B302A",
    justification: "CIT-101: eval/release platform — EvalRunCaseResults table.",
  },
  {
    logicalId: "EvalBaselinesTable1E81E088",
    justification: "CIT-101: eval/release platform — EvalBaselines table.",
  },
  {
    logicalId: "EvalComparisonsTableBB147DA7",
    justification: "CIT-101: eval/release platform — EvalComparisons table.",
  },
  {
    logicalId: "EvalComparisonConfigTable5E04F05F",
    justification:
      "CIT-101: eval/release platform — EvalComparisonConfig table.",
  },
  {
    logicalId: "EvalSamplingConfigTable853B8B52",
    justification: "CIT-101: eval/release platform — EvalSamplingConfig table.",
  },
  {
    logicalId: "EvalProdSamplesTable2B37B8C9",
    justification: "CIT-101: eval/release platform — EvalProdSamples table.",
  },
  {
    logicalId: "AgentReleasesTable4E094171",
    justification: "CIT-101: eval/release platform — AgentReleases table.",
  },
  {
    logicalId: "EnvironmentReleasePointersTableFC230B29",
    justification:
      "CIT-101: eval/release platform — EnvironmentReleasePointers table.",
  },
  {
    logicalId: "PromotionPolicyConfigTable47D26109",
    justification:
      "CIT-101: eval/release platform — PromotionPolicyConfig table.",
  },
  {
    logicalId: "AgentReleaseWriterRole02E9922B",
    justification:
      "CIT-101: eval/release platform — writer role for AgentReleasesTable.",
  },
  {
    logicalId: "AgentReleaseWriterRoleDefaultPolicy750604C6",
    justification: "DefaultPolicy of AgentReleaseWriterRole; added with it.",
  },
  {
    logicalId: "EnvironmentReleasePointerWriterRoleBAD849A2",
    justification:
      "CIT-101: eval/release platform — writer role for " +
      "EnvironmentReleasePointersTable.",
  },
  {
    logicalId: "EnvironmentReleasePointerWriterRoleDefaultPolicy054A5C1E",
    justification:
      "DefaultPolicy of EnvironmentReleasePointerWriterRole; added with it.",
  },
  {
    logicalId: "PromotionPolicyConfigWriterRole8A02956B",
    justification:
      "CIT-101: eval/release platform — writer role for " +
      "PromotionPolicyConfigTable.",
  },
  {
    logicalId: "PromotionPolicyConfigWriterRoleDefaultPolicy507FE4A7",
    justification:
      "DefaultPolicy of PromotionPolicyConfigWriterRole; added with it.",
  },
  {
    logicalId: "SeedEvalSuitesFunctionEEE6C7BC",
    justification:
      "CIT-101: eval/release platform — custom-resource seed Lambda for " +
      "EvalSuitesTable.",
  },
  {
    logicalId: "SeedEvalSuitesFunctionLogs5595E734",
    justification: "LogGroup of SeedEvalSuitesFunction; added with it.",
  },
  {
    logicalId: "SeedEvalSuitesFunctionServiceRole8B365008",
    justification: "Execution role of SeedEvalSuitesFunction; added with it.",
  },
  {
    logicalId: "SeedEvalSuitesFunctionServiceRoleDefaultPolicy7F26E48E",
    justification:
      "DefaultPolicy of SeedEvalSuitesFunction's role; added with it.",
  },
  {
    logicalId: "SeedEvalSuitesResource",
    justification:
      "CustomResource invoking SeedEvalSuitesFunction on deploy; added with it.",
  },

  // ═══════════════════════════════════════════════════════════════════════
  // Eval-sampling AppSync wiring (decision d36fbbf7, "Phase 2 production
  // sampling"). 6 additions from
  // `BackendStack.addEvalSamplingConfigResolvers()` (backend-stack.ts:
  // 3901–3936), called from bin/app.ts:406 with a deterministic ARN of the
  // TelemetryStack-owned `citadel-eval-sampling-config-resolver-<env>`
  // Lambda — a cross-stack pattern used to avoid a cyclic stack dependency.
  // ═══════════════════════════════════════════════════════════════════════
  {
    logicalId: "AgenticAIApiEvalSamplingConfigLambdaDataSourceD4E6867C",
    justification:
      "Decision d36fbbf7: eval-sampling AppSync wiring — Lambda " +
      "DataSource pointing at TelemetryStack's eval-sampling-config " +
      "resolver Lambda.",
  },
  {
    logicalId:
      "AgenticAIApiEvalSamplingConfigLambdaDataSourceServiceRoleFC35DA0E",
    justification:
      "Service role of EvalSamplingConfigLambdaDataSource; added with it.",
  },
  {
    logicalId:
      "AgenticAIApiEvalSamplingConfigLambdaDataSourceServiceRoleDefaultPolicyA14B3695",
    justification:
      "DefaultPolicy of EvalSamplingConfigLambdaDataSource's role; added with it.",
  },
  {
    logicalId: "AgenticAIApiSetEvalSamplingConfigResolver7000B62F",
    justification:
      "Decision d36fbbf7: eval-sampling AppSync wiring — " +
      "Mutation.setEvalSamplingConfig resolver.",
  },
  {
    logicalId: "AgenticAIApiGetEvalSamplingConfigResolver9D568E32",
    justification:
      "Decision d36fbbf7: eval-sampling AppSync wiring — " +
      "Query.getEvalSamplingConfig resolver.",
  },
  {
    logicalId: "AgenticAIApiListEvalProdSamplesResolverFF0E4413",
    justification:
      "Decision d36fbbf7: eval-sampling AppSync wiring — " +
      "Query.listEvalProdSamples resolver.",
  },

  // ═══════════════════════════════════════════════════════════════════════
  // StepRunner resume resolver (1 addition).
  // ═══════════════════════════════════════════════════════════════════════
  {
    logicalId: "AgenticAIApiResumeExecutionResolver38379257",
    justification:
      "StepRunner resume resolver — Mutation.resumeExecution on the " +
      "existing ExecutionLambdaDataSource (backend-stack.ts:3011); adds " +
      "workflow-resume capability, no existing resource changes.",
  },

  // ═══════════════════════════════════════════════════════════════════════
  // Board task 420080db — unpublishWorkflow (1 addition).
  // ═══════════════════════════════════════════════════════════════════════
  {
    logicalId: "AgenticAIApiUnpublishWorkflowResolver5FB2CB86",
    justification:
      "Board task 420080db: Mutation.unpublishWorkflow on the existing " +
      "WorkflowLambdaDataSource (same wiring as publishWorkflow); moves a " +
      "PUBLISHED workflow back to DRAFT so deleteWorkflow can remove it. " +
      "No new data source, function, role or grant: the workflow resolver " +
      "already has read/write on the workflows and apps tables and the " +
      "ledger PutItem.",
  },

  // ═══════════════════════════════════════════════════════════════════════
  // Finding 0018a6d7 — orphan-resolver wiring for 2 backend-stack-owned
  // fields with pre-existing tested handlers but no resolver (see
  // schema-resolver-parity-guard.test.ts's now-shrunk DELIBERATELY_UNWIRED
  // map). Both attach to an EXISTING datasource shared with an
  // already-wired sibling field on the same handler — no new datasource,
  // no new Lambda, no new wiring pattern.
  // ═══════════════════════════════════════════════════════════════════════
  {
    logicalId: "AgenticAIApiListAvailableDataSourcesResolverF6DE4B81",
    justification:
      "Finding 0018a6d7: Query.listAvailableDataSources on the existing " +
      "DataStoreLambdaDataSource, same handler (datastore-resolver.ts) and " +
      "same org-scoped OrgIndex query pattern as its already-wired sibling " +
      "Query.listDataStores.",
  },
  {
    logicalId: "AgenticAIApiListIntegrationOperationsResolver737538A7",
    justification:
      "Finding 0018a6d7: Query.listIntegrationOperations on the existing " +
      "ToolConfigLambdaDataSource, same handler (tool-config-resolver.ts) " +
      "as its already-wired sibling Query.getToolConfig. Reads only the " +
      "static, non-tenant OPERATIONS_REGISTRY — no org scoping needed.",
  },

  // ═══════════════════════════════════════════════════════════════════════
  // E19 phase-1 registry IAM resources migration (finding 8b7ee8af, decision
  // 06077146): agent-registry:* IAM statements now use SSM parameter
  // references instead of Fn::ImportValue for registry ARN/ID resolution.
  // Backend gained 2 SSM parameters (RegistryIdParam, RegistryArnParam) to
  // enable cross-stack registry identification. These parameters are
  // retained exports from CitadelRegistryStack to support potential future
  // registry discovery or re-addressing — a deliberate design choice, not a
  // temporary artifact. The allowlist route (decision 453d1acc) is used
  // rather than regenerating the baseline, as per the established
  // reconciliation pattern.
  // ═══════════════════════════════════════════════════════════════════════
  {
    logicalId: "RegistryIdParam7D00EE41",
    justification:
      "E19 phase-1: SSM parameter for registry ID (finding 8b7ee8af, " +
      "decision 06077146). Enables cross-stack registry identification; " +
      "retained as export from CitadelRegistryStack.",
  },
  {
    logicalId: "RegistryArnParam22606220",
    justification:
      "E19 phase-1: SSM parameter for registry ARN (finding 8b7ee8af, " +
      "decision 06077146). Replaces Fn::ImportValue for IAM resource " +
      "resolution; retained as export from CitadelRegistryStack.",
  },

  // --- CIT-207: new SSM parameter publishing the Cognito UserPoolClient id ---
  {
    logicalId: "UserPoolClientIdParam5DF0EADC",
    justification:
      "CIT-207: SSM parameter (/citadel/<env>/cognito/client-id) " +
      "publishing the Cognito UserPoolClient id so frontend/telemetry can " +
      "resolve it without a cross-stack Fn::ImportValue (mirrors the E19 " +
      "registry id/arn SSM channel, decision 06077146).",
  },

  // --- CIT-214: server-derived custom:organization claim (PR #226) ---
  {
    logicalId: "UserOrgMembershipTable7D8BD3BE",
    justification:
      "CIT-214 (decision 00d40a31, option A): authoritative " +
      "user->organisation membership DynamoDB table; the Cognito " +
      "pre-token-generation trigger mints custom:organization from it " +
      "server-side (fail closed). Escalation finding 7aa877f8.",
  },
  {
    logicalId: "PreTokenGenerationFunctionServiceRoleDefaultPolicy63BFB755",
    justification:
      "CIT-214: grantReadData on UserOrgMembershipTable for the " +
      "pre-token-generation Lambda — the first IAM grant that function has " +
      "needed, so CDK now emits a DefaultPolicy for its service role.",
  },
  {
    logicalId: "AgenticAIApiListPendingApprovalsResolver024F6303",
    justification: "Pending approvals queue for administrators.",
  },
  {
    logicalId: "AgenticAIApiGetTagPolicyResolverC8C12F23",
    justification: "CIT-042: Organisation tag policy read (member or admin).",
  },
  {
    logicalId: "AgenticAIApiUpdateTagPolicyResolverC38663E3",
    justification: "CIT-042: Administrator-only tag policy editor.",
  },
  {
    logicalId: "AgenticAIApiPauseExecutionResolver4601AFED",
    justification:
      "Execution approval API: Mutation.pauseExecution on the existing " +
      "ExecutionLambdaDataSource (backend-stack.ts).",
  },
  {
    logicalId: "AgenticAIApiApproveExecutionResolverCDDF9ECC",
    justification:
      "Execution approval API: Mutation.approveExecution on the existing " +
      "ExecutionLambdaDataSource (backend-stack.ts).",
  },
  {
    logicalId: "AgenticAIApiDenyExecutionResolver0902D82B",
    justification:
      "Execution approval API: Mutation.denyExecution on the existing " +
      "ExecutionLambdaDataSource (backend-stack.ts).",
  },
  {
    logicalId: "AgenticAIApiListAwaitingApprovalsResolver03BFE76A",
    justification:
      "Execution approval API: Query.listAwaitingApprovals on the existing " +
      "ExecutionLambdaDataSource (backend-stack.ts).",
  },

  // ═══════════════════════════════════════════════════════════════════════
  // CIT-253 — BackendSubscriptionAuthorizerFunction + its AppSync data
  // source, resolvers, IAM role, and log group. 9 logical IDs confirmed
  // via `cdk synth citadel-backend-dev`.
  // ═══════════════════════════════════════════════════════════════════════
  {
    logicalId: "BackendSubscriptionAuthorizerFunctionA8B7FC29",
    justification:
      "CIT-253: Lambda for connect-time subscription authorization " +
      "(onWorkflowProgress + onAppStatusChange). GetItem-only grants " +
      "on ExecutionsTable + AppsTable.",
  },
  {
    logicalId: "BackendSubscriptionAuthorizerFunctionServiceRole6D8B83A5",
    justification:
      "CIT-253: execution role for BackendSubscriptionAuthorizerFunction.",
  },
  {
    logicalId:
      "BackendSubscriptionAuthorizerFunctionServiceRoleDefaultPolicy3AA930ED",
    justification:
      "CIT-253: DefaultPolicy for BackendSubscriptionAuthorizerFunction " +
      "(dynamodb:GetItem on ExecutionsTable + AppsTable).",
  },
  {
    logicalId: "BackendSubscriptionAuthorizerFunctionLogs99108047",
    justification:
      "CIT-253: CloudWatch LogGroup for BackendSubscriptionAuthorizerFunction.",
  },
  {
    logicalId: "AgenticAIApiBackendSubscriptionAuthorizerDataSource0D84A645",
    justification:
      "CIT-253: AppSync Lambda data source for " +
      "BackendSubscriptionAuthorizerFunction.",
  },
  {
    logicalId:
      "AgenticAIApiBackendSubscriptionAuthorizerDataSourceServiceRoleEA34C80E",
    justification:
      "CIT-253: appsync.amazonaws.com-assumable role for the data source.",
  },
  {
    logicalId:
      "AgenticAIApiBackendSubscriptionAuthorizerDataSourceServiceRoleDefaultPolicyE587775A",
    justification:
      "CIT-253: DefaultPolicy (lambda:InvokeFunction grant) for the " +
      "data source role.",
  },
  {
    logicalId:
      "AgenticAIApiOnWorkflowProgressSubscriptionAuthorizerResolver66CD72C6",
    justification:
      "CIT-253: Subscription.onWorkflowProgress resolver in " +
      "citadel-backend-dev.",
  },
  {
    logicalId:
      "AgenticAIApiOnAppStatusChangeSubscriptionAuthorizerResolver27AF0234",
    justification:
      "CIT-253: Subscription.onAppStatusChange resolver in " +
      "citadel-backend-dev.",
  },
  {
    logicalId: "AgenticAIApiSetOrganizationEnforcementModeResolver980916F1",
    justification:
      "Decision 5e1498bc: per-organisation governance enforcement mode — " +
      "Mutation.setOrganizationEnforcementMode resolver on the existing " +
      "OrganizationLambdaDataSource (organization-resolver.ts, admin-only).",
  },
  {
    logicalId: "AgenticAIApiSetOrganizationTrustedAccountsResolverC9E6EDD6",
    justification:
      "CIT-573 (decision f73e9c30): per-organisation allowlist of " +
      "cross-account target accounts that skip the trust-policy inspection — " +
      "Mutation.setOrganizationTrustedAccounts resolver on the existing " +
      "OrganizationLambdaDataSource (organization-resolver.ts, admin-only).",
  },
  {
    logicalId: "AgenticAIApiSetOrganizationTrustedRoleArnsResolver3116D99B",
    justification:
      "CIT-651 (decision 46079079): per-organisation allowlist of exact " +
      "cross-account role ARNs that skip the trust-policy inspection — " +
      "Mutation.setOrganizationTrustedRoleArns resolver on the existing " +
      "OrganizationLambdaDataSource (organization-resolver.ts, admin-only). " +
      "Replaces the account-level allowlist, which now rejects every call.",
  },
  // ═══════════════════════════════════════════════════════════════════════
  // CIT-557: one permissions-boundary managed policy per minted-role family
  // (citadel-agent-*, citadel-ds-*, citadel-int-*). They are new, stateless
  // IAM::ManagedPolicy resources that cap roles PolicyManager creates at
  // runtime; they grant nothing and change no existing resource. Defined in
  // BackendStack because it deploys first, so the policies exist before the
  // arbiter and gateway stacks mint a role that must carry one. The same
  // commit narrows existing minting grants in place (conditioned on the
  // boundary, rail 6 passes) and adds the boundary ARN to four functions'
  // environments.
  // ═══════════════════════════════════════════════════════════════════════
  {
    logicalId: "PermissionsBoundariesAgentRoleBoundaryCFBBD66C",
    justification:
      "CIT-557: permissions boundary for citadel-agent-* roles (model " +
      "invocation, assume ds/int roles; denies iam/organizations/account).",
  },
  {
    logicalId: "PermissionsBoundariesDatastoreRoleBoundary4E83B173",
    justification:
      "CIT-557: permissions boundary for citadel-ds-* roles (union of the " +
      "adapters' connect policies, S3 scoped provision, KB service role; " +
      "denies iam/organizations/account/sts).",
  },
  {
    logicalId: "PermissionsBoundariesIntegrationRoleBoundaryDD9C5140",
    justification:
      "CIT-557: permissions boundary for citadel-int-* roles (secret, " +
      "parameter, gateway-target and lambda reads; denies " +
      "iam/organizations/account/sts).",
  },
  {
    logicalId: "PermissionsBoundariesImportRoleBoundaryEF3217FF",
    justification:
      "CIT-218: permissions boundary for citadel-imp-* roles, the per-import " +
      "invoke roles of administrator-approved platform-account imports " +
      "(lambda:InvokeFunction, bedrock-agentcore:InvokeAgentRuntime and " +
      "bedrock:InvokeAgent in this account; denies those invokes on " +
      "Project=Citadel resources, and iam/organizations/account/sts). A new, " +
      "stateless IAM::ManagedPolicy beside the other three family boundaries; " +
      "it grants nothing.",
  },
  {
    logicalId: "AgenticAIApiReconcileIntegrationResolverF948F31B",
    justification:
      "CIT-600: Mutation.reconcileIntegration resolver on the existing " +
      "IntegrationLambdaDataSource (integration-resolver.ts), which already " +
      "lives in BackendStack alongside its updateIntegration sibling.",
  },
  {
    logicalId: "OrgAdminGroup",
    justification:
      "CIT-567 slice 2: the `org-admin` Cognito user pool group (organisation " +
      "administrator; one organisation's users and settings, confined by " +
      "assertCallerMayAdministerOrg). A group is a user-pool role-tier entry " +
      "with no IAM policy, no data and no cross-stack reference, declared " +
      "next to AdminGroup in BackendStack. It is pinned by P1 of " +
      "backend/test/single-global-admin-tier-tripwire.test.ts and decided in " +
      "docs/adr/0003-org-admin-tier.md.",
  },
];

/**
 * CIT-801: the live-membership check of the shared tenancy and admin
 * primitives (utils/live-authz-event.ts) reads two things per call, and
 * lib/live-membership.ts wireLiveMembershipReads grants exactly these to each
 * handler in LIVE_MEMBERSHIP_READ_HANDLERS: ssm:GetParameter on the one
 * live-membership mode parameter, and dynamodb:GetItem on the
 * UserOrgMembership table (the table ARN only: no Scan, Query, BatchGetItem
 * or index/* resource, because the check reads one row by `sub`). The
 * satellite stacks hold no reference to the table, so the grant names it by
 * its convention-derived ARN (userOrgMembershipTableName), which synthesises
 * to a plain string here, not a GETATT. Every entry below that uses these
 * two constants is a CIT-801 grant and nothing wider.
 */
const CIT801_LIVE_MEMBERSHIP_PARAMETER_ARN =
  "arn:aws:ssm:us-west-2:000000000000:parameter/citadel/authz/live-membership/dev";
const CIT801_USER_ORG_MEMBERSHIP_TABLE_ARN =
  "arn:aws:dynamodb:us-west-2:000000000000:table/citadel-user-org-membership-dev";

/** CIT-801 table read: one statement, GetItem on the table ARN only. */
const CIT801_MEMBERSHIP_GET_ITEM: NormalizedPolicyStatement = {
  effect: "Allow",
  actions: ["dynamodb:GetItem"],
  resources: [CIT801_USER_ORG_MEMBERSHIP_TABLE_ARN],
  notActions: [],
  notResources: [],
  conditionKeys: [],
  conditions: [],
};

/**
 * CIT-801 mode-parameter read, for a function whose only ssm:GetParameter
 * resource is the live-membership parameter.
 */
const CIT801_LIVE_MEMBERSHIP_SSM_READ: NormalizedPolicyStatement = {
  effect: "Allow",
  actions: ["ssm:GetParameter"],
  resources: [CIT801_LIVE_MEMBERSHIP_PARAMETER_ARN],
  notActions: [],
  notResources: [],
  conditionKeys: [],
  conditions: [],
};

/**
 * CIT-657 PR 8 mode-parameter read, for a read-only project function that the
 * project helpers (utils/project-access.ts) made read the role-gate mode: its
 * one ssm:GetParameter statement now lists the live-membership and the
 * role-gate parameters (CDK merges them), and nothing else.
 */
const CIT657_PR8_ROLE_GATE_AND_LIVE_MEMBERSHIP_SSM_READ: NormalizedPolicyStatement =
  {
    effect: "Allow",
    actions: ["ssm:GetParameter"],
    resources: [
      CIT801_LIVE_MEMBERSHIP_PARAMETER_ARN,
      "arn:aws:ssm:us-west-2:000000000000:parameter/citadel/authz/role-gate/dev",
    ],
    notActions: [],
    notResources: [],
    conditionKeys: [],
    conditions: [],
  };

/**
 * CIT-125 slice A — per-satellite-Lambda allowed ADDED policy statements
 * for rail 6. Each of the 6 moved Lambdas below (4 in citadel-projects-dev,
 * 2 in citadel-registry-dev) gained exactly one new statement this slice:
 * `sqs:SendMessage` on its stack's own shared async DLQ (a resource that
 * does not exist in the backend baseline at all, so it can never be
 * "covered by baseline" — it must be allowlisted here instead). Any OTHER
 * broadening on these Lambdas still fails rail 6. Keyed by the exact Lambda
 * function logical ID (matching how `buildBaseline`'s
 * `lambdaRolePolicies` map is keyed); the resource string is the exact
 * `GETATT:<logicalId>:Arn` normalized form `template-utils.ts` produces for
 * a same-stack `Fn::GetAtt` reference (NOT a physical queue name — rail 6
 * compares normalized IAM statements, not ARNs). Both the satellite DLQ
 * logical IDs and the exact normalized form were confirmed via `cdk synth
 * citadel-projects-dev citadel-registry-dev` + a live `npm run split:gates`
 * run, not hand-typed.
 */
export const ALLOWED_SATELLITE_ADDED_STATEMENTS: Record<
  string,
  NormalizedPolicyStatement[]
> = {
  // Role gate (utils/write-gate.ts): the project resolver reads the
  // enforcement-mode parameter owned by BackendStack. Read-only, scoped to
  // that one parameter. Confirmed via `bash scripts/split-gates.sh dev`.
  // CIT-551: the gate also reads the caller's live role, so the function gains
  // the live-membership mode parameter (CDK merges it into the same
  // ssm:GetParameter statement, so the allowed statement lists both) and
  // dynamodb:GetItem on the UserOrgMembership table, one row by `sub`
  // (backend/lib/live-membership.ts). Confirmed via `npm run split:gates`.
  // CIT-623: the C3/C7/C10 phase gates now apply the organisation's
  // enforcement override, so the function gains (1) dynamodb:GetItem on the
  // OrganisationTable (table ARN only: governance-flag.ts readOrgRow issues one
  // GetCommand; no Scan/Query/BatchGetItem and no index/* resource) and (2)
  // ssm:GetParameter on the deployment governance enforce and effective_at
  // parameters (governance-flag.ts). CDK merges both into the existing
  // GetItem and GetParameter statements, so the allowed statements list the
  // merged resources. Confirmed via `npm run split:gates`.
  ProjectResolverFunction1AB69E16: [
    {
      effect: "Allow",
      actions: ["ssm:GetParameter"],
      resources: [
        "arn:aws:ssm:us-west-2:000000000000:parameter/citadel/authz/live-membership/dev",
        "arn:aws:ssm:us-west-2:000000000000:parameter/citadel/authz/role-gate/dev",
        "arn:aws:ssm:us-west-2:000000000000:parameter/citadel/governance/effective_at/dev",
        "arn:aws:ssm:us-west-2:000000000000:parameter/citadel/governance/enforce/dev",
      ],
      notActions: [],
      notResources: [],
      conditionKeys: [],
      conditions: [],
    },
    {
      effect: "Allow",
      actions: ["dynamodb:GetItem"],
      resources: [
        "GETATT:OrganisationTableF468D173:Arn",
        "GETATT:UserOrgMembershipTable7D8BD3:BEArn",
      ],
      notActions: [],
      notResources: [],
      conditionKeys: [],
      conditions: [],
    },
  ],
  ChatterPublisherFunction40B50CEA: [
    {
      effect: "Allow",
      actions: ["sqs:SendMessage"],
      resources: ["GETATT:ProjectsAsyncDlq002366D5:Arn"],
      notActions: [],
      notResources: [],
      conditionKeys: [],
      conditions: [],
    },
  ],
  ProjectProgressUpdater66E18062: [
    {
      effect: "Allow",
      actions: ["sqs:SendMessage"],
      resources: ["GETATT:ProjectsAsyncDlq002366D5:Arn"],
      notActions: [],
      notResources: [],
      conditionKeys: [],
      conditions: [],
    },
  ],
  AssessmentCompletionNotifierF2243F8D: [
    {
      effect: "Allow",
      actions: ["sqs:SendMessage"],
      resources: ["GETATT:ProjectsAsyncDlq002366D5:Arn"],
      notActions: [],
      notResources: [],
      conditionKeys: [],
      conditions: [],
    },
  ],
  DesignProgressNotifier61A5E671: [
    {
      effect: "Allow",
      actions: ["sqs:SendMessage"],
      resources: ["GETATT:ProjectsAsyncDlq002366D5:Arn"],
      notActions: [],
      notResources: [],
      conditionKeys: [],
      conditions: [],
    },
  ],
  AgentImportManifestResultHandlerAC7A0B8E: [
    // CIT-801: the live-membership check (utils/live-authz-event.ts), via
    // wireLiveMembershipReads in lib/live-membership.ts.
    CIT801_LIVE_MEMBERSHIP_SSM_READ,
    CIT801_MEMBERSHIP_GET_ITEM,
    {
      effect: "Allow",
      actions: ["sqs:SendMessage"],
      resources: ["GETATT:RegistryAsyncDlq778E7865:Arn"],
      notActions: [],
      notResources: [],
      conditionKeys: [],
      conditions: [],
    },
    // E19 phase-1: agent-registry GA namespace migration + SSM resolution
    // (finding c6544456, finding 8b7ee8af, decision 06077146). Registry
    // ARN/ID now resolved via SSM parameters instead of Fn::ImportValue.
    {
      effect: "Allow",
      actions: [
        "agent-registry:GetRegistryRecord",
        "agent-registry:UpdateRegistryRecord",
      ],
      resources: [
        "GETATT:SsmParameterValuecitadeldevregistryarnC96584B6F00A464EAD1953AFF4B05118Parameter:Ref",
        "JOIN::GETATT:SsmParameterValuecitadeldevregistryarnC96584B6F00A464EAD1953AFF4B05118Parameter:Ref/*",
      ],
      notActions: [],
      notResources: [],
      conditionKeys: [],
      conditions: [],
    },
  ],
  FabricationEventHandlerFunctionA425E3C0: [
    {
      effect: "Allow",
      actions: ["sqs:SendMessage"],
      resources: ["GETATT:RegistryAsyncDlq778E7865:Arn"],
      notActions: [],
      notResources: [],
      conditionKeys: [],
      conditions: [],
    },
  ],
  // E19 phase-1: agent-code-resolver's org+role authz fix (a29f50b) + SSM
  // resolution (finding 8b7ee8af, decision 06077146) wired a bedrock-
  // agentcore:GetRegistryRecord-only grant on the Registry (02a95f3, later
  // renamed to agent-registry:GetRegistryRecord per finding c6544456) to
  // look up the agent's Registry record for the orgId reconciliation check.
  // Scoped to the registry ARN — no Create/Delete/List or direct status
  // action is granted. UpdateRegistryRecord was added so updateAgentCode can
  // invalidate an approved agent's approval before replacing its code
  // (agent-code-resolver.ts invalidateApprovalForCodeChange; the registry
  // demotes a content-edited non-DRAFT record to DRAFT). The satellite's
  // frozen baseline predates this branch's authz work, so it cannot cover the
  // statement; allowlisted here per the PR 111 reconciliation pattern rather
  // than regenerating the baseline (a separate governance act). E19 phase-1
  // now resolves the registry reference via SSM parameters instead of
  // Fn::ImportValue.
  AgentCodeResolverFunction720FFFB6: [
    // CIT-801: the live-membership check reads one membership row by `sub`
    // (utils/live-authz-event.ts), via wireLiveMembershipReads in
    // lib/live-membership.ts.
    CIT801_MEMBERSHIP_GET_ITEM,
    // CIT-759: the code bucket grant narrows from agents/* to the
    // record-scoped keys agents/*/* (a key directly under agents/ belongs to
    // no record). Rail 6 compares a satellite statement with the frozen
    // baseline by exact resource string, so the narrower resource is listed
    // here instead of regenerating the baseline.
    {
      effect: "Allow",
      actions: [
        "s3:GetObject",
        "s3:GetObjectVersion",
        "s3:ListBucket",
        "s3:PutObject",
      ],
      resources: [
        "arn:aws:s3:::citadel-code-dev-000000000000-us-west-2",
        "arn:aws:s3:::citadel-code-dev-000000000000-us-west-2/agents/*/*",
      ],
      notActions: [],
      notResources: [],
      conditionKeys: [],
      conditions: [],
    },
    // CIT-657 PR 4: assertRowOrg (utils/row-org-access.ts) reads the role-gate
    // mode parameter owned by BackendStack to stage the platform-admin write
    // confinement. Read-only, scoped to that one parameter.
    // CIT-801: plus the live-membership mode parameter (CDK merges it into
    // this statement); the table read is the CIT801_MEMBERSHIP_GET_ITEM
    // statement at the top of this array.
    {
      effect: "Allow",
      actions: ["ssm:GetParameter"],
      resources: [
        CIT801_LIVE_MEMBERSHIP_PARAMETER_ARN,
        "arn:aws:ssm:us-west-2:000000000000:parameter/citadel/authz/role-gate/dev",
      ],
      notActions: [],
      notResources: [],
      conditionKeys: [],
      conditions: [],
    },
    {
      effect: "Allow",
      actions: [
        "agent-registry:GetRegistryRecord",
        "agent-registry:UpdateRegistryRecord",
      ],
      resources: [
        "GETATT:SsmParameterValuecitadeldevregistryarnC96584B6F00A464EAD1953AFF4B05118Parameter:Ref",
        "JOIN::GETATT:SsmParameterValuecitadeldevregistryarnC96584B6F00A464EAD1953AFF4B05118Parameter:Ref/*",
      ],
      notActions: [],
      notResources: [],
      conditionKeys: [],
      conditions: [],
    },
    // CIT-833 (decision B): updateAgentCode calls the code validator function
    // (ArbiterStack, `citadel-code-validator-<env>`) and records its findings.
    // One action on that one function's exact ARN, no `:*` qualifier and no
    // wildcard; the function has no data access. Confirmed via
    // `npm run split:gates`.
    {
      effect: "Allow",
      actions: ["lambda:InvokeFunction"],
      resources: [
        "arn:aws:lambda:us-west-2:000000000000:function:citadel-code-validator-dev",
      ],
      notActions: [],
      notResources: [],
      conditionKeys: [],
      conditions: [],
    },
    // GSI sourceProjectId-index added to AgentConfigTable; CDK's
    // grantReadData includes the index ARN for existing grantees.
    // Index data is a projection of the same table — same actions, no new
    // principal. Confirmed via `cdk synth + npm run split:gates`.
    {
      effect: "Allow",
      actions: [
        "dynamodb:BatchGetItem",
        "dynamodb:ConditionCheckItem",
        "dynamodb:DescribeTable",
        "dynamodb:GetItem",
        "dynamodb:GetRecords",
        "dynamodb:GetShardIterator",
        "dynamodb:Query",
        "dynamodb:Scan",
      ],
      resources: [
        "GETATT:AgentConfigTableE9BDF3BA:Arn",
        "JOIN::GETATT:AgentConfigTableE9BDF3BA:Arn/index/*",
      ],
      notActions: [],
      notResources: [],
      conditionKeys: [],
      conditions: [],
    },
  ],

  // ═══════════════════════════════════════════════════════════════════════
  // agent-registry GA namespace migration + E19 phase-1 SSM resolution
  // (finding c6544456, finding 8b7ee8af, decision 06077146, decision
  // 453d1acc: allowlist route, do not regenerate the frozen pre-split
  // baseline). Every bedrock-agentcore:*Registry*/*RegistryRecord* action
  // across the moved-Lambda roles was renamed to the agent-registry:
  // equivalent (same operation names, same resource scoping) as part of the
  // agent-registry GA rollout — a deliberate, intended IAM change, not a
  // broadening. Additionally, E19 phase-1 (finding 8b7ee8af, decision
  // 06077146) changed registry ARN/ID resolution from Fn::ImportValue to SSM
  // parameter references, enabling cross-stack registry identification. The
  // frozen baseline (captured pre-migration) can never cover an
  // agent-registry:* action NOR SSM-resolved resources, so each statement
  // is allowlisted here per-Lambda. Actions/resources below match what
  // registry-stack.ts grants post-rename and post-SSM-migration; confirmed
  // via a live `cdk synth citadel-registry-dev citadel-backend-dev` + `npm
  // run split:gates` run, not hand-typed.
  // ═══════════════════════════════════════════════════════════════════════
  AgentImportResolverFunctionE5B20F94: [
    // CIT-801: the live-membership check reads one membership row by `sub`
    // (utils/live-authz-event.ts), via wireLiveMembershipReads in
    // lib/live-membership.ts.
    CIT801_MEMBERSHIP_GET_ITEM,
    {
      effect: "Allow",
      actions: [
        "agent-registry:CreateRegistryRecord",
        "agent-registry:UpdateRegistryRecord",
        "agent-registry:UpdateRegistryRecordStatus",
        "agent-registry:SubmitRegistryRecordForApproval",
        "agent-registry:DeleteRegistryRecord",
        "agent-registry:GetRegistryRecord",
        "agent-registry:ListRegistryRecords",
      ],
      resources: [
        "GETATT:SsmParameterValuecitadeldevregistryarnC96584B6F00A464EAD1953AFF4B05118Parameter:Ref",
        "JOIN::GETATT:SsmParameterValuecitadeldevregistryarnC96584B6F00A464EAD1953AFF4B05118Parameter:Ref/*",
      ],
      notActions: [],
      notResources: [],
      conditionKeys: [],
      conditions: [],
    },
    // Tag-policy enforcement (CIT-042): read the caller's organisation
    // policy row (grantReadData on OrganisationTable, cross-stack
    // Fn::ImportValue resolved by CDK).
    {
      effect: "Allow",
      actions: [
        "dynamodb:BatchGetItem",
        "dynamodb:ConditionCheckItem",
        "dynamodb:DescribeTable",
        "dynamodb:GetItem",
        "dynamodb:GetRecords",
        "dynamodb:GetShardIterator",
        "dynamodb:Query",
        "dynamodb:Scan",
      ],
      resources: ["GETATT:OrganisationTableF468D173:Arn"],
      notActions: [],
      notResources: [],
      conditionKeys: [],
      conditions: [],
    },
    // Tag-policy enforcement (CIT-042): governance enforcement mode. CDK
    // merges ssm:GetParameter grants into one statement — the pre-existing
    // gateway-id param is included alongside the two new governance params.
    // CIT-657 PR 6: the import write sites read the role-gate mode
    // (utils/platform-admin-confinement.ts), so the same statement gains the
    // role-gate parameter (read-only, that one parameter). Confirmed via
    // `bash scripts/split-gates.sh dev`.
    // CIT-801: plus the live-membership mode parameter (CDK merges it into
    // this statement); the table read is the CIT801_MEMBERSHIP_GET_ITEM
    // statement at the top of this array.
    {
      effect: "Allow",
      actions: ["ssm:GetParameter"],
      resources: [
        CIT801_LIVE_MEMBERSHIP_PARAMETER_ARN,
        "arn:aws:ssm:us-west-2:000000000000:parameter/citadel/authz/role-gate/dev",
        "arn:aws:ssm:us-west-2:000000000000:parameter/citadel/gateway-id-dev",
        "arn:aws:ssm:us-west-2:000000000000:parameter/citadel/governance/effective_at/dev",
        "arn:aws:ssm:us-west-2:000000000000:parameter/citadel/governance/enforce/dev",
      ],
      notActions: [],
      notResources: [],
      conditionKeys: [],
      conditions: [],
    },
    // GSI sourceProjectId-index added to AgentConfigTable; CDK's
    // grantReadWriteData includes the index ARN for existing grantees.
    // Index data is a projection of the same table — same actions, no new
    // principal. Confirmed via `cdk synth + npm run split:gates`.
    {
      effect: "Allow",
      actions: [
        "dynamodb:BatchGetItem",
        "dynamodb:BatchWriteItem",
        "dynamodb:ConditionCheckItem",
        "dynamodb:DeleteItem",
        "dynamodb:DescribeTable",
        "dynamodb:GetItem",
        "dynamodb:GetRecords",
        "dynamodb:GetShardIterator",
        "dynamodb:PutItem",
        "dynamodb:Query",
        "dynamodb:Scan",
        "dynamodb:UpdateItem",
      ],
      resources: [
        "GETATT:AgentConfigTableE9BDF3BA:Arn",
        "JOIN::GETATT:AgentConfigTableE9BDF3BA:Arn/index/*",
      ],
      notActions: [],
      notResources: [],
      conditionKeys: [],
      conditions: [],
    },
    // CIT-218: the account-wide invoke allows of this role (function:*,
    // execute-api:*, runtime/*, agent-alias/*) and the Project=Citadel Deny
    // that narrowed them are gone; the role holds no invoke action. An approved
    // platform-account import is invoked under its own citadel-imp-<id> role.
    // The resolver mints those roles only under the import permissions
    // boundary (the conditioned create/put statement), manages them (read,
    // tag, delete), may not change a boundary on any role (Deny), and assumes
    // them in its own account without an external id. Confirmed via
    // `bash scripts/split-gates.sh dev`.
    {
      effect: "Allow",
      actions: ["iam:CreateRole", "iam:PutRolePolicy"],
      resources: ["arn:aws:iam::000000000000:role/citadel-imp-*"],
      notActions: [],
      notResources: [],
      conditionKeys: ["StringEquals:iam:PermissionsBoundary"],
      conditions: [
        'StringEquals:iam:PermissionsBoundary=["arn:aws:iam::000000000000:policy/citadel-boundary-imp-dev"]',
      ],
    },
    {
      effect: "Allow",
      actions: [
        "iam:DeleteRole",
        "iam:DeleteRolePolicy",
        "iam:GetRole",
        "iam:TagRole",
      ],
      resources: ["arn:aws:iam::000000000000:role/citadel-imp-*"],
      notActions: [],
      notResources: [],
      conditionKeys: [],
      conditions: [],
    },
    {
      effect: "Deny",
      actions: [
        "iam:DeleteRolePermissionsBoundary",
        "iam:PutRolePermissionsBoundary",
      ],
      resources: ["arn:aws:iam::000000000000:role/*"],
      notActions: [],
      notResources: [],
      conditionKeys: [],
      conditions: [],
    },
    {
      effect: "Allow",
      actions: ["sts:AssumeRole"],
      resources: ["arn:aws:iam::000000000000:role/citadel-imp-*"],
      notActions: [],
      notResources: [],
      conditionKeys: [],
      conditions: [],
    },
  ],
  // AgentImportManifestResultHandlerAC7A0B8E is merged into its existing
  // key above (sqs:SendMessage DLQ grant + the renamed agent-registry
  // statement, same finding c6544456) rather than duplicated here — a
  // second top-level key with the same name would silently shadow the
  // first in the object literal.
  RegistryAgentRecordResolverFunction5D7EA0BC: [
    {
      effect: "Allow",
      actions: [
        "agent-registry:CreateRegistryRecord",
        "agent-registry:UpdateRegistryRecord",
        "agent-registry:UpdateRegistryRecordStatus",
        "agent-registry:SubmitRegistryRecordForApproval",
        "agent-registry:DeleteRegistryRecord",
        "agent-registry:GetRegistryRecord",
        "agent-registry:ListRegistryRecords",
      ],
      resources: [
        "GETATT:SsmParameterValuecitadeldevregistryarnC96584B6F00A464EAD1953AFF4B05118Parameter:Ref",
        "JOIN::GETATT:SsmParameterValuecitadeldevregistryarnC96584B6F00A464EAD1953AFF4B05118Parameter:Ref/*",
      ],
      notActions: [],
      notResources: [],
      conditionKeys: [],
      conditions: [],
    },
    // Governance-ledger audit row for app approve/reject decisions
    // (updateApp -> writeAuditRow, scope 'registry-approval'). Deliberately
    // NEW privilege on this role, not a move: a single conditional PutItem
    // on the append-only citadel-governance-ledger-<env> table, referenced
    // by deterministic ARN because ArbiterStack (table owner) is
    // instantiated after RegistryStack. No read, update or delete on the
    // ledger. 000000000000/us-west-2 are rail 6's normalized sandbox
    // account/region; confirmed via the actual rail 6 diff, not hand-typed.
    {
      effect: "Allow",
      actions: ["dynamodb:PutItem"],
      resources: [
        "arn:aws:dynamodb:us-west-2:000000000000:table/citadel-governance-ledger-dev",
      ],
      notActions: [],
      notResources: [],
      conditionKeys: [],
      conditions: [],
    },
    // updateApp pushes publishAppStatusEvent over SigV4 (utils/appsync-publish.ts)
    // to drive the onAppStatusChange subscription. Single-field appsync:GraphQL
    // grant on the BackendStack API, same shape as the fabrication event
    // handler's publishFabricationEvent grant. Confirmed via the rail 6
    // satellite-synth diff, not hand-typed.
    {
      effect: "Allow",
      actions: ["appsync:GraphQL"],
      resources: [
        "JOIN::GETATT:AgenticAIApiABAE82BE:Arn/types/Mutation/fields/publishAppStatusEvent",
      ],
      notActions: [],
      notResources: [],
      conditionKeys: [],
      conditions: [],
    },
    // Organisation-id case matching (utils/org-identity.ts): the bind guard
    // lists the live organisation names to decide whether ids that differ
    // only by letter case are one organisation. Scan-only on OrganisationTable
    // (no name index; one row per organisation), never written. NEW privilege
    // on this role, not a move; the resource form is the one the sibling
    // OrganisationTable grants above normalise to.
    {
      effect: "Allow",
      actions: ["dynamodb:Scan"],
      resources: ["GETATT:OrganisationTableF468D173:Arn"],
      notActions: [],
      notResources: [],
      conditionKeys: [],
      conditions: [],
    },
    // Publish/attach approval gate reads the governance enforcement mode
    // (getGovernanceEnforce) — scoped ssm:GetParameter on the two rollout
    // parameters only, same shape as backend-stack.ts / services-stack.ts.
    // CDK merges same-effect/same-action addToRolePolicy() calls into one
    // statement, so this covers the pre-existing app-api-key-pepper
    // ssm:GetParameter resource alongside the two new governance ones —
    // confirmed via the actual rail 6 satellite-synth diff, not hand-typed.
    // CIT-721: bindWorkflowToApp runs the role gate (utils/write-gate.ts,
    // "workflow" kind), so the same merged statement also lists the role-gate
    // and live-membership mode parameters (read-only, one parameter each,
    // owned by BackendStack). Confirmed via `bash scripts/split-gates.sh dev`.
    // 000000000000 is rail 6's normalized sandbox account (see
    // normalizeArnAccount in template-utils.ts); region us-west-2 matches
    // every other account-scoped ARN in this file.
    {
      effect: "Allow",
      actions: ["ssm:GetParameter"],
      resources: [
        "arn:aws:ssm:us-west-2:000000000000:parameter/citadel/authz/live-membership/dev",
        "arn:aws:ssm:us-west-2:000000000000:parameter/citadel/authz/role-gate/dev",
        "arn:aws:ssm:us-west-2:000000000000:parameter/citadel/dev/app-api-key-pepper",
        "arn:aws:ssm:us-west-2:000000000000:parameter/citadel/governance/effective_at/dev",
        "arn:aws:ssm:us-west-2:000000000000:parameter/citadel/governance/enforce/dev",
      ],
      notActions: [],
      notResources: [],
      conditionKeys: [],
      conditions: [],
    },
    // PR-349 approval-cache write fix: grantReadWriteData on agentConfigTable
    // (was grantReadData) so the decideRecord belt-and-braces path can write
    // approval-cache fields. CDK merges the three grantReadWriteData calls
    // (apps + workflows + agentConfig) into one statement with the union of
    // their ARNs; the baseline had agentConfig as read-only, so the merged
    // R/W statement is not covered. Confirmed via `cdk synth + npm run
    // split:gates`, not hand-typed.
    // GSI sourceProjectId-index added to AgentConfigTable; CDK's
    // grantReadWriteData now includes the index ARN alongside the table ARN
    // for all three tables. Index data is a projection of the same table —
    // same actions, no new principal.
    {
      effect: "Allow",
      actions: [
        "dynamodb:BatchGetItem",
        "dynamodb:BatchWriteItem",
        "dynamodb:ConditionCheckItem",
        "dynamodb:DeleteItem",
        "dynamodb:DescribeTable",
        "dynamodb:GetItem",
        "dynamodb:GetRecords",
        "dynamodb:GetShardIterator",
        "dynamodb:PutItem",
        "dynamodb:Query",
        "dynamodb:Scan",
        "dynamodb:UpdateItem",
      ],
      resources: [
        "GETATT:AgentConfigTableE9BDF3BA:Arn",
        "GETATT:AppsTable172E1E77:Arn",
        "GETATT:WorkflowsTable4E215008:Arn",
        "JOIN::GETATT:AgentConfigTableE9BDF3BA:Arn/index/*",
        "JOIN::GETATT:AppsTable172E1E77:Arn/index/*",
        "JOIN::GETATT:WorkflowsTable4E215008:Arn/index/*",
      ],
      notActions: [],
      notResources: [],
      conditionKeys: [],
      conditions: [],
    },
    // PR-349 ApprovalCacheWriteFailed metric: cloudwatch:PutMetricData scoped
    // to the Citadel/Registry namespace via condition key. CDK emits the
    // condition as part of the statement, and rail 6 compares it (CIT-692),
    // so the namespace condition is recorded here: a satellite statement that
    // drops it, or names another namespace, is not covered.
    {
      effect: "Allow",
      actions: ["cloudwatch:PutMetricData"],
      resources: ["*"],
      notActions: [],
      notResources: [],
      conditionKeys: ["StringEquals:cloudwatch:namespace"],
      conditions: ['StringEquals:cloudwatch:namespace=["Citadel/Registry"]'],
    },
    // Cross-org sourceProjectId check: createApp/updateApp call
    // assertProjectAccess, a single keyed lookup of the named project to
    // confirm it belongs to the caller's organisation before it is stored
    // on the app. Deliberately NEW privilege on this role, not a move:
    // dynamodb:GetItem only (no Query/Scan/write, no index ARN) on the
    // BackendStack-owned projects table, passed in as props.projectsTable.
    // Resource form is the normalized cross-stack GetAtt rail 6 reported.
    // CIT-721: the live role read (backend/lib/live-membership.ts) adds one
    // keyed GetItem on the UserOrgMembership table (by `sub`, no Scan or
    // Query); CDK merges it into this statement, so both ARNs are listed.
    {
      effect: "Allow",
      actions: ["dynamodb:GetItem"],
      resources: [
        "GETATT:ProjectsTableAA0A2089:Arn",
        "GETATT:UserOrgMembershipTable7D8BD3:BEArn",
      ],
      notActions: [],
      notResources: [],
      conditionKeys: [],
      conditions: [],
    },
    // deleteApp (CIT-536) warns when executions of the app's workflows are
    // still running: one bounded Query per workflow on the WorkflowIndex GSI
    // of the BackendStack-owned executions table, passed in as
    // props.executionsTable. Deliberately NEW privilege on this role, not a
    // move: dynamodb:Query on that one index only (no table-level access, no
    // Scan, no write). Resource form is the normalized cross-stack GetAtt
    // rail 6 reported.
    {
      effect: "Allow",
      actions: ["dynamodb:Query"],
      resources: [
        "JOIN::GETATT:ExecutionsTableA2EE59C2:Arn/index/WorkflowIndex",
      ],
      notActions: [],
      notResources: [],
      conditionKeys: [],
      conditions: [],
    },
  ],
  RegistrySyncLambdaC145524B: [
    // CIT-801: the live-membership check (utils/live-authz-event.ts), via
    // wireLiveMembershipReads in lib/live-membership.ts.
    CIT801_LIVE_MEMBERSHIP_SSM_READ,
    CIT801_MEMBERSHIP_GET_ITEM,
    {
      effect: "Allow",
      actions: [
        "agent-registry:CreateRegistryRecord",
        "agent-registry:UpdateRegistryRecord",
        "agent-registry:UpdateRegistryRecordStatus",
        "agent-registry:DeleteRegistryRecord",
        "agent-registry:GetRegistryRecord",
        "agent-registry:ListRegistryRecords",
      ],
      resources: [
        "GETATT:SsmParameterValuecitadeldevregistryarnC96584B6F00A464EAD1953AFF4B05118Parameter:Ref",
        "JOIN::GETATT:SsmParameterValuecitadeldevregistryarnC96584B6F00A464EAD1953AFF4B05118Parameter:Ref/*",
      ],
      notActions: [],
      notResources: [],
      conditionKeys: [],
      conditions: [],
    },
    // Bug #199: registry-sync GA path added UpdateItem for both the agents
    // and tools cache tables, but the tools table grant was originally
    // Get/Put/Delete only, so every tool-record event dead-lettered with
    // AccessDenied. This statement covers the widened tools-table grant
    // (Delete/Get/Put/UpdateItem) added alongside the pre-existing
    // agents-table grant (000000000000 is rail 6's normalized sandbox
    // account placeholder, not a real account).
    {
      effect: "Allow",
      actions: [
        "dynamodb:DeleteItem",
        "dynamodb:GetItem",
        "dynamodb:PutItem",
        "dynamodb:UpdateItem",
      ],
      resources: [
        "arn:aws:dynamodb:us-west-2:000000000000:table/citadel-tools-dev",
      ],
      notActions: [],
      notResources: [],
      conditionKeys: [],
      conditions: [],
    },
    // GSI sourceProjectId-index added to AgentConfigTable; CDK's
    // grantReadWriteData includes the index ARN for existing grantees.
    // Index data is a projection of the same table — same actions, no new
    // principal. Confirmed via `cdk synth + npm run split:gates`.
    {
      effect: "Allow",
      actions: [
        "dynamodb:BatchGetItem",
        "dynamodb:BatchWriteItem",
        "dynamodb:ConditionCheckItem",
        "dynamodb:DeleteItem",
        "dynamodb:DescribeTable",
        "dynamodb:GetItem",
        "dynamodb:GetRecords",
        "dynamodb:GetShardIterator",
        "dynamodb:PutItem",
        "dynamodb:Query",
        "dynamodb:Scan",
        "dynamodb:UpdateItem",
      ],
      resources: [
        "GETATT:AgentConfigTableE9BDF3BA:Arn",
        "JOIN::GETATT:AgentConfigTableE9BDF3BA:Arn/index/*",
      ],
      notActions: [],
      notResources: [],
      conditionKeys: [],
      conditions: [],
    },
    // Production evidence 2026-11-20T05:27Z: the sync role lacked
    // cloudwatch:PutMetricData, so emitSyncFailureMetric()'s
    // PutMetricDataCommand (Namespace: "RegistrySync") logged AccessDenied
    // on every DLQ-routed failure. PutMetricData has no resource-level
    // scoping (Resource must be "*"); the handler narrows the call to the
    // RegistrySync namespace via a condition key, recorded here the same way
    // as for the Citadel/Registry PutMetricData statement above.
    {
      effect: "Allow",
      actions: ["cloudwatch:PutMetricData"],
      resources: ["*"],
      notActions: [],
      notResources: [],
      conditionKeys: ["StringEquals:cloudwatch:namespace"],
      conditions: [
        'StringEquals:cloudwatch:namespace=["Citadel/RegistrySync","RegistrySync"]',
      ],
    },
  ],

  // ═══════════════════════════════════════════════════════════════════════
  // Tag-policy enforcement (CIT-042): agent-import and fabricator-request
  // resolvers now read the caller's organisation policy row
  // (dynamodb:GetItem on OrganisationTable) and the governance enforcement
  // mode (ssm:GetParameter on the two governance rollout parameters).
  // The frozen baseline predates this branch, so these statements are
  // allowlisted here. CDK merges same-effect/same-action addToRolePolicy
  // calls, so agent-import's ssm:GetParameter includes the pre-existing
  // gateway-id parameter alongside the two new governance ones.
  // Confirmed via a live `npm run split:gates` run, not hand-typed.
  // ═══════════════════════════════════════════════════════════════════════

  // NOTE: AgentImportResolverFunctionE5B20F94 already has entries above
  // (from the agent-registry GA migration). These new entries are MERGED
  // into the existing key. Since JS object literals shadow duplicate keys,
  // we must append to the existing array instead. The entries are spliced
  // into the existing AgentImportResolverFunctionE5B20F94 array above.

  // Tag-policy enforcement (CIT-042): fabricator-request-resolver reads the
  // caller's organisation policy row and the governance enforcement mode.
  // Confirmed via a live `npm run split:gates` run, not hand-typed.
  FabricatorRequestResolverFunctionBCCF3ABD: [
    // CIT-801: the live-membership check reads one membership row by `sub`
    // (utils/live-authz-event.ts), via wireLiveMembershipReads in
    // lib/live-membership.ts. CIT-850: plus one GetItem on the projects table
    // (assertProjectOrgAccess reads the Project a Create Worker request
    // names; table ARN only, no index/* and no write). CDK merges the two
    // grants into one GetItem statement, so the allowed statement lists both.
    {
      effect: "Allow",
      actions: ["dynamodb:GetItem"],
      resources: [
        "GETATT:ProjectsTableAA0A2089:Arn",
        CIT801_USER_ORG_MEMBERSHIP_TABLE_ARN,
      ],
      notActions: [],
      notResources: [],
      conditionKeys: [],
      conditions: [],
    },
    // CIT-831: the ticked integrations are checked against the caller's
    // organisation, one Query per id on IntegrationIdIndex of the integrations
    // table (referenced by its deterministic name; no table-level grant).
    {
      effect: "Allow",
      actions: ["dynamodb:Query"],
      resources: [
        "arn:aws:dynamodb:us-west-2:000000000000:table/citadel-integrations-dev/index/IntegrationIdIndex",
      ],
      notActions: [],
      notResources: [],
      conditionKeys: [],
      conditions: [],
    },
    {
      effect: "Allow",
      actions: [
        "dynamodb:BatchGetItem",
        "dynamodb:ConditionCheckItem",
        "dynamodb:DescribeTable",
        "dynamodb:GetItem",
        "dynamodb:GetRecords",
        "dynamodb:GetShardIterator",
        "dynamodb:Query",
        "dynamodb:Scan",
      ],
      resources: ["GETATT:OrganisationTableF468D173:Arn"],
      notActions: [],
      notResources: [],
      conditionKeys: [],
      conditions: [],
    },
    // CIT-801: plus the live-membership mode parameter (CDK merges it into
    // this statement); the table read is the GetItem statement at the top of
    // this array. CIT-850: plus the role-gate mode parameter (a platform
    // admin is confined to its own organisation under strict), merged the
    // same way.
    {
      effect: "Allow",
      actions: ["ssm:GetParameter"],
      resources: [
        CIT801_LIVE_MEMBERSHIP_PARAMETER_ARN,
        "arn:aws:ssm:us-west-2:000000000000:parameter/citadel/authz/role-gate/dev",
        "arn:aws:ssm:us-west-2:000000000000:parameter/citadel/governance/effective_at/dev",
        "arn:aws:ssm:us-west-2:000000000000:parameter/citadel/governance/enforce/dev",
      ],
      notActions: [],
      notResources: [],
      conditionKeys: [],
      conditions: [],
    },
  ],

  // CIT-801: the two satellite functions that had no allowed-added statement
  // before. Each gets the live-membership check's two reads and nothing else.
  // CIT-657 PR 8: plus the role-gate mode parameter, merged into the same
  // statement (assertProjectAccess, access "content-read").
  GenerateReportUrlFunction63D5CCD0: [
    CIT657_PR8_ROLE_GATE_AND_LIVE_MEMBERSHIP_SSM_READ,
    CIT801_MEMBERSHIP_GET_ITEM,
  ],
  FabricatorQueueResolverFunctionE2D38CA8: [
    CIT801_LIVE_MEMBERSHIP_SSM_READ,
    CIT801_MEMBERSHIP_GET_ITEM,
  ],

  // ═══════════════════════════════════════════════════════════════════════
  // Scope KB document actions to the deployment knowledge base (finding
  // c2ecd5c9). The frozen baseline had resources: ["*"]; the satellite now
  // resolves the KB id via SSM and scopes to the exact KB ARN — a strict
  // privilege narrowing. Confirmed via a live `npm run split:gates` run,
  // not hand-typed.
  // ═══════════════════════════════════════════════════════════════════════
  DocumentUploadResolverFunction905C268F: [
    {
      effect: "Allow",
      actions: [
        "bedrock:DeleteKnowledgeBaseDocuments",
        "bedrock:GetKnowledgeBaseDocuments",
      ],
      resources: [
        "JOIN::arn:aws:bedrock:us-west-2:000000000000:knowledge-base/GETATT:SsmParameterValuecitadelknowledgebaseiddevC96584B6F00A464EAD1953AFF4B05118Parameter:Ref",
      ],
      notActions: [],
      notResources: [],
      conditionKeys: [],
      conditions: [],
    },
    // fix(documents): role gate (utils/write-gate.ts) on generateDocumentUploadUrl
    // and deleteDocument. Reads the enforcement-mode parameter owned by
    // BackendStack, plus the app record for the app-role check (read-only
    // agent-registry:GetRegistryRecord on the registry ARN, resolved via SSM
    // like the other moved Lambdas). CDK merges the role-gate parameter into
    // the existing ssm:GetParameter statement, so the allowed statement lists
    // every parameter it reads. Confirmed via `cdk synth` + run-rails.ts.
    {
      effect: "Allow",
      actions: ["ssm:GetParameter"],
      resources: [
        "arn:aws:ssm:us-west-2:000000000000:parameter/citadel/authz/live-membership/dev",
        "arn:aws:ssm:us-west-2:000000000000:parameter/citadel/authz/role-gate/dev",
        "arn:aws:ssm:us-west-2:000000000000:parameter/citadel/knowledge-base-datasource-id-dev",
        "arn:aws:ssm:us-west-2:000000000000:parameter/citadel/knowledge-base-id-dev",
      ],
      notActions: [],
      notResources: [],
      conditionKeys: [],
      conditions: [],
    },
    // CIT-551: the role gate reads the caller's live role: the live-membership
    // mode parameter (merged into the statement above) and dynamodb:GetItem on
    // the UserOrgMembership table, one row by `sub`.
    {
      effect: "Allow",
      actions: ["dynamodb:GetItem"],
      resources: ["GETATT:UserOrgMembershipTable7D8BD3:BEArn"],
      notActions: [],
      notResources: [],
      conditionKeys: [],
      conditions: [],
    },
    {
      effect: "Allow",
      actions: ["agent-registry:GetRegistryRecord"],
      resources: [
        "GETATT:SsmParameterValuecitadeldevregistryarnC96584B6F00A464EAD1953AFF4B05118Parameter:Ref",
        "JOIN::GETATT:SsmParameterValuecitadeldevregistryarnC96584B6F00A464EAD1953AFF4B05118Parameter:Ref/*",
      ],
      notActions: [],
      notResources: [],
      conditionKeys: [],
      conditions: [],
    },
    // fix(projects): grantReadData on the projects table so
    // assertProjectAccess (project-access.ts) can reconcile the caller's
    // tenancy — without this the resolver fails closed with "Access denied".
    {
      effect: "Allow",
      actions: [
        "dynamodb:BatchGetItem",
        "dynamodb:ConditionCheckItem",
        "dynamodb:DescribeTable",
        "dynamodb:GetItem",
        "dynamodb:GetRecords",
        "dynamodb:GetShardIterator",
        "dynamodb:Query",
        "dynamodb:Scan",
      ],
      resources: [
        "GETATT:ProjectsTableAA0A2089:Arn",
        "JOIN::GETATT:ProjectsTableAA0A2089:Arn/index/*",
      ],
      notActions: [],
      notResources: [],
      conditionKeys: [],
      conditions: [],
    },
  ],
  // fix(projects): grantReadData on the projects table so
  // assertProjectAccess (project-access.ts) can reconcile the caller's
  // tenancy — without this the resolver fails closed with "Access denied".
  DocumentResolverFunctionADF84905: [
    // CIT-801: the live-membership check (utils/live-authz-event.ts), via
    // wireLiveMembershipReads in lib/live-membership.ts.
    // CIT-657 PR 8: plus the role-gate mode parameter, merged into the same
    // statement (assertProjectAccess, access "content-read").
    CIT657_PR8_ROLE_GATE_AND_LIVE_MEMBERSHIP_SSM_READ,
    CIT801_MEMBERSHIP_GET_ITEM,
    {
      effect: "Allow",
      actions: [
        "dynamodb:BatchGetItem",
        "dynamodb:ConditionCheckItem",
        "dynamodb:DescribeTable",
        "dynamodb:GetItem",
        "dynamodb:GetRecords",
        "dynamodb:GetShardIterator",
        "dynamodb:Query",
        "dynamodb:Scan",
      ],
      resources: [
        "GETATT:ProjectsTableAA0A2089:Arn",
        "JOIN::GETATT:ProjectsTableAA0A2089:Arn/index/*",
      ],
      notActions: [],
      notResources: [],
      conditionKeys: [],
      conditions: [],
    },
  ],
  // fix(projects): grantReadData on the projects table so the project-access
  // gate in the assessment-progress resolver can read the project row.
  AssessmentProgressResolverFunctionC05492C6: [
    // CIT-801: the live-membership check (utils/live-authz-event.ts), via
    // wireLiveMembershipReads in lib/live-membership.ts.
    // CIT-657 PR 8: plus the role-gate mode parameter, merged into the same
    // statement (assertProjectAccess, access "content-read").
    CIT657_PR8_ROLE_GATE_AND_LIVE_MEMBERSHIP_SSM_READ,
    CIT801_MEMBERSHIP_GET_ITEM,
    {
      effect: "Allow",
      actions: [
        "dynamodb:BatchGetItem",
        "dynamodb:ConditionCheckItem",
        "dynamodb:DescribeTable",
        "dynamodb:GetItem",
        "dynamodb:GetRecords",
        "dynamodb:GetShardIterator",
        "dynamodb:Query",
        "dynamodb:Scan",
      ],
      resources: [
        "GETATT:ProjectsTableAA0A2089:Arn",
        "JOIN::GETATT:ProjectsTableAA0A2089:Arn/index/*",
      ],
      notActions: [],
      notResources: [],
      conditionKeys: [],
      conditions: [],
    },
  ],

  // CIT-268: conversation-resolver publishes TURN_ACCEPTED via the
  // publishConversationMessage IAM-only AppSync mutation to fire the
  // onConversationMessage subscription before the EventBridge dispatch.
  // The frozen baseline predates this grant; allowlisted per the
  // established PR reconciliation pattern rather than regenerating the
  // baseline.
  ConversationResolverFunctionA84FB482: [
    {
      effect: "Allow",
      actions: ["appsync:GraphQL"],
      resources: [
        "JOIN::GETATT:AgenticAIApiABAE82BE:Arn/types/Mutation/fields/publishConversationMessage",
      ],
      notActions: [],
      notResources: [],
      conditionKeys: [],
      conditions: [],
    },
    // assertAgentOrgAccess reads the agent record from the Registry and fails
    // closed, so the function needs the registry read grant: GetRegistryRecord
    // only, on the SSM-resolved registry ARN and its children (same shape as
    // the other registry readers above).
    {
      effect: "Allow",
      actions: ["agent-registry:GetRegistryRecord"],
      resources: [
        "GETATT:SsmParameterValuecitadeldevregistryarnC96584B6F00A464EAD1953AFF4B05118Parameter:Ref",
        "JOIN::GETATT:SsmParameterValuecitadeldevregistryarnC96584B6F00A464EAD1953AFF4B05118Parameter:Ref/*",
      ],
      notActions: [],
      notResources: [],
      conditionKeys: [],
      conditions: [],
    },
    // fix(authz): role gate (utils/write-gate.ts, "project" category) on
    // sendMessage. Reads the enforcement-mode parameter owned by BackendStack,
    // read-only and scoped to that one parameter (same statement as the
    // project resolver above). Confirmed via `npm run split:gates`.
    // CIT-551: plus the live-membership mode parameter (merged into this
    // statement) and dynamodb:GetItem on the UserOrgMembership table, for the
    // caller's live role.
    {
      effect: "Allow",
      actions: ["ssm:GetParameter"],
      resources: [
        "arn:aws:ssm:us-west-2:000000000000:parameter/citadel/authz/live-membership/dev",
        "arn:aws:ssm:us-west-2:000000000000:parameter/citadel/authz/role-gate/dev",
        "arn:aws:ssm:us-west-2:000000000000:parameter/citadel/governance/effective_at/dev",
        "arn:aws:ssm:us-west-2:000000000000:parameter/citadel/governance/enforce/dev",
      ],
      notActions: [],
      notResources: [],
      conditionKeys: [],
      conditions: [],
    },
    {
      effect: "Allow",
      actions: ["dynamodb:GetItem"],
      resources: [
        "GETATT:OrganisationTableF468D173:Arn",
        "GETATT:UserOrgMembershipTable7D8BD3:BEArn",
      ],
      notActions: [],
      notResources: [],
      conditionKeys: [],
      conditions: [],
    },
  ],

  // CIT-584: role gate (utils/write-gate.ts, "project" kind since CIT-599) on
  // updateAgentStatus. Same two statements as the conversation resolver above:
  // the role-gate and live-membership mode parameters (one merged read-only
  // ssm:GetParameter statement) and dynamodb:GetItem on the UserOrgMembership
  // table. Confirmed via `npm run split:gates`.
  AgentResolverFunctionEF491ADF: [
    {
      effect: "Allow",
      actions: ["ssm:GetParameter"],
      resources: [
        "arn:aws:ssm:us-west-2:000000000000:parameter/citadel/authz/live-membership/dev",
        "arn:aws:ssm:us-west-2:000000000000:parameter/citadel/authz/role-gate/dev",
        "arn:aws:ssm:us-west-2:000000000000:parameter/citadel/governance/effective_at/dev",
        "arn:aws:ssm:us-west-2:000000000000:parameter/citadel/governance/enforce/dev",
      ],
      notActions: [],
      notResources: [],
      conditionKeys: [],
      conditions: [],
    },
    {
      effect: "Allow",
      actions: ["dynamodb:GetItem"],
      resources: [
        "GETATT:OrganisationTableF468D173:Arn",
        "GETATT:UserOrgMembershipTable7D8BD3:BEArn",
      ],
      notActions: [],
      notResources: [],
      conditionKeys: [],
      conditions: [],
    },
  ],
};
