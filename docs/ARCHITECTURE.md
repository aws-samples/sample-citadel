# Architecture Overview

Citadel is a multi-agent AI platform for enterprise application transformation. This document explains how the four layers interact end-to-end, the data flows between them, and the key architectural patterns that hold the system together.

## Layer Architecture

```
┌─────────────────────────────────────────────────────────────────────────┐
│                        Frontend (React 18 + Vite)                       │
│  Pages: Dashboard, AgentApps, AgenticStudio, AgentCatalog, Tools,       │
│         Integrations, DataStores, Team, IntakeRequests                  │
│  Real-time: AppSync WebSocket subscriptions + local EventBus            │
└──────────────────────────────┬──────────────────────────────────────────┘
                               │ GraphQL + WebSocket subscriptions
┌──────────────────────────────▼──────────────────────────────────────────┐
│                     Backend (CDK TypeScript — 10 stacks)                │
│  AppSync API → 40+ Lambda resolvers → DynamoDB (9 tables)               │
│  EventBridge bus (citadel-agents-{env}) for async coordination          │
│  Cognito (auth) · S3 (documents + code) · Secrets Manager (creds)       │
└──────────┬───────────────────┬──────────────────┬───────────────────────┘
           │                   │                  │
           │ EventBridge       │ Lambda invoke    │ EventBridge
           ▼                   ▼                  ▼
┌─────────────────┐  ┌─────────────────┐  ┌──────────────────────────────┐
│  Arbiter Layer  │  │  Gateway Layer  │  │  Services Layer              │
│  (Python 3.15)  │  │  (per-app APIs) │  │  (Bedrock AgentCore)         │
│                 │  │                 │  │                              │
│  Supervisor     │  │  Publish Handler│  │  AgentCore Runtime           │
│  Fabricator     │  │  Authorizer     │  │  (agent_intake_single)       │
│  Worker Wrapper │  │  Metrics        │  │  Knowledge Base (OpenSearch) │
│  Step Runner    │  │                 │  │  AgentCore Gateway (MCP)     │
└─────────────────┘  └─────────────────┘  └──────────────────────────────┘
```

## How the Layers Interact

### Frontend → Backend

The React SPA communicates exclusively through AWS AppSync (GraphQL). Amplify 6.x handles Cognito authentication and WebSocket subscription management.

- Queries and mutations go to AppSync, which routes to Lambda resolvers
- Subscriptions use AppSync WebSocket for real-time updates (agent status, conversation messages, workflow progress, fabrication events, app status changes)
- The frontend `subscriptionManager` singleton handles auto-reconnect on disconnect
- A local `EventBus` (type-safe pub/sub) coordinates between frontend components without prop drilling

### Backend → Arbiter

The backend communicates with the arbiter layer through two mechanisms:

1. EventBridge events — The `task.request` source triggers the Supervisor Lambda. The `task.completion` source returns results from workers back to the Supervisor.
2. SQS queues — The Supervisor sends messages to `citadel-worker-agent-queue-{env}` (for worker tasks) and `citadel-fabricator-queue-{env}` (for agent/tool creation requests).

### Backend → Services

- The `agent-message-handler` Lambda invokes the AgentCore Runtime (`agent_intake_single`) for assessment, design, and planning conversations
- The `document-upload-resolver` ingests documents into the Bedrock Knowledge Base via the inline data source
- The `integration-resolver` creates gateway targets on the AgentCore Gateway for MCP-protocol integrations

### Backend → Gateway

- The `app-resolver` calls the `app-publish-handler` Lambda to provision per-app API Gateway HTTP APIs
- Each published app gets its own API Gateway endpoint with a shared Lambda authorizer (`app-api-authorizer`)
- API Gateway routes requests to EventBridge via an IAM role, which triggers the Supervisor with the app's `appId`

### Arbiter Internal Flow

```
User request (via EventBridge or SQS)
  → Supervisor (index.py)
      → Loads agent configs from DynamoDB
      → Calls Bedrock Claude Sonnet 4 to plan and select agents
      → Sends tasks to Worker queue or Fabricator queue via SQS
  → Worker Wrapper (workerWrapper/index.py)
      → Loads agent config + tool configs from DynamoDB
      → Calls Credential Vender Lambda for scoped IAM credentials
      → Invokes the agent runner function with scoped creds; its bootstrap
        (agent_runner_bootstrap.py) serves one event per process and exits, and its
        subprocess (agent_runner.py) runs the agent code
      → Publishes completion event to EventBridge
  → Fabricator (fabricator/index.py)
      → Uses Bedrock to generate Python tool/agent code
      → Uploads code to S3, stores config in DynamoDB
      → Publishes fabrication event to EventBridge
  → Step Runner (stepRunner/)
      → Receives workflow execution events from EventBridge
      → Advances DAG execution: topological sort → invoke ready nodes → handle completions
      → Publishes node lifecycle events for real-time subscription fan-out
```

