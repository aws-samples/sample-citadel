# Agent Import

Citadel fabricates agents it owns. Agent Import is the **shipped** capability that lets Citadel absorb foreign agents that already run on heterogeneous AWS substrates (AgentCore Runtime, Bedrock Agents, Lambda, HTTP/MCP endpoints, and ECS/EKS/EC2 container/VM substrates that are discovered then resolved to an HTTP endpoint) without owning or redeploying their infrastructure. Import discovers a candidate agent, determines its capabilities through a four-tier fallback, normalizes it into the existing AgentCore Registry record model, wires a protocol-aware invocation path, and routes the whole thing through the governance engine.

**Status — as-built.** Phase 1 (self-describing substrates, same-account, Tiers 0–1), Phase 2 (ECS/EKS/EC2 discovery substrates, cross-account discovery/analysis/invoke, Tiers 2–3), and the follow-ons (governance attestation + a mode-aware activation gate, pre-activation test-invoke, backend reachability probe, Tier-3 LLM-proposed manifest via the Python Fabricator, and an optional MCP gateway publish) are all merged on `feat/agent-import`. This document is reconciled to the shipped code: every mutation, query, field, event, and adapter named below exists in the codebase. The labels in this document now mean: **"Today"** = pre-existing platform facts Import builds on; **"As-built"** = shipped Agent Import behaviour; **"Deferred"** = genuinely future work (REST/OpenAPI gateway publish, the peered-VPC reachability prober, OAUTH2/SIGV4/COGNITO gateway auth offload, and the `A2A` / `STEP_FUNCTIONS` / `SAGEMAKER_ENDPOINT` / `SQS_ASYNC` protocols, which exist in the invocation type union but have no invoke adapter wired yet). The original design used the word "Proposed"; where that survives below it now describes **as-built** behaviour unless explicitly marked Deferred.

## Table of Contents

