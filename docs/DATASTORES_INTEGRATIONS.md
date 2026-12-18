# Data Stores and Integrations

The data store and integration subsystem provides a unified interface for registering, provisioning, connecting, and managing diverse storage backends and third-party services. It uses an adapter pattern to abstract away service-specific details behind a common lifecycle, and extends this with usage tagging, binding direction, health monitoring, tool testing, and a pipeline wizard for building input→process→output data flow tools. The integration subsystem connects the Citadel platform to third-party SaaS services and AWS-native resources, shares a unified adapter architecture with data stores, extends tool creation with integration bindings and directional data flow, and provides reusable frontend components for integration selection and operation configuration.

## Table of Contents

- [Data Stores and Integrations](#data-stores-and-integrations)
  - [Table of Contents](#table-of-contents)
  - [Architecture Overview](#architecture-overview)
    - [Data Stores Architecture](#data-stores-architecture)
    - [Integrations Architecture](#integrations-architecture)
  - [Core Concepts](#core-concepts)
    - [Usage Tagging](#usage-tagging)
    - [Integration Types](#integration-types)
    - [Operations Registry](#operations-registry)
    - [Read-Only Operations by Data Store Type](#read-only-operations-by-data-store-type)
    - [Integration Bindings](#integration-bindings)
    - [Binding Direction](#binding-direction)
    - [Scoped IAM Roles](#scoped-iam-roles)
    - [Cross-Account Roles and the Organisation External Id](#cross-account-roles-and-the-organisation-external-id)
  - [Component Map](#component-map)
    - [Backend](#backend)
    - [Frontend](#frontend)
  - [How It Works](#how-it-works)
    - [Creating a Data Store](#creating-a-data-store)
    - [Creating a Tool from an Integration](#creating-a-tool-from-an-integration)
    - [Creating a Tool with the Build Agent Tool Wizard](#creating-a-tool-with-the-build-agent-tool-wizard)
    - [Using an Integration in a Build Agent Tool Wizard](#using-an-integration-in-a-build-agent-tool-wizard)
    - [Health Monitoring](#health-monitoring)
    - [Testing a Tool in the Sandbox](#testing-a-tool-in-the-sandbox)
    - [Runtime Credential Resolution](#runtime-credential-resolution)
  - [Data Flows](#data-flows)
    - [Health Monitoring Flow](#health-monitoring-flow)
    - [Tool Testing Sandbox Flow](#tool-testing-sandbox-flow)
    - [Build Agent Tool Creation Flow](#build-agent-tool-creation-flow)
    - [Integration Tool Creation](#integration-tool-creation)
    - [Runtime Credential Flow](#runtime-credential-flow)
  - [Naming Conventions](#naming-conventions)
  - [Retry and Resilience](#retry-and-resilience)
    - [Optimistic Locking](#optimistic-locking)
    - [Idempotent Creation](#idempotent-creation)
    - [Health Monitor Resilience](#health-monitor-resilience)
    - [Run Tool Resilience](#run-tool-resilience)
    - [Build Tool Wizard Resilience](#build-tool-wizard-resilience)
    - [Credential Resolution](#credential-resolution)
    - [Operations Registry Resilience](#operations-registry-resilience)
    - [Worker\_Wrapper Binding Aggregation](#worker_wrapper-binding-aggregation)
    - [Frontend Components](#frontend-components)
  - [Error Handling](#error-handling)
    - [DataStore Resolver](#datastore-resolver)
    - [Tool Config Resolver](#tool-config-resolver)
    - [Health Monitor](#health-monitor)
    - [Tool Testing Sandbox](#tool-testing-sandbox)
    - [Integration Resolver](#integration-resolver)
    - [ToolConfig Resolver (Integration Bindings)](#toolconfig-resolver-integration-bindings)
    - [Operations Registry Errors](#operations-registry-errors)
    - [Credential Vender](#credential-vender)
    - [Frontend Error Handling](#frontend-error-handling)
    - [Structured Logging](#structured-logging)
  - [Connection-Test Destinations](#connection-test-destinations)
  - [Testing Strategy](#testing-strategy)
    - [Property-Based Tests](#property-based-tests)
    - [Additional Test Coverage](#additional-test-coverage)
    - [Running Tests](#running-tests)
    - [Test Organization](#test-organization)
  - [Architectural Decisions](#architectural-decisions)
  - [Design Principles](#design-principles)
    - [Security](#security)
    - [Reliability](#reliability)
    - [Operational Excellence](#operational-excellence)
    - [Performance Efficiency](#performance-efficiency)
    - [Cost Optimization](#cost-optimization)
  - [Best Practice Alignment](#best-practice-alignment)
    - [AWS Well-Architected Framework](#aws-well-architected-framework)
    - [SOLID Principles](#solid-principles)
  - [Adding Data Stores and Integrations to a New Component](#adding-data-stores-and-integrations-to-a-new-component)
    - [1. Reuse the Integration Picker](#1-reuse-the-integration-picker)
    - [2. Reuse the Operation Config Form](#2-reuse-the-operation-config-form)
    - [3. Use the Usage Filter Utility](#3-use-the-usage-filter-utility)
    - [4. Use the Operation Filtering Utility](#4-use-the-operation-filtering-utility)
    - [5. Filter Integrations Programmatically](#5-filter-integrations-programmatically)
    - [6. Build Directional Bindings](#6-build-directional-bindings)
    - [7. Build Integration Bindings for a Tool](#7-build-integration-bindings-for-a-tool)
    - [8. Query the Discovery API](#8-query-the-discovery-api)
    - [9. Query Available Operations](#9-query-available-operations)
    - [10. Add a New Data Store Adapter](#10-add-a-new-data-store-adapter)
    - [11. Add a New Integration Type to the Operations Registry](#11-add-a-new-integration-type-to-the-operations-registry)

## Architecture Overview

### Data Stores Architecture

```
┌─────────────────────────────────────────────────────────────────────┐
│                           Frontend                                  │
│  ┌─────────────┐ ┌──────────────┐ ┌──────────────┐ ┌─────────────┐  │
│  │ DataStores  │ │ DataStore    │ │ Integration  │ │ Data        │  │
│  │ Page +      │ │ Tool Wizard  │ │ Tool Wizard  │ │ Pipeline    │  │
│  │ Usage Tabs  │ │ (Usage-Aware)│ │ (Direction)  │ │ Wizard      │  │
│  └──────┬──────┘ └──────┬───────┘ └──────┬───────┘ └──────┬──────┘  │
│         │               │                │                │         │
│  ┌──────┴──────┐ ┌──────┴───────┐ ┌──────┴───────┐ ┌──────┴─────┐   │
│  │ Integration │ │ Operation    │ │ ToolCard +   │ │ Tool       │   │
│  │ Picker      │ │ Config Form  │ │ Dir Badges   │ │ Testing    │   │
│  │ (Reusable)  │ │ (Reusable)   │ │              │ │ Sandbox    │   │
│  └─────────────┘ └──────────────┘ └──────────────┘ └────────────┘   │
└─────────────────────────────────────────────────────────────────────┘
                              │
                    ┌─────────┴──────────┐
                    ▼                    ▼
┌───────────────────────────┐  ┌──────────────────────────┐
│      GraphQL API          │  │      Backend Lambdas     │
│  ┌─────────────────────┐  │  │  ┌────────────────────┐  │
│  │ datastore-resolver  │  │  │  │ Health Monitor     │  │
│  │ + usage field       │  │  │  │ (EventBridge 15m)  │  │
│  │ + discovery API     │  │  │  └────────────────────┘  │
│  ├─────────────────────┤  │  │  ┌────────────────────┐  │
│  │ tool-config-resolver│  │  │  │ Tool Sandbox       │  │
│  │ + direction field   │  │  │  │ (30s timeout)      │  │
│  ├─────────────────────┤  │  │  └────────────────────┘  │
│  │ testTool mutation   │  │  │  ┌────────────────────┐  │
│  └─────────────────────┘  │  │  │ Fabricator         │  │
└───────────────────────────┘  │  │ + directional code │  │
                               │  └────────────────────┘  │
                               └──────────────────────────┘
                                            │
                            ┌───────────────┼───────────────┐
                            ▼               ▼               ▼
                       ┌──────────┐   ┌──────────┐   ┌──────────┐
                       │ DynamoDB │   │ S3       │   │ AWS STS  │
                       │ (state)  │   │ (code)   │   │ (creds)  │
                       └──────────┘   └──────────┘   └──────────┘
```

### Integrations Architecture

```
┌─────────────────────────────────────────────────────────────────────┐
│                           Frontend                                  │
│  ┌──────────────┐  ┌──────────────┐  ┌───────────────┐              │
│  │ Integration  │  │ Integration  │  │ Data Pipeline │              │
│  │ Tool Wizard  │  │ Picker       │  │ Wizard        │              │
│  │ (Direction)  │  │ (Reusable)   │  │ (Input/Output)│              │
│  └──────┬───────┘  └──────┬───────┘  └──────┬────────┘              │
│         │                 │                 │                       │
│  ┌──────┴───────┐  ┌──────┴───────┐  ┌──────┴────────┐              │
│  │ Operation    │  │ ToolCard +   │  │ Tool Testing  │              │
│  │ Config Form  │  │ Dir Badges   │  │ Sandbox       │              │
│  │ (Reusable)   │  │              │  │               │              │
│  └──────────────┘  └──────────────┘  └───────────────┘              │
└─────────────────────────────────────────────────────────────────────┘
                              │
                    ┌─────────┴──────────┐
                    ▼                    ▼
┌───────────────────────────┐  ┌──────────────────────────┐
│      GraphQL API          │  │      Backend             │
│  ┌─────────────────────┐  │  │  ┌────────────────────┐  │
│  │ tool-config-resolver│  │  │  │ Operations         │  │
│  │ + direction field   │  │  │  │ Registry           │  │
│  ├─────────────────────┤  │  │  ├────────────────────┤  │
│  │ listIntegration     │  │  │  │ Credential Vender  │  │
│  │ Operations query    │  │  │  │ + directional      │  │
│  ├─────────────────────┤  │  │  │   scoping          │  │
│  │ integration-resolver│  │  │  ├────────────────────┤  │
│  │ (CRUD)              │  │  │  │ PolicyManager      │  │
│  └─────────────────────┘  │  │  │ (scoped IAM roles) │  │
└───────────────────────────┘  │  └────────────────────┘  │
                               │  ┌────────────────────┐  │
                               │  │ Fabricator         │  │
                               │  │ + directional code │  │
                               │  │   generation       │  │
                               │  └────────────────────┘  │
                               └──────────────────────────┘
                                            │
                            ┌───────────────┼───────────────┐
                            ▼               ▼               ▼
                       ┌──────────┐   ┌──────────┐   ┌──────────┐
                       │ DynamoDB │   │ Secrets  │   │ AWS STS  │
                       │ (state)  │   │ Manager  │   │ (creds)  │
                       └──────────┘   └──────────┘   └──────────┘
```

## Core Concepts

### Usage Tagging

Every data store has a `usage` field classifying its intended purpose:

| Usage | Description | Default Operations |
|-------|-------------|-------------------|
| `KNOWLEDGE` | Read-only reference data (e.g., knowledge bases, document stores) | Read-only subset per type |
| `OPERATIONAL` | Read-write transactional data (e.g., application databases) | Full CRUD |
| `BOTH` | Serves both purposes (default for new and legacy stores) | Full CRUD |

The usage field lives on the DataStore item, not on bindings. Legacy items without a `usage` field default to `BOTH`.

### Integration Types

The platform supports three categories of integrations:

| Category | Types | Operation Discovery |
|----------|-------|-------------------|
| SaaS | CONFLUENCE, JIRA, SLACK, SERVICENOW, ZENDESK, PAGERDUTY, MICROSOFT | Static Operations Registry |
| AgentCore | AWS_LAMBDA, AWS_SMITHY, MCP_SERVER | Dynamic (runtime discovery) |
| External | Custom API endpoints | Manual configuration |

The GraphQL `IntegrationType` enum lists exactly the ten SaaS and AgentCore types above. SharePoint, Salesforce and GitHub are not integration types; reach SharePoint through MICROSOFT. A test keeps the enum and the connector registry in step. Before deploying the change that removed them, run `npm run integrations:scan-types` (see [INTEGRATION_SETUP.md](INTEGRATION_SETUP.md#pre-deploy-check-rows-with-a-removed-type)).

### Operations Registry

A static backend registry maps data store types and integration types to operation descriptors. Each operation has an ID, name, description, method, and parameter list. The registry is used by:

- The DataStore Tool Wizard to show available operations
- The Discovery API to populate `capabilities`
- The Fabricator to understand what operations a tool can perform

```typescript
interface OperationDescriptor {
  operationId: string;    // e.g., "search_pages"
  name: string;           // e.g., "Search Pages"
  description: string;    // Human-readable description
  method: string;         // "GET" | "POST" | "PUT" | "DELETE"
  parameters: OperationParameter[];
}
```

AgentCore types (`AWS_LAMBDA`, `AWS_SMITHY`, `MCP_SERVER`) return empty arrays from the registry since they discover operations dynamically at runtime. Unknown types also return empty arrays without throwing errors.

### Read-Only Operations by Data Store Type

When a knowledge store is selected, only these operations are available by default:

| Data Store Type | Read-Only Operations | Excluded Write Operations |
|---|---|---|
| S3 | `read_object`, `list_objects` | `write_object`, `delete_object` |
| DYNAMODB | `get_item`, `query`, `scan` | `put_item`, `delete_item` |
| RDS_*, AURORA_* | `execute_query`, `list_tables` | (none) |
| KNOWLEDGE_BASE | `query_knowledge_base`, `retrieve_documents` | (none) |
| REDSHIFT | `execute_query`, `list_tables` | (none) |
| OPENSEARCH | `search` | `index_document`, `delete_document` |
| NEPTUNE | `execute_query`, `list_graphs` | (none) |
| TIMESTREAM | `query` | `write_records` |
| DOCUMENTDB | `find` | `insert`, `update`, `delete` |
| ELASTICACHE_REDIS | `get`, `scan` | `set`, `delete` |
| Other | `read` | `write` |

### Integration Bindings

When a tool is created that uses an integration, the tool's `ToolConfig` includes an `integrationBindings` array:

```json
{
  "integrationBindings": [
    {
      "integrationId": "int-abc123",
      "integrationType": "CONFLUENCE",
      "operations": ["search_pages", "get_page"],
      "direction": "INPUT"
    }
  ]
}
```

A tool configuration may hold at most one external binding, counted across `integrationBindings` and `dataStoreBindings` together (one integration or one data store). The tool circuit breaker resolves a tool to its first external binding only (`arbiter/governance/tool_breaker_logic.py`), so `createToolConfig` and `updateToolConfig` refuse a configuration with a second one with a validation error that names this rule. An update is checked against the bindings the tool will hold afterwards (the bindings the request sends, and the stored ones for a list it leaves out), and only when the request sends a binding list; a stored tool that already has more than one binding is not rewritten, and an update that sends no binding list (for example a state change) still succeeds. The check lives in the resolver, so tools written by the Fabricator are not covered by it.

Each binding declares:

- Which integration the tool uses (`integrationId`)
- The integration type for adapter lookup (`integrationType`)
- Which operations the tool performs (`operations`)
- The data flow direction (`direction`: `INPUT`, `OUTPUT`, or `BIDIRECTIONAL`)

### Binding Direction

Every tool binding declares how the tool uses a resource:

| Direction | Description | Code Generation | Credential Scope |
|-----------|-------------|-----------------|-------------------|
| `INPUT` | Tool reads from the resource | Read-only code | Read permissions only |
| `OUTPUT` | Tool writes to the resource | Write-only code | Write permissions only |
| `BIDIRECTIONAL` | Tool reads and writes (default) | Read+write code | Full permissions |

The direction field lives on bindings, not on DataStore or Integration items. The same S3 bucket can be an input for one tool and an output for another. Legacy bindings without a `direction` field default to `BIDIRECTIONAL`.

### Scoped IAM Roles

Each data store gets a dedicated IAM role: `citadel-ds-{dataStoreId}`. Only an `AWS_LAMBDA` integration that names a capability broker gets a scoped role, `citadel-int-{integrationId}` (CIT-782): it may invoke that one broker's function URL, is deleted with the integration, and no agent role may assume it (CIT-678); an agent calls the broker with its own session once it declares the integration (CIT-826). Every other integration has no role. When an agent runs a tool with data store bindings, the Worker_Wrapper aggregates the binding IDs and passes them to the Credential Vender, which assumes the scoped roles via STS to provide least-privilege temporary credentials. A tool with integration bindings and no data store binding gets no scoped credentials: the governed tool run refuses it with `CREDENTIAL_VEND_FAILED`, and the Credential Vender refuses an integration-only request. Set `credentialMode: 'none'` on a tool that needs no AWS credentials. No UI or API sets it today, so an operator edits the tool record.

### S3 Bucket Names and Ownership (CREATE_NEW)

For an S3 `CREATE_NEW` datastore, `S3Adapter.preflight` trims and lowercases the bucket name once, writes it back to the config and checks it against the bucket-name rules (3-63 characters, lowercase letters, digits, `.` and `-`, no leading or trailing `.` or `-`, no `..`). The ownership preflight, the IAM policies and `provision` therefore act on one name, and a mixed-case spelling of an existing bucket is looked up as that bucket and refused. `provision` never treats a `CreateBucket` 200 as proof of a new bucket (in us-east-1 it also answers 200 for a bucket the account already owns): it reads `GetBucketTagging` with the provisioner credentials, tags the bucket only when it has no tag set, accepts a tag set that already names this datastore and organisation, and refuses any other tag set without tagging. The provisioner role's policy holds `s3:GetBucketTagging` and `s3:PutBucketTagging` on that one bucket (`requiredPolicies().provision`). To find buckets whose tags were rewritten before this check existed, run `npm run datastores:scan-s3-tags` (see [RUNBOOKS.md](RUNBOOKS.md#s3-datastore-bucket-tag-scan)).

### RDS Storage Encryption (CREATE_NEW)

`RdsAdapter.provision` sends `StorageEncrypted: true` on `CreateDBInstance` for both engines (`RDS_POSTGRESQL`, `RDS_MYSQL`) and sets no `KmsKeyId`, so RDS uses the account's `aws/rds` managed key. The `rds:CreateDBInstance` grant of the data store resolver also carries `Bool: { "rds:StorageEncrypted": "true" }`, so IAM refuses an unencrypted create even if the adapter stops sending the flag. Instances created before this change stay unencrypted: encryption cannot be turned on for an existing instance, only by snapshot, encrypted copy and restore. The Aurora, DocumentDB and Neptune adapters send `StorageEncrypted: true` on `CreateDBCluster` too, again with no `KmsKeyId`. No grant for `rds:CreateDBCluster` exists in the backend stack, so no IAM condition was added for clusters. The Redshift adapter (`CreateCluster`, flag `Encrypted`) was not changed.

### Cross-Account Roles and the Organisation External Id

A data store may name a customer role with `config.crossAccountRoleArn`. A cross-account role takes two hops, and both present the same STS external id:

1. Citadel's platform identity assumes the customer's `crossAccountRoleArn`.
2. The customer session assumes Citadel's `citadel-ds-{dataStoreId}` role, whose trust policy carries `StringEquals sts:ExternalId` for the same value.

The external id is minted by Citadel, one per organisation, and is not chosen by the tenant. `createDataStore` rejects a supplied `config.externalId` with `external id is minted by the platform`, and `updateDataStore` rejects introducing or changing one. The id is read at hop time from the data store record's organisation (`utils/external-id.ts`, the `EXTERNAL_ID#<organisation name>` row in the organisations table, cached 60 seconds). If the organisation does not exist, or no id has been issued, the create/connect/test fails closed and no `citadel-ds-*` role is created.

Trust policy to give the customer for the role named in `crossAccountRoleArn`. The principal is the datastore resolver's Lambda execution role (hop `datastore`), not the platform account root, and the condition is the organisation's external id:

```json
{
  "Effect": "Allow",
  "Principal": { "AWS": "arn:aws:iam::<CITADEL_ACCOUNT_ID>:role/<DATASTORE_RESOLVER_ROLE>" },
  "Action": "sts:AssumeRole",
  "Condition": { "StringEquals": { "sts:ExternalId": "<ORGANISATION_EXTERNAL_ID>" } }
}
```

Each deployment has its own role ARN, so do not type it from this page. An admin opens Team > Organisations, loads the Trust policy under the organisation's External ID control, and copies the live ARNs and id from there (the same policy lists every cross-account hop's role; a data store role needs only the `datastore` one). Recreating the platform role changes its ARN, so re-apply the policy afterwards. The query behind the panel is `Query.organizationTrustPolicy`; see [Organisation External Id](AGENT_IMPORT.md#organisation-external-id).

Covered hops: `createDataStore` (provision and connect), `connectDataStore`, `testDataStoreConnection`, `disconnectDataStore` and `deleteDataStore`. Create, connect and test fail closed when the hop cannot be set up. Disconnect and delete act on a record that already exists:

- **`disconnectDataStore`** takes the same two hops as connect, with the external id of the store's organisation (`lambda/datastore-cross-account.ts`, shared with the other paths). Under `strict`, when the trust guard refuses the customer role, the call fails with the guard's error before the adapter is called and before the status changes. Under `shadow` and `permissive` the refusal is only counted, as for connect. A stored cross-account configuration that fails validation (a malformed `crossAccountRoleArn`, or a `config.analysisRoleArn` that is not an IAM role in the account of `crossAccountRoleArn`) is treated the same way under `strict`: the call is refused and nothing changes. Any other failure to obtain credentials (STS answering AccessDenied, or a hop that cannot be set up because the organisation has no external id) is logged and the call goes on without scoped credentials, as before.
- **`deleteDataStore`** takes the same hop. When the trust guard refuses the customer role under `strict`, the delete still finishes, so a store whose customer role has become untrustworthy can be removed. It writes one governance-ledger row first (scope `datastore-delete-trust-refused`, `deny`, filed under the store's organisation; ids and the store type only, no role ARN or account id). If that row cannot be written, the delete fails and nothing has been removed. Then it skips only the customer-side `adapter.disconnect`, and completes the platform-side clean-up as before: deprovision of infrastructure Citadel created, the secret, the `citadel-ds-{id}` role and the record. After the guard refuses, nothing more reaches the customer's account: the customer role is not assumed and `adapter.disconnect` is not called. The guard's own read-only inspection (an assume of `config.analysisRoleArn` and `iam:GetRole`) runs before it refuses, unless the refusal comes from a missing analysis role or a cached verdict. The result message says the disconnect was skipped. A stored cross-account configuration that fails validation (see `analysisRoleArn` below) is handled the same way under `strict`: the ledger row, then the platform-side clean-up, with no customer-side call. Under `shadow`, `permissive` or a role registered for the organisation the hop is not refused and the delete runs as before.
- **The health monitor does not take the hop.** It runs on a schedule with no caller. A store whose `crossAccountRoleArn` is in another account is not probed: the monitor assumes no role, calls no trust guard, reads no organisation row and leaves the stored status unchanged (`CONNECTED` stays `CONNECTED`, `ERROR` stays `ERROR`). The reason, `not probed (cross-account)`, is the `notProbedReason` property of the store's log line (`component` `HealthMonitor`), and the run summary counts these stores as `notProbed`, not as healthy or unhealthy. A cross-account store is therefore tested only by `testDataStoreConnection`, and its status changes only through connect and disconnect: `testDataStoreConnection` returns its result without writing the status. The monitor learns that the role is in another account from its own function ARN, so this takes no STS call.
- A store with no `crossAccountRoleArn` makes a single assume of `citadel-ds-{id}` from the platform identity, with no external id, on every path. A store whose `crossAccountRoleArn` is in the platform account makes the calls it made before: create, connect and test assume that role first, without an external id; delete, disconnect and the health monitor assume `citadel-ds-{id}` directly.

`config.crossAccountRoleArn` is fixed when the data store is created. `updateDataStore` refuses a config that sets, changes or removes it, with the message `Config field "crossAccountRoleArn" cannot be set, changed or removed after the data store is created`. To use a different role, delete the data store and create it again.

The endpoint fields of a store whose adapter sends the stored credential are fixed in the same way (CIT-807): Databricks `host` and `httpPath`; Snowflake `accountIdentifier`, `warehouse` and `database`; `host`, `port` and `baseUrl` of the external types (`EXTERNAL_*`). `updateDataStore` keeps a recorded value that the new config omits and refuses a different value with `Config field "<key>" cannot be changed after the data store is created`, before it reads the stored secret or writes anything. Without the pin a member who passed the write gate could point a colleague's Databricks `host` at a server they run and call `testDataStoreConnection`, which sends the stored token there. A host that differs only in case or surrounding spaces counts as the same host (the recorded spelling is kept); a trailing dot is a different value. To use a different endpoint, delete the data store and create it again. The pin does not check that a host is public: that check, and the DNS-pinning limits of the Databricks SDK, are not part of this change.

`updateDataStore` validates `config.analysisRoleArn` with the check create and connect run: it must be an IAM role ARN in the account of the (fixed) `crossAccountRoleArn`, which is not the platform account, and the organisation must have an external id. An invalid value is refused with a `ValidationError` and nothing is written. Clearing the value is allowed. A value on a store whose role is not in another account is refused, because nothing reads it there; a row stored before this check may send back the value it already holds. Rows written before this check can still hold an invalid value, which is why delete and disconnect treat it as above.

**Trust-policy inspection.** Before hop 1 assumes `crossAccountRoleArn`, Citadel reads that role's trust policy and refuses the role when a statement that lets the platform assume it has no `sts:ExternalId` condition equal to the organisation's id, or trusts the platform account root instead of the published hop roles (`utils/cross-account-trust-guard.ts`, run inside `PolicyManager.assumeScopedRole`). The policy is read through an optional read-only analysis role in the same account, named by `config.analysisRoleArn` (an IAM role ARN in the account of `crossAccountRoleArn`; anything else fails validation at create, connect and test). The analysis role's own trust policy is checked first, with the same rules. Under `strict` governance mode an unsafe role, or one Citadel cannot read (no analysis role, an analysis role it cannot assume), is refused with an error that lists the findings; under `shadow` and `permissive` the store proceeds and the refusal is counted as `CrossAccountTrustWouldBlock` (namespace `Citadel/Authz`, dimension `Hop` = `datastore`). An administrator can register the exact `crossAccountRoleArn` for the organisation with `Mutation.setOrganizationTrustedRoleArns` (its analysis role needs no registration: the guard never decides on it for a data store); a registered role skips the inspection and is counted as `CrossAccountTrustAllowlisted`, while another role in the same account is still inspected. The earlier account-level allowlist (`setOrganizationTrustedAccounts`) exempts nothing now: a data store whose role sat in a listed account is inspected again. The data store resolver can assume the analysis role once this change is deployed (below), so under `strict` a data store whose role is not registered is inspected and refused only when the guard finds the role unsafe or cannot read it. Registering needs the new mutation or panel, which exist only after the deploy (`npm run organizations:scan-trusted-accounts` lists the roles to re-enter; run it before the deploy). Findings, modes, metrics and the allowlist are described in [Trust-policy inspection before a cross-account assume](AGENT_IMPORT.md#trust-policy-inspection-before-a-cross-account-assume).

The datastore resolver's role may assume any IAM role outside the platform account (the grant uses `NotResource` on `role/*` of the platform account) only when the call carries an external id: the grant has a `Null` condition on `sts:ExternalId`, so IAM denies an assume without one. That covers the customer role and the analysis role the trust guard reads, and it is what turns cross-account create, connect and test on: before this grant IAM refused every such assume. The grant excludes the platform account's own roles, so it cannot reach a platform role that trusts the account root. The same-account path is not affected, because it uses the separate, unconditioned `citadel-ds-*` grant (allows in an identity policy add up, so the exclusion narrows only the new statement). The limit that remains is the condition: `Null sts:ExternalId = false` requires only that the call carries an external id. It does not look at the target role, and a role whose trust policy has no `sts:ExternalId` condition accepts any id. IAM allows the assume only when the role's trust policy lets the resolver's role (or the account root of the platform account) assume it; the organisation's external id binds only when that policy has an `sts:ExternalId` condition. The trust guard requires one under `strict` and only counts its absence under `shadow` and `permissive`. In code, a `crossAccountRoleArn` outside the platform account is assumed only when it is an IAM role ARN (`assertCrossAccountRole`) and only with the organisation's external id (or, during the opt-in grace period under Migration below, the stored id of a data store created before org-minted ids); one in the platform account takes the same-account path without an external id, so this grant never applies to it. The pin above stops `updateDataStore` from pointing a stored record at another role. The resolver's role also has `dynamodb:PutItem` on the governance-ledger table (no other action) for the delete row. The health monitor's role has no wildcard assume. The same-account `citadel-ds-*` grant is unchanged. See RR-15 in [RISK_REGISTER.md](RISK_REGISTER.md).

**Migration.** A data store created before org-minted ids keeps a stored `config.externalId`. **Citadel refuses such a data store by default**: connect and test fail and ask for re-attestation, and nothing is assumed. The refusal applies whenever `EXTERNAL_ID_LEGACY_CUTOFF` is unset, blank, unparseable or in the past. A cross-account data store therefore needs an organisation-minted id, which an admin issues for the organisation (the first admin read of `Query.organizationExternalId` mints it). To keep stored ids working for a limited time, opt into a grace period by setting `EXTERNAL_ID_LEGACY_CUTOFF` to a future ISO date in `backend/.env` or the shell when you run `./deploy.sh` (it reaches the synth as deploy context `externalIdLegacyCutoff`, and only when the variable is set). Until that date the stored id is used and each use emits the `ExternalIdLegacyUsed` metric (namespace `Citadel/Authz`, dimension `Hop` = `datastore`). To migrate: add the organisation's id to the customer role's trust policy (`StringEquals` may list both ids during the overlap), then remove `externalId` from the data store's config so the next connect re-creates `citadel-ds-{id}` with the organisation's id.

#### Optional aws:PrincipalOrgID condition

The trust policy above can also require `aws:PrincipalOrgID`. It is optional and off by default.

**When it applies.** Use it only when the Citadel platform account is a member of the customer's AWS Organization. `aws:PrincipalOrgID` is the organization of the account that makes the call, so if the platform account is not in that organization the condition is false on every call and each assume fails. In every other case leave it out. It adds to the external id and never replaces it:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": { "AWS": "arn:aws:iam::<CITADEL_ACCOUNT_ID>:role/<DATASTORE_RESOLVER_ROLE>" },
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

The id is the customer's AWS Organizations id: `o-` followed by 10 to 32 lower-case letters or digits. `buildOrganizationTrustPolicy` refuses any other value with an error and does not drop it. `Query.organizationTrustPolicy` does not pass an id today (no schema argument, and the organisation record stores none), so the panel's policy has only the external id condition and a customer in the case above adds the `aws:PrincipalOrgID` line by hand. The trust-policy inspection still passes a policy with the extra condition; see [Trust-policy inspection](AGENT_IMPORT.md#trust-policy-inspection-before-a-cross-account-assume) and [Optional aws:PrincipalOrgID condition](AGENT_IMPORT.md#optional-awsprincipalorgid-condition).

#### Recommended customer-side organisation policies

These policies are a second layer in the customer's own organization, for the role named in `crossAccountRoleArn` and the analysis role. They are recommendations, not something Citadel creates or checks.

**Service control policy (SCP).** An SCP limits the principals of the member accounts it applies to, and it never grants anything. Neither an SCP nor a resource control policy applies to the organization's management account, so keep the roles Citadel assumes in member accounts. This one stops anyone except one administrator role from changing the matching roles or their trust policies, and bounds what a session of those roles can do. An SCP on the accounts that hold these roles does not evaluate the platform principal's `sts:AssumeRole` call, because an SCP limits only principals of the accounts it applies to. Only when the platform account is itself a member of your organization can an SCP that applies to it evaluate that call. That call is decided by the role's trust policy, and, where the customer uses resource control policies, by the policy below.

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

- `ProtectCitadelRoles` denies changing, deleting or re-trusting a role that matches the prefix, for every principal except `<IAM_ADMIN_ROLE_NAME>`. It does not protect a customer managed policy attached to the role: that policy is changed with `iam:CreatePolicyVersion` and `iam:SetDefaultPolicyVersion` on the policy. Give these roles inline policies or AWS managed policies only.
- `BoundCitadelSessions` denies every IAM action except reads, including `iam:PassRole` and `iam:PassWorkloadIdentityTemplate`, and every Organizations and Account action, to a session of a role that matches the prefix, whatever the role's own permission policy says. Its `iam:` entries cover the verb of every non-read IAM action in the IAM Service Authorization Reference as of December 2026; an IAM action added later under a new verb is not denied until you add it.
- It leaves alone IAM reads (`iam:Get*`, `iam:List*`, `iam:Generate*`, `iam:Simulate*`), which the analysis role needs, `sts:AssumeRole`, which the second hop (the customer role's session assuming `citadel-ds-{id}`) needs, and every other service. It does not stop the platform principal from assuming the role.

**Resource control policy (RCP).** Customers who use resource control policies can add a deny on the role itself. It is evaluated on the resource side, so it also applies to a caller from another account, which a service control policy does not. Check that your partition supports `sts:AssumeRole` in resource control policies before you attach it, and test it on one account first.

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

It denies `sts:AssumeRole` on the matching roles to any caller outside the customer's organization that is not the Citadel platform account. It leaves alone calls by AWS services, other actions on the role and roles that do not match the prefix, and it does not replace the trust policy: a caller it lets through still needs the trust policy and the external id.

**Role names.** Citadel does not fix the names of the roles you give it. `crossAccountRoleArn`, `analysisRoleArn`, `invocationRoleArn` and `discoveryRoleArn` accept any IAM role ARN in the customer account (the import wizard's placeholders are `<read-only-discovery-role>`, `<read-only-analysis-role>` and `<invoke-role>`), so the code has no name pattern for them. The policies above use `<CUSTOMER_ROLE_NAME_PREFIX>`: pick one prefix, name every role you give Citadel with it, and put it in both policies. The code does fix one name in your account. A cross-account invoke of an imported agent assumes the invoke role, then, from that role's session, `citadel-agent-<invoke role name>` in the agent's account (`invocation.account`, else the invoke role's account), and invokes the agent with that second role's credentials (`vendImportCredentials` in `backend/src/adapters/agent-source/invoke-support.ts`, `PolicyManager.assumeScopedRole` with the `agent` scope). The prefix pattern does not match that role. To cover it, add `arn:aws:iam::<ACCOUNT_ID>:role/citadel-agent-<INVOKE_ROLE_NAME>`, with the id of the account that holds it rather than `*`, to the `Resource` of `ProtectCitadelRoles`, the `aws:PrincipalArn` condition of `BoundCitadelSessions` and the `Resource` of the RCP. A role with an IAM path (`role/team/name`) matches only when the pattern includes the path. Choose a prefix that does not start with `citadel-`. When the platform account is a member of your organization, an SCP attached to the root or to the platform account's OU applies to the platform account too, and a `citadel-` prefix would then match Citadel's own roles, such as `citadel-ds-*` and `citadel-agent-*`, and deny the IAM calls that create and update them. In the AWS GovCloud (US) or China partitions, replace `arn:aws:` with `arn:aws-us-gov:` or `arn:aws-cn:` in every ARN of both policies; otherwise they match no role and deny nothing.

## Component Map

### Backend

| Component | File | Purpose |
|-----------|------|---------|
| DataStore Resolver | `backend/src/lambda/datastore-resolver.ts` | CRUD for data stores, usage field, discovery API |
| Integration Resolver | `backend/src/lambda/integration-resolver.ts` | CRUD for integrations (create, connect, disconnect, test) |
| ToolConfig Resolver | `backend/src/lambda/tool-config-resolver.ts` | CRUD for tool configs with direction field and integration bindings |
| Health Monitor | `backend/src/lambda/health-monitor.ts` | Scheduled health checks on CONNECTED/ERROR stores |
| Tool Run Resolver | `backend/src/lambda/tool-run-resolver.ts` | Governed tool execution via synchronous worker-wrapper invoke (`{kind:'tool-run'}`) |
| Operations Registry | `backend/src/utils/operations-registry.ts` | Static mapping of types to operation descriptors |
| Adapter Registry | `backend/src/lambda/adapters/registry.ts` | Type → adapter instance mapping (26 data store adapters + 10 integration adapters) |
| PolicyManager | `backend/src/utils/policy-manager.ts` | Scoped IAM role creation and assumption for the datastore, agent, eval and integration scopes (only the integration resolver mints `citadel-int-{id}` roles, and only for a capability broker) |
| policy-helpers | `backend/src/utils/policy-helpers.ts` | `computeIntegrationPolicies()` for per-integration scoped policies |
| Credential Vender | `arbiter/workerWrapper/` | Scoped credential resolution for integration bindings |
| Fabricator | `arbiter/fabricator/tools_config.py` | Directional code generation instructions for integration bindings |
| GraphQL Schema | `backend/src/schema/schema.graphql` | DataStoreUsage, IntegrationType, BindingDirection enums, binding types |
| CDK Stack | `backend/lib/services-stack.ts` | Health Monitor + Tool Sandbox Lambda definitions |

### Frontend

| Component | File | Purpose |
|-----------|------|---------|
| DataStores Page | `frontend/src/pages/DataStores.tsx` | Usage filter tabs (All/Knowledge/Writable) |
| Usage Filter Utils | `frontend/src/pages/datastoreFilterUtils.ts` | Pure filter function for usage tabs |
| DataStore Tool Wizard | `frontend/src/components/DataStoreToolWizard.tsx` | Usage-aware operation filtering, direction selector |
| Wizard Usage Utils | `frontend/src/components/datastore-wizard-usage-utils.ts` | Operation filtering by usage type |
| Integration Picker | `frontend/src/components/IntegrationPicker.tsx` | Reusable integration selection with status badges and type filtering |
| Picker Utils | `frontend/src/components/integration-picker-utils.ts` | Pure `filterIntegrationsByType()` function |
| Operation Config Form | `frontend/src/components/OperationConfigForm.tsx` | Dynamic parameter form from Operations Registry |
| Integration Tool Wizard | `frontend/src/components/IntegrationToolWizard.tsx` | Guided tool creation with integration binding + direction |
| Data Pipeline Wizard | `frontend/src/components/DataPipelineWizard.tsx` | Input→process→output tool builder (reuses IntegrationPicker) |
| Pipeline Utils | `frontend/src/components/pipeline-wizard-utils.ts` | Directional binding construction |
| Tool Testing Sandbox | `frontend/src/components/ToolTestingSandbox.tsx` | Test tool with sample inputs, view results |
| ToolCard | `frontend/src/components/ToolCard.tsx` | Direction badges (← → ↔) on integration bindings, test button with error boundary |
| Badge Helpers | `frontend/src/components/tool-card-badge-helpers.ts` | Direction arrow rendering for binding badges |
| DataStore Card | `frontend/src/components/DataStoreCard.tsx` | Usage badge, error warning icon |
| DataStore Service | `frontend/src/services/datastoreService.ts` | DataStoreUsage enum, usage in GraphQL fragments |
| ToolConfig Service | `frontend/src/services/toolConfigService.ts` | `BindingDirection` type, `IntegrationBinding` interface, direction in fragments |
| Integration Service | `frontend/src/services/integrationService.ts` | Integration listing, connection management |
| AgentTools Page | `frontend/src/pages/AgentTools.tsx` | "Wrap an Integration" and "Build a Tool" entry points in Create Tool menu |

## How It Works

### Creating a Data Store

1. User opens the DataStores page and clicks "Create Data Store"
2. The wizard collects name, type, category, provision mode, config, credentials, and usage
3. `createDataStore` mutation persists the item to DynamoDB with `usage` defaulting to `BOTH`
4. The resolver validates usage at the enum layer (GraphQL) and resolver layer (defense in depth)
5. The adapter provisions or connects the resource, creates a scoped IAM role, stores credentials in Secrets Manager
6. The store appears on the DataStores page with a usage badge

AWS stores (`IAM_ROLE` auth) connect through the scoped `citadel-ds-{id}` role. Stores that have no AWS resource mint no role: Snowflake (`BASIC_AUTH`: username and password), Databricks (`BEARER_TOKEN`: access token) and the six `EXTERNAL_*` types (`BASIC_AUTH` for PostgreSQL, MySQL, Elasticsearch and Redis; `CONFIGURABLE` with a `connectionString` for MongoDB; `API_KEY` for the external API): their credentials are kept in Secrets Manager at `/citadel/datastores/{orgId}/{type}-{id}` and read back from the record's `secretArn` for later connect, test and health checks (`dispatchCreds` in `backend/src/lambda/datastore-resolver.ts`). Both report metrics as unavailable (`METRICS_UNAVAILABLE`, shown as `errorMessage: "Metrics unavailable: ..."` on a `CONNECTED` store) instead of a size and record count. Both are in the GraphQL `DataStoreType` enum and the create wizard. See the credential-backed section of [ADAPTER_GUIDE.md](ADAPTER_GUIDE.md).

### Creating a Tool from an Integration

1. User opens Tools → Create Tool → "Wrap an Integration"
2. The wizard lists connected integrations with status badges (green=CONNECTED, yellow=CONNECTING, red=ERROR, gray=DISCONNECTED)
3. User selects an integration (e.g., Confluence)
4. For SaaS types, the wizard fetches operations from `listIntegrationOperations` and displays them as selectable cards
5. For AgentCore types (AWS_LAMBDA, AWS_SMITHY, MCP_SERVER), the operation step is skipped
6. User selects a binding direction (Input, Output, or Bidirectional — defaults to Bidirectional)
7. User configures tool name and description
8. On submit, the wizard calls the Fabricator with `integrationBindings` containing the selected integration ID, type, operations, and direction
9. The Fabricator generates Python code with directional instructions and persists the ToolConfig

### Creating a Tool with the Build Agent Tool Wizard

1. User opens Tools → Create Tool → "Build a Tool"
2. Step 1: Select an input source (data store or integration), choose read operations → direction auto-set to `INPUT`
3. Step 2: Describe the processing logic in natural language
4. Step 3: Select an output destination, choose write operations → direction auto-set to `OUTPUT`
5. Step 4: Configure tool name and description
6. Step 5: Review the visual flow summary (Input → Processing → Output)
7. On submit, the wizard calls the Fabricator with directional bindings
8. The Fabricator generates Python code respecting direction (read-only for input, write-only for output)
9. The ToolConfig is persisted with `dataStoreBindings` / `integrationBindings` containing `direction` fields

### Using an Integration in a Build Agent Tool Wizard

1. User opens Tools → Create Tool → "Build a Tool"
2. In the input source step, user switches to the "Integration" tab
3. The IntegrationPicker component displays connected integrations
4. User selects an integration as input → direction auto-set to `INPUT`
5. In the output destination step, user can select another integration as output → direction auto-set to `OUTPUT`
6. The pipeline wizard constructs bindings with correct directions and submits to the Fabricator

### Health Monitoring

1. EventBridge triggers the Health Monitor Lambda every 15 minutes
2. The Lambda scans DynamoDB for stores with status `CONNECTED` or `ERROR`
3. Stores are processed in parallel batches of 10 using `Promise.allSettled`
4. For each store, the adapter's `testConnection` method is called. A store whose `crossAccountRoleArn` is in another account is skipped with its status unchanged and the reason logged
5. On success: if previously `ERROR`, status updates to `CONNECTED` and `errorMessage` is cleared
6. On failure: status updates to `ERROR` with the error message
7. Each write is conditional on the row still being the one the scan read: the store exists, and its `status` and `version` are unchanged (an admin update, connect or disconnect raises `version`; the monitor's own write does not). A store deleted or changed during the probe is not written and not re-created; the run logs `statusWriteSkipped` and the next run reads the store as it is
8. Each store is independent — one failure doesn't block others

### Testing a Tool in the Sandbox

1. User clicks the test button on a ToolCard
2. The ToolTestingSandbox renders input fields from the tool's JSON schema
3. User enters sample inputs and clicks "Run Test"
4. The `testTool` mutation invokes the Tool Sandbox Lambda
5. The Lambda loads tool code from S3, resolves scoped credentials, executes with a 30-second timeout
6. Results display with green/red indicator, formatted output, and execution time
7. History retains the last 5 test runs per session

### Runtime Credential Resolution

1. An agent task arrives via SQS
2. The Worker_Wrapper loads the agent's tool configs from DynamoDB (using `BatchGetItem` for efficiency)
3. It aggregates all `integrationBindings` from all tools, collecting unique `integrationId` values
4. These are merged with agent-level `requiredPermissions.integrations`
5. The Credential Vender generates `sts:AssumeRole` statements for each `citadel-ds-{id}` role; integration ids add no statement, and a request with no statement at all is refused
6. The agent subprocess receives scoped temporary credentials

## Data Flows

### Health Monitoring Flow

```
EventBridge (15 min) → Health Monitor Lambda
  → DynamoDB Scan (CONNECTED + ERROR stores)
  → For each batch of 10 (parallel):
      → IAM_ROLE adapters: assume citadel-ds-{id}, testConnection(config, scopedCredentials)
      → BASIC_AUTH / BEARER_TOKEN adapters (Snowflake, Databricks): read secretArn,
        testConnection(config, storedCredentials); no role is assumed
      → Success: Update status=CONNECTED, clear errorMessage
      → Failure: Update status=ERROR, set errorMessage
  → Log structured results
```

### Tool Testing Sandbox Flow

```
User → ToolTestingSandbox UI → testTool GraphQL mutation
  → Tool Sandbox Lambda
      → Load tool config from DynamoDB
      → Load tool code from S3
      → Resolve scoped credentials via Credential Vender
      → Execute tool in isolated VM context (30s timeout)
  → Return ToolTestResult (success, output, error, executionTimeMs)
  → Display result in UI
```

### Build Agent Tool Creation Flow

```
User → DataPipelineWizard
  → Select input source (direction=INPUT)
  → Describe processing logic
  → Select output destination (direction=OUTPUT)
  → Configure tool name/description
  → Review & Submit
      → buildPipelineToolPayload() constructs directional bindings
      → fabricatorService.requestToolCreation(payload)
      → Fabricator generates code with directional instructions
      → ToolConfig persisted with INPUT + OUTPUT bindings
```

### Integration Tool Creation

```
User → IntegrationToolWizard
  → Select integration (e.g., Confluence)
  → Fetch operations via listIntegrationOperations("CONFLUENCE")
  → Select operations (e.g., search_pages, get_page)
  → Select direction (e.g., INPUT)
  → Configure tool name/description
  → Review & Submit
      → fabricatorService.requestToolCreation({
          integrationBindings: [{
            integrationId: "int-abc123",
            integrationType: "CONFLUENCE",
            operations: ["search_pages", "get_page"],
            direction: "INPUT"
          }]
        })
      → Fabricator generates read-only code
      → ToolConfig persisted with binding
```

### Runtime Credential Flow

```
SQS → Worker_Wrapper
  → Load agent config from DynamoDB
  → Load tool configs via BatchGetItem
  → aggregate_tool_bindings() → { integrations: ["int-abc123"], dataStores: ["ds-abc123"] }
  → Merge with agent-level requiredPermissions
  → Credential Vender → computeAgentPolicies()
      → sts:AssumeRole on arn:aws:iam::{account}:role/citadel-ds-ds-abc123 (none for the integration)
  → Agent subprocess runs with scoped credentials
```

## Naming Conventions

| Entity | Pattern | Example |
|--------|---------|---------|
| DataStore DynamoDB table | `citadel-datastores-{env}` | `citadel-datastores-dev` |
| Integration DynamoDB table | `citadel-integrations-{env}` | `citadel-integrations-dev` |
| DataStore Secrets Manager | `/citadel/datastores/{orgId}/{type}-{id}` | `/citadel/datastores/org-001/s3-ds-abc123` |
| Integration Secrets Manager | `/citadel/integrations/{orgId}/{type}-{id}` | `/citadel/integrations/org-001/confluence-int-abc123` |
| Scoped IAM role (datastore) | `citadel-ds-{dataStoreId}` | `citadel-ds-ds-abc123` |
| Scoped IAM role (integration) | `citadel-int-{integrationId}`, only for an `AWS_LAMBDA` integration that names a capability broker | |
| Scoped IAM role (agent) | `citadel-agent-{agentId}` | `citadel-agent-agent-001` |
| Health Monitor Lambda | `citadel-health-monitor-{env}` | `citadel-health-monitor-dev` |
| Tool Run Resolver Lambda | `citadel-tool-run-resolver-{env}` | `citadel-tool-run-resolver-dev` |
| Smoke Echo Lambda (smoke fixture, every environment) | `citadel-smoke-echo-{env}` | `citadel-smoke-echo-dev` |
| EventBridge rule | `citadel-health-check-{env}` | `citadel-health-check-dev` |
| GraphQL enums | PascalCase | `DataStoreUsage`, `BindingDirection` |
| GraphQL enum values | UPPER_SNAKE_CASE | `KNOWLEDGE`, `OPERATIONAL`, `BOTH`, `INPUT`, `OUTPUT`, `BIDIRECTIONAL` |
| Operation IDs | snake_case | `search_pages`, `get_page`, `create_page` |
| Integration types | UPPER_SNAKE_CASE | `CONFLUENCE`, `JIRA`, `AWS_LAMBDA`, `MCP_SERVER` |

## Tag Policy at Provisioning

`createDataStore` and `createIntegration` accept an optional `tags` input (AWSJSON: a JSON object of string pairs) and treat it like registry records do:

- Format limits always apply to supplied tags (at most 10 keys, key at most 64 characters, value at most 256). A violation is rejected before any write.
- The organisation's tag policy (`TAG_POLICY#<org name>` on the organisations table) is enforced through `enforceTagPolicy` with action `createDatastore` / `createIntegration`, before the secret, the row, or the role is written. Governance mode decides the outcome: `permissive` skips, `shadow` warns and emits `TagPolicyWouldBlock`, `strict` rejects with `TAG_POLICY_VIOLATION`.
- Omitted or null `tags` skip enforcement, the same as records. Required-key enforcement therefore applies only to requests that send tags.
- Accepted tags are stored on the row (`tags`) and stamped on the `citadel-ds-*` role next to the system tags. System keys (`ManagedBy`, `ResourceId`, `Scope`, `citadel:*`) win over user tags with the same key. The tags are re-applied when `connectDataStore` recreates the role. Integrations have no role, so their tags live on the row only.
- Only create inputs carry tags. `updateDataStore` and `updateIntegration` do not accept them.

The datastore and integration resolvers hold read access to the organisations table and the governance `enforce` / `effective_at` SSM parameters for this check, and no write access.

## Retry and Resilience

### Optimistic Locking

All state-mutating operations use version-based optimistic locking. DynamoDB conditional writes check `version = :expectedVersion` and increment on success. A `retryOptimisticLock` wrapper retries up to 3 times with exponential backoff (100ms base delay).

### Idempotent Creation

`createDataStore` supports a `clientRequestToken` field. If a request with the same token already exists for the org, the existing item is returned without creating a duplicate.

### Health Monitor Resilience

- Each store is processed independently — one failure doesn't block others
- `Promise.allSettled` ensures all stores in a batch are attempted even if some throw
- If the Lambda times out, already-processed stores retain their updated status
- DynamoDB throttling causes the store to retain its previous status; the next run retries

### Run Tool Resilience

- A bounded client-side timeout (~25s) on the resolver's `RequestResponse` invoke of the worker wrapper ensures `testTool` never hangs past AppSync's 30s ceiling
- Tool not found, cross-org mismatch, unsupported binding, and credential failures all return structured error responses (`UNSUPPORTED_BINDING`, `BINDING_ERROR`, etc.) rather than throwing
- Runtime errors in the worker's binding dispatch are caught and returned as `ToolTestResult` with `success: false`
- The worker re-checks the caller org against the tool's own org row as a second, independent tenancy gate

### Build Tool Wizard Resilience

- `Promise.allSettled` loads data stores and integrations independently
- If one API fails, the other's results are still shown
- Error is only displayed when both fail
- Fabricator submission failures preserve wizard state for retry

### Credential Resolution

- Each integration role assumption is independent — failure to assume one role doesn't block others
- If an integration was disconnected between tool creation and runtime, the Credential Vender skips the missing role with a warning
- The agent still runs with credentials for remaining valid bindings

### Operations Registry Resilience

- Returns empty arrays for unknown or AgentCore types — no errors thrown
- Frontend wizards handle empty operations by skipping the operation selection step
- A new integration type without registry entries doesn't block tool creation

### Worker_Wrapper Binding Aggregation

- Missing tool configs are skipped with a warning log
- Malformed bindings are caught and skipped — the agent still runs
- When no tools have bindings, the aggregation short-circuits entirely (cost optimization)
- `BatchGetItem` is used for tool config loading — single DynamoDB round-trip

### Frontend Components

- IntegrationPicker shows error message with retry on API failure
- OperationConfigForm shows fallback message when operations unavailable
- IntegrationToolWizard catches submission errors and preserves wizard state for retry
- ErrorBoundary wraps the Tool Testing Sandbox to prevent ToolCard crashes

## Error Handling

### DataStore Resolver

| Scenario | Behavior |
|----------|----------|
| Invalid usage value | GraphQL enum rejects at API layer; resolver validates as defense in depth |
| Legacy item without usage | Returns `BOTH` (uppercase) as default |
| Update version conflict | `ConditionalCheckFailedException` → client retries with optimistic locking |
| Adapter error during create | The record is kept with `status: ERROR` and a redacted, 300-character `errorMessage`. The create rolls back what it made: the `citadel-ds-{id}` role, the stored secret, and a resource it provisioned (`deprovision`). A resource that was only connected is not touched. If the `deprovision` or the secret delete fails, the record also keeps that `resourceArn` or `secretArn`, so `deleteDataStore` can retry the cleanup (DynamoDB and RDS deprovision need the recorded ARN). The error is re-thrown. Delete the record with `deleteDataStore`. A retry with the same `clientRequestToken` makes a new record; it does not return the `ERROR` one |
| Adapter error during connect | The existing record is kept and set to `status: ERROR` with the same kind of `errorMessage`. The role rolls back as before. The secret stays. The error is re-thrown |
| Error during update (for example a DynamoDB throttle) | The record is left unchanged. The error is re-thrown |
| Deleting a record | Only `deleteDataStore` deletes a data store record |
| `deprovision` fails during `deleteDataStore` | The record, the secret and the `citadel-ds-{id}` role are kept. The record is set to `status: ERROR` with a redacted `errorMessage` that starts `Delete failed:`, and its `resourceArn` is left as it was, so a retry can use it. The call fails with that message instead of returning success. A retry that deprovisions cleanly deletes the secret, the role and the record. An ownership refusal (`ResourceOwnershipError`) is the exception: the platform will not touch that resource, so the record is still removed and the refusal is logged. The S3 and knowledge base adapters build their `deprovision` client from scoped credentials, which `deleteDataStore` does not pass, so deleting a `CREATE_NEW` store of those two types currently ends this way until they move to the platform path |

### Tool Config Resolver

| Scenario | Behavior |
|----------|----------|
| Invalid direction value | GraphQL enum rejects at API layer |
| Legacy binding without direction | Returns `BIDIRECTIONAL` (uppercase) as default |
| Missing binding fields | `ValidationError` thrown before persistence |

### Health Monitor

| Scenario | Behavior |
|----------|----------|
| Individual store connection failure | Status updated to ERROR, other stores unaffected |
| Cross-account store (`crossAccountRoleArn` in another account) | Not probed, status unchanged, reason `not probed (cross-account)` in the log line, other stores unaffected |
| Store deleted, disconnected or updated between the scan and the write | Status not written, no row re-created, `statusWriteSkipped` in the log line, other stores unaffected |
| Adapter not found for type | Store skipped with warning log, status unchanged |
| Credentials unavailable | Store skipped, status updated to ERROR |
| Lambda timeout | Already-processed stores keep updated status |
| DynamoDB throttling | Store retains previous status, next run retries |

### Tool Testing Sandbox

| Scenario | Behavior |
|----------|----------|
| Tool not found | `success: false`, `error: "Tool not found"` |
| Tool code not found in S3 | `success: false`, `error: "Tool code not found"` |
| Credential resolution failure | `success: false` with credential error message |
| Execution timeout (>30s) | `success: false`, `error: "Execution timed out after 30 seconds"` |
| Runtime error in tool code | `success: false` with error message |
| Invalid inputs JSON | `success: false` with validation error |

### Integration Resolver

| Scenario | Behavior |
|----------|----------|
| Invalid integration type | GraphQL `IntegrationType` enum rejects at API layer |
| Connection test failure | Returns `IntegrationTestResult` with `success: false` and error message |
| Duplicate integration | Conditional write prevents duplicates |
| Credentials expired | Connection test fails, status updated to ERROR |
| Endpoint change (`updateIntegration`) | Needs fresh credentials in the same request. The current secret and its version id are read first. The credential provider is rebound, the secret replaced and, for an MCP Server or Confluence integration with a live gateway target (not `DISCONNECTED`), the target is updated before the row is written (a Confluence `baseUrl` change re-syncs its OpenAPI target). If any step through the row write fails, the steps that ran are undone in reverse order: the row, the SSM parameters, the gateway target, the secret (`AWSCURRENT` moves back to the captured version) and the provider rebind. Each undo is logged with the integration id. If an undo fails, the error names what is left out of sync and points to `reconcileIntegration`. A target that no longer exists is skipped |
| Reconcile (`reconcileIntegration`) | Re-derives the credential provider and the live gateway target from the stored row and secret. Idempotent; writes the row only when it differs. Needs `registry:update` and the integration's own organisation (admins: any). See [INTEGRATION_SETUP.md](INTEGRATION_SETUP.md#reconcile-an-integration) |

### ToolConfig Resolver (Integration Bindings)

| Scenario | Behavior |
|----------|----------|
| Missing `integrationId` | `ValidationError` thrown before persistence |
| Missing `integrationType` | `ValidationError` thrown before persistence |
| Invalid direction value | GraphQL `BindingDirection` enum rejects at API layer |
| Legacy binding without direction | Returns `BIDIRECTIONAL` (uppercase) as default |
| Non-existent integration reference | Accepted at creation time; validated at runtime by Credential Vender |

### Operations Registry Errors

| Scenario | Behavior |
|----------|----------|
| Unknown integration type | `getOperations()` returns `[]` |
| AgentCore type | Returns `[]` (operations discovered dynamically) |
| Unknown operation ID | `getOperation()` returns `undefined` |

### Credential Vender

| Scenario | Behavior |
|----------|----------|
| Non-existent IAM role | Role skipped with warning, other bindings unaffected |
| Empty permissions | Returns `{ credentials: null }`, agent uses Lambda default role |
| STS throttling | Retried with exponential backoff |

### Frontend Error Handling

| Component | Error Behavior |
|-----------|---------------|
| DataStores Page | Usage filter errors don't crash the page |
| ToolCard | Test sandbox errors caught by ErrorBoundary |
| Build Agent Tool Wizard | Fabricator failures show error with retry, wizard state preserved |
| IntegrationPicker | API error → error message with retry button |
| OperationConfigForm | Load failure → "No operation details available" fallback |
| IntegrationToolWizard | Submission failure → error displayed, wizard state preserved |
| Pipeline Wizard | `Promise.allSettled` loads integrations independently of data stores |
| Operation Config Form | Missing operations show fallback message |

### Structured Logging

All backend components emit structured JSON log entries:

```json
{
  "level": "WARN",
  "component": "HealthMonitor",
  "dataStoreId": "ds-xyz789",
  "orgId": "org-001",
  "previousStatus": "CONNECTED",
  "newStatus": "ERROR",
  "errorMessage": "Connection refused: timeout after 5000ms",
  "timestamp": "2025-01-25T12:15:00Z"
}
```

Integration-related errors also use structured JSON:

```json
{
  "level": "WARN",
  "component": "CredentialVender",
  "agentId": "agent-001",
  "toolId": "search_confluence",
  "integrationId": "int-abc123",
  "error": "Vend refused: the declared permissions grant nothing...",
  "action": "refused"
}
```

## Connection-Test Destinations

The connection test of a data store connects, or hands credentials, to a host the caller typed. `createDataStore`, `connectDataStore`, `testDataStoreConnection` and the scheduled health monitor all run it, so the destination is validated before any socket opens or any SDK call is made (CIT-858; the first guard, CIT-300, covered the TCP and mongo paths with a public-only check). One validator, `backend/src/utils/destination-guard.ts`, judges every destination.

**Who uses it**

| Store | Path | What is validated |
|---|---|---|
| `EXTERNAL_POSTGRESQL`, `EXTERNAL_MYSQL`, `EXTERNAL_ELASTICSEARCH`, `EXTERNAL_REDIS` | `ExternalDatabaseAdapter.testTcpConnection` | `config.host` and `config.port` |
| `EXTERNAL_MONGODB` | `ExternalDatabaseAdapter.testMongoConnection` | every host of the connection string; every SRV target of `mongodb+srv` |
| `DATABRICKS` | `DatabricksAdapter.testConnection` | `config.host` as a DNS name, port 443, before the token goes to the driver; then every request of the connection test, on each connect |
| `SNOWFLAKE` | `SnowflakeAdapter.testConnection` | the account identifier, then the host the SDK builds from it, port 443; then every request of the connection test, on each connect (the SDK's platform detection at load is switched off, see below) |
| `EXTERNAL_API` | `testApiConnection` | the URL, by `parsePublicHttpsUrl` (no socket is opened) |

`url-safety.ts` `classifyIp` also asks the guard, so every `safeFetch` caller refuses the same addresses.

The worker's tool-binding executors (`arbiter/workerWrapper/tool_run_handler.py`, `_invoke_http_binding` and `_invoke_mcp_binding`) are a separate path with no save-time typed URL field to validate: a binding's `url`/`serverUrl` reaches these executors from registry custom metadata, outside the typed `IntegrationBindingInput` mutation. `arbiter/workerWrapper/egress_guard.py` (CIT-861) is a Python port of the same range tables and the same resolve-once-judge-every-answer order, applied at call time: the http executor connects through `post_json_pinned` (pinned address, original Host kept, a redirect refused rather than followed), and the mcp executor's streamable-HTTP and SSE transports are given a guarded `httpx`/`httpx2` client (`guarded_client_factory`) whose transport judges and pins every request the MCP SDK makes on its own, including a message endpoint an SSE server announces. Neither executor carries an operator allowlist: every private, loopback, link-local/metadata and reserved address is refused outright. `arbiter/workerWrapper/__tests__/test_egress_guard.py::TestTablesAgreeWithTheTypeScriptGuard` pins the Python range tables equal to `destination-guard.ts`'s; `test_tool_binding_egress.py` and `test_http_binding_no_session_token.py` pin that neither executor opens a socket, reads a secret, or sends a credential to a refused destination.

**What is judged.** The host text is normalised first: trimmed, lower-cased, one trailing dot removed, IDN converted to ASCII, brackets removed from IPv6. A userinfo, port, path, whitespace, wildcard, `%` zone id or over-long name is refused. An IPv4 literal must be the canonical dotted quad: a decimal, hex, octal or short form (`2130706433`, `0x7f.1`, `0177.0.0.1`, `127.1`) is refused whatever it stands for. An IP literal is judged as parsed bytes, never by a regular expression on its text. A name is resolved once (A and AAAA, 2 s timeout, one try), every answer is judged, and the connection goes to the first validated address (IPv4 preferred), so there is no second lookup to rebind. The port is a number, or a string of one to five digits (the console stores what the user typed), from 1 to 65535.

| Address class | Ranges | Reachable |
|---|---|---|
| public | IPv4 outside the lists below; IPv6 inside `2000::/3` outside the special-purpose blocks | always |
| admissible | `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10`, `fc00::/7` except `fd00:ec2::254` | only through an allowlist entry |
| never | `0.0.0.0/8`, `127.0.0.0/8`, `169.254.0.0/16` (instance metadata, container credentials), `192.0.0.0/24`, `192.0.2.0/24`, `192.88.99.0/24`, `198.18.0.0/15`, `198.51.100.0/24`, `203.0.113.0/24`, `224.0.0.0/4`, `240.0.0.0/4` (includes `255.255.255.255`); IPv6 `::`, `::1`, `fe80::/10`, `ff00::/8`, `fd00:ec2::254`, and everything outside `2000::/3` that is not ULA, which covers IPv4-mapped (`::ffff:a.b.c.d`, in any spelling), IPv4-compatible, NAT64 (`64:ff9b::/96`), 6to4, Teredo and documentation forms | never, whatever an entry says |

A name whose answer holds one address that is not reachable is refused as a whole, so a public and a private address together do not pass. An IPv6 address outside `2000::/3` is refused without decoding what it embeds.

**The operator allowlist.** `DATASTORE_EGRESS_ALLOWLIST` is an environment variable of the data store resolver and the health monitor, set from a deploy-time setting (see [DEPLOYMENT.md](DEPLOYMENT.md#data-store-egress-allowlist-cit-858)). A tenant cannot set it, and it is not stored in a data store's config. The default is empty: public destinations only. It is a JSON array of entries:

```json
[
  { "host": "db.corp.example", "ports": [5432] },
  { "cidr": "10.20.0.0/24", "ports": [5432, 6379] }
]
```

A `host` entry matches the normalised destination name exactly: no wildcard, no substring, no prefix or suffix (`evil-db.corp.example` and `db.corp.example.evil.com` do not match `db.corp.example`). A `cidr` entry matches the numeric address, an IP literal or a resolved answer, by prefix bits, and its host bits must be zero. The destination port must be listed. An entry admits only the admissible ranges; the `never` ranges stay refused, so a list of `0.0.0.0/0` still cannot reach loopback or instance metadata. A host entry admits a name only if every answer is public or admissible and inside a matching entry's ports. A value that does not parse (bad JSON, an unknown key, a wildcard, a port outside 1 to 65535, more than 100 entries or 2000 characters) fails the synth, and at run time it gives an empty list and one log line.

**MongoDB.** The connection string is split by hand: scheme `mongodb` or `mongodb+srv` only, userinfo before the last `@` removed, at most 10 hosts, each `host[:port]` (default 27017, bracketed IPv6) validated by the same function. A `mongodb+srv` string takes one host and no port; the `_mongodb._tcp.<host>` SRV answer is read once (at most 20 targets) and every target is validated and resolved. The test connects to the first validated address of the first host (for SRV, the first target at its SRV port). The test is a bare TCP connect and there is no MongoDB driver in `backend/package.json`, so there is no topology discovery that could reach an unvalidated host. A test in `external-adapter-destination.test.ts` fails if a driver dependency is added; the change that adds one must set `directConnection` and a validating `lookup` on every socket first.

**What the caller sees.** A refused destination and an unreachable one return the same text, `Failed to reach <kind> at <host>:<port>`, where host and port are the caller's own input (at most 100 characters). Databricks and Snowflake return `Could not reach the endpoint` for a refusal and for any driver failure, and keep `Authentication failed for ...` for a 401. The reason (the address class), the DNS error and the driver text go to the server log only, and a refusal counts the `Citadel/Egress UrlRefused` metric (sites `external-adapter`, `databricks-adapter`, `snowflake-adapter`).

**What the Databricks driver and the Snowflake SDK may open (CIT-859).** Both SDKs connect by name, so the check above alone leaves a second lookup and any redirect. `backend/src/utils/guarded-agent.ts` closes both. Each SDK gets an HTTPS agent that connects to one DNS name only (the host the test validated) on one port; any other host (a redirect target, an IP literal, a sibling name), any other port and any cleartext connection is refused before a lookup or a socket. For that name the agent asks the guard again on every new connection, judges every answer and opens the socket to the address it judged, so the socket does no lookup of its own and a name that answers public to the first check and private to the second is refused. TLS still verifies the certificate against the name. Redirects are turned off as well: for Databricks the Thrift connection is created with `redirect: "error"`, and for Snowflake `maxRedirects` is set to 0 on the SDK's HTTP instance while a test runs (the SDK hands an `http:` request no agent, so a redirect from https to http would otherwise leave the guarded agent). The wiring is in `backend/src/lambda/adapters/sdk-egress.ts` (`guardDatabricksClient`, `refuseSnowflakeRedirects`) and uses the SDKs' internals: Databricks has no agent option, so the adapter replaces the agents of the connection provider on the client it owns; Snowflake takes the agent from its `agentClass` connection option. Both fail closed. A client or provider of another shape stops the test with the fixed endpoint message before the SDK connects, and a Snowflake connection that never asked for the agent is reported as unreachable. In `@databricks/sql` 3.2.0 `connect()` followed by `close()` opens no socket, so the Databricks test validates the host and requires a token but does not check reachability. Loading `snowflake-sdk` 3.5.0 also runs its platform detection, which opens sockets to 169.254.169.254 and `metadata.google.internal` and makes an STS call outside the agent. The adapter sets `SNOWFLAKE_DISABLE_PLATFORM_DETECTION` to `true` before it loads the SDK and keeps a value the operator has set. That closes it only when the adapter loads the SDK first: any other code that imports `snowflake-sdk` earlier in the same process loads it unguarded (RR-26 (e)). A connect-time refusal is logged with `stage: "connect"` and counts the same `UrlRefused` metric. The tests run the real driver and the real SDK against local TLS servers (`datastore-sdk-egress.test.ts`) and fail when a version change moves a hook.

**Limits.** The whole check, lookup and connect, has a 5 s budget; the connect never sends or reads data. What stays open is recorded as RR-26 in [RISK_REGISTER.md](RISK_REGISTER.md): the open versus closed port of a public host is still visible to a caller who may create or update a data store, and the hooks into the two SDKs are not documented APIs (the Snowflake agent replaces its OCSP agent, so its OCSP revocation check does not run for the test), and the Snowflake SDK's platform detection is closed by an environment switch that works only when the adapter loads the SDK first.

## Testing Strategy

All implementation follows strict Test-Driven Development (TDD). Property-based tests use fast-check (TypeScript) and Hypothesis (Python), each with a minimum of 100 iterations per property. Tests are written and verified to fail (red phase) before implementation code is created (green phase).

### Property-Based Tests

| # | Property | Test File | What It Validates |
|---|----------|-----------|-------------------|
| 1 | Usage Field Round-Trip | `backend/src/lambda/__tests__/datastore-resolver.property.test.ts` | Create/read/update usage preserves value |
| 2 | Usage Backward Compatibility | Same file | Legacy items without usage default to BOTH |
| 3 | Direction Field Round-Trip | `backend/src/lambda/__tests__/tool-config-resolver.property.test.ts` | Create/read direction preserves value |
| 4 | Direction Backward Compatibility | Same file | Legacy bindings default to BIDIRECTIONAL |
| 5 | Discovery API Correctness | `backend/src/lambda/__tests__/datastore-resolver.property.test.ts` | Only CONNECTED stores, correct capabilities |
| 6 | Usage Filter Correctness | `frontend/src/pages/__tests__/datastores-filter.property.test.ts` | Knowledge/Writable/All tabs filter correctly |
| 7 | Operation Filtering by Usage | `frontend/src/components/__tests__/datastore-wizard-usage.property.test.ts` | Knowledge stores get read-only ops |
| 8 | Pipeline Directional Bindings | `frontend/src/components/__tests__/pipeline-wizard.property.test.ts` | Input=INPUT, Output=OUTPUT bindings; integration input/output bindings constructed correctly |
| 9 | Health Monitor Idempotency | `backend/src/lambda/__tests__/health-monitor.property.test.ts` | Running twice produces same status |
| 10 | Integration Picker Filtering | `frontend/src/components/__tests__/integration-picker.property.test.ts` | `filterTypes` filters integrations correctly |
| 11 | Run Tool Execution | `backend/src/lambda/__tests__/smoke-echo-lambda.test.ts` | The `lambda`-binding smoke fixture echoes inputs; governance/idempotency for Run tool now live in the worker's `tool_run_handler` tests (board task 10c3bf48) |

### Additional Test Coverage

- ToolConfig Binding Round-Trip: `backend/src/lambda/__tests__/tool-config-resolver.property.test.ts` — Create/read integration bindings preserves values
- Partial Update Preserves Bindings: Same file — Updating integration bindings doesn't affect data store bindings
- Direction Field Round-Trip (Integrations): Same file — Direction on integration bindings round-trips correctly
- Direction Backward Compatibility (Integrations): Same file — Legacy integration bindings default to BIDIRECTIONAL
- Operations Registry: Coverage for all SaaS types, lookup consistency, empty for unknown types (`backend/src/utils/__tests__/operations-registry.property.test.ts`)
- Binding Aggregation: Worker_Wrapper collects all unique integration IDs (`arbiter/workerWrapper/__tests__/test_binding_aggregation_properties.py`)
- Agent Policies: `computeAgentPolicies` grants `sts:AssumeRole` on `citadel-ds-{id}` for every data store id and on no `citadel-int-{id}` role (`backend/src/utils/__tests__/policy-helpers.property.test.ts`)
- Fabricator Persistence: `store_tool_config_dynamo` persists integration bindings correctly (`arbiter/fabricator/__tests__/test_tools_config_binding_properties.py`)

### Running Tests

```bash
# Backend property tests
cd backend && npx jest --testPathPatterns="\.property\.test" --no-coverage

# Frontend property tests
cd frontend && npx jest --testPathPatterns="\.property\.test" --no-coverage

# Backend integration-related property tests
cd backend && npx jest --testPathPatterns="tool-config-resolver\.property" --no-coverage

# Frontend integration picker tests
cd frontend && npx jest --testPathPatterns="integration-picker\.property" --no-coverage

# Python binding aggregation tests
cd arbiter/workerWrapper && python -m pytest __tests__/test_binding_aggregation_properties.py -v

# All backend tests
cd backend && npm test

# All frontend tests
cd frontend && npm test
```

### Test Organization

```
backend/src/lambda/__tests__/
├── datastore-resolver.property.test.ts    # Properties 1, 2, 5 + adapter tests
├── tool-config-resolver.property.test.ts  # Properties 3, 4 + binding tests
├── health-monitor.property.test.ts        # Property 9
└── smoke-echo-lambda.test.ts              # Property 11 (Run tool smoke fixture)

backend/src/utils/__tests__/
├── operations-registry.property.test.ts   # Operations registry coverage
└── policy-helpers.property.test.ts        # Agent policy coverage

frontend/src/
├── pages/__tests__/
│   └── datastores-filter.property.test.ts # Property 6
└── components/__tests__/
    ├── datastore-wizard-usage.property.test.ts  # Property 7
    ├── pipeline-wizard.property.test.ts          # Property 8
    └── integration-picker.property.test.ts       # Property 10

arbiter/
├── workerWrapper/__tests__/
│   └── test_binding_aggregation_properties.py    # Binding aggregation
└── fabricator/__tests__/
    └── test_tools_config_binding_properties.py   # Fabricator persistence
```

## Architectural Decisions

| Decision | Rationale |
|----------|-----------|
| Usage field on DataStore, not on bindings | Usage is a property of the store itself (how the org classifies it), not how a tool uses it |
| Direction field on bindings, not on DataStore/Integration | Direction is per-tool — the same S3 bucket can be input for one tool and output for another |
| Bindings live on ToolConfig, not AgentConfig | Tools are reusable across agents; binding metadata belongs to the tool so any agent using it gets the right permissions |
| Operations Registry is static, not dynamic | SaaS API operations change infrequently; static registry avoids external API calls and is importable by both resolvers and Fabricator |
| AgentCore types excluded from registry | AWS_LAMBDA, AWS_SMITHY, MCP_SERVER discover operations dynamically at runtime |
| Health Monitor as separate Lambda | Health checks are long-running and should not block API requests |
| Tool Sandbox uses isolated Lambda execution | Tests exercise the real data path including credential resolution |
| Worker_Wrapper aggregates bindings | It already loads agent config and invokes the Credential Vender — natural place to merge tool bindings |
| Non-existent references accepted at creation | Tool creation doesn't validate integration existence; validation happens at runtime by the Credential Vender |
| IntegrationPicker and Operation Config Form as standalone components | Designed for reuse across IntegrationToolWizard, DataPipelineWizard, and future UIs |
| Backward compatibility via defaults | No migration required — missing `usage` defaults to BOTH, missing `direction` defaults to BIDIRECTIONAL |
| Discovery API filters server-side | Avoids over-fetching to the client |
| Enum values stored as uppercase | GraphQL enums use UPPER_SNAKE_CASE; resolvers normalize to uppercase on read and write |

## Design Principles

### Security

- **Least Privilege**: Scoped IAM roles per data store (`citadel-ds-{id}`) grant only the permissions for declared operations. INPUT bindings get read-only permissions, OUTPUT get write-only, BIDIRECTIONAL gets both.
- **Defense in Depth**: Usage and direction validated at GraphQL enum layer, resolver layer, and frontend TypeScript type. Binding fields validated at GraphQL enum layer, resolver layer, and frontend TypeScript type.

### Reliability

- **Graceful Degradation**: Health Monitor processes stores independently; Tool Sandbox enforces timeouts; Discovery API returns empty arrays instead of errors. Missing tool configs skipped, unresolvable roles skipped, empty operations handled gracefully.
- **Failure Isolation**: Each binding resolution is independent; one failure doesn't cascade.
- **Idempotency**: Create/update operations with usage/direction are idempotent; Health Monitor produces same results on repeated runs. `createToolConfig` with bindings is idempotent via DynamoDB `PutItem`.
- **Eventual Consistency**: Binding changes picked up on next agent invocation; no distributed locking needed.

### Operational Excellence

- **Observability**: All components emit structured JSON logs with entity IDs (`integrationId`, `toolId`, `agentId`, `dataStoreId`), status transitions, and error details for CloudWatch Logs Insights queries.

### Performance Efficiency

- **BatchGetItem**: Worker_Wrapper loads all tool configs in a single DynamoDB round-trip.
- **Static Registry**: O(1) operation lookup per integration type, no external API calls.
- **Short-Circuit**: When no tools have bindings, aggregation is skipped entirely.
- **Parallel Batch Processing**: Health Monitor processes stores in batches of 10 using `Promise.allSettled`.

### Cost Optimization

- **Bounded Execution**: Tool Sandbox enforces 30-second timeout and 512MB memory; Health Monitor skips PROVISIONING/DELETING/CREATED stores.
- **Short-Circuit**: When no bindings, aggregation is skipped entirely. Skip non-applicable stores in health checks.

## Best Practice Alignment

### AWS Well-Architected Framework

| Pillar | Implementation |
|--------|---------------|
| Security | Least-privilege directional scoping, defense-in-depth validation, scoped IAM roles per data store and integration, directional credential narrowing |
| Reliability | Independent store processing, idempotent operations, graceful degradation, independent binding resolution, skip-and-continue pattern |
| Operational Excellence | Structured logging, CloudWatch Logs Insights queries, version-based locking, CloudWatch integration |
| Performance Efficiency | Parallel batch processing, server-side filtering, BatchGetItem for tool configs, static in-memory Operations Registry |
| Cost Optimization | Bounded sandbox execution, selective health checking, short-circuit when no bindings, skip non-applicable stores in health checks |

### SOLID Principles

| Principle | Implementation |
|-----------|---------------|
| Single Responsibility | Each module has one job: Health Monitor, Sandbox, Discovery API, Picker, Form, Operations Registry handles lookups, Credential Vender handles IAM, Wizards handle UI |
| Open/Closed | IntegrationPicker and OperationConfigForm extensible via props, not modification. New integration types added as new registry keys without modifying existing entries |
| Interface Segregation | Components depend only on services they need. IntegrationToolWizard uses only `fabricatorService` + `listIntegrationOperations` |
| Dependency Inversion | Build Agent Tool Wizard depends on abstract picker interfaces. Consumers import `getOperations`/`getOperation` — never access registry internals directly |

## Adding Data Stores and Integrations to a New Component

To build a new component that uses data stores or integrations:

### 1. Reuse the Integration Picker

```tsx
import { IntegrationPicker } from '../components/IntegrationPicker';

<IntegrationPicker
  onSelect={(integration) => setSelected(integration)}
  selectedId={selected?.id}
  filterTypes={['CONFLUENCE', 'JIRA']}  // optional type filter
/>
```

The picker handles loading, filtering, status badges, and empty states. It accepts three props:

- `onSelect`: callback when user clicks an integration card
- `selectedId`: highlights the currently selected card
- `filterTypes`: restricts which integration types are shown

### 2. Reuse the Operation Config Form

```tsx
import { OperationConfigForm } from '../components/OperationConfigForm';

<OperationConfigForm
  integrationType="CONFLUENCE"
  operationId="search_pages"
  onSubmit={(values) => handleSubmit(values)}
  onChange={(values) => trackFormState(values)}
/>
```

The form fetches the operation descriptor, renders typed fields (string→text, number→numeric, boolean→toggle, object→JSON), validates required parameters, and shows a fallback when operations are unavailable.

### 3. Use the Usage Filter Utility

```tsx
import { filterDataStoresByUsage } from '../pages/datastoreFilterUtils';

const knowledgeStores = filterDataStoresByUsage(allStores, 'knowledge');
const writableStores = filterDataStoresByUsage(allStores, 'operational');
```

### 4. Use the Operation Filtering Utility

```tsx
import {
  getAvailableOperationsForUsage,
  isWriteOperationForKnowledgeStore,
} from '../components/datastore-wizard-usage-utils';

const ops = getAvailableOperationsForUsage('S3', 'knowledge');
// → ['read_object', 'list_objects']

const isWrite = isWriteOperationForKnowledgeStore('S3', 'write_object');
// → true
```

### 5. Filter Integrations Programmatically

```tsx
import { filterIntegrationsByType } from '../components/integration-picker-utils';

const confluenceOnly = filterIntegrationsByType(allIntegrations, ['CONFLUENCE']);
const allIntegrations = filterIntegrationsByType(allIntegrations, undefined); // no filter
```

### 6. Build Directional Bindings

```tsx
import { buildPipelineBindings } from '../components/pipeline-wizard-utils';

const { dataStoreBindings, integrationBindings } = buildPipelineBindings(
  { kind: 'dataStore', id: 'ds-input', type: 'S3', operations: ['read_object'] },
  { kind: 'dataStore', id: 'ds-output', type: 'DYNAMODB', operations: ['put_item'] },
);
// dataStoreBindings[0].direction === 'INPUT'
// dataStoreBindings[1].direction === 'OUTPUT'
```

### 7. Build Integration Bindings for a Tool

```tsx
import { IntegrationBinding, BindingDirection } from '../services/toolConfigService';

const binding: IntegrationBinding = {
  integrationId: selectedIntegration.id,
  integrationType: 'CONFLUENCE',
  operations: ['search_pages', 'get_page'],
  direction: 'INPUT' as BindingDirection,
};
```

### 8. Query the Discovery API

```graphql
query ListAvailableDataSources($orgId: String!, $usage: DataStoreUsage) {
  listAvailableDataSources(orgId: $orgId, usage: $usage) {
    dataStoreId
    name
    type
    capabilities
    scopedRoleArn
  }
}
```

### 9. Query Available Operations

```graphql
query ListIntegrationOperations($integrationType: String!) {
  listIntegrationOperations(integrationType: $integrationType) {
    operationId
    name
    description
    method
    parameters {
      name
      type
      required
      description
    }
  }
}
```

### 10. Add a New Data Store Adapter

1. Create `backend/src/lambda/adapters/my-adapter.ts` implementing `ConnectorAdapter`
2. Register it in `backend/src/lambda/adapters/registry.ts`
3. Add the type to `DataStoreType` enum in `backend/src/schema/schema.graphql`
4. Add operations to the Operations Registry in `backend/src/utils/operations-registry.ts`
5. Add read-only operations to `frontend/src/components/datastore-wizard-usage-utils.ts`

### 11. Add a New Integration Type to the Operations Registry

1. Add the type to `IntegrationType` enum in `backend/src/schema/schema.graphql`
2. Add operation descriptors to `OPERATIONS_REGISTRY` in `backend/src/utils/operations-registry.ts`:

```typescript
OPERATIONS_REGISTRY['MY_SERVICE'] = [
  {
    operationId: 'list_items',
    name: 'List Items',
    description: 'List all items',
    method: 'GET',
    parameters: [
      { name: 'limit', type: 'number', required: false, description: 'Max results' }
    ]
  }
];
```

3. Create an adapter in `backend/src/lambda/adapters/` implementing `ConnectorAdapter`
4. Register it in `backend/src/lambda/adapters/registry.ts`
5. The IntegrationPicker and OperationConfigForm will automatically pick up the new type