## Data Flow Diagrams

### Request Lifecycle (Agent App Execution)

```
Client → API Gateway (per-app) → Lambda Authorizer (validates API key)
  → EventBridge (task.request with appId)
  → Supervisor Lambda
      → load_app_scoped_agents(appId) — queries GroupIndex for READY agent bindings
      → Bedrock Converse API (with circuit breaker)
      → SQS → Worker Wrapper
          → Credential Vender → PolicyManager.assumeScopedRole()
          → Subprocess execution with scoped credentials
      → EventBridge (task.completion)
  → Supervisor (continues orchestration or returns final response)
  → EventBridge (task.response) or callback (SQS/EventBridge/MCP webhook)
```

### Workflow Execution Lifecycle

```
Frontend: "Run Workflow" button
  → startExecution mutation → Execution Resolver
      → Creates Execution item (status=pending) in DynamoDB
      → Publishes execution.start.requested to EventBridge
  → Step Runner Lambda picks up event
      → start_execution(): topological sort, find root nodes, invoke them
      → Sends one dispatch message per node to the worker SQS queue
  → Worker Wrapper executes agent nodes
      → Publishes workflow.node.completed or workflow.node.failed
  → Step Runner picks up completion
      → handle_node_completion(): evaluate conditional edges, find ready nodes
      → Invoke next batch (parallel branches execute concurrently)
      → Convergence nodes wait for all predecessors
  → When all nodes complete:
      → Step Runner marks execution as completed
      → Publishes workflow.completed
  → Subscription Fan-out Lambda
      → Receives workflow.* events from EventBridge
      → Calls publishWorkflowProgress AppSync mutation (IAM auth)
      → Frontend receives onWorkflowProgress subscription updates
      → Execution Overlay updates node status badges in real-time
```

### Credential Vending Flow

```
Worker Wrapper receives task from SQS
  → Loads agent config from DynamoDB
  → Loads tool configs via BatchGetItem
  → aggregate_tool_bindings() → collects integration/datastore IDs
  → _merge_required_permissions() → combines agent + tool permissions
  → Invokes Credential Vender Lambda (TypeScript)
      → computeAgentPolicies() → generates PolicyStatement[]
      → PolicyManager.ensureRole(agentId, policies, accountId, 'agent')
          → Creates IAM role: citadel-agent-{agentId}
          → Attaches inline policy with declared permissions
      → PolicyManager.assumeScopedRole(agentId, accountId, 'agent')
          → STS AssumeRole with retry + exponential backoff
          → Returns temporary credentials (1-hour session)
  → Worker Wrapper invokes the agent runner function with the scoped creds
  → Agent runner starts the subprocess with scoped creds in child env only
  → Worker keeps its Lambda IAM role and sends none of it to the runner
```

## DynamoDB Tables

| Table | Primary Key | GSIs | Purpose |
|-------|-------------|------|---------|
| `citadel-projects-{env}` | `id` | `OrganizationIndex` (orgId/createdAt) | Project metadata |
| `citadel-conversations-{env}` | `projectId` + `timestamp` | — | Conversation history |
| `citadel-agents-{env}` | `agentId` | — | Agent configurations |
| `citadel-tools-{env}` | `toolId` | — | Tool configurations |
| `citadel-apps-{env}` | `appId` | `OrgIndex`, `GroupIndex` (groupId/sortId) | App metadata + components |
| `citadel-workflows-{env}` | `workflowId` | `OrgStatusIndex`, `BlueprintIndex` | Workflow definitions |
| `citadel-executions-{env}` | `executionId` | `WorkflowIndex` (workflowId/startedAt) | Execution state |
| `citadel-agent-orchestration-{env}` | `orchestrationId` | — | Supervisor conversation state |
| `citadel-worker-state-{env}` | `requestId` | — | Parallel worker tracking; rows carry `createdAt`, `orchestrationId` and a `ttl` (7 days). The supervisor watchdog fails an orchestration whose row stays open past 1 hour |
| `citadel-idempotency-{env}` | `eventId` | — | EventBridge dedup (TTL: 24h) |
| `citadel-session-memory-{env}` | `p_key` + `s_key` | — | AgentCore session memory |
| `citadel-datastores-{env}` | `dataStoreId` | — | Datastore configurations |
| `citadel-integrations-{env}` | `integrationId` | — | Integration configurations |