- [Agent Import](#agent-import)
  - [Table of Contents](#table-of-contents)
  - [Overview](#overview)
    - [Problem](#problem)
    - [Solution](#solution)
    - [Scope](#scope)
    - [Non-Goals](#non-goals)
  - [Background: How Citadel Represents and Invokes Agents Today](#background-how-citadel-represents-and-invokes-agents-today)
  - [Design Tenets](#design-tenets)
  - [Design Pattern: Agent Source Adapter](#design-pattern-agent-source-adapter)
  - [Architecture](#architecture)
  - [The Import Pipeline](#the-import-pipeline)
    - [Stage 1: Discovery](#stage-1-discovery)
    - [Stage 2: Capability Determination](#stage-2-capability-determination)
    - [Stage 3: Interfacing](#stage-3-interfacing)
    - [Stage 4: Registration](#stage-4-registration)
  - [GraphQL Surface (Resolvers)](#graphql-surface-resolvers)
  - [Data Model](#data-model)
  - [Invocation Dispatch](#invocation-dispatch)
  - [Security and Governance](#security-and-governance)
  - [Substrate Deep-Dives](#substrate-deep-dives)
    - [AgentCore Runtime](#agentcore-runtime)
    - [Bedrock Agents (classic)](#bedrock-agents-classic)
    - [Lambda and variants](#lambda-and-variants)
    - [ECS](#ecs)
    - [EKS](#eks)
    - [EC2](#ec2)
    - [Other substrates](#other-substrates)
  - [End-to-End Walkthroughs](#end-to-end-walkthroughs)
    - [Walkthrough 1: Import a Lambda agent (paste ARN, same account)](#walkthrough-1-import-a-lambda-agent-paste-arn-same-account)
    - [Walkthrough 2: Import a Bedrock Agent (alias)](#walkthrough-2-import-a-bedrock-agent-alias)
    - [Walkthrough 3: Account-wide sweep](#walkthrough-3-account-wide-sweep)
  - [Failure Modes and Edge Cases](#failure-modes-and-edge-cases)
  - [User Experience: The Import Wizard](#user-experience-the-import-wizard)
  - [Eventing](#eventing)
  - [Phased Delivery and Roadmap](#phased-delivery-and-roadmap)
  - [Resolved Decisions](#resolved-decisions)
  - [References](#references)

## Overview

### Problem

Before Agent Import, Citadel only created agents it owns. The Fabricator generates an agent, registers it, and points invocation at infrastructure Citadel controls — an AgentCore Runtime ARN or the SQS worker queue. Enterprises already operate agents elsewhere: a Bedrock Agent in another account, a Lambda behind a Function URL, a containerized service on ECS, an MCP server, a partner A2A endpoint. Citadel could not orchestrate any of them. Agent Import closes that gap: the Import Agent flow is now a shipped 5-step React wizard (`frontend/src/components/ImportAgentWizard.tsx`) backed by the `agent-import-resolver` AppSync surface.

### Solution

One line: introduce an Agent Source Adapter abstraction (mirroring the proven `ConnectorAdapter`) that discovers, describes, health-checks, credential-vends, and invokes foreign agents, and generalize the invocation pointer from a single AgentCore ARN to a protocol-discriminated `invocation` block so the existing `agent-message-handler` becomes a protocol dispatcher.

### Scope

In scope (as-built):

- Discover candidate agents by account-wide tag scan, by pasted ARN/endpoint reference, or by uploaded manifest — same-account or **cross-account** via an operator-supplied read-only discovery role + STS external id.
- Determine capabilities through a four-tier fallback (Tier‑0 manifest, Tier‑1 heuristic, Tier‑2 live probe, Tier‑3 LLM-proposed manifest) that always ends in human review.
- Normalize foreign agents into the existing AgentCore Registry record model (a CUSTOM descriptor carrying `invocation` + `origin` blocks).
- Invoke imported agents through a single protocol dispatcher. Five protocols have invoke adapters today (`AGENTCORE_RUNTIME`, `BEDROCK_AGENT`, `LAMBDA_INVOKE`, `HTTP_ENDPOINT`, `MCP`); the dispatcher is gated by the `IMPORT_ENABLED` flag (see [Invocation Dispatch](#invocation-dispatch)).
- Route every import through governance: a system-generated ADR on import, an authority-unit grant, an explicit `attestAgentImport` step, a mode-aware activation gate, and lazy IAM trust-path attestation (cross-account via the analysis role).

### Non-Goals

- Citadel never owns imported infrastructure. It does not deploy, redeploy, scale, or delete a customer's Lambda, cluster, or agent. The strongest lifecycle action Import can take is to deprecate the catalog record.
- Import does not re-fabricate a foreign agent's tools. Imported agents reference existing Citadel tools/integrations or carry their own (described in their manifest).
- Import is not a migration tool. It does not copy agent code into Citadel.
- This document does not change the Fabricator's own create path.

## Background: How Citadel Represents and Invokes Agents Today

Citadel's agent storage is already substrate-neutral. An agent is a record in the AWS Bedrock AgentCore Registry, stored as a CUSTOM descriptor and wrapped by `RegistryService` (`backend/src/services/registry-service.ts`). An agent is distinguished from a tool by the `citadelKind` stamp inside `customDescriptorContent`, with the presence of a `manifest` object as the fallback for a record that has no stamp (see [AGENT_RECORDS.md](AGENT_RECORDS.md#record-kind)). This neutrality is the foundation Import builds on: a foreign agent becomes just another descriptor record.

Today the descriptor JSON has this shape:

```json
{
  "categories": ["assessment"],
  "icon": "robot",
  "state": "active",
  "manifest": { "name": "...", "description": "...", "version": "1.0.0", "tools": [] },
  "config": { "name": "...", "filename": "...", "schema": {}, "version": "1.0.0", "action": {} },
  "createdBy": "user-id",
  "orgId": "org-id",
  "appId": "optional",
  "sourceProjectId": "optional"
}
```

`RegistryService` wraps `BedrockAgentCoreControlClient`: `CreateRegistryRecord`, `GetRegistryRecord`, `UpdateRegistryRecord`, `UpdateRegistryRecordStatus`, `DeleteRegistryRecord`, `ListRegistryRecords`, `SubmitRegistryRecordForApproval`. Record status maps to internal state via `toInternalState`/`toRegistryStatus`: `APPROVED` = active, `DEPRECATED` = inactive, `DRAFT` = maintenance.

The manifest today is minimal: `{ name, description, version, tools[] }`. `validateManifest()` (`backend/src/lambda/agent-config-resolver.ts`) requires non-empty `name`, `description`, and `version`. A richer `AgentAppManifest` interface already exists in `backend/src/lambda/registry-agent-record-resolver.ts` (`orgId`, `version`, `status`, `workflowIds`, `agentBindings`, `permissions`, `configSchema`, `configValues`, `authConfig`, `access`, `routingConfig`, `sourceProjectId`).

Invocation is already indirected, but only two paths are wired. `agent-message-handler` (`backend/src/lambda/agent-message-handler.ts`) is triggered by the EventBridge `message.sent_to_agent` event. It resolves an agent by reading SSM parameter `/citadel/agents/{agentId}-{env}` into `{ agentRuntimeArn, region }`, then calls `InvokeAgentRuntimeCommand` (`@aws-sdk/client-bedrock-agentcore`). It stores the response in the Conversations table and fans out via AppSync subscription. The handler already imports `SignatureV4` (`@aws-sdk/signature-v4`) for signed HTTP. Fabricator-built workers take the other path: their `config.action = { type: 'sqs', target: WORKER_QUEUE_URL }`.

The Fabricator registration path (`arbiter/fabricator/index.py`, `store_agent_config_registry()`) builds `config = { name, filename, schema, version, description, action: { type: 'sqs', target: WORKER_QUEUE_URL } }` and `manifest = { name, description, version, tools: [] }`, writes a CUSTOM Registry record (idempotent by name via `_find_existing_record_id`), mirrors a `#META` row to `AppsTable`, and publishes EventBridge events. Records are left in DRAFT (inactive) pending activation.

```
TODAY — Record creation and invocation (owned agents only)
┌──────────────────────────────────────────────────────────────────────────────┐
│ CREATE / REGISTER                                                            │
│                                                                              │
│  AgentCatalog.tsx ──listAgentConfigs()──▶ AppSync ──▶ agent-config-resolver  │
│  Fabricator (index.py) ─store_agent_config_registry()─┐                      │
│                                                       ▼                      │
│                                              RegistryService                 │
│                                       (BedrockAgentCoreControlClient)        │
│                                                       │ CreateRegistryRecord │
│                                                       ▼                      │
│                                    ┌──────────────────────────────────────┐  │
│                                    │  AgentCore Registry — CUSTOM record  │  │
│                                    │  customDescriptorContent:            │  │
│                                    │    { manifest{}, config{action} }    │  │
│                                    │  status: DRAFT → APPROVED            │  │
│                                    └──────────────────────────────────────┘  │
└──────────────────────────────────────────────────────────────────────────────┘
┌──────────────────────────────────────────────────────────────────────────────┐
│ INVOKE                                                                       │
│                                                                              │
│  EventBridge: message.sent_to_agent                                          │
│        │                                                                     │
│        ▼                                                                     │
│  agent-message-handler.ts                                                    │
│        │ read SSM /citadel/agents/{agentId}-{env}                            │
│        ▼                                                                     │
│  { agentRuntimeArn, region }                                                 │
│        │ InvokeAgentRuntimeCommand                                           │
│        ▼                                                                     │
│  AgentCore Runtime ──response──▶ Conversations table ──▶ AppSync subscription│
└──────────────────────────────────────────────────────────────────────────────┘
```

The takeaway: the storage model is already generic, and invocation is already event-driven and indirected. Import does not rebuild these; it generalizes the two narrow assumptions baked into them — that an agent's runtime is an AgentCore ARN, and that Citadel owns it.

## Design Tenets

- Orchestrate, never own. Citadel coordinates imported agents but does not control their infrastructure. It may deprecate a catalog record. It never deletes, redeploys, or scales a customer's Lambda, cluster, or agent. `origin.ownership = 'external'` makes this a hard invariant the lifecycle layer enforces.
- Least privilege by default. Discovery runs under a read-only describe/list role. Invocation runs under a per-agent role scoped to exactly one target ARN, vended by PolicyManager. Cross-account access uses `AssumeRole` plus an external ID. Secrets live in Secrets Manager, never in the record.
- Human-in-the-loop before activation. Capability inference is fallible. Every imported descriptor field carries a confidence score. Activation always requires a human review gate plus a passing sandbox test. Citadel never silently trusts a foreign contract.
- Treat foreign output as untrusted. An imported agent's response is an external input. It crosses a prompt-injection boundary and is sanitized before it re-enters orchestration.
- Graceful degradation. Discovery, capability determination, and invocation degrade independently. A self-describing agent imports in seconds; an opaque EC2 agent falls back through tiers to LLM-assisted inference and still lands in human review rather than failing outright.
- Reuse proven patterns. Import mirrors `ConnectorAdapter`, reuses `RegistryService`, PolicyManager scoped roles, scoped STS credential vending, the governance engine, the health monitor, and `ToolTestingSandbox`. It introduces one new abstraction (the Agent Source Adapter) and one generalization (the invocation block).
- Idempotent everywhere. Discovery, registration, and eventing are safe to retry. Registration dedupes by `origin.sourceArn` then name, reusing the same idempotency guard the Fabricator's `_find_existing_record_id` implements.

## Design Pattern: Agent Source Adapter

Import introduces one new abstraction (as-built): the Agent Source Adapter. It mirrors the `ConnectorAdapter` family (`backend/src/adapters/base.ts`) that already sits behind 26 datastore and 10 integration adapters, each with a scoped IAM role and a config-driven `DynamicConnectorForm`. One Agent Source Adapter implements the pattern per substrate.

```
DIAGRAM 2 — Agent Source Adapter pattern (as-built)

                         ┌──────────────────────────────────┐
                         │   interface AgentSourceAdapter   │
                         │                                  │
                         │   discover()                     │
                         │   describe(ref)                  │
                         │   healthCheck(ref)               │
                         │   invoke(req)                    │
                         └─────────────────┬────────────────┘
                                           │ implemented by
        ┌──────────────┬──────────────┬────┴─────┬──────────────┬───────────────┐
        ▼              ▼              ▼          ▼              ▼               ▼
┌──────────────┐┌─────────────┐┌────────────┐┌──────────┐┌──────────────┐┌──────────────┐
│ AgentCore    ││ BedrockAgent││  Lambda    ││ Http/Mcp ││ Ecs/Eks/Ec2  ││ StepFunctions│
│ Runtime      ││  Adapter    ││  Adapter   ││ Adapter  ││  Adapter(s)  ││ /SageMaker   │
│ Adapter      ││             ││            ││          ││              ││  Adapter     │
└──────────────┘└─────────────┘└────────────┘└──────────┘└──────────────┘└──────────────┘
```

Each adapter carries four responsibilities:

| Method | Responsibility | Analogous `ConnectorAdapter` method |
|--------|----------------|-------------------------------------|
| `discover()` | Enumerate candidate agents in an account/region/scope | (new — no datastore analogue) |
| `describe(ref)` | Produce a normalized Agent Capability Descriptor | `spec` + `validate` |
| `healthCheck(ref)` | Confirm reachability and liveness | `testConnection` |
| `invoke(req)` | Normalized request to normalized response | `connect` / runtime call |

The as-built interface (`backend/src/adapters/agent-source/base.ts` + `types.ts`):

```typescript
// As-built — backend/src/adapters/agent-source/base.ts + types.ts
export type Confidence = 'high' | 'medium' | 'low'; // self-described=high, probe=medium, LLM=low

export interface AgentCandidate {       // discovered-but-not-yet-described agent
  origin: AgentOrigin;                  // provenance (substrate, sourceArn?, ownership:'external', …)
  displayName: string;
  reference: string;                    // opaque handle describe()/invoke() resolves (ARN | endpoint | id)
}

export type AgentRef = AgentCandidate | string;

export interface AgentSourceAdapter {
  readonly protocol: AgentInvocationProtocol;          // the adapter's key in the registry

  discover(scope: unknown): Promise<AgentCandidate[]>;          // enumerate candidates
  describe(ref: AgentRef): Promise<AgentCapabilityDescriptor>;  // normalize one candidate
  healthCheck(ref: AgentRef): Promise<HealthCheckResult>;       // reachability without invoking
  invoke(
    req: InvokeRequest,
    descriptor: AgentCapabilityDescriptor,
  ): Promise<InvokeResponse>;            // normalized request -> normalized response
}

// The SINGLE protocol -> adapter dispatch point. resolve() throws
// UnknownProtocolError for a protocol with no registered adapter.
export class AgentSourceAdapterRegistry {
  register(adapter: AgentSourceAdapter): void;
  resolve(protocol: AgentInvocationProtocol): AgentSourceAdapter;
  has(protocol: AgentInvocationProtocol): boolean;
}
```

Two as-built corrections to the original design: the adapter keys on the **`protocol`** discriminator (`AgentInvocationProtocol`, the single source of truth in `registry-service.ts`), not a `substrate` enum; and inferred-field confidence is the three-value `Confidence` union (`'high' | 'medium' | 'low'`), surfaced on the descriptor as `fieldConfidence?: Record<string, Confidence>` — not a `0..1` float. `buildDefaultAgentSourceRegistry()` (`registry-factory.ts`) registers the five dispatchable protocol adapters; `discover`/`describe`/`healthCheck` are implemented per the import stories (the invocation-dispatcher increment shipped `invoke()` first, with `NotImplementedError` as the placeholder for the rest on adapters that have not yet filled them in).

The EC2, ECS and EKS `healthCheck` sends its probe through `safeFetch` (`backend/src/adapters/agent-source/guarded-probe-fetch.ts`, CIT-860), not through the global `fetch`. The probe URL comes from a `citadel:endpoint` tag or a load balancer name in the scanned account, so it is caller-supplied. The destination guard (`destination-guard.ts`, reached through `classifyIp`) refuses a URL that is not `https`, that names a private, loopback, link-local, metadata or other special-purpose address (in any spelling), or whose DNS answers include one. The connection goes to the address that was judged, no redirect is followed, and the probe has a 5 s timeout. A refused destination returns `{ reachable: false, detail: "Invalid endpoint" }` with no request sent. An endpoint that a load balancer gives as `http://` or on a port other than 443 or 8443 is therefore reported `reachable: false`; use `probeImportReachability` for the classification of a private or plain-http target. The external evaluator's `HTTP_ENDPOINT` path (`eval-external-evaluator-adapter.ts`) uses the same fetch, and refuses a target that is not a public `https` URL before it reads the target's secret.

How it mirrors `ConnectorAdapter`: the connector pattern exposes `category`, `spec`, `requiredPolicies`, `testConnection`, `connect`, `disconnect`, and optional `provision`/`deprovision`/`getMetrics`/`validate`. The Agent Source Adapter keeps the same shape — a typed discriminator (`protocol` vs `category`), a capability/spec description, a policy declaration, a reachability test, and a runtime call — and adds `discover()` because foreign agents must be found before they can be described. The interface has no credential method. The credentials for a cross-account invoke come from one shared helper, `vendImportCredentials` (`backend/src/adapters/agent-source/invoke-support.ts`), which the import resolver and the agent message handler call before they build an adapter; it does the PolicyManager scoped-role assume and hands ready credentials to the adapter (see [Stage 3: Interfacing](#stage-3-interfacing)). An earlier `vendCredentials()` adapter method had no caller and was removed (CIT-716). ECS/EKS/EC2 are **discovery substrates**: their candidates invoke over `HTTP_ENDPOINT`, but discover/describe are substrate-specific (resolving the service's HTTP endpoint), so they ship as dedicated `Ecs/Eks/Ec2SourceAdapter`s dispatched by `getDiscoveryAdapterForSubstrate()` (`agent-discovery.ts`) rather than through the protocol-keyed registry.

## Architecture

```
DIAGRAM 1 — Where Import sits (Import components marked *; all shipped)

┌─────────────────────────────────────────────────────────────────────────────┐
│  Frontend — Import Wizard in AgentCatalog.tsx *                             │
└─────────────────────────────────┬───────────────────────────────────────────┘
                                  │ GraphQL mutation
┌─────────────────────────────────▼───────────────────────────────────────────┐
│  AppSync ──▶ agent-import-resolver *  (orchestrates the import pipeline)    │
└─────────────────────────────────┬───────────────────────────────────────────┘
                                  │ dispatch by substrate
┌─────────────────────────────────▼───────────────────────────────────────────┐
│  AgentSourceAdapter registry *                                              │
│     ┌──────────────┐  ┌──────────────┐  ┌──────────────┐                    │
│     │  Discovery   │  │  Capability  │  │  Invocation  │                    │
│     └──────────────┘  └──────────────┘  └──────────────┘                    │
└──────┬──────────────────┬────────────────────┬──────────────────┬───────────┘
       │ write record     │ store creds        │ scoped roles     │ governance
       ▼                  ▼                    ▼                  ▼
┌──────────────┐ ┌───────────────────┐ ┌──────────────┐ ┌──────────────────────┐
│ AgentCore    │ │ SSM Parameter +   │ │ PolicyManager│ │ Governance engine    │
│ Registry     │ │ Secrets Manager   │ │ (scoped      │ │ (ADR, authority unit,│
│ (Registry    │ │ (invocation       │ │  invoke role)│ │  interrogation,      │
│  Service)    │ │  creds, secretRef)│ │              │ │  trust-path/drift)   │
└──────────────┘ └───────────────────┘ └──────────────┘ └──────────────────────┘
       ▲
       │ read-only describe/list (AssumeRole + external ID)
┌──────┴─────────────────────────────────────────────────────────────────────┐
│  Target AWS account(s) — foreign agents on heterogeneous substrates        │
└────────────────────────────────────────────────────────────────────────────┘
```

Component responsibilities:

| Component | Status | Responsibility |
|-----------|--------|----------------|
| Import Wizard (`ImportAgentWizard.tsx`) | As-built | 5-step UI: source, candidates, descriptor review, invocation+test, governance+register (+ Tier-3 panel) |
| `agent-import-resolver` | As-built | AppSync resolver driving discovery, import, attest, test, probe, Tier-3, reachability, and gateway publish |
| AgentSourceAdapter registry | As-built | Routes `discover/describe/healthCheck/invoke` to the protocol/substrate adapter |
| `RegistryService` | Today | Persists the CUSTOM descriptor record; reused for the import sub-blocks |
| `agent-message-handler` | As-built (generalized) | Protocol dispatcher keyed on `invocation.protocol`, `IMPORT_ENABLED`-gated, with the unchanged legacy AgentCore fallback |
| PolicyManager | Today | Vends the cross-account scoped invoke role (`vendImportCredentials`) |
| Secrets Manager / SSM | Today | Stores invocation secrets (`secretRef`) and runtime pointers |
| Governance engine | Today (extended) | System import ADR, authority unit, attestation, mode-aware activation gate, IAM trust-path |
| Reachability probe (import Lambda) | As-built | `probeImportReachability` — public-only classification; VPC-attached prober is Deferred |
| Test-invoke (`testImportedAgent`) | As-built | Pre-activation dry-run through the real adapters; sanitized; persists nothing |
| Health monitor — drift/auto-deprecation of imports | Deferred | Drift detection + auto-deprecation of imported records is future work |

## The Import Pipeline

Import is a four-stage pipeline with a mandatory human review gate between capability determination and activation. Activate itself submits the record for approval (`DRAFT → PENDING_APPROVAL`); the record becomes `APPROVED` through registry auto-approval when configured, or an admin decision.

```
DIAGRAM 3 — Import pipeline (as-built)

 ┌───────────┐    ┌────────────────────────┐    ┌────────────────────┐
 │ Discover  │───▶│ Determine Capability   │───▶│  HUMAN REVIEW GATE │
 │ (Stage 1) │    │ Tier 0 ─▶ 1 ─▶ 2 ─▶ 3  │    │  (always required) │
 └───────────┘    └────────────────────────┘    └──────────┬─────────┘
                                                           │ approve / edit
                                                           ▼
 ┌────────────┐   ┌──────────────────────────┐   ┌───────────────────────┐
 │  Activate  │◀──│ Governance attest        │◀──│ Configure Invocation  │
 │ (submit for│   │ (ADR, authority unit,    │   │ + Test (sandbox)      │
 │  approval) │   │  trust-path/drift)       │   │ Register (DRAFT)      │
 └────────────┘   └──────────────────────────┘   └───────────────────────┘
```

### Stage 1: Discovery

Discovery runs under a read-only describe/list-only STS role. Cross-account discovery uses `AssumeRole` plus an external ID. Discovery offers three modes, in increasing friction:

- Manifest upload (lowest friction). The operator uploads a manifest file. No account access is required.
- Targeted paste. The operator pastes an ARN or endpoint. Discovery describes exactly that one reference.
- Account-wide sweep. Discovery enumerates candidates via `resourcegroupstaggingapi` `GetResources` or AWS Resource Explorer, filtered by a tag convention (for example `citadel:agent=true`), then per-substrate list APIs.

Per-substrate discovery APIs:

| Substrate | Discovery APIs | Notes |
|-----------|----------------|-------|
| AgentCore Runtime | `bedrock-agentcore-control` `ListAgentRuntimes`, `ListAgentRuntimeEndpoints`; Registry `ListRegistryRecords` | May already carry a manifest |
| Bedrock Agents (classic) | `bedrock-agent` `ListAgents`, `ListAgentAliases`, `ListAgentActionGroups`, `ListAgentKnowledgeBases` | Import the ALIAS, not the draft; workflow-like (orchestration + action groups + KBs) |
| Lambda (all variants) | `lambda` `ListFunctions`, `GetFunctionConfiguration`, `ListTags`, `GetPolicy`, `ListFunctionUrlConfigs`, `ListEventSourceMappings` | One API surface for every Lambda flavor |
| ECS | `ecs` `ListClusters`, `ListServices`, `DescribeServices`, `DescribeTaskDefinition`; ELBv2 + Cloud Map/Service Connect for the endpoint | Endpoint resolution is the hard part |
| EKS | `eks` `ListClusters`, `DescribeCluster`, then k8s API (Services/Ingress) via an access entry, or ALB-Ingress/Cloud Map | Highest friction; Phase 2 |
| EC2 | `ec2` `DescribeInstances` by tag; endpoint via ALB or private IP | Reachability is the hard part |
| API Gateway | `apigateway` `GetRestApis` / `apigatewayv2` `GetApis` + `GetExport` for OpenAPI | OpenAPI export yields schemas for free |
| Step Functions | `stepfunctions` `ListStateMachines` | Standard vs Express selects async vs sync |
| SageMaker | `sagemaker` `ListEndpoints` | |
| App Runner | `apprunner` `ListServices` | |
| External MCP | (endpoint paste / existing MCP integration type) | Citadel already has this integration type |
| A2A | (endpoint paste; agent card discovery) | Self-describing via agent card |

As-built note: `resolveSourceRef` (`backend/src/services/agent-discovery.ts`) recognizes exactly the shipped substrates — `bedrock-agentcore` runtime → `AGENTCORE_RUNTIME`; `lambda` function → `LAMBDA_INVOKE`; `bedrock` agent/agent-alias → `BEDROCK_AGENT`; `ecs` service / `eks` cluster / `ec2` instance → `HTTP_ENDPOINT` (discovery substrates); `mcp://` / `mcp+http(s)://` → `MCP`; `http(s)://` → `HTTP_ENDPOINT`. API Gateway, Step Functions, SageMaker, App Runner, and A2A references raise `UnsupportedSourceError` (Deferred) — and tag-scan skips them rather than failing the whole scan.

Discovery emits `agent.import.discovered` on the `citadel.backend` source (see [Eventing](#eventing)).

### Stage 2: Capability Determination

Capability determination produces a normalized Agent Capability Descriptor through a four-tier fallback. Higher tiers are tried first; the pipeline falls to the next tier only when the current one cannot supply a field. Every field carries a confidence score. The stage always ends in a human review gate. Citadel never silently trusts a foreign contract.

| Tier | Name | Sources | Yields |
|------|------|---------|--------|
| 0 | Self-describing (best) | AgentCore Registry manifest; A2A Agent Card at `/.well-known/agent.json`; MCP `initialize` + `tools/list`; Bedrock Agent action-group OpenAPI/function schemas + instructions; API Gateway OpenAPI export | input/output schemas for free |
| 1 | Structural introspection | Lambda env vars, tags, description, resource policy, event-source mappings, Function URL; ECS/EKS task def (image, ports, env) | name, hints, rough I/O |
| 2 | Probe/handshake (sandboxed) | `probeAgentCandidate`: a static `describe()` plus, only when the descriptor has gaps (empty `outputSchema`/`skills` or low/absent confidence), ONE guarded dry-run `invoke`; the sanitized output is merged back conservatively at `confidence:'medium'` (records an `outputSample`; never fabricates a full schema) | observed request/response shapes at medium confidence |
| 3 | LLM-proposed manifest | `proposeAgentManifestTier3` enqueues **secret-free** signals to the Python Fabricator (`propose_agent_manifest`), which proposes a capability descriptor with **no code generation**, forces every `fieldConfidence` to `'low'`, and returns it asynchronously as `agent.import.manifest.proposed`; the result handler parks it on the DRAFT record as `proposedManifest` (`reviewState:'pending_review'`) | a low-confidence proposed contract for opaque agents |

Tier 3 is the bridge for opaque EC2/ECS agents where no contract is published. It proposes; it never decides — `acceptProposedManifestTier3` (admin/architect, human-gated) is the **only** path that promotes a `pending_review` proposal into the trusted manifest, and even acceptance leaves the record DRAFT (activation is still a separate, explicit step). Low-confidence fields surface as badges in the wizard, and the Tier-3 propose/review/accept flow lives in `Tier3ProposalPanel.tsx`.

### Stage 3: Interfacing

Interfacing wires a normalized invocation path. `vendImportCredentials` obtains a scoped invoke role from PolicyManager, restricted to exactly the one target ARN, before the substrate adapter is built. `invoke(req)` maps a normalized request to the substrate's protocol and normalizes the response. The protocol dispatch table:

| Protocol | API / mechanism | Auth |
|----------|-----------------|------|
| `AGENTCORE_RUNTIME` | `bedrock-agentcore` `InvokeAgentRuntime` (already wired) | SigV4 |
| `BEDROCK_AGENT` | `bedrock-agent-runtime` `InvokeAgent` / `InvokeFlow` | SigV4 |
| `LAMBDA_INVOKE` | `lambda` `Invoke` (RequestResponse = sync / Event = async) | SigV4 + resource policy |
| `HTTP_ENDPOINT` | signed HTTPS (handler already imports `SignatureV4`) | SigV4 (as a record-bound invoke role) / API key / OAuth2 / Cognito |
| `MCP` | JSON-RPC `tools/call` | bearer / OAuth |
| `A2A` | `tasks/send` | per agent card |
| `STEP_FUNCTIONS` | `StartSyncExecution` (Express) / `StartExecution` (Standard = async) | SigV4 |
| `SAGEMAKER_ENDPOINT` | `sagemaker-runtime` `InvokeEndpoint` | SigV4 |
| `SQS_ASYNC` | enqueue to a target queue (existing worker pattern) | SigV4 |

On Lambda variants: standard, managed, durable/long-running, and Firecracker microVM Lambdas all collapse to "invoke a function ARN" at the API level. The difference is timeout and statefulness, which selects `mode: sync` vs `mode: async_callback`. Durable/long-running agents use `async_callback`, reusing Citadel's existing async pattern — `message.sent_to_agent` to stored response to AppSync subscription.

### Stage 4: Registration

Registration reuses `RegistryService.createResource('agent', ...)`, `validateManifest`, org scoping, and idempotent-by-name behavior. It makes three additions:

- Stamp `origin.ownership = 'external'`. The lifecycle layer reads this and refuses to delete foreign infrastructure.
- Store the `invocation` block in `customDescriptorContent`.
- Start in `state = inactive` (DRAFT) until a sandbox test and governance attestation pass.

Conflict policy (blocker #2): dedupe on `origin.sourceArn` first, then name. On collision, offer three choices — link (attach to the existing record), replace (update in place), or import-as-copy (name suffix). This reuses the same idempotency guard the Fabricator's `_find_existing_record_id` implements. Only a record the caller may change through `updateAgent` counts as a collision: it must be of kind agent (an app or tool record never matches, even for an admin), and another user's DRAFT matches only for an admin. A record that fails that rule is skipped as if absent, so it is never returned as `existingId`, linked or replaced, and the import goes on to create a new record (CIT-775). Registration emits `agent.import.registered` (or `agent.import.failed`) on `citadel.backend`.

## GraphQL Surface (Resolvers)

The import surface is served by `backend/src/lambda/agent-import-resolver.ts`, which dispatches on the AppSync field name. All names below are verified against `backend/src/schema/schema.graphql`. The discovery queries and every mutation enforce the `admin` or `architect` role inside the resolver (account-level operations); `importAgent` additionally derives tenancy from the caller identity and is org-scoped.

| Operation | Kind | Signature (schema) | Behaviour |
|-----------|------|--------------------|-----------|
| `discoverAgents` | Query | `(input: DiscoverAgentsInput!): [AgentCandidate!]!` | Enumerate candidates by `SCAN` (Resource Groups Tagging API), `PASTE` (one ARN/URL), or `MANIFEST`; cross-account via `discoveryRoleArn` (presents the organisation-minted external id) |
| `describeAgentCandidate` | Query | `(ref, discoveryRoleArn?): AWSJSON!` | Resolve a ref to a capability descriptor; substrate-keyed describe dispatch for ECS/EKS/EC2; cross-account read-only assume |
| `importAgent` | Mutation | `(input: ImportAgentInput!): ImportAgentResult!` | Register a DRAFT/inactive record, `origin.ownership='external'`; conflict `LINK`/`REPLACE`/`COPY`; raw secret → Secrets Manager (`secretRef` only on the record); system import ADR + authority grant + `pending` attestation |
| `attestAgentImport` | Mutation | `(agentId: ID!): AgentConfig!` | Advance `governanceAttestation.status` `pending` → `attested` (idempotent) |
| `testImportedAgent` | Mutation | `(input: TestImportedAgentInput!): ImportTestResult!` | Pre-activation test-invoke through the real adapters; transient secret; sanitized output; persists nothing; a failed invoke is a normal `{ ok:false, error }` |
| `probeAgentCandidate` | Mutation | `(input: TestImportedAgentInput!): AWSJSON!` | Tier-2 sandboxed probe: static `describe()` + one guarded dry-run on gaps, merged conservatively at `confidence:'medium'` |
| `proposeAgentManifestTier3` | Mutation | `(ref, discoveryRoleArn?): Tier3ProposalResult!` | Enqueue **secret-free** signals to the Fabricator; returns `{ requestId, status:'PENDING' }`; the LLM manifest returns async |
| `acceptProposedManifestTier3` | Mutation | `(importId: String!): AgentConfig!` | Human-gated promotion of a `pending_review` proposed manifest into the trusted manifest; record STAYS DRAFT |
| `probeImportReachability` | Mutation | `(importId: String!): ImportReachabilityResult!` | Backend best-effort probe; persists `customMetadata.reachability` only |
| `publishImportToGateway` | Mutation | `(importId: String!): GatewayPublicationResult!` | MCP-only; gated on `attested` + `reachable`; creates an `mcpServer` gateway target; record STAYS DRAFT |
| `unpublishImportFromGateway` | Mutation | `(importId: String!): GatewayPublicationResult!` | Remove the gateway target (+ credential provider when offloaded); idempotent |

The mode-aware **activation gate** is not a dedicated resolver: it is enforced in `backend/src/lambda/agent-config-resolver.ts` (`enforceImportActivationGate`) on the APPROVED transition of an imported, not-yet-attested record (`updateAgentConfig` / `activateProjectAgents`). In `strict` it throws before the APPROVED write; in `shadow`/`permissive` it emits `agent.import.activation_gate` and proceeds. The same path performs the lazy IAM trust-path attestation (`computeTrustPath`; cross-account via `assumeAnalysisRoleClient` when `invocation.analysisRoleArn` is set).

## Data Model

The import payload (blocker #1) is the extended descriptor: manifest + invocation block + origin block. It is stored in the Registry record's `customDescriptorContent`, consistent with Today. Secrets go to Secrets Manager (`secretRef`), never the record. The scoped invoke role goes in `roleArn`.

```
DIAGRAM 5 — Extended descriptor data model (additive blocks marked *; all shipped)

  AgentCore Registry record
  └─ customDescriptorContent (JSON)
     ├─ manifest {}            ── Today: name, description, version, tools[]
     │                            * extended: skills[], categories[],
     │                              inputSchema, outputSchema, constraints{}
     ├─ invocation {} *        ── protocol discriminator + target + auth
     │     ├─ protocol         ── AGENTCORE_RUNTIME | BEDROCK_AGENT | ...
     │     ├─ target           ── arn | url | functionName | stateMachineArn
     │     ├─ auth { mode, secretRef ─▶ Secrets Manager }
     │     ├─ mode             ── sync | async_callback
     │     ├─ region, account
     │     └─ roleArn ─────────── scoped invoke role (PolicyManager); the STS external id
     │                            is the organisation's, minted by the platform (not stored here)
     └─ origin {} *            ── provenance + ownership invariant
           ├─ sourceArn        ── dedupe key (conflict policy)
           ├─ account, region, substrate
           ├─ discoveredAt
           └─ ownership: 'external'  ── lifecycle never deletes foreign infra
```

The normalized Agent Capability Descriptor (as-built, `backend/src/adapters/agent-source/types.ts`):

```typescript
// As-built — Agent Capability Descriptor (types.ts)
interface AgentCapabilityDescriptor {
  name: string;
  description: string;
  version: string;
  skills: string[];
  categories: string[];
  inputSchema: JsonSchema;   // open JSON Schema document
  outputSchema: JsonSchema;
  invocation: AgentInvocationBlock;
  origin: AgentOrigin;
  constraints?: {
    maxLatencyMs?: number;
    costHint?: string;
    dataSensitivity?: string;
    piiHandling?: string;
  };
  fieldConfidence?: Record<string, Confidence>; // per-field 'high' | 'medium' | 'low'
}
```

The invocation + origin blocks are the single source of truth in `backend/src/services/registry-service.ts` (imported by the adapter types to avoid a circular dependency):

```typescript
// As-built — backend/src/services/registry-service.ts
type AgentInvocationProtocol =
  | 'AGENTCORE_RUNTIME' | 'BEDROCK_AGENT' | 'LAMBDA_INVOKE'
  | 'HTTP_ENDPOINT' | 'MCP'
  | 'A2A' | 'STEP_FUNCTIONS' | 'SAGEMAKER_ENDPOINT' | 'SQS_ASYNC';
  // 9 values in the union; the first 5 have invoke adapters today. The last 4
  // are reserved — resolving them throws UnknownProtocolError (Deferred).

type AgentInvocationAuthMode =
  | 'SIGV4' | 'API_KEY' | 'OAUTH2' | 'COGNITO' | 'NONE' | 'BEARER';

type AgentInvocationMode = 'sync' | 'async_callback';

interface AgentInvocationBlock {
  protocol: AgentInvocationProtocol;
  target: string;                       // arn | url | functionName | …
  auth: {
    mode: AgentInvocationAuthMode;
    secretRef?: string;                 // Secrets Manager ARN — never an inline secret
    header?: string;                    // custom API_KEY header name (e.g. 'x-api-key')
  };
  mode: AgentInvocationMode;
  region?: string;
  account?: string;
  roleArn?: string;                     // cross-account INVOKE role (externalId-gated)
  externalIdRef?: string;               // LEGACY: Secrets Manager ARN of a tenant-chosen STS ExternalId (records imported before org-minted ids; never written for new imports)
  externalId?: string;                  // LEGACY inline ExternalId (pre-existing records only; never written, redacted from responses)
  analysisRoleArn?: string;             // cross-account read-only role for activation trust-path
}

interface AgentOrigin {
  sourceArn?: string;                   // dedupe key (conflict policy)
  account?: string;
  region?: string;
  substrate: string;
  discoveredAt: string;                 // ISO 8601
  ownership: 'external';                // hard invariant — lifecycle never deletes foreign infra
}
```

A record with no `invocation` block is treated as `protocol = AGENTCORE_RUNTIME` (`getInvocationProtocol()`), so every pre-import record keeps its exact prior behaviour (back-compat invariant).

These blocks plus four additive metadata sub-blocks live inside the serialized `AgentCustomMetadata` (the record's `customDescriptorContent` JSON). Each sub-block is written by exactly one resolver path, is surfaced READ-only, and **never** promotes itself into the trusted `manifest` / `invocation` / `state` — an imported record STAYS DRAFT until an explicit, separate activation:

```typescript
// As-built — AgentCustomMetadata import sub-blocks (registry-service.ts;
// governanceAttestation.trustPath is stamped by agent-config-resolver.ts)
governanceAttestation?: {
  status: 'pending' | 'attested';
  enforcementMode: string;              // governance rollout mode at import time
  authorityRequested: boolean;
  requestedAt: string;
  adrId?: string;                       // system-generated import ADR
  attestedBy?: string;                  // set on attest (Cognito sub | username)
  attestedAt?: string;
  trustPath?: {                         // stamped lazily at activation (local augmentation)
    checkedAt: string;
    clean: boolean;
    findings: string[];
    crossAccount?: boolean;             // true when introspected via the analysis role
    attestedFrom?: 'iam' | 'manifest';  // what an auto-attest rested on (absent when not attested)
    discrepancies?: string[];           // manifest claims vs the role's real IAM policies
    effective?: {                       // effective-permission summary derived from IAM
      inlinePolicyNames: string[];
      attachedPolicyArns: string[];
      allowedActions: string[];
      allowedResources: string[];
      wildcardActions: string[];
      wildcardResources: boolean;
      truncated?: boolean;
    };
  };
  attestedFrom?: 'iam' | 'manifest';    // set alongside attestedBy on an auto-attest
};
proposedManifest?: {                    // Tier-3 LLM proposal — UNTRUSTED, human-accept-gated
  manifest?: Record<string, unknown>;   // sanitized proposed body
  confidence?: 'high' | 'medium' | 'low'; // always 'low' for an LLM proposal
  reviewState: 'pending_review' | 'failed' | 'accepted';
  source: 'llm_tier3';
  fieldConfidence?: Record<string, 'high' | 'medium' | 'low'>;
  proposedAt: string;
  correlationId?: string;
  sanitized?: boolean;
  truncated?: boolean;
  error?: string;                       // failure marker only
  reviewedBy?: string;                  // set on accept
  reviewedAt?: string;
};
reachability?: {                        // backend best-effort probe (US-IMP-017b)
  reachable: boolean;
  classification: 'reachable' | 'unreachable' | 'unverifiable_private' | 'no_endpoint';
  detail?: string;
  checkedAt: string;
};
gatewayPublication?: {                  // optional MCP gateway publish (US-IMP-031)
  status: 'published' | 'unpublished';
  targetType: 'mcpServer';
  gatewayId: string;
  gatewayTargetId: string;
  credentialProviderArn?: string;       // present only when auth was offloaded (API_KEY/BEARER)
  publishedAt: string;
  publishedBy: string;
};
```

Example — an imported Lambda agent (`customDescriptorContent`):

```json
{
  "categories": ["enrichment"],
  "icon": "robot",
  "state": "inactive",
  "manifest": {
    "name": "invoice-classifier",
    "description": "Classifies uploaded invoices into GL categories",
    "version": "1.0.0",
    "tools": [],
    "skills": ["classification", "ocr-postprocess"],
    "inputSchema": { "type": "object", "properties": { "documentUri": { "type": "string" } }, "required": ["documentUri"] },
    "outputSchema": { "type": "object", "properties": { "category": { "type": "string" }, "confidence": { "type": "number" } } }
  },
  "invocation": {
    "protocol": "LAMBDA_INVOKE",
    "target": "arn:aws:lambda:us-west-2:111122223333:function:invoice-classifier",
    "auth": { "mode": "SIGV4" },
    "mode": "sync",
    "region": "us-west-2",
    "account": "111122223333",
    "roleArn": "arn:aws:iam::123456789012:role/citadel-agent-invoke-invoice-classifier"
  },
  "origin": {
    "sourceArn": "arn:aws:lambda:us-west-2:111122223333:function:invoice-classifier",
    "account": "111122223333",
    "region": "us-west-2",
    "substrate": "lambda",
    "discoveredAt": "2026-06-25T10:42:00Z",
    "ownership": "external"
  },
  "createdBy": "user-abc",
  "orgId": "org-xyz"
}
```

Example — an imported Bedrock Agent (import the alias, not the draft):

```json
{
  "categories": ["support"],
  "icon": "robot",
  "state": "inactive",
  "manifest": {
    "name": "tier1-support-agent",
    "description": "Answers tier-1 support questions over the product KB",
    "version": "3",
    "tools": [],
    "skills": ["qa", "kb-retrieval"],
    "inputSchema": { "type": "object", "properties": { "inputText": { "type": "string" } }, "required": ["inputText"] },
    "outputSchema": { "type": "object", "properties": { "completion": { "type": "string" } } }
  },
  "invocation": {
    "protocol": "BEDROCK_AGENT",
    "target": "arn:aws:bedrock:us-west-2:111122223333:agent-alias/AGENT123/ALIAS456",
    "auth": { "mode": "SIGV4" },
    "mode": "sync",
    "region": "us-west-2",
    "account": "111122223333",
    "roleArn": "arn:aws:iam::123456789012:role/citadel-agent-invoke-tier1-support"
  },
  "origin": {
    "sourceArn": "arn:aws:bedrock:us-west-2:111122223333:agent-alias/AGENT123/ALIAS456",
    "account": "111122223333",
    "region": "us-west-2",
    "substrate": "bedrock_agent",
    "discoveredAt": "2026-06-25T10:55:00Z",
    "ownership": "external"
  },
  "createdBy": "user-abc",
  "orgId": "org-xyz"
}
```

## Organisation External Id

The confused-deputy guard for every cross-account role Citadel assumes (the invoke role, the activation analysis role, and the test/probe invoke role) is the organisation's external id.

**Where an admin finds it.** An admin issues the id in the app under Team > Organisations (the Manage Organizations dialog). Each organisation row has an External ID control with an Issue button. The id is shown masked, with Reveal and Copy. Issuing is safe to repeat: if the organisation already has an id, the control shows that id and does not replace it. `createOrganization` also issues one when the organisation is created, so most organisations already have one, and Issue shows it. Behind the control is `Query.organizationExternalId(orgId)` (and the admin-only `Organization.externalId` field), which returns the id for an organisation, by name or UUID. It is admin-only by the AppSync directive and by `requireAdmin` in `organization-resolver.ts`. The first read mints the id. Concurrent first reads converge on one value because the write is conditional (`attribute_not_exists`). The id is not a secret, but it is never logged. Non-admins cannot read it, so the import wizard shows it read-only to an admin and tells everyone else to ask an administrator.

**What the customer puts in the role's trust policy.** The role's trust policy names the platform roles that assume it and carries an `sts:ExternalId` condition on the organisation's external id. The principals are the Lambda execution roles that run the cross-account hops, not the platform account root:

```json
{
  "Effect": "Allow",
  "Principal": {
    "AWS": [
      "arn:aws:iam::<CITADEL_ACCOUNT_ID>:role/<HOP_ROLE_1>",
      "arn:aws:iam::<CITADEL_ACCOUNT_ID>:role/<HOP_ROLE_2>"
    ]
  },
  "Action": "sts:AssumeRole",
  "Condition": { "StringEquals": { "sts:ExternalId": "<ORGANISATION_EXTERNAL_ID>" } }
}
```

Do not type the role ARNs from this page. Each deployment has its own, so an admin opens Team > Organisations, finds the organisation's External ID control and loads the Trust policy. It shows the policy with the real role ARNs and the organisation's id, ready to copy, and lists which role serves which hop. Trusting fewer roles is allowed: a role can trust only the roles of the hops that assume it (see Which hops use it below), and the panel's hop list shows which role serves which hop. Recreating a platform role (for example by deleting and redeploying a stack) changes its ARN, so re-apply the policy to every customer role after that.

Behind the panel is `Query.organizationTrustPolicy(orgId: ID!)`, admin-only by the AppSync directive and by `requireAdmin` in `organization-resolver.ts`. It returns `orgId`, `externalId`, `principals { hop roleArn }` and `document` (the JSON policy: `Principal.AWS` is the sorted, de-duplicated role ARNs, `Action` is `sts:AssumeRole`, and the `StringEquals sts:ExternalId` condition is the organisation's id). It mints the id on first read like `organizationExternalId`. The role ARNs come from SSM parameters that each stack writes for the hop functions it owns, `/citadel/<env>/cross-account-hops/<hop>` for `datastore`, `import-invoke`, `import-attest`, `import-test`, `import-discover`, `import-describe` and `import-propose`. If any of them is missing the query fails and names the hop; it never returns a shorter principal list.

The same value goes on every role of that organisation (invoke, analysis, discovery), including roles managed through StackSets or other IaC.

**Which hops use it.**

| Hop | Source of the id |
|---|---|
| Invoke (`agent-message-handler`, `vendImportCredentials`) | the record's organisation; legacy rule below |
| Activation analysis role (`assumeAnalysisRoleClient`) | the record's organisation; legacy rule below |
| `testImportedAgent` / `probeAgentCandidate` with a cross-account `invocationRoleArn` | the caller's organisation; the input has no external id field |
| `importAgent` with a cross-account `invocationRoleArn` | must resolve (fail closed) before the record is written; a supplied id is rejected |
| `discoverAgents` SCAN, `describeAgentCandidate`, `proposeAgentManifestTier3` with a `discoveryRoleArn` | the caller's organisation (`Hop` = `import-discover`, `import-describe`, `import-propose`); the operations have no external id argument |

The discovery hops run before any record exists, so there is no stored id and no legacy path: they always present the organisation's id. The `discoveryExternalId` field was removed from `DiscoverAgentsInput`, and the `discoveryExternalId` arguments of `describeAgentCandidate` and `proposeAgentManifestTier3` were removed from the GraphQL schema (CIT-504), because they could never carry a usable value. A client that still sends one now gets a GraphQL validation error. The import wizard sends none of these. Add the organisation's trust policy (Team > Organisations) to the discovery role before using it.

**Fail closed.** If the organisation does not exist (or its name was deleted), or no id has been issued, the hop throws and nothing is assumed. The lookup is cached for 60 seconds.

**Legacy records and migration.** A record imported before org-minted ids carries its own id (Secrets Manager `invocation.externalIdRef`, or inline `invocation.externalId`). **Citadel refuses such a record by default**: the hop throws and says to re-attest it, and nothing is assumed. The refusal applies whenever `EXTERNAL_ID_LEGACY_CUTOFF` is unset, blank, unparseable or in the past. A cross-account hop therefore needs an organisation-minted id, which an admin issues for the organisation before the hop can run (the first admin read of `Query.organizationExternalId` mints it; see Where an admin finds it). To keep stored ids working for a limited time, opt into a grace period by setting `EXTERNAL_ID_LEGACY_CUTOFF` to a future ISO date (for example `2027-03-01T00:00:00Z`) in `backend/.env` or the shell when you run `./deploy.sh`; `deploy.sh` passes it to the synth as `-c externalIdLegacyCutoff=<date>`, and only when the variable is set. Until that date the stored id is used and the `ExternalIdLegacyUsed` metric (namespace `Citadel/Authz`, dimension `Hop`) is emitted on every use, so the remaining legacy records are countable; from that date the record is refused again. A value that is not an ISO date fails the deploy, and an unparseable value reaching the Lambda refuses with a warning (a typo never widens access). To migrate a record, add the organisation's id to the customer role's trust policy (`StringEquals` may list both ids during the overlap), then re-import the agent so it carries no stored id.

### Optional aws:PrincipalOrgID condition

`buildOrganizationTrustPolicy` (`backend/src/utils/trust-policy.ts`) can add a second condition, `aws:PrincipalOrgID`, to the trust policy above. It is optional and off by default.

**When it applies.** Use it only when the Citadel platform account is a member of the customer's AWS Organization, for example when one company runs both Citadel and the accounts that hold the agents. `aws:PrincipalOrgID` is the organization of the account that makes the call. If the platform account is not in that organization, the condition is false on every call and each assume fails. In every other case leave it out.

**What it does.** It adds to the external id and never replaces it. The statement requires both conditions:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": {
        "AWS": [
          "arn:aws:iam::<CITADEL_ACCOUNT_ID>:role/<HOP_ROLE_1>",
          "arn:aws:iam::<CITADEL_ACCOUNT_ID>:role/<HOP_ROLE_2>"
        ]
      },
      "Action": "sts:AssumeRole",
      "Condition": {
        "StringEquals": {
          "sts:ExternalId": "<ORGANISATION_EXTERNAL_ID>",
          "aws:PrincipalOrgID": "<AWS_ORGANIZATION_ID>"
        }
      }
    }
  ]
}
```

The id is the customer's AWS Organizations id: `o-` followed by 10 to 32 lower-case letters or digits (`aws organizations describe-organization` shows it). The builder refuses any other value with an error and does not drop it, so a wildcard, an ARN, an upper-case id or an organizational unit id never produces a policy without the condition. The trust-policy inspection (see below) still passes a policy that carries the extra condition. Of the condition keys it reads only `sts:ExternalId`, so it neither requires nor judges `aws:PrincipalOrgID`.

**What is wired today.** The builder takes the id as the optional `principalOrgId` input. `Query.organizationTrustPolicy` does not pass one: the GraphQL schema has no argument for it and the organisation record stores no AWS organization id, so the policy the panel shows has only the external id condition. A customer in the case above adds the `aws:PrincipalOrgID` line to the copied policy by hand. A caller that wants the generated document to carry it needs the id from somewhere (a new argument or a stored attribute) and must pass it as `principalOrgId`.

### Recommended customer-side organisation policies

The trust policy decides whether the platform's principal may assume the role. These two policies are a second layer in the customer's own organization. They are recommendations, not something Citadel creates or checks.

**Service control policy (SCP).** An SCP limits the principals of the member accounts it applies to, and it never grants anything. Neither an SCP nor a resource control policy applies to the organization's management account, so keep the roles Citadel assumes in member accounts. Here it does two things for the customer's own accounts: it stops anyone except one administrator role from changing the Citadel roles or their trust policies, and it bounds what a Citadel role's session can do. An SCP on the accounts that hold these roles does not evaluate the platform principal's `sts:AssumeRole` call, because an SCP limits only principals of the accounts it applies to. Only when the platform account is itself a member of your organization can an SCP that applies to it evaluate that call. That call is decided by the role's trust policy, and, where the customer uses resource control policies, by the policy below.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "ProtectCitadelRoles",
      "Effect": "Deny",
      "Action": [
        "iam:UpdateAssumeRolePolicy",
        "iam:UpdateRole",
        "iam:PutRolePolicy",
        "iam:DeleteRolePolicy",
        "iam:AttachRolePolicy",
        "iam:DetachRolePolicy",
        "iam:PutRolePermissionsBoundary",
        "iam:DeleteRolePermissionsBoundary",
        "iam:DeleteRole",
        "iam:TagRole",
        "iam:UntagRole",
        "iam:UpdateRoleDescription"
      ],
      "Resource": "arn:aws:iam::*:role/<CUSTOMER_ROLE_NAME_PREFIX>*",
      "Condition": {
        "ArnNotLike": { "aws:PrincipalArn": "arn:aws:iam::*:role/<IAM_ADMIN_ROLE_NAME>" }
      }
    },
    {
      "Sid": "BoundCitadelSessions",
      "Effect": "Deny",
      "Action": [
        "iam:Accept*",
        "iam:Add*",
        "iam:Associate*",
        "iam:Attach*",
        "iam:Change*",
        "iam:Create*",
        "iam:Deactivate*",
        "iam:Delete*",
        "iam:Detach*",
        "iam:Disable*",
        "iam:Disassociate*",
        "iam:Enable*",
        "iam:Pass*",
        "iam:Put*",
        "iam:Reject*",
        "iam:Remove*",
        "iam:Reset*",
        "iam:Resync*",
        "iam:Send*",
        "iam:Set*",
        "iam:Tag*",
        "iam:Untag*",
        "iam:Update*",
        "iam:Upload*",
        "organizations:*",
        "account:*"
      ],
      "Resource": "*",
      "Condition": {
        "ArnLike": { "aws:PrincipalArn": "arn:aws:iam::*:role/<CUSTOMER_ROLE_NAME_PREFIX>*" }
      }
    }
  ]
}
```

- `ProtectCitadelRoles` denies changing, deleting or re-trusting a role that matches the prefix, for every principal except `<IAM_ADMIN_ROLE_NAME>`. Without it, anyone who can edit IAM in the account can widen the trust policy or remove the external id condition. It does not protect a customer managed policy attached to the role: that policy is changed with `iam:CreatePolicyVersion` and `iam:SetDefaultPolicyVersion` on the policy. Give these roles inline policies or AWS managed policies only.
- `BoundCitadelSessions` denies every IAM action except reads, including `iam:PassRole` and `iam:PassWorkloadIdentityTemplate`, and every Organizations and Account action, to a session of a role that matches the prefix, whatever the role's own permission policy says. Its `iam:` entries cover the verb of every non-read IAM action in the IAM Service Authorization Reference as of December 2026; an IAM action added later under a new verb is not denied until you add it.
- It leaves alone IAM reads (`iam:Get*`, `iam:List*`, `iam:Generate*`, `iam:Simulate*`), which the analysis role needs for the trust-path inspection, `sts:AssumeRole`, which the second hop of a cross-account import invoke and of a data store makes from the customer role's session, and every other service.
- It does not stop the platform principal from assuming the role, and it does not cover a role whose name does not match the prefix.

**Resource control policy (RCP).** Customers who use resource control policies can add a deny on the role itself. A resource control policy is evaluated on the resource side, so it also applies to a caller from another account, which a service control policy does not. Check that your partition supports `sts:AssumeRole` in resource control policies before you attach it, and test it on one account first.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "OnlyTheOrganizationAndCitadelMayAssumeCitadelRoles",
      "Effect": "Deny",
      "Principal": "*",
      "Action": "sts:AssumeRole",
      "Resource": "arn:aws:iam::*:role/<CUSTOMER_ROLE_NAME_PREFIX>*",
      "Condition": {
        "StringNotEquals": {
          "aws:PrincipalOrgID": "<AWS_ORGANIZATION_ID>",
          "aws:PrincipalAccount": "<CITADEL_ACCOUNT_ID>"
        },
        "BoolIfExists": { "aws:PrincipalIsAWSService": "false" }
      }
    }
  ]
}
```

- It denies `sts:AssumeRole` on the matching roles to any caller that is outside the customer's organization and is not the Citadel platform account. Both `StringNotEquals` keys must hold, so a caller from the organization or from the platform account is not denied by it.
- It leaves alone calls by AWS services, other actions on the role, and roles that do not match the prefix. It does not replace the trust policy: a caller it lets through still needs the trust policy and the external id.
- Unlike the `aws:PrincipalOrgID` trust condition, it keeps working when the platform account is outside the organization, because it names the platform account.

**Role names.** Citadel does not fix the names of the roles you give it. `crossAccountRoleArn`, `analysisRoleArn`, `invocationRoleArn` and `discoveryRoleArn` accept any IAM role ARN in the customer account (the import wizard's placeholders are `<read-only-discovery-role>`, `<read-only-analysis-role>` and `<invoke-role>`), so the code has no name pattern for them. The policies above use `<CUSTOMER_ROLE_NAME_PREFIX>`: pick one prefix, name every role you give Citadel with it, and put it in both policies. The code does fix one name in your account. A cross-account invoke of an imported agent assumes the invoke role, then, from that role's session, `citadel-agent-<invoke role name>` in the agent's account (`invocation.account`, else the invoke role's account), and invokes the agent with that second role's credentials (`vendImportCredentials` in `backend/src/adapters/agent-source/invoke-support.ts`, `PolicyManager.assumeScopedRole` with the `agent` scope). The prefix pattern does not match that role. To cover it, add `arn:aws:iam::<ACCOUNT_ID>:role/citadel-agent-<INVOKE_ROLE_NAME>`, with the id of the account that holds it rather than `*`, to the `Resource` of `ProtectCitadelRoles`, the `aws:PrincipalArn` condition of `BoundCitadelSessions` and the `Resource` of the RCP. A role with an IAM path (`role/team/name`) matches only when the pattern includes the path. Choose a prefix that does not start with `citadel-`. When the platform account is a member of your organization, an SCP attached to the root or to the platform account's OU applies to the platform account too, and a `citadel-` prefix would then match Citadel's own roles, such as `citadel-ds-*` and `citadel-agent-*`, and deny the IAM calls that create and update them. In the AWS GovCloud (US) or China partitions, replace `arn:aws:` with `arn:aws-us-gov:` or `arn:aws-cn:` in every ARN of both policies; otherwise they match no role and deny nothing.

### Trust-policy inspection before a cross-account assume

A successful assume does not show that the customer role is safe to name. The `Null sts:ExternalId` condition on Citadel's own grant forces an external id to be sent, but not what it is, so a customer role whose trust policy has no `sts:ExternalId` condition accepts any id, and any tenant who names that role reaches it. A role that trusts the platform account root is reachable from every role in the platform account, not only the hop roles.

Before a cross-account hop assumes a role, Citadel reads that role's trust policy (`utils/cross-account-trust-guard.ts`) and refuses it when:

| Finding | Meaning |
|---|---|
| `no-externalid-condition` | a statement that lets the platform assume the role has no `sts:ExternalId` condition |
| `externalid-mismatch` | the condition does not accept the id Citadel presents (the organisation's id) |
| `trusts-account-root` | a statement trusts the platform account root (or `*`) instead of the published hop roles |
| `analysis-role-missing`, `analysis-role-account-mismatch`, `role-not-found`, `role-arn-mismatch`, `trust-policy-unreadable`, `inspection-failed` | the policy could not be read, so it could not be shown safe |

The trust policy that `Query.organizationTrustPolicy` returns passes this check. A statement for the customer's own principals is ignored. `StringEquals` may list several ids (the overlap period); a `StringLike` value counts only when it is the exact id, never a wildcard.

**Where it runs.**

| Hop | How the policy is read |
|---|---|
| `import-invoke`, `import-test` (the invoke role, `invocation.roleArn`) | through `invocation.analysisRoleArn` (`invocationAnalysisRoleArn` on `TestImportedAgentInput`), a read-only role in the same account; checked inside `PolicyManager.assumeScopedRole` before the first STS call |
| `import-attest` (the analysis role itself) | the role's own trust policy is read with the credentials its assume returned, before they read the invoke role |
| `import-discover`, `import-describe`, `import-propose` (the discovery role) | the same: the role's own trust policy, read right after its assume and before the scan or describe uses the credentials |
| `datastore` | through `config.analysisRoleArn` (same account as `config.crossAccountRoleArn`); see [Datastores](DATASTORES_INTEGRATIONS.md#cross-account-roles-and-the-organisation-external-id) |

An analysis role is itself assumed cross-account, so its own trust policy is checked first with the same rules, and the ARN IAM returns for the role it resolved by name must equal the recorded ARN. A role that checks itself needs `iam:GetRole` on its own ARN.

**Enforcement follows the governance mode** (the deployment parameter, tightened by the organisation's override):

| Mode | Unsafe or uninspectable role |
|---|---|
| `strict` | refused with `Cross-account role <arn> was refused (<findings>)...`; nothing else is assumed or called |
| `shadow`, `permissive` | allowed; logged and counted as `CrossAccountTrustWouldBlock` |

An unreadable mode reads as `strict`. A verdict (and an allowlist read) is reused for 60 seconds per organisation, role and analysis role.

**Metrics** (namespace `Citadel/Authz`, dimension `Hop`): `CrossAccountTrustRefused` (strict refusal), `CrossAccountTrustWouldBlock` (shadow or permissive; the property `mode` says which), `CrossAccountTrustAllowlisted`. The finding codes and role ARNs are log properties, never dimensions. Watch `CrossAccountTrustWouldBlock` during shadow to find the customer roles that need their trust policy fixed or an analysis role added before the flip to strict.

**Allowlist.** An administrator can register exact role ARNs for an organisation with `Mutation.setOrganizationTrustedRoleArns(orgId: ID!, roleArns: [String!]!)`. Each entry is a full IAM role ARN, `arn:<partition>:iam::<12-digit account>:role/<path and name>`, with no wildcard; a bare account id, the account root, another service or a wildcard is rejected before any write. The mutation replaces the whole list (an empty list clears it), accepts up to 50 ARNs, is admin-only (the same gate as `setOrganizationEnforcementMode`) and writes a governance-ledger row (scope `org-trusted-accounts`, keyed by the organisation name). The list is stored on the organisation row as `trustedCrossAccountRoleArns` and `listOrganizations` returns it to admins. The guard exempts a target only when its full role ARN is on the organisation's list, and each use is counted. A role registered in an account does not exempt another role in that account, including a role created later. Registering a role does not show that it is safe; use it for roles the organisation owns.

**Account entries no longer exempt anything.** Until CIT-651 the allowlist held 12-digit account ids (`Mutation.setOrganizationTrustedAccounts`, stored as `trustedCrossAccountIds`), and a listed account skipped the inspection for every role in it. The guard now ignores stored account entries. For an organisation that still stores some, each evaluation logs one warning (`cross-account-trust-guard: stored account entries ignored`) with the organisation and the count of ignored entries, never the ids. `setOrganizationTrustedAccounts` stays in the schema and rejects every call with a message that names `setOrganizationTrustedRoleArns`; `Organization.trustedCrossAccountIds` stays readable to admins so the entries can be re-entered.

**At deploy.** Roles in previously listed accounts are inspected again. Under `strict`, an unsafe imported-agent role (no `sts:ExternalId` condition equal to the organisation's id, trusting the account root, or unreadable) is refused until its trust policy is fixed or the role is registered by ARN. A cross-account data store is different: the data store resolver cannot assume the analysis role ([Datastores](DATASTORES_INTEGRATIONS.md#cross-account-roles-and-the-organisation-external-id)), so under `strict` a data store whose `config.crossAccountRoleArn` is in a previously listed account is refused from the deploy until that ARN is registered, even when its trust policy is safe. Registering needs `setOrganizationTrustedRoleArns` or the Trusted Roles panel, which ship with this change, so it is possible only after the deploy; until then the listed roles are refused under `strict`. Trust-policy fixes can be made before the deploy. Under `shadow` and `permissive` a role proceeds and is counted as `CrossAccountTrustWouldBlock`. To find the roles to re-enter, run the read-only scan before the deploy (it changes nothing):

```bash
npm run organizations:scan-trusted-accounts -- --env <env> --registry-id <id> --region <region>
```

For each organisation that stores account entries it lists the accounts and the role ARNs its data stores (`config.crossAccountRoleArn` only; the guard never decides on a data store's analysis role) and imported agents (`invocation.roleArn`, `invocation.analysisRoleArn`) use in them. Register the roles you want exempt right after the deploy; for an imported agent you can instead fix the role's trust policy. A discovery role is typed in at import time and is not stored, so the scan cannot list it. See `backend/scripts/README.md`.

**Managing the allowlist in the UI.** In Team, Manage Organizations, each organisation has a Trusted Roles panel beside the External ID and Enforcement Mode controls. An admin sees the registered role ARNs, adds one (the panel checks the ARN shape and refuses wildcards) and removes one, and each change asks for confirmation before it calls `setOrganizationTrustedRoleArns`. Stored account entries show in the panel as no longer in effect, with the instruction to register role ARNs instead; they cannot be edited there. The panel sends the whole list, so two admins editing at once overwrite each other's change; the last write wins. The panel has a read-only state for the architect role, but `listOrganizations` returns the lists to admins only and the Manage Organizations button is admin-only, so an architect does not reach the panel today.

**Prerequisites.** In `strict`, a cross-account role is refused unless Citadel can read its trust policy, so each customer account needs a read-only analysis role (IAM read actions, `iam:GetRole` at minimum, and on itself) whose own trust policy follows the organisation trust policy above, and `invocation.analysisRoleArn` must name it. The invoke Lambdas read the enforcement mode from SSM (`/citadel/governance/enforce/<env>`); the invoke handler (`agent-message-handler`) has that read since this change.

## Invocation Dispatch

The generalization is small but load-bearing, and it shipped: `agent-message-handler` (`backend/src/lambda/agent-message-handler.ts`) no longer assumes the runtime pointer is `{ agentRuntimeArn }`. When the `IMPORT_ENABLED` flag is on, `REGISTRY_ID` is configured, and the resolved Registry record carries an `invocation` block, it routes through `dispatchImportedInvocation`: it reads `invocation.protocol`, resolves the per-protocol adapter from `buildDefaultAgentSourceRegistry()`, invokes, **sanitizes the untrusted response** (`sanitizeUntrustedAgentOutput`), and stores + publishes exactly as the legacy path does. A record with no `invocation` block (or the flag off / no `REGISTRY_ID` / a Registry read error) falls back to the **unchanged** SSM → `InvokeAgentRuntimeCommand` path. An explicit but unregistered protocol throws `UnknownProtocolError` rather than silently falling back — so only the five adapters wired in `registry-factory.ts` (`AGENTCORE_RUNTIME`, `BEDROCK_AGENT`, `LAMBDA_INVOKE`, `HTTP_ENDPOINT`, `MCP`) can be dispatched; `A2A` / `STEP_FUNCTIONS` / `SAGEMAKER_ENDPOINT` / `SQS_ASYNC` resolve to `UnknownProtocolError` (Deferred).

Cross-account invoke is wired (`resolveImportRegistry`): when `invocation.roleArn` resolves to a different account than `ACCOUNT_ID` (`isCrossAccountRoleArn`), the handler assumes that operator-supplied invoke role via `vendImportCredentials` (PolicyManager scoped-role assume, `externalId`-gated) and builds the AWS-native adapters with the assumed credentials. A failed cross-account assume **throws** — it never silently falls back to the handler's own identity (which would invoke with the wrong account's credentials).

```
DIAGRAM 4 — Invocation dispatch (generalized agent-message-handler, as-built)

 EventBridge: message.sent_to_agent
        │
        ▼
 resolve Registry record ──▶ read invocation.protocol
        │
        ▼
 switch (invocation.protocol) {
   ┌───────────────────────┬──────────────────────────────────────────────┐
   │ AGENTCORE_RUNTIME ──▶ │ InvokeAgentRuntime          (Today path)     │
   │ BEDROCK_AGENT     ──▶ │ InvokeAgent / InvokeFlow                     │
   │ LAMBDA_INVOKE     ──▶ │ Invoke (RequestResponse | Event)             │
   │ HTTP_ENDPOINT     ──▶ │ signed HTTPS (SignatureV4)                   │
   │ MCP               ──▶ │ tools/call (JSON-RPC)                        │
   │ A2A / STEP_FUNCTIONS / SAGEMAKER_ENDPOINT / SQS_ASYNC:               │
   │   (no adapter)    ──▶ │ UnknownProtocolError              (Deferred) │
   └───────────────────────┴──────────────────────────────────────────────┘
 }
        │
        ▼
 normalize response ──▶ store in Conversations table ──▶ AppSync subscription

 ASYNC PATH (mode = async_callback):
   dispatch ──▶ (no inline response) ... later ...
   EventBridge / SQS / WebSocket completion ──▶ store ──▶ AppSync subscription
```

Sync vs async. `mode: sync` returns a response inline: the dispatcher invokes, normalizes, stores, and fans out in one pass. `mode: async_callback` invokes and returns immediately; completion arrives later over EventBridge, SQS, or a WebSocket callback, at which point the handler stores the response and fans out. The async path is not new — it is the same flow Citadel already uses for worker completions. Express Step Functions and synchronous Lambda use `sync`; Standard Step Functions, Event-mode Lambda, and durable/long-running agents use `async_callback`.

Response normalization is also a trust boundary. Every protocol returns a different envelope. The dispatcher normalizes to `NormalizedAgentResponse`, and because the payload originates outside Citadel, it is sanitized for prompt-injection content before it re-enters orchestration (see [Security and Governance](#security-and-governance)).

## Security and Governance

Import widens Citadel's trust surface to infrastructure it does not own. Security is layered accordingly.

Identity and credentials:

- Discovery role: read-only describe/list, the minimum to enumerate and introspect. Never write, never invoke.
- Per-agent invoke role: vended by PolicyManager, scoped to exactly one target ARN. Imported agents do not share an invoke role.
- Cross-account: `AssumeRole` plus an external ID to defeat the confused-deputy problem. `PolicyManager.assumeScopedRole` refuses any hop whose target role is in a different account than the calling identity unless a non-blank external ID is supplied; in-account hops are unchanged.
- External ID: Citadel mints one STS external id per organisation (192 bits, `crypto.randomBytes(24)`, base64url) and presents it on every cross-account role hop made for that organisation. A tenant cannot choose it, so one tenant cannot name another tenant's role plus a guessable id and have Citadel assume it. The id is stored once, in the organisations table (`EXTERNAL_ID#<organisation name>`, written once with a conditional put), and is read at hop time from the record's organisation. The GraphQL inputs take no external id: `ImportAgentInput.invocationExternalId` and `TestImportedAgentInput.invocationExternalId` were removed with the discovery arguments (CIT-504), and a client that still sends one gets a GraphQL validation error. New imports store no id: `importAgent` rejects an `invocation.externalId` smuggled into the manifest's nested `invocation` block (AWSJSON, which the schema does not validate) with `external id is minted by the platform`, and `invocation.externalIdRef` is not written. See [Organisation external id](#organisation-external-id).
- Secrets: API keys, OAuth client secrets, and bearer tokens live in Secrets Manager and are referenced by `secretRef`. They never enter the descriptor record. A caller never names a reference: `importAgent`, `testImportedAgent` and `probeAgentCandidate` have no `invocationSecretRef` input and refuse one (`invocationSecretRef is not accepted: submit invocationSecret instead`), so the only way to attach a secret is the raw `invocationSecret`, which the server stores under a new reference for a new record. The record's `config` omits `invocation.auth.secretRef`; the invoke and gateway-publish paths read it from the record on the server.

Governance (as-built). Every import is recorded and gated through the existing governance engine:

- ADR: a **system-generated** ADR (author `system:agent-import`, keyed to the synthetic global project `citadel-imports-global`) is recorded on every record-creating import; its id is stamped into `governanceAttestation.adrId`. Best-effort — an ADR-write failure never fails the import.
- Authority unit: `grantFabricatorAuthority` grants one authority unit per imported record (best-effort, idempotent).
- Attestation: import stamps `governanceAttestation = { status:'pending', enforcementMode, authorityRequested, requestedAt }`; the admin/architect `attestAgentImport` mutation advances it to `attested` (recording `attestedBy`/`attestedAt`).
- Mode-aware activation gate: at the DRAFT→APPROVED transition of an imported, not-yet-attested record, `enforceImportActivationGate` runs. `strict` throws before the APPROVED write; `shadow`/`permissive` emit an `agent.import.activation_gate` "would-block" event and proceed. The governance flag fails open to `permissive`.
- Dispatch gate: `agent-message-handler` applies the same gate when it invokes an imported agent (`backend/src/utils/import-activation-gate.ts`, `assertImportedAgentDispatchable`), after the organisation check and before any credential is vended. The Registry record must be `APPROVED`; a `DRAFT`, `PENDING_APPROVAL`, `REJECTED` or `DEPRECATED` record, or one with no status, is refused in every enforcement mode with a message naming the agent and its status. For an `APPROVED` record with a `pending` attestation, `strict` refuses and `shadow`/`permissive` proceed and count the call in `ImportedAgentDispatchWouldBlock`. Every refusal is counted in `ImportedAgentDispatchRefused` (dimension `Reason`: `not_approved` or `attestation_pending`) in the `Citadel/Intake` namespace, and the user sees the reason as the agent's reply. Legacy (non-imported) agents have no `invocation` block and never reach the gate.
- Lazy IAM trust-path attestation: when an imported, pending record with an `invocation.roleArn` is activated, `computeTrustPath` introspects that role and the result decides whether activation auto-attests (`attestedBy:'system:trust-path'`) in the same request. The decision rests on the role's real IAM policies, not on the manifest alone: see [IAM-backed trust-path attestation](#iam-backed-trust-path-attestation). A **cross-account** role is introspected via the operator-supplied read-only `analysisRoleArn` (externalId-gated, `assumeAnalysisRoleClient`); without one, a manual-attestation finding is recorded and the record stays `pending`.

#### IAM-backed trust-path attestation

On activation Citadel reads the agent's execution role (`invocation.roleArn`) and derives what it can really do, then compares that with what the manifest claims.

What is read (read-only, all under the identity that inspects the role):

1. `iam:GetRole`: the trust policy.
2. `iam:ListRolePolicies` and `iam:GetRolePolicy`: every inline policy.
3. `iam:ListAttachedRolePolicies`, `iam:GetPolicy` and `iam:GetPolicyVersion`: the default version of every attached managed policy (including AWS-managed ones such as `arn:aws:iam::aws:policy/...`).

The effective Allow actions and resources are summarised and stored on `governanceAttestation.trustPath.effective` (capped at 100 entries each). `Deny` statements are recorded but never subtracted, and `NotAction` / `NotResource` in an Allow count as `*`, so the summary can only over-report access.

Manifest claims. The manifest may carry `iamPermissions: { actions: string[], resources: string[] }` (IAM-style `*` and `?` wildcards, case-insensitive for actions). With claims, every effective action and resource must be covered by a claim, otherwise the discrepancy is `undeclared-action: <x>` or `undeclared-resource: <x>`. Without claims, the implied claim is least privilege: an effective `*`, `<service>:*` or Resource `*` is reported as `over-broad-action` / `over-broad-resource`.

Outcome, by governance enforcement mode (the same `/citadel/governance/enforce/{env}` flag that drives the activation gate):

| IAM inspection | `shadow` / `permissive` | `strict` |
|---|---|---|
| Policies match the claims | Auto-attest, `attestedFrom: 'iam'` | Auto-attest, `attestedFrom: 'iam'` |
| Policies disagree with the claims | Log a warning, emit the `TrustPathAttestMismatch` metric (namespace `Citadel/Resolvers`, dimensions `Environment`, `Mode`), keep the existing outcome: auto-attest with `attestedFrom: 'manifest'` | Emit the metric, refuse the auto-attest, record `attest-refused`; the record stays `pending` and needs `attestAgentImport` |
| Role unreadable (missing IAM permission, IAM error, role not found) | No attestation, finding `iam-inspection-denied` / `iam-inspection-failed` / `role-not-found` | Same |

`governanceAttestation.attestedFrom` is `'iam'` when the policies matched and `'manifest'` when the attestation went through despite a mismatch (it then rests on the operator's claims). The full list is in `trustPath.discrepancies`. Alarm on `TrustPathAttestMismatch` during the shadow period before moving the flag to `strict`.

IAM permissions required by the inspecting identity:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": [
        "iam:GetRole",
        "iam:ListRolePolicies",
        "iam:GetRolePolicy",
        "iam:ListAttachedRolePolicies"
      ],
      "Resource": "arn:aws:iam::<target-account>:role/<agent-execution-role>"
    },
    {
      "Effect": "Allow",
      "Action": ["iam:GetPolicy", "iam:GetPolicyVersion"],
      "Resource": [
        "arn:aws:iam::<target-account>:policy/*",
        "arn:aws:iam::aws:policy/*"
      ]
    }
  ]
}
```

- Same-account roles are read by the platform's `agent-config-resolver` role, which already holds these actions (see `backend/lib/backend-stack.ts`, including the `aws:policy/*` read).
- Cross-account roles are read through the operator-supplied `analysisRoleArn`. That role must trust Citadel with the external ID and **must carry the permissions above**. If it lacks any of them the inspection fails with a message naming the missing action (for example `not allowed iam:ListAttachedRolePolicies`), nothing is attested, and the record stays `pending` for manual attestation.
- The attestation is bound to the invoke-role ARN recorded on the import record (`invocation.roleArn`). IAM looks a role up by name inside the account the client runs in, so the check refuses when `analysisRoleArn` is in a different account than that ARN (`analysis-account-mismatch`, no STS call) and when the ARN IAM returns for the role differs from the recorded one (`role-arn-mismatch`, no policy is read). Both ARNs are stored on `governanceAttestation.trustPath` as `roleArnCompared` and `resolvedRoleArn`. This applies to every invoke protocol, since the role comes from `invocation.roleArn`.
- Scope the analysis role's `Resource` to the agent execution role, not `*`, and grant no write action.

(Interrogation rounds and composition contracts remain project-keyed governance artefacts and are not part of the import path; an import is governed via the ADR + authority unit + attestation + activation gate above.)

Enforcement posture. Imported agents are external and less trusted. They start in permissive or shadow enforcement and graduate to strict only after attestation. Progressive enforcement (permissive to shadow to strict) and grandfathering already exist in the governance engine.

Untrusted output. A foreign agent's response is an external input. It crosses a prompt-injection boundary. The dispatcher sanitizes the normalized response before it re-enters orchestration. Instructions embedded in a foreign agent's output are data, not commands.

Network reachability is the largest hidden cost, and it is handled honestly. The `probeImportReachability` mutation (backed by `backend/src/utils/reachability-probe.ts`) issues a bounded (AbortController, 5s default), unauthenticated `GET` from the non-VPC import Lambda and classifies the endpoint as `reachable` (any HTTP response from a public host), `unreachable` (network error/timeout on a public host), `unverifiable_private` (an RFC1918 / loopback / link-local / `internal-*.elb.amazonaws.com` / `.internal`/`.local` host — **not** a false `unreachable`), or `no_endpoint`. The probe never reads the response body and persists only `customMetadata.reachability`, leaving the record DRAFT. A VPC-attached prober Lambda (PrivateLink / security-group aware) for private and cross-account targets is **Deferred**.

## Substrate Deep-Dives

### AgentCore Runtime

- Discovery: `bedrock-agentcore-control` `ListAgentRuntimes`, `ListAgentRuntimeEndpoints`; Registry `ListRegistryRecords`.
- Capability source: Tier 0 — the Registry manifest may already be present.
- Invocation: `AGENTCORE_RUNTIME` via `bedrock-agentcore` `InvokeAgentRuntime`. This is the path already wired in `agent-message-handler`.
- Gotchas: an AgentCore agent imported from another account is still external — `ownership = 'external'` applies even though the substrate is the same one Citadel uses natively.
- Invoke identity: see [Invoke identity (AgentCore runtimes, Lambda functions, Bedrock agents)](#invoke-identity-agentcore-runtimes-lambda-functions-bedrock-agents). `invocation.target` must be a runtime ARN (`arn:<partition>:bedrock-agentcore:<region>:<account>:runtime/<id>`).

### Bedrock Agents (classic)

- Discovery: `bedrock-agent` `ListAgents`, `ListAgentAliases`, `ListAgentActionGroups`, `ListAgentKnowledgeBases`.
- Capability source: Tier 0 — action-group OpenAPI/function schemas plus the agent's instructions.
- Invocation: `BEDROCK_AGENT` via `bedrock-agent-runtime` `InvokeAgent` (or `InvokeFlow`).
- Gotchas: import the ALIAS, not the draft — the draft is mutable and unversioned. Bedrock Agents are workflow-like: they orchestrate action groups and knowledge bases. Citadel imports the agent as a unit; it does not re-fabricate the action groups.
- Invoke identity: see [Invoke identity (AgentCore runtimes, Lambda functions, Bedrock agents)](#invoke-identity-agentcore-runtimes-lambda-functions-bedrock-agents). `invocation.target` must be the `<agentId>/<agentAliasId>` handle; it carries no account, so the account and region the record claims (`invocation.account`/`region`, `origin.account`/`region`, an alias ARN in `origin.sourceArn`) are checked against the invoke role or the platform account.

### Lambda and variants

- Discovery: `lambda` `ListFunctions`, `GetFunctionConfiguration`, `ListTags`, `GetPolicy`, `ListFunctionUrlConfigs`, `ListEventSourceMappings`.
- Capability source: Tier 1 — env vars, tags, description, resource policy, event-source mappings, Function URL. Tier 3 when the contract is opaque.
- Invocation: `LAMBDA_INVOKE` via `lambda` `Invoke` (RequestResponse = sync, Event = async), gated by SigV4 plus the function's resource policy.
- Gotchas: standard, managed, durable/long-running, and Firecracker microVM Lambdas all collapse to "invoke a function ARN". The only modeling difference is timeout and statefulness, which selects `sync` vs `async_callback`. A long-running Lambda must be imported as `async_callback` or invocations will time out.
- Invoke identity: see [Invoke identity (AgentCore runtimes, Lambda functions, Bedrock agents)](#invoke-identity-agentcore-runtimes-lambda-functions-bedrock-agents). `invocation.target` must be a full function ARN (`arn:<partition>:lambda:<region>:<account>:function:<name>`); a bare function name or partial ARN names no account and is refused at import.

### ECS

- Discovery: `ecs` `ListClusters`, `ListServices`, `DescribeServices`, `DescribeTaskDefinition`; ELBv2 plus Cloud Map/Service Connect to resolve the endpoint.
- Capability source: Tier 1 (task def: image, ports, env) then Tier 2/3.
- Invocation: `HTTP_ENDPOINT` to the resolved load-balancer or service-discovery endpoint.
- Gotchas: endpoint resolution is non-trivial and reachability is frequently private. Phase 2.

### EKS

- Discovery: `eks` `ListClusters`, `DescribeCluster`, then the k8s API (Services/Ingress) via an access entry, or ALB-Ingress/Cloud Map.
- Capability source: Tier 1 (pod/service spec) then Tier 2/3.
- Invocation: `HTTP_ENDPOINT` to the ingress or service endpoint.
- Gotchas: highest friction. Requires k8s API access in addition to AWS APIs. Phase 2.

### EC2

- Discovery: `ec2` `DescribeInstances` by tag; endpoint via an ALB or the private IP.
- Capability source: Tier 3 dominates — EC2 agents rarely publish a contract.
- Invocation: `HTTP_ENDPOINT`.
- Gotchas: reachability is the hard part. A private instance needs the VPC-attached prober. Treat EC2 as the canonical opaque case.

### Invoke identity (AgentCore runtimes, Lambda functions, Bedrock agents)

An imported `AGENTCORE_RUNTIME`, `LAMBDA_INVOKE` or `BEDROCK_AGENT` agent is never reached as the platform on a tenant's say-so. One rule covers all three (`utils/import-invoke-identity.ts`; the descriptor rules live in `validateImportInvokeIdentity`, `lambda/agent-config-resolver.ts`). `importAgent` applies it:

- A non-admin must supply a cross-account `invocationRoleArn` whose account equals the target's account. The target's region must equal the role ARN's region when it carries one (IAM role ARNs normally do not) or the deployment region.
- An admin may import a target in the platform account (`ACCOUNT_ID`) without a role. That import, and only that one, stamps `invocation.platformTargetApproval` (`target`, `approvedBy`, `approvedAt`) on the record. The marker is server-stamped: a client-supplied one is rejected, a replace re-derives it, and the admin `testImportedAgent` / `probeAgentCandidate` paths stamp it on their transient descriptor.
- At invoke time the adapter uses vended invoke-role credentials, or, for an approved platform-account target, the credentials of that record's own `citadel-imp-<recordId>` role (see below), and otherwise refuses.

**Per-import invoke role (CIT-218).** The import resolver holds no invoke action: no `lambda:InvokeFunction`, `execute-api:Invoke`, `bedrock-agentcore:InvokeAgentRuntime` or `bedrock:InvokeAgent`, and no account-wide wildcard for any of them. The agent message handler holds no `lambda:InvokeFunction`, `execute-api:Invoke` or `bedrock:InvokeAgent` either. It keeps `bedrock-agentcore:InvokeAgentRuntime` on `runtime/*` of this account for the platform's own agents (`backend-stack.ts`), and that grant is not part of this change. An approved platform-account import is invoked under a role of its own (`utils/import-invoke-role.ts`, PolicyManager scope `import`):

- **Minted with the record.** `importAgent` creates `citadel-imp-<recordId>` right after it writes the record (create, copy and replace; a link writes nothing). The one inline statement is the invoke action for the protocol on exactly the approved target, rebuilt from the parsed ARN: the runtime and its endpoints, the function and its versions and aliases, or the agent alias. A wildcard, another account or another partition gets no role. The role sits under the import permissions boundary, which allows only those three actions in this account and denies every resource tagged `Project=Citadel`, so an import can never reach the platform's own functions, runtimes or agents. If the role cannot be made, the new record is removed again and the import fails; a replace changes the role first and puts the old one back if the write fails.
- **Trust.** The role trusts the import resolver and the message handler, and no agent role. The handler's role ARN reaches the resolver as `IMPORT_INVOKE_TRUSTED_ROLE_ARNS`.
- **Used at invoke time.** The message handler assumes the role of the record and builds the adapter with those credentials. A failed assume fails the invoke; it never falls back to the handler's identity. `testImportedAgent` and `probeAgentCandidate` of an admin-approved platform target mint a short-lived `citadel-imp-t-<uuid>` role for that one call and delete it afterwards (a probe's describe still runs under the resolver's identity, and only its dry-run uses the role). Allow a few seconds more for these two calls: the role has to exist before it can be assumed.
- **Removed with the record.** `deleteAgentConfig` deletes the role (policy, then role) before it deletes the record; a failure keeps the record so the delete can be repeated.
- **Not covered.** `HTTP_ENDPOINT`, `MCP` and the other protocols have no AWS invoke role. A legacy record (no marker) in the `IMPORT_INVOKE_LEGACY_CUTOFF` grace window runs under the message handler's own identity. For `AGENTCORE_RUNTIME` that identity still holds `bedrock-agentcore:InvokeAgentRuntime` on `runtime/*` of this account, so such a record can reach any runtime of the account until the cutoff passes. A legacy `LAMBDA_INVOKE` or `BEDROCK_AGENT` record reaches nothing, because the handler has no grant for those protocols. Re-import legacy records.

**Imports that exist today.** A record imported before this change has the marker but no role, and it fails to invoke until it has one. `backend/scripts/mint-import-invoke-roles.ts` makes the missing roles. It is a dry run by default (reads the Registry one record at a time and IAM, writes nothing; a record it cannot read stops it with exit code 1 before any IAM call), idempotent, never deletes a role and never changes an existing role's trust; it writes the one-statement policy again of an existing role whose policy differs, and lists `citadel-imp-*` roles that no record needs. An operator runs it after the deploy: dry run first, then one canary with `--record-id <id> --apply`, then `--apply`. See [POLICY_MANAGER.md](POLICY_MANAGER.md#import-invoke-roles-cit-218) and [backend/scripts/README.md](../backend/scripts/README.md#mint-import-invoke-roles-cit-218-cit-824).

**Legacy records.** A record imported before the marker has neither vended credentials nor a marker. **Citadel refuses its invoke by default** and says to re-import: the platform identity is used only with vended invoke-role credentials or a valid marker. The refusal applies whenever `IMPORT_INVOKE_LEGACY_CUTOFF` is unset, blank, unparseable or in the past. To let such records keep invoking for a limited time, opt into a grace period by setting `IMPORT_INVOKE_LEGACY_CUTOFF` to a future ISO date in `backend/.env` or the shell when you run `./deploy.sh`; `deploy.sh` passes it to the synth as `-c importInvokeLegacyCutoff=<date>`, and only when the variable is set. Until that date each use of a legacy record emits the `AgentCoreRuntimeLegacyPlatformInvoke` metric (namespace `Citadel/Authz`, dimension `Protocol`: `AGENTCORE_RUNTIME`, `LAMBDA_INVOKE` or `BEDROCK_AGENT`; the name predates the Lambda and Bedrock protocols and is kept so existing dashboards keep working); from that date the invoke is refused again. One cutoff covers all three protocols. The earlier names `AGENTCORE_RUNTIME_LEGACY_CUTOFF` and `-c agentcoreRuntimeLegacyCutoff` are still honoured when the new ones are blank or unset. A marker that is present but does not match the record's target is refused regardless of the cutoff. A value that is not an ISO date fails the deploy, and an unparseable value reaching the Lambda refuses with a warning. To migrate a record, re-import it: with an invoke role in the target's account, or, for a platform target, as an admin (an admin re-import with `onConflict: replace` rewrites the existing record in place and stamps the marker). There is no separate approve mutation for an already imported record.

**HTTP_ENDPOINT with SigV4.** An `HTTP_ENDPOINT` target whose auth mode is `SIGV4` needs a record-bound invoke role (`invocationRoleArn`), in the same account or another one. Citadel assumes that role through the import-invoke hop (with the organisation's external id for a cross-account role) and signs the request with the assumed credentials; it never signs with the platform role. Registration and attestation refuse a SIGV4 record without a role. An existing record that has none keeps the same `IMPORT_INVOKE_LEGACY_CUTOFF` window as the legacy records above: until the cutoff each invoke logs a warning and emits the `HttpSigv4LegacyPlatformInvoke` metric (namespace `Citadel/Authz`, dimension `Protocol`: `HTTP_ENDPOINT`), and after it the invoke is refused. API key, bearer and no-auth targets are unaffected.

### Other substrates

| Substrate | Discovery API | Capability source | Invocation protocol | Gotchas |
|-----------|---------------|-------------------|---------------------|---------|
| API Gateway | `apigateway` `GetRestApis` / `apigatewayv2` `GetApis` + `GetExport` | Tier 0 (OpenAPI export) | `HTTP_ENDPOINT` | Stage and authorizer config affect auth mode |
| Step Functions | `stepfunctions` `ListStateMachines` | Tier 1 (definition) | `STEP_FUNCTIONS` — `StartSyncExecution` (Express) / `StartExecution` (Standard) | Standard is async; model as `async_callback` |
| SageMaker | `sagemaker` `ListEndpoints` | Tier 2 (probe) | `SAGEMAKER_ENDPOINT` via `sagemaker-runtime` `InvokeEndpoint` | Payload contract is model-specific; lean on dry-run |
| App Runner | `apprunner` `ListServices` | Tier 1/2 | `HTTP_ENDPOINT` | Public or VPC-connector; reachability varies |
| External MCP | endpoint paste (existing integration type) | Tier 0 (`initialize` + `tools/list`) | `MCP` — JSON-RPC `tools/call` | Citadel already integrates MCP servers |
| A2A | endpoint paste; agent card | Tier 0 (`/.well-known/agent.json`) | `A2A` — `tasks/send` | Phase 3 federation target |

## End-to-End Walkthroughs

### Walkthrough 1: Import a Lambda agent (paste ARN, same account)

A same-account import without an invoke role needs the admin role: only an admin may approve a platform-account function (see [Invoke identity](#invoke-identity-agentcore-runtimes-lambda-functions-bedrock-agents)). An architect supplies a cross-account invoke role instead.

1. Operator opens the Import Wizard and pastes the function ARN.
2. The Lambda adapter `discover()` confirms the ARN, then `describe()` runs Tier 1: `GetFunctionConfiguration`, `ListTags`, `GetPolicy`, `ListFunctionUrlConfigs`. Env keys and tags hint at the contract.
3. The contract is opaque, so Tier 3 proposes an `inputSchema`/`outputSchema` from the description and a sample payload. Fields carry confidence scores.
4. Human review gate: the operator edits the proposed schema and accepts. Low-confidence fields are badged.
5. Configure invocation: protocol `LAMBDA_INVOKE`, `mode: sync`. PolicyManager vends a role scoped to the one function ARN. The operator runs a dry-run in `ToolTestingSandbox`; real I/O confirms the schema.
6. Register: `RegistryService.createResource('agent', ...)` writes a DRAFT record with `origin.ownership = 'external'`. `agent.import.registered` fires.
7. Governance attests (ADR, trust-path analysis). The operator activates, which submits the record for approval (PENDING_APPROVAL); registry auto-approval when configured, or an admin decision, moves it to APPROVED (active).

### Walkthrough 2: Import a Bedrock Agent (alias)

The same applies: an architect needs an invoke role in the agent's account; only an admin may import a platform-account agent without one.

1. Operator selects "scan account", choosing a role and region.
2. The Bedrock Agent adapter `discover()` runs `ListAgents` then `ListAgentAliases`. The wizard lists aliases, not drafts.
3. `describe()` runs Tier 0: `ListAgentActionGroups` and `ListAgentKnowledgeBases` yield action-group OpenAPI schemas and the agent's instructions — input/output schemas come for free, at high confidence.
4. Human review gate: minimal editing because Tier 0 is authoritative.
5. Configure invocation: protocol `BEDROCK_AGENT`, `mode: sync`. Scoped role targets the alias ARN. Dry-run via the sandbox.
6. Register DRAFT with `origin.sourceArn` set to the alias ARN. Conflict check dedupes on that ARN.
7. Governance attests; operator activates.

### Walkthrough 3: Account-wide sweep

1. Operator selects "scan account", supplies a cross-account role and external ID.
2. Discovery assumes the read-only role and calls `resourcegroupstaggingapi` `GetResources` filtered by `citadel:agent=true`, then per-substrate list APIs for tagged resources.
3. The wizard presents a multi-select list of discovered candidates across substrates.
4. The operator selects several. Each runs its substrate's capability determination in parallel. Confidence badges flag the opaque ones.
5. The operator reviews each descriptor, configures invocation, and dry-run tests each.
6. Registration is idempotent: re-running the sweep dedupes on `sourceArn` and offers link/replace/copy for any already-imported agent.

## Failure Modes and Edge Cases

| Failure mode | Detection | Response |
|--------------|-----------|----------|
| Source deleted | Health monitor: `sourceArn` no longer resolves | Auto-deprecate the record (DEPRECATED = inactive); never delete foreign infra |
| Contract drift | Health monitor: API shape changed vs stored schema; contract validation fails | Flag for re-review; downgrade enforcement; optionally auto-deprecate |
| Unreachable VPC | Reachability probe fails from standard Lambda | Require VPC-attached prober; if still unreachable, block activation with a clear reason |
| Duplicate import | Dedupe on `sourceArn` then name | Offer link / replace / import-as-copy |
| Partial capability | Some descriptor fields below confidence threshold | Land in human review with badges; activation blocked until a human resolves them |
| Credential expiry mid-invoke | Invoke returns auth error | Re-vend short-lived creds; bounded retry; surface `agent.import.failed` if persistent |
| Foreign output injection | Sanitizer flags instruction-like content | Strip/escape before re-entry; log the event |
| Cross-account trust broken | Trust-path/drift analysis | Block activation; raise a governance finding |

Drift detection and contract validation reuse the api-contract-agent/OpenAPI tooling and the Services-stack health monitor. Auto-deprecation honors the orchestrate-never-own tenet: the catalog record is deprecated; the customer's infrastructure is untouched.

## User Experience: The Import Wizard

The wizard ships as `frontend/src/components/ImportAgentWizard.tsx` (mirroring `CreateAgentWizard`, `DynamicConnectorForm`, and the integration picker; calls go through `services/agentImportService.ts`). Five steps (the literal step ids/labels are `source` → `candidates` → `review` → `configure` "Configure & Test" → `register` "Governance & Register"):

```
 Step 1            Step 2            Step 3            Step 4            Step 5
┌──────────┐     ┌──────────┐     ┌──────────┐     ┌──────────┐     ┌──────────┐
│ Choose   │ ──▶ │ Select   │ ──▶ │ Review / │ ──▶ │ Configure│ ──▶ │Governance│
│ Source   │     │Candidates│     │ Edit     │     │Invocation│     │+ Register│
│          │     │          │     │Descriptor│     │+ TEST    │     │          │
│ scan /   │     │ multi-   │     │confidence│     │ auth +   │     │ permis-  │
│ paste /  │     │ select   │     │ badges   │     │ dry-run  │     │ sions    │
│ upload   │     │          │     │          │     │ sandbox  │     │          │
└──────────┘     └──────────┘     └──────────┘     └──────────┘     └──────────┘
```

1. Choose source: account tag scan (`SCAN`, with optional region/tagKey/tagValue and an optional cross-account read-only `discoveryRoleArn`; Citadel presents the organisation's external id), paste an ARN/endpoint (`PASTE`), or upload a manifest (`MANIFEST`).
2. Select candidates: multi-select from the discovered list (scan mode) or confirm the single pasted reference. Selecting several drives a batch DRAFT import.
3. Review/edit the inferred descriptor: name, categories, schemas, skills — annotated with `high`/`medium`/`low` confidence badges; low-confidence/thin descriptors surface the Tier-3 propose option.
4. Configure invocation + test: protocol (the wizard offers only `AGENTCORE_RUNTIME`, `BEDROCK_AGENT`, `LAMBDA_INVOKE`, `HTTP_ENDPOINT` and `MCP`, the five the dispatcher can invoke; a descriptor that names another protocol is shown but cannot be chosen), target, auth mode (`NONE`/`SIGV4`/`API_KEY`/`BEARER`/`OAUTH2`/`COGNITO`), optional custom API-key header, a transient secret, sync/async mode, and optional cross-account `invocationRoleArn`/`analysisRoleArn` (the external id is the organisation's; the wizard has no external-id input and shows the organisation's id read-only, masked, to an admin, while other roles are told an administrator issues it in Team > Organisations), then a pre-activation **test-invoke** (`testImportedAgent`) that actually reaches the target and returns a sanitized result without persisting anything.
5. Governance & register: register (DRAFT) via `importAgent`; on a conflict the wizard surfaces `LINK`/`REPLACE`/`COPY`. The success screen exposes the Tier-3 `Tier3ProposalPanel`, reachability probe, and attest actions. Activation is a separate, explicit action gated on attestation: Activate submits the record for approval (DRAFT→PENDING_APPROVAL), and registry auto-approval when configured, or an admin decision, makes it APPROVED.

## Eventing

Import emits **best-effort** lifecycle events on the existing **`citadel.backend`** source (via `backend/src/utils/events.ts` `publishEvent`), on the shared `citadel-agents-{env}` bus — not on a new `citadel.agents` source. A publish failure is logged and swallowed and never fails (or alters the result of) the underlying mutation/query. Each event carries a `correlationId` (UUID, generated per call) and an ISO 8601 `timestamp`; import-specific fields live under `detail.payload`, with `projectId` emitted as `""`. The `EventTypes` constants are defined in `events.ts`.

| DetailType | Producer | Description |
|------------|----------|-------------|
| `agent.import.discovered` | `agent-import-resolver.discoverAgents` | One summary event per discovery call (SCAN / PASTE / MANIFEST) — `payload: { source, candidateCount, substrates }` |
| `agent.import.registered` | `agent-import-resolver.importAgent` | An external agent was written as a DRAFT record (CREATE / REPLACE / COPY; never on a no-op link or unresolved conflict) |
| `agent.import.failed` | `agent-import-resolver` (import / discover / describe catch) | An import/discover/describe operation threw; emitted before the original error is rethrown |
| `agent.import.attested` | `agent-import-resolver.attestAgentImport` | `governanceAttestation.status` advanced `pending` → `attested` (once per real transition) |
| `agent.import.activation_gate` | `agent-config-resolver` (APPROVED transition) | The activation gate evaluated an imported, not-yet-attested agent in `shadow`/`permissive` mode (a "would-block" telemetry event; `strict` throws instead) |

The Tier-3 manifest-proposal path uses two **separate** events produced by the Python Fabricator (`arbiter/fabricator/index.py` `publish_manifest_event`) on the agent bus (`COMPLETION_BUS_NAME`), following the Fabrication-event convention where `Source == DetailType`:

| DetailType (== Source) | Producer | Consumer | Description |
|------------------------|----------|----------|-------------|
| `agent.import.manifest.proposed` | Fabricator `_process_manifest_proposal` | `agent-import-manifest-result-handler` | LLM-proposed descriptor ready — `detail: { requestId, correlationId, importId, proposedManifest, status:'proposed' }` |
| `agent.import.manifest.failed` | Fabricator `_process_manifest_proposal` | `agent-import-manifest-result-handler` | Proposal could not be produced — `detail: { requestId, correlationId, importId, error, status:'failed' }` |

The result handler (B1) is idempotent (on `correlationId`), recursively sanitizes the untrusted proposed manifest, and parks it on the DRAFT record as `customMetadata.proposedManifest` (`reviewState:'pending_review'`) for human review. See [docs/EVENTBRIDGE_CATALOG.md](EVENTBRIDGE_CATALOG.md) for the full schemas.

Observability and cost: imported agents reuse the per-app observability pattern (the `AppApiDashboard` approach) and X-Ray tracing. Each imported agent gets per-agent invocation counts, latency, error rates, and cost attribution, so an external dependency's behavior is visible and billable to the right owner.

## Phased Delivery and Roadmap

| Phase | Substrates | Access | Capability tiers | Status |
|-------|------------|--------|------------------|--------|
| Phase 1 | AgentCore Runtime, Bedrock Agent, Lambda, HTTP/MCP | Same-account | Tiers 0–1 | ✅ Shipped — invocation block, protocol dispatcher (`IMPORT_ENABLED`-gated), import resolver, 5-step wizard, DRAFT registration, conflict link/replace/copy |
| Phase 2 | ECS, EKS, EC2 discovery substrates | Cross-account | + Tiers 2–3 | ✅ Shipped — substrate discovery adapters, cross-account discovery/analysis/invoke roles (AssumeRole + externalId), Tier-2 sandboxed probe, Tier-3 LLM-proposed manifest |
| Follow-ons | (all of the above) | — | — | ✅ Shipped — governance attestation + mode-aware activation gate, lazy IAM trust-path attestation, test-invoke, backend reachability probe, optional MCP gateway publish |

**Deferred (documented, not built):**

- **REST/OpenAPI gateway publish.** `publishImportToGateway` is MCP-only; an `HTTP_ENDPOINT` import returns a "REST/OpenAPI gateway publish not yet supported" error.
- **Peered-VPC reachability prober.** `probeImportReachability` runs from the non-VPC import Lambda, so a private/cross-account target is honestly `unverifiable_private` rather than reachable. A VPC-attached prober (peering/PrivateLink-aware) is the deferred add-on.
- **Gateway auth offload beyond NONE/API_KEY/BEARER.** OAUTH2 / SIGV4 / COGNITO offload is rejected (deferred).
- **`A2A` / `STEP_FUNCTIONS` / `SAGEMAKER_ENDPOINT` / `SQS_ASYNC` invoke + discovery.** These protocols exist in the invocation union but have no invoke adapter, and `resolveSourceRef` does not recognize Step Functions / SageMaker / API Gateway / App Runner / A2A references (they raise `UnsupportedSourceError`).
- **Drift/health reconciliation and A2A federation** (the original Phase 3 vision).

## Resolved Decisions

These four decisions answer the blockers recorded verbatim in `frontend/src/pages/AgentCatalog.tsx` ("import payload format, duplicate-agentId conflict policy, file-vs-paste source, and downstream resource (tools/integrations) handling").

| # | Blocker | Resolution |
|---|---------|------------|
| 1 | Import payload format | The extended descriptor: `manifest` + `invocation` block + `origin` block, stored in `customDescriptorContent`. Secrets in Secrets Manager via `secretRef`; invoke role in `roleArn`. |
| 2 | Duplicate-agentId conflict policy | Dedupe on `origin.sourceArn` first, then name. On collision: link, replace, or import-as-copy (name suffix). Reuses the Fabricator's `_find_existing_record_id` idempotency guard. |
| 3 | File-vs-paste source | All three: account-wide scan (role + region), paste an ARN/endpoint, or upload a manifest. Manifest upload is lowest friction; sweep is highest coverage. |
| 4 | Downstream resource handling | Imported agents reference (not duplicate) existing Citadel tools/integrations. External agents bring their own action groups/tools, described in their manifest, and are not re-fabricated. |

## References

Source files (real, current code):

- `backend/src/lambda/agent-import-resolver.ts` — the import surface: `importAgent`, `discoverAgents`, `describeAgentCandidate`, `attestAgentImport`, `testImportedAgent`, `probeAgentCandidate`, `proposeAgentManifestTier3`, `acceptProposedManifestTier3`, `probeImportReachability`, `publishImportToGateway`, `unpublishImportFromGateway`.
- `backend/src/adapters/agent-source/` — `base.ts` (`AgentSourceAdapter` + `AgentSourceAdapterRegistry`), `types.ts`, `registry-factory.ts` (`buildDefaultAgentSourceRegistry`), `invoke-support.ts` (`vendImportCredentials`, `toInvokeCredentials`, `authHeaderScheme`, `collectOpenApi`), and the `agentcore-runtime` / `bedrock-agent` / `lambda-invoke` / `http-endpoint` / `mcp` / `ecs` / `eks` / `ec2` adapters.
- `backend/src/services/agent-discovery.ts` — `resolveSourceRef`, `tagScanDiscover`, `candidateFromManifest`, `getDiscoveryAdapterForSubstrate`.
- `backend/src/services/registry-service.ts` — `RegistryService`, `RegistryRecord`, `AgentInvocationBlock`, `AgentOrigin`, `AgentCustomMetadata` (incl. `governanceAttestation` / `proposedManifest` / `reachability` / `gatewayPublication`), `getInvocationProtocol`, status mapping, CUSTOM descriptor persistence.
- `backend/src/lambda/agent-config-resolver.ts` — `validateManifest()`, `validateImportDescriptor()`, the import activation gate (`enforceImportActivationGate`), and the lazy trust-path attestation.
- `backend/src/lambda/agent-message-handler.ts` — `message.sent_to_agent` handler; `dispatchImportedInvocation` / `resolveImportRegistry` (the generalized, `IMPORT_ENABLED`-gated protocol dispatcher) alongside the unchanged legacy AgentCore path.
- `backend/src/lambda/agent-import-manifest-result-handler.ts` — the B1 EventBridge consumer that parks the Tier-3 proposal on the DRAFT record.
- `backend/src/utils/trust-path.ts` — `computeTrustPath`, `isCrossAccountRoleArn`, `assumeRoleCredentials`, `assumeAnalysisRoleClient`.
- `backend/src/utils/reachability-probe.ts` — `probeReachability` + classification.
- `backend/src/schema/schema.graphql` — the import mutations/queries and the `ImportAgentInput` / `ImportAgentResult` / `TestImportedAgentInput` / `ImportTestResult` / `ImportReachabilityResult` / `GatewayPublicationResult` / `Tier3ProposalResult` / `ProposedManifest` / `AgentCandidate` / `DiscoverAgentsInput` types.
- `arbiter/fabricator/manifest_proposal.py` + `arbiter/fabricator/index.py` — `propose_agent_manifest` (Tier-3, descriptor-only, all-low confidence, secret-redacted, including secrets inside JSON-encoded string values up to 8 layers deep; a value wrapped deeper is replaced whole) and `publish_manifest_event` (the `agent.import.manifest.{proposed,failed}` producer); `store_agent_config_registry` + `_find_existing_record_id` (idempotency guard).
- `backend/src/adapters/base.ts` — `ConnectorAdapter` interface (the pattern the Agent Source Adapter mirrors).
- `frontend/src/components/ImportAgentWizard.tsx` + `frontend/src/components/Tier3ProposalPanel.tsx` — the 5-step Import Wizard and the Tier-3 proposal panel; `frontend/src/services/agentImportService.ts` + `frontend/src/types/agentImport.ts`.
- `backend/src/utils/events.ts` — `EventTypes` constants (incl. `AGENT_IMPORT_*`) and EventBridge publishing.

Sibling documents:

- [docs/AGENT_RECORDS.md](AGENT_RECORDS.md) — `RegistryAgentRecord`, status lifecycle, governance linkage.
- [docs/ADAPTER_GUIDE.md](ADAPTER_GUIDE.md) — adapter development guide (the connector pattern this design mirrors).
- [docs/AGENT_PERMISSIONS.md](AGENT_PERMISSIONS.md) — scoped STS credential vending for agents.
- [docs/POLICY_MANAGER.md](POLICY_MANAGER.md) — least-privilege scoped role vending (`citadel-ds-{id}` and the proposed `citadel-agent-invoke-{id}`).
- [docs/EVENTBRIDGE_CATALOG.md](EVENTBRIDGE_CATALOG.md) — event bus, sources, schema, and the `citadel.backend` events Import builds on.
- [docs/ARCHITECTURE.md](ARCHITECTURE.md) — layer architecture and end-to-end data flows.