## CDK Stack Dependencies

```
BackendStack (core infra — no dependencies)
  ├── ServicesStack (depends on: BackendStack.eventBus, BackendStack.documentBucket)
  ├── ArbiterStack (depends on: BackendStack.eventBus, BackendStack.agentConfigTable,
  │                              BackendStack.codeBucket, BackendStack.appsTable,
  │                              BackendStack.workflowsTable, BackendStack.executionsTable)
  ├── GatewayStack (depends on: BackendStack.appsTable, BackendStack.eventBus,
  │                              BackendStack.idempotencyTable)
  ├── TelemetryStack (depends on: BackendStack.agentEventBus, BackendStack.modelCatalogTable,
  │                                BackendStack.userPool, BackendStack.userPoolClient,
  │                                BackendStack.alarmTopic, BackendStack.appSyncApiId)
  ├── EdgeStack (us-east-1; depends on nothing — CLOUDFRONT-scoped WAFv2 web ACL)
  └── FrontendStack (depends on: BackendStack.appSyncApi, BackendStack.userPool,
                                   TelemetryStack.costApiUrl, EdgeStack.webAclArn
                                   via crossRegionReferences)

KnowledgeBaseStack — standalone (Bedrock Knowledge Base for document ingestion)
PipelineStack — standalone (CI/CD CodePipeline, self-mutating, multi-env)
```

### TelemetryStack — invocation cost ledger, cost query API, and budget alerts

`TelemetryStack` owns the invocation cost ledger (`citadel-cost-ledger-{env}`, populated by `cost-ledger-writer` from `task.completion` / `intake.usage.captured` / `workflow.node.completed` events) plus several additions layered on the same single-table design and the same HTTP API surface:

- **Cost query HttpApi** (`citadel-cost-api-{env}`) — a Cognito-JWT-authorized HTTP API (`GET /cost/summary`, `GET /cost/series`, `GET`/`PUT /budgets`) fronting a single `cost-query-handler` Lambda. Every non-admin read is a base-table `Query` keyed on `PK=ORG#<verified JWT claim>` — never a Scan, never a dimension GSI — so org isolation lives in the DynamoDB key condition itself. The stack exposes `costApiUrl` (the HttpApi endpoint), threaded into `FrontendStack` as `aws_cost_api_url` in `aws-exports.json` (see [COST_QUERY.md](./COST_QUERY.md)).
- **Budget alerts** — budget rows share the ledger table under `SK=BUDGET#ORG` / `BUDGET#APP#<appId>` (disjoint from the ISO-timestamped cost rows), enumerated via a sparse `BudgetIndex` GSI. A separate hourly-scheduled `cost-budget-evaluator` Lambda computes period-to-date spend and publishes `cost.budget.threshold.crossed` / `cost.budget.breached` to the shared event bus — making `TelemetryStack` an EventBridge **publisher** for the first time (it was consume-only before). See [EVENTBRIDGE_CATALOG.md](./EVENTBRIDGE_CATALOG.md#cost-budget-events).
- **Trace query API** — two read-only routes (`GET /traces/by-execution/{executionId}`, `GET /traces/by-conversation/{conversationId}`) added to the **same** `costHttpApi`, behind the same Cognito JWT authorizer and CORS/access-log stage. `trace-query-handler.ts` dispatches on the `TRACE_BACKEND` env var — a supported adopter choice (`xray` | `spans`, default `xray`) set via `backend/.env` — the `xray` path queries the X-Ray `GetTraceSummaries`/`BatchGetTraces` APIs; the `spans` path queries CloudWatch Logs Insights over `aws/spans` and shapes results into the same response types, so the frontend cannot tell which backend answered. Selecting `spans` requires CloudWatch Transaction Search already enabled in the target account/region — without it the viewer returns empty results, not an error. See [TRACING_RUNBOOK.md](./TRACING_RUNBOOK.md) for the propagation contract, the account-level Transaction Search constraint, and the cutover procedure.
- **Replay package handler** — a dedicated route + a dedicated S3 bucket (`ReplayPackageBucket`) backing downloadable, sanitised execution/conversation replay packages (fail-closed sanitisation gate, ≤300s presigned-URL TTL). See [REPLAY_PACKAGE.md](./REPLAY_PACKAGE.md).
- **Platform-health dashboard + SLO alarms** — the `citadel-platform-health-${env}` CloudWatch dashboard (six sections: health strip, API health, workflow health, cost & reconciliation, governance, DLQ/error budget) and six new CloudWatch alarms, all wired to the existing `citadel-alarms-${env}` SNS topic (no new topic — `BackendStack.alarmTopic` was promoted to `public readonly` and threaded into `TelemetryStackProps`, alongside `appSyncApiId` for the AppSync 5XX alarm's `GraphQLAPIId` dimension). See [OBSERVABILITY.md](./OBSERVABILITY.md#platform-health-dashboard--slo-alarms).

This keeps the TelemetryStack itself at a fixed surface (BackendStack, ServicesStack, ArbiterStack, GatewayStack, TelemetryStack, FrontendStack, GovernanceStack, ProjectsStack, RegistryStack, EdgeStack — **10 stacks** total) — the cost query/budget/trace/replay/dashboard surface above is additive to the existing TelemetryStack rather than a new stack. `EdgeStack` (`citadel-edge-{env}`, always us-east-1) holds the CLOUDFRONT-scoped WAFv2 web ACL, because CloudFront web ACLs cannot live in any other region; FrontendStack reads its ARN through CDK `crossRegionReferences` (see [DEPLOYMENT.md](./DEPLOYMENT.md)). `ProjectsStack` (`citadel-projects-{env}`) and `RegistryStack` (`citadel-registry-{env}`) are backend-stack-split satellites (decision 30e6d067): ProjectsStack (phase 1) owns the projects/conversations/documents/assessment/design-progress/planning/chatter domain resolvers; RegistryStack (phase 2) owns the registry/agent-import/fabricator-request/fabricator-queue/fabrication-event/app-CRUD-and-api-key domain resolvers. Both attach to BackendStack's AppSync API via the same L1 cross-stack pattern GovernanceStack uses.

## Key Architectural Patterns

### Unified Adapter Pattern

All 26 datastore types and 10 integration types implement the same `ConnectorAdapter` interface from `backend/src/adapters/base.ts`. This provides a consistent lifecycle (provision → connect → test → disconnect → deprovision) and policy declaration (`requiredPolicies()`) across every connector type. The `UnifiedRegistry` singleton maps type strings to adapter instances.

### Agent Runner Isolation

Worker agents run user-uploaded Python code in a subprocess (`subprocess.Popen(env=child_env)`) of a separate function, the agent runner (`citadel-agent-runner-tenant-<env>`), not of the worker. The runner has Lambda tenant isolation and the worker invokes it with the run's organisation as the tenant id, so no execution environment serves two organisations (agents of one organisation still share one, RR-28). The worker holds the broad execution role and sends the runner only the request, the scoped credentials and its configuration without credentials. The runner's execution role holds no data permissions, so agent code that reads its parent's environment or memory finds nothing to use against the platform. Scoped credentials are passed only to the child process environment. This prevents credential exfiltration, cross-agent leakage, and cleanup fragility, and it removes the need for the process hardening the Lambda sandbox refuses (CIT-812). See [AGENT_PERMISSIONS.md](AGENT_PERMISSIONS.md).

### Circuit Breaker

The Supervisor uses a circuit breaker for Bedrock API calls with three states: CLOSED (normal), OPEN (rejecting — after 3 failures), HALF_OPEN (probe after 30s recovery timeout). Retries use exponential backoff with full jitter. This prevents cascading failures when Bedrock is throttled or unavailable.

### Supervisor Loop Bounds

Every `task.completion` re-runs Converse on the growing conversation and dispatches again while the model emits `toolUse`, so a hostile agent output could otherwise keep an orchestration going and spend Bedrock quota. The Supervisor keeps a `roundCount` on the orchestration row and adds one before each Converse call in `_run_orchestration`. The counter lives on the row, so it survives `task.completion` re-entry and the escalation resume path (CIT-032). Three environment variables on the Supervisor function set the bounds. The function reads each one at call time, and an unset, non-numeric or non-positive value uses the default:

| Variable | Default | Effect when exceeded |
| --- | --- | --- |
| `SUPERVISOR_MAX_ROUNDS` | 25 | The next round fails with reason `round_cap_exceeded`. No Converse call and no SQS dispatch happen. |
| `SUPERVISOR_MAX_DISPATCHES_PER_ROUND` | 16 | A model message with more `toolUse` blocks than this fails with reason `dispatch_cap_exceeded`, before any block is dispatched. |
| `SUPERVISOR_TOOL_RESULT_MAX_CHARS` | 16000 | Each worker result fed back to the model is cut to this size and ends with a `[truncated: N of M characters omitted]` marker. |

A cap fails the orchestration through `_report_orchestration_failure`: the row becomes `failed`, and the caller gets a `task.response` with `status: failed` and `error.reason` set to the cap reason. A cap is a deliberate end, so the Lambda does not raise and EventBridge does not redeliver the event. The Supervisor emits the `SupervisorRounds` metric (namespace `Citadel/Arbiter`, no dimension) once when an orchestration ends, whether it completed, was denied or failed. Read its maximum against `SUPERVISOR_MAX_ROUNDS` before lowering the cap. The CDK defaults are set in `backend/lib/arbiter-stack.ts` on the Supervisor function.

### Active Tracing (X-Ray)

Every Lambda across every stack has active X-Ray tracing enabled via a CDK
Aspect (`backend/lib/tracing-aspect.ts`) that visits each `CfnFunction` and
sets `tracingConfig` to `Active` — rather than repeating the same construct
prop at every call site, the aspect applies it uniformly and is asserted by
per-stack coverage tests (`backend/test/tracing-*-stack.test.ts`). The
AWS SDK v3 clients used in shared utility modules (`dynamodb.ts`,
`events.ts`) are wrapped with `AWSXRay.captureAWSv3Client(...)` so
DynamoDB/EventBridge calls appear as native subsegments on the invoking
Lambda's trace without per-call-site instrumentation. A no-daemon
integration test (`backend/src/utils/__tests__/xray-no-daemon.integration.test.ts`)
confirms every wrapped client still degrades safely (no throw) when no
X-Ray daemon/segment context is present, e.g. under Jest. A dedicated CI
script, `backend/scripts/split-gates/tracing-only-diff.ts`
(`split-gates.sh`), classifies a diff as tracing-only so tracing-focused
PRs can take a lighter gate than a full application-logic review. See
[docs/TRACING_RUNBOOK.md](./TRACING_RUNBOOK.md) for the propagation
contract this substrate feeds (annotation keys, hop matrix, and the
account-level Transaction Search constraint).

### Idempotent Event Processing

All EventBridge-triggered Lambda handlers use the `IdempotencyGuard` class, which performs a conditional DynamoDB put (`attribute_not_exists(eventId)`) before processing. Duplicate events are silently skipped. Items expire via TTL after 24 hours.

### Component Table Pattern

The `citadel-apps-{env}` table uses a single-table design with a `GroupIndex` GSI (partition key: `groupId`, sort key: `sortId`). App metadata uses `groupId = APP#{appId}`, `sortId = METADATA`. Child components (agent bindings, permissions, config) use the same `groupId` with type-prefixed `sortId` values (e.g., `AGENT#{agentId}`, `PERMISSION#{permissionId}`). A single query on the GSI returns the app and all its components.

### Lifecycle State Machine

Datastores and integrations use the `LifecycleManager` class with parameterized `TransitionMap` definitions. Valid status transitions and allowed actions per status are declared as data, not code. Invalid transitions throw descriptive errors. Same-status transitions are always valid (idempotent).

### Optimistic Locking

All state-mutating operations on workflows, apps, and config use version-based optimistic locking. DynamoDB conditional writes check `version = :expectedVersion` and increment on success. On conflict, resolvers return a descriptive error and the frontend reloads the latest version.

### Configurable Model Resolution

The Bedrock model each arbiter role uses is resolved at runtime rather than hardcoded. At cold start the Supervisor, Fabricator, and the intake/extraction agents read a platform config row and a model catalog from DynamoDB (`citadel-model-config-{env}` and `citadel-model-catalog-{env}`) and run a pure, dependency-free resolver. The resolver walks a precedence chain (agent override → org default → slot default → global default), validates the candidate against the slot's requirements (modality, tool use, Converse), and maps it to a cross-region Bedrock inference profile for the deployment region. Every failure mode — missing config, malformed row, disabled model, or read error — falls back to a caller-supplied default, so model configuration can never break dispatch. The catalog is kept current by a daily EventBridge-scheduled sync against the live Bedrock inventory (also triggerable on demand) and curated through an admin-only Model Configuration UI. See [MODEL_SELECTION.md](./MODEL_SELECTION.md).

### Console Navigation

The console's side navigation is drawn by `frontend/src/components/AppSidebar.tsx` from the data in `frontend/src/navigation.ts`. Dashboard and Intake Requests sit above three collapsible groups (decision D6, CIT-810):

| Group | Items, in order | Visible to |
|-------|-----------------|------------|
| Agentic Studio | Blueprints, Agent Apps, Agent Catalog, Agent Tools, Model Config, Data Stores, Integrations | every role; Model Config is hidden from an org-admin |
| Operations | Observability, Cost, Governance, Approvals | every role; Approvals only to a platform admin, and only once the profile has loaded |
| Admin | Team | every role |

Blueprints is the former Agentic Studio page (the blueprint list and the workflow canvas). A group with no visible item is not drawn. Navigation is not access control: each item keeps the visibility it had before the grouping, no URL changed, and the route guards in `App.tsx` and the resolver checks decide who may open a page. The Settings entry that had no page was removed.

The navigation is one `nav` landmark named Main navigation. Each group header is a button with `aria-expanded`, items are links with an `href`, and the current page carries `aria-current="page"`. The group that holds the current page is expanded after each navigation. In the icon rail every item stays reachable, and the sidebar's transitions are off under `prefers-reduced-motion`. On a small screen the navigation opens as a sheet with the same groups.

## Authentication and Authorization

### User Authentication

- Cognito User Pools handle email/password authentication
- Five RBAC groups: `admin` (platform), `org-admin` (one organisation, see [TENANCY.md](TENANCY.md#admin-tiers-and-cross-tenant-role-assignment-rr-08)), `project_manager`, `architect`, `developer`
- AppSync uses `@aws_cognito_user_pools` directive for user-facing operations
- AppSync uses `@aws_iam` directive for service-to-service operations (fan-out, progress publishing)

### Organization-Scoped Access

Every resolver operation follows the same pattern:
1. Extract `userId` from AppSync identity (Cognito `sub`)
2. Call `AdminGetUser` to get the `custom:organization` attribute
3. Compare against the resource's `orgId`
4. Throw "Access denied" if mismatch

Admins see all organizations; non-admins see only their own.

See [TENANCY.md](./TENANCY.md) for the full organisation model: org resolution per caller type, fail-closed rules, guard primitives, sentinels, backfill scripts, and metrics.

### App-Level RBAC

Published apps support owner/editor/viewer roles via the `grantAppAccess` / `revokeAppAccess` mutations, stored in the Registry record manifest's `access` map. The `assertManifestAccess` gate in `registry-agent-record-resolver.ts` enforces these roles on app-specific operations, including `listAppAccessEntries` (viewer-and-above). `revokeAppAccess` refuses to remove the last owner entry (and a creator's entry while the app has no owner), because the creator would otherwise regain owner through the implicit-creator fallback; grant another owner first. `grantAppAccess` refuses the matching demotion: a role below owner for the only owner entry, or for the creator while the app has no owner entry. App role gates (`getApp`, `assertManifestAccess`) and the `updateApp` orgId check treat a caller organisation that differs from the app's only by letter case as the same organisation when the organisations table proves both names are one live organisation, compared by the organisation row's id (`utils/org-identity.ts`); the name of a deleted organisation (a tombstoned `NAME#` row) never matches a live case variant; otherwise they compare exactly.

### API Key Authentication (Published Apps)

Each published app gets a per-app API Gateway HTTP API. A shared Lambda authorizer (`app-api-authorizer`) validates API keys stored in the `citadel-apps-{env}` table. Keys support expiry, revocation, and rotation via the `createAppApiKey`, `revokeAppApiKey`, and `rotateAppApiKey` mutations.

### Scoped IAM Roles

The `PolicyManager` creates dedicated IAM roles per resource:

| Scope | Role Pattern | Created By |
|-------|-------------|------------|
| Datastore | `citadel-ds-{dataStoreId}` | Datastore resolver on connect/provision |
| Integration | `citadel-int-{integrationId}` | The integration resolver, for an `AWS_LAMBDA` integration that names a capability broker; the gateway registration handler deletes it. No function holds `sts:AssumeRole` on `citadel-int-*` |
| Import | `citadel-imp-{recordId}` | The import resolver, for an imported agent whose platform-account target an administrator approved (CIT-218); the agent configuration resolver deletes it with the record. The message handler assumes it to invoke that one target |
| Agent | `citadel-agent-{agentId}` | Credential vender on agent execution |
| App | `citadel-agent-{appId}` | App resolver on publish |

Each role gets a trust policy allowing only the creating Lambda's execution role to assume it, and an inline policy with exactly the declared permissions.
