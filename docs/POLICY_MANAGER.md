# Policy Manager

The Policy Manager is the IAM credential-vending subsystem that enforces least-privilege access across every resource type in the platform — datastores, integrations, and agents. It dynamically creates, attaches, assumes, and tears down scoped IAM roles at runtime so that no Lambda function or agent worker ever operates with more permissions than it needs for the task at hand.

## Table of Contents

- [Architecture Overview](#architecture-overview)
- [Core Concepts](#core-concepts)
- [Component Map](#component-map)
- [How It Works](#how-it-works)
- [Scoped Role Naming Convention](#scoped-role-naming-convention)
- [Transient Provisioner Role](#transient-provisioner-role)
- [Policy Computation](#policy-computation)
- [Cross-Account Access](#cross-account-access)
- [Retry and Resilience](#retry-and-resilience)
- [CDK Infrastructure Grants](#cdk-infrastructure-grants)
- [Permissions Boundaries](#permissions-boundaries)
- [Error Handling](#error-handling)
- [Testing Strategy](#testing-strategy)
- [Architectural Decisions](#architectural-decisions)
- [Best Practice Alignment](#best-practice-alignment)
- [Adding Policy Manager to a New Component](#adding-policy-manager-to-a-new-component)

---

## Architecture Overview

```
┌─────────────────────────────────────────────────────────────────────────┐
│                        Lambda / Agent Worker                            │
│                                                                         │
│  1. Adapter.requiredPolicies(config, accountId, region)                 │
│        ↓ returns PolicyStatement[]                                      │
│  2. PolicyManager.ensureRole(resourceId, policies, accountId, scope)    │
│        ↓ creates IAM role + attaches inline policy                      │
│  3. PolicyManager.assumeScopedRole(resourceId, accountId, scope)        │
│        ↓ returns { accessKeyId, secretAccessKey, sessionToken }         │
│  4. Adapter.connect(config, scopedCredentials)                          │
│        ↓ uses scoped creds to talk to the target service                │
│  5. PolicyManager.deleteRole(resourceId, scope)   ← on resource delete  │
└─────────────────────────────────────────────────────────────────────────┘
            │                    │                    │
            ▼                    ▼                    ▼
       ┌──────────┐         ┌──────────┐         ┌──────────┐
       │   IAM    │         │   STS    │         │  Target  │
       │ (roles)  │         │ (assume) │         │ Service  │
       └──────────┘         └──────────┘         └──────────┘
```

The flow is always the same regardless of scope:

1. An adapter declares what IAM actions it needs via `requiredPolicies()`.
2. `PolicyManager.ensureRole()` creates (or updates) a dedicated IAM role with exactly those permissions.
3. `PolicyManager.assumeScopedRole()` returns temporary STS credentials bound to that role.
4. The adapter uses those credentials to interact with the target AWS service.
5. On resource deletion, `PolicyManager.deleteRole()` cleans up the role and its inline policy.

---

## Core Concepts

### PolicyScope

A discriminated union that controls the role name prefix and logically separates IAM roles by resource type:

```typescript
type PolicyScope = 'datastore' | 'integration' | 'agent' | 'eval' | 'import';
```

Each scope gets its own prefix so that CDK wildcard grants (`arn:aws:iam::*:role/citadel-ds-*`) can be scoped per Lambda function. This means the datastore resolver Lambda can only manage `citadel-ds-*` roles, the agent credential vender and publish handler only `citadel-agent-*` roles, and so on. Only the integration resolver mints `citadel-int-*` roles (CIT-782), and the gateway registration handler deletes them. Only the import resolver mints `citadel-imp-*` roles (CIT-218), and the agent configuration resolver deletes them.

### PolicyStatement

The minimal unit of permission declaration. Every adapter returns arrays of these:

```typescript
interface PolicyStatement {
  actions: string[];   // e.g. ['s3:GetObject', 's3:PutObject']
  resources: string[]; // e.g. ['arn:aws:s3:::my-bucket/*']
}
```

### RequiredPolicies

Adapters return separate policy sets for provisioning vs. connecting:

```typescript
interface RequiredPolicies {
  provision: PolicyStatement[];  // Permissions needed to create a new resource
  connect: PolicyStatement[];    // Permissions needed to use an existing resource
}
```

This separation means a `CONNECT_EXISTING` operation never gets `CreateBucket` or `CreateTable` permissions.

### ScopedCredentials

The temporary credentials returned by `assumeScopedRole()`:

```typescript
interface ScopedCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
}
```

---

## Component Map

| File | Role |
|------|------|
| `backend/src/utils/policy-manager.ts` | Core `PolicyManager` class — role CRUD, STS assume, retry logic |
| `backend/src/utils/policy-helpers.ts` | `computeIntegrationPolicies()` and `computeAgentPolicies()` — dynamic policy builders |
| `backend/src/adapters/base.ts` | `PolicyStatement`, `RequiredPolicies`, `ConnectorAdapter` interface |
| `backend/src/adapters/errors.ts` | `PermissionError` thrown by PolicyManager on IAM/STS failures |
| `backend/src/lambda/datastore-resolver.ts` | Uses PolicyManager for datastore scope |
| `backend/src/lambda/integration-resolver.ts` | Does not use PolicyManager; its only `sts:AssumeRole` calls (`connection-tester.ts:480`, `:609`) target the caller-supplied `executionRoleArn` |
| `backend/src/lambda/agent-credential-vender.ts` | Uses PolicyManager for agent scope |
| `backend/src/adapters/integration/base-integration-adapter.ts` | Delegates to `computeIntegrationPolicies()` |
| `backend/src/lambda/adapters/*.ts` | 20+ concrete adapters, each implementing `requiredPolicies()` |
| `backend/src/utils/import-invoke-role.ts` | The per-import invoke role (CIT-218): its policy, mint, delete, assume and the short-lived test role |
| `backend/lib/backend-stack.ts` | CDK grants for `citadel-ds-*` roles, for `citadel-int-*` roles (mint and manage for the integration resolver, delete for the gateway registration handler) and for `citadel-imp-*` roles (delete for the agent configuration resolver, assume for the message handler) |
| `backend/lib/registry-stack.ts` | CDK grants for `citadel-imp-*` roles: mint, manage and assume for the import resolver (CIT-218) |
| `backend/lib/arbiter-stack.ts` | CDK grants for `citadel-agent-*` roles |

---

## How It Works

### 1. Role Creation — `ensureRole()`

```typescript
async ensureRole(
  resourceId: string,
  policies: PolicyStatement[],
  accountId: string,
  scope?: PolicyScope,          // defaults to 'datastore'
  crossAccountRoleArn?: string  // optional cross-account trust
): Promise<void>
```

This method:

1. Derives the role name from the scope prefix and resource ID (e.g. `citadel-ds-<uuid>`).
2. Resolves the calling Lambda's execution role ARN from STS `GetCallerIdentity`.
3. Builds a trust policy that allows the Lambda execution role (and optionally a cross-account role) to assume the new role.
4. Calls `iam:CreateRole` with the trust policy, the tags (`ManagedBy: citadel`, `ResourceId`, `Scope`) and the family's permissions boundary (see [Permissions Boundaries](#permissions-boundaries)). The boundary ARN comes from the function's environment; if it is missing or belongs to another family, `ensureRole` throws a `PermissionError` before any IAM call.
5. If the role already exists (`EntityAlreadyExistsException`), it silently continues — making the operation idempotent. It does not change the boundary of an existing role; `scripts/attach-permissions-boundaries.ts` does that.
6. Calls `iam:PutRolePolicy` to attach an inline policy named `DataStoreAccess` containing exactly the actions and resources from the `PolicyStatement[]` array.

The inline policy document is built by the static `buildPolicyDocument()` method:

```typescript
static buildPolicyDocument(policies: PolicyStatement[]): Record<string, any> {
  return {
    Version: '2012-10-17',
    Statement: policies.map(p => ({
      Effect: 'Allow',
      Action: p.actions,
      Resource: p.resources,
    })),
  };
}
```

### 2. Credential Assumption — `assumeScopedRole()`

```typescript
async assumeScopedRole(
  resourceId: string,
  accountId: string,
  scope?: PolicyScope,
  crossAccountRoleArn?: string
): Promise<ScopedCredentials>
```

This method:

1. Constructs the role ARN: `arn:aws:iam::<accountId>:role/<scopePrefix><resourceId>`.
2. If a cross-account role ARN is provided, first assumes that role to get intermediate credentials, then creates a new STS client with those credentials.
3. Calls `sts:AssumeRole` on the scoped role with a session name of `citadel-<scope>-<resourceId>`.
4. Returns the temporary credentials.
5. Both the cross-account assume and the scoped assume use `retryWithBackoff()` to handle IAM eventual consistency.

### 3. Role Deletion — `deleteRole()`

```typescript
async deleteRole(resourceId: string, scope?: PolicyScope): Promise<void>
```

Performs a two-step cleanup:

1. `iam:DeleteRolePolicy` to remove the inline policy.
2. `iam:DeleteRole` to remove the role itself.

Both steps tolerate `NoSuchEntityException` so the operation is idempotent — safe to call even if the role was already cleaned up.

`createDataStore` also calls `deleteRole()` in a `finally` for the transient provisioner role it mints for `CREATE_NEW` provisioning. If that call never runs or fails, the hourly orphan sweeper deletes the role later; see [Transient Provisioner Role](#transient-provisioner-role).

### 4. Backward Compatibility

The `scope` parameter was added after the initial datastore-only implementation. To avoid breaking existing callers, `ensureRole()` and `assumeScopedRole()` accept the scope as an optional parameter that defaults to `'datastore'`. They also detect if the fourth argument looks like an ARN (rather than a scope string) and treat it as `crossAccountRoleArn` for backward compatibility.

---

## Scoped Role Naming Convention

| Scope | Prefix | Example Role Name | CDK Wildcard Grant |
|-------|--------|-------------------|--------------------|
| `datastore` | `citadel-ds-` | `citadel-ds-a1b2c3d4-...` | `arn:aws:iam::<account>:role/citadel-ds-*` |
| `integration` | `citadel-int-` | `citadel-int-e5f6g7h8-...` | `arn:aws:iam::<account>:role/citadel-int-*` |
| `agent` | `citadel-agent-` | `citadel-agent-i9j0k1l2-...` | `arn:aws:iam::<account>:role/citadel-agent-*` |
| `import` | `citadel-imp-` | `citadel-imp-<recordId>` | `arn:aws:iam::<account>:role/citadel-imp-*` |

The datastore family also holds two kinds of role that are not tenant-assumable: the transient `citadel-ds-prov-<dataStoreId>` (see [Transient Provisioner Role](#transient-provisioner-role)) and the read-only `citadel-ds-ro-<dataStoreId>` (see [Read-Only Twin Role](#read-only-twin-role)). Both match the `citadel-ds-*` grants and carry the datastore permissions boundary.

The naming convention is critical because:

- CDK stacks grant IAM permissions using wildcard patterns on these prefixes. If the prefix changes, the Lambda functions lose the ability to create/delete roles.
- The `policy-scope-roles.test.ts` test suite explicitly validates that `getRoleName()` produces the expected prefixes and that all three scopes produce distinct prefixes.
- Tags on each role (`ManagedBy: citadel`, `ResourceId`, `Scope`) enable auditing and automated cleanup.

---

## Transient Provisioner Role

**Purpose.** Some adapters create the resource they then connect to (`provisionMode: CREATE_NEW`, for example `s3:CreateBucket`). Create-time permissions must never reach the tenant-assumable `citadel-ds-<dataStoreId>` role, which is minted for connecting. For an adapter that sets `provisionRequiresScopedCredentials` (today the S3 adapter), `createDataStore` therefore mints a second, short-lived role that holds only the adapter's `provision` policies.

| Property | Value |
|----------|-------|
| Name | `citadel-ds-prov-<dataStoreId>` (PolicyManager resource id `prov-<dataStoreId>`, scope `datastore`) |
| Trust | the datastore resolver's execution role only. No `crossAccountRoleArn`, no additional principal, no external id; it is assumed without the tenant's cross-account hop |
| Permissions | the adapter's `provision` policies, as the inline policy `DataStoreAccess` |
| Boundary | the datastore permissions boundary, like every `citadel-ds-*` role |
| Tags | the usual `ManagedBy`, `ResourceId`, `Scope`, `citadel:org` and `citadel:datastore`, the tenant's provisioning tags, and `citadel:transient=true`. The transient tag is set last, so a tenant tag of the same name cannot change it |
| Lifetime | one provisioning call: created before `adapter.provision()`, deleted in a `finally` whether provisioning succeeded or failed |

The delete in the `finally` is best-effort. A failed delete is logged (`failed to delete provisioner role`) and does not change the provisioning outcome. A Lambda timeout or crash between creating the role and the `finally` skips the delete altogether. Either way the role is orphaned, with `s3:CreateBucket` and similar permissions still attached, trusted only by the platform role.

**Orphan sweeper.** `ProvisionerRoleSweeperFunction` (`backend/src/lambda/provisioner-role-sweeper-handler.ts`, defined in `backend/lib/telemetry-stack.ts` with the other scheduled reconcilers, because the backend stack is being split and must not gain resources) runs hourly and deletes a role only when all three hold:

1. the name starts with `citadel-ds-prov-`;
2. the role carries the tag `citadel:transient=true`;
3. `CreateDate` is more than 2 hours ago. The resolver times out at 10 minutes, so a role in use is never old enough.

Roles created before the transient tag existed have no tag and are never swept; delete them by hand. The sweeper removes the inline policies, detaches managed policies, then deletes the role, oldest first, at most 25 roles per run (`PROVISIONER_SWEEP_MAX_ROLES`). With `PROVISIONER_SWEEP_DRY_RUN=true` it logs `would sweep <role>` and deletes nothing. It logs one line per swept role and publishes `ProvisionerRolesSwept` and `ProvisionerRoleSweepErrors` (Count, dimension `Environment`) to `Citadel/Reconciler`. The alarm `citadel-provisioner-role-sweeper` fires on one or more errors in an hour; triage is in [RUNBOOKS.md](RUNBOOKS.md#citadel-provisioner-role-sweeper). Its IAM is narrow:

| Action | Resource |
|--------|----------|
| `iam:ListRoles` | `*` (the API has no resource-level scoping; the code keeps only the prefix above) |
| `iam:GetRole`, `iam:ListRolePolicies`, `iam:DeleteRolePolicy`, `iam:ListAttachedRolePolicies`, `iam:DetachRolePolicy`, `iam:DeleteRole` | `arn:aws:iam::<account>:role/citadel-ds-prov-*` |
| `cloudwatch:PutMetricData` | `*`, with `cloudwatch:namespace` = `Citadel/Reconciler` |

It grants no role-minting action (`iam:CreateRole`, `iam:AttachRolePolicy`, `iam:PutRolePolicy`) and no boundary change, so it falls outside the minting guards in [Guards](#guards). The prefix, the tag key and the tag value live in `backend/src/utils/provisioner-role.ts`, shared by the resolver and the sweeper.

---

## Read-Only Twin Role

**Purpose.** The `cap-docparse` broker ([DOCUMENT_BROKER.md](DOCUMENT_BROKER.md)) reads one object of an S3 data store for an agent. It must not hold the store's own role (list, read and write the bucket) and no existing role is changed for it. `citadel-ds-ro-<dataStoreId>` is a second role per S3 store that can only read objects.

| Property | Value |
|----------|-------|
| Name | `citadel-ds-ro-<dataStoreId>` (PolicyManager resource id `ro-<dataStoreId>`, scope `datastore`), from `backend/src/utils/ds-read-twin.ts` |
| Trust | the datastore resolver's execution role (the creator) and the `cap-docparse` broker role, both by ARN. `ensureRole` takes the broker role as an additional trusted principal (`/citadel/docparse-broker-role-<env>` in SSM). An operator script names the resolver role itself through the `trustedCallerRoleArn` option, so the operator is not put in the trust |
| Permissions | `s3:GetObject` on `arn:aws:s3:::<bucket>/*`, as the inline policy `DataStoreAccess`. The bucket must be a plain bucket name (lower-case letters, digits, hyphens, periods) |
| Boundary | the datastore permissions boundary, like every `citadel-ds-*` role; the boundary already allows `s3:GetObject` on any bucket |
| Tags | the usual system tags, the store's tags and `citadel:read-twin=true`, set last |
| Created for | an S3 store with no `crossAccountRoleArn`: after `createDataStore` and `connectDataStore`; the policy follows `updateDataStore` when the bucket changes; `deleteDataStore` deletes it |
| Existing stores | `backend/scripts/backfill-datastore-read-twins.ts` (dry run by default) |

The resolver needs no new IAM action for it: creating, writing and deleting `citadel-ds-*` roles under the datastore boundary is already granted. The one addition is `ssm:GetParameter` on the broker role parameter. A failure to make, change or delete a twin is logged and never fails the data store operation. The provisioner role sweeper only acts on names that start with `citadel-ds-prov-`, so it never touches a twin.

---

## Policy Computation

### Datastore Policies

Each datastore adapter implements `requiredPolicies()` directly. For example, the S3 adapter:

```typescript
// S3Adapter.requiredPolicies()
return {
  provision: [
    { actions: ['s3:CreateBucket', 's3:PutBucketVersioning', ...], resources: ['*'] },
  ],
  connect: [
    { actions: ['s3:HeadBucket', 's3:ListBucket', 's3:GetObject', 's3:PutObject'],
      resources: [bucketArn, `${bucketArn}/*`] },
  ],
};
```

The DynamoDB adapter similarly scopes connect policies to the specific table ARN and its indexes.

### Integration Policies

Integration adapters delegate to `computeIntegrationPolicies()` in `policy-helpers.ts`. This function generates up to four policy types based on the integration's configuration:

1. **Secret read** — `secretsmanager:GetSecretValue` scoped to the integration's secret ARN.
2. **SSM parameter read** — `ssm:GetParameter` scoped to the integration's parameter prefix.
3. **AgentCore gateway invocation** — `bedrock-agentcore:InvokeGatewayTarget` for `AWS_LAMBDA`, `AWS_SMITHY`, and `MCP_SERVER` types.
4. **Lambda invocation** — `lambda:InvokeFunction` for `AWS_LAMBDA` types with a configured `lambdaArn`.

### Integration Roles for Capability Brokers (CIT-782)

A capability broker is a platform Lambda named `citadel-cap-<name>-<environment>` with an `AWS_IAM` function URL. An organisation registers one as an `AWS_LAMBDA` integration, and the integration resolver mints that integration's role through `backend/src/utils/integration-role.ts`:

- **Which integrations get a role.** Only an `AWS_LAMBDA` integration whose `config.lambdaArn` is a function named `citadel-cap-<name>-<environment>` in this account, this region and this environment, with no version or alias qualifier and no wildcard. Any other `AWS_LAMBDA` integration (a customer function behind the AgentCore gateway) gets no role, and its create makes no IAM call. An update that changes `lambdaArn`, and a reconcile, send a delete for a leftover role; that is success when none exists.
- **The role.** `citadel-int-<integrationId>`, created under the integration permissions boundary and tagged `citadel:org` and `citadel:integration`. The integration id is generated by the resolver; a client-supplied id never names a role. The inline policy is one statement: `lambda:InvokeFunctionUrl` on that one broker. The trust policy names the minting Lambda's role and never an agent role.
- **Create.** The role is minted before the secret, the parameters or the row. A create that cannot mint it is refused, and a create that fails afterwards deletes the role again. A broker integration (CIT-813) then writes no secret, no parameters and no gateway event: the row holds `config.lambdaArn` and the broker's keys only. Its connection test reads the broker's function URL configuration, so the integration resolver holds one read grant for it: `lambda:GetFunctionUrlConfig` on `function:citadel-cap-*-<environment>` in this account and region. It holds no invoke action and no `sts:AssumeRole` on `citadel-int-*`.
- **Update.** When an update changes `lambdaArn`, the role is rewritten to the new broker, or deleted when the new function is not a broker, before the row is written. A failed update puts the previous role back. `reconcileIntegration` repeats the same sync, so it repairs a role that a partly failed update left behind.
- **Delete.** `deleteIntegration` emits `integration.disconnect.requested`; the gateway registration handler deletes the role (policy, then role) after the secret and the parameters and before the row. A role that is already gone is success; any other failure keeps the row and the event is retried. `disconnectIntegration` (keep resources) leaves the role.
- **What it does not do.** No agent role may assume `citadel-int-*` and no function holds `sts:AssumeRole` on it, so an agent does not use these roles. An agent calls a broker with its own session instead (CIT-826): the credential vender adds `lambda:InvokeFunctionUrl` on the declared brokers' functions to the agent's role and session policy, and the broker authorises that session by the agent's own record (see [AGENT_PERMISSIONS.md](AGENT_PERMISSIONS.md#capability-brokers)).

### Import Invoke Roles (CIT-218)

An administrator may import an AgentCore runtime, a Lambda function or a Bedrock agent of the platform account. The record carries a server-stamped approval of exactly that target (`invocation.platformTargetApproval`). The import resolver mints that record's role through `backend/src/utils/import-invoke-role.ts`:

- **Which records get a role.** Only a record of protocol `AGENTCORE_RUNTIME`, `LAMBDA_INVOKE` or `BEDROCK_AGENT` whose approval is valid for its current target in this account. A cross-account record (invoked by assuming the customer's role), an `HTTP_ENDPOINT` or `MCP` record, and a record with no approval get none, and their import makes no IAM call. The target must be one concrete resource of this account in the `aws` partition; a wildcard or a path segment is refused.
- **The role.** `citadel-imp-<recordId>`, created under the import permissions boundary and tagged `citadel:org` and `citadel:import`. The record id is the Registry's, never a client's. The inline policy is one statement: `bedrock-agentcore:InvokeAgentRuntime` on the runtime and its `runtime-endpoint/*`, `lambda:InvokeFunction` on the function and `:*` (versions and aliases), or `bedrock:InvokeAgent` on the one agent alias (`TSTALIASID` when the handle has none).
- **Trust.** The minting import resolver and the agent message handler (named by `IMPORT_INVOKE_TRUSTED_ROLE_ARNS`). Never an agent role: PolicyManager refuses one for every scope but `agent`.
- **Create, replace, delete.** `importAgent` mints after the record write, and removes the record again if the role cannot be made. A replace brings the role to the new target (or deletes it when the replacement is a cross-account record) before the write, and puts the old one back if the write fails. `deleteAgentConfig` deletes the role before the record, and keeps the record when the delete fails.
- **Invoke.** The message handler and a test or probe assume the role and give the credentials to the adapter, which reads them as vended credentials. A test or probe of a candidate that has no record yet uses a `citadel-imp-t-<uuid>` role that exists for that one call and is deleted after it; a failed delete leaves one unused role pinned to one target, and the mint script lists it.
- **Functions.** The import resolver holds the conditioned minting grant (`iam:CreateRole` and `iam:PutRolePolicy` only with the import boundary), `iam:GetRole`, `iam:TagRole`, `iam:DeleteRole` and `iam:DeleteRolePolicy` on `role/citadel-imp-*`, and `sts:AssumeRole` on `role/citadel-imp-*` with no external id (the role is in this account). The message handler holds `sts:AssumeRole` on `role/citadel-imp-*` and no IAM action. The agent configuration resolver holds `iam:DeleteRole` and `iam:DeleteRolePolicy` on `role/citadel-imp-*` and cannot create or assume one. `backend/test/registry-stack-import-invoke-scoping.test.ts` and `backend/test/backend-stack-import-invoke-roles.test.ts` pin these.
- **What was removed.** The import resolver's account-wide `lambda:InvokeFunction` and `execute-api:Invoke` on `function:*` and `execute-api:*`, its `bedrock-agentcore:InvokeAgentRuntime` on `runtime/*` and `bedrock:InvokeAgent` on `agent-alias/*`, and the `Project=Citadel` Deny that narrowed them. The boundary now carries that Deny. The message handler keeps its `bedrock-agentcore:InvokeAgentRuntime` on `runtime/*` for the platform's own agents, which it reads from SSM.
- **Existing imports.** `backend/scripts/mint-import-invoke-roles.ts` (dry run by default; `--apply` writes; `--record-id` is the canary) makes the missing role of each existing approved record, writes the one-statement policy again of an existing role whose policy differs, and lists unneeded `citadel-imp-*` roles. It reads the Registry one record at a time (`--delay-ms`, default 250) and stops with exit code 1, before any IAM call, when a record cannot be read. It never deletes a role and never changes a trust policy (a role whose trust differs is only reported). See [backend/scripts/README.md](../backend/scripts/README.md#mint-import-invoke-roles-cit-218-cit-824). It needs `--registry-id`, `--resolver-role-arn` and `--handler-role-arn`, `AWS_REGION`, and with `--apply` `PERMISSIONS_BOUNDARY_ARN_IMPORT`. The operator is not put in any trust policy.

### Agent Policies

`computeAgentPolicies()` generates policies based on an agent's declared permissions:

```typescript
interface AgentPermissions {
  models?: string[];       // Bedrock model IDs → bedrock:InvokeModel
  dataStores?: string[];   // DataStore IDs → sts:AssumeRole on citadel-ds-<id>
  integrations?: string[]; // Integration IDs → no statement by themselves (no agent role may assume a citadel-int role); org-checked only. The vender turns a broker integration into capabilityBrokerArns
  capabilityBrokerArns?: string[]; // CIT-826: broker functions of this account and region → one lambda:InvokeFunctionUrl statement; set by the vender from integration rows, never from the request
}
```

This creates a permission chain: an agent's scoped role grants `sts:AssumeRole` on datastore roles, which in turn grant access to the actual AWS resources. Integrations add no statement (CIT-678): the credential vender refuses a vend whose permissions produce no statement, such as an integration-only request. This is a deliberate two-hop design that ensures agents can only access resources they've been explicitly granted.

---

## Cross-Account Access

PolicyManager supports cross-account resource access through a two-hop STS assume pattern:

```
Lambda Execution Role
  → sts:AssumeRole(crossAccountRoleArn)     ← hop 1: into the remote account
    → sts:AssumeRole(citadel-ds-<id>)     ← hop 2: into the scoped role
```

When `crossAccountRoleArn` is provided:

1. The trust policy on the scoped role includes both the Lambda execution role and the cross-account role as principals.
2. `assumeScopedRole()` first assumes the cross-account role, then uses those intermediate credentials to assume the scoped role.

When no cross-account role is provided, the trust policy contains a single principal (the Lambda execution role as a string, not an array), and `assumeScopedRole()` directly assumes the scoped role.

---

## Retry and Resilience

### `retryWithBackoff()`

```typescript
async retryWithBackoff<T>(
  fn: () => Promise<T>,
  maxRetries: number,
  baseDelayMs: number
): Promise<T>
```

A generic exponential backoff retry mechanism used internally for STS `AssumeRole` calls. IAM role creation has eventual consistency — a role may not be assumable immediately after creation. The retry handles this:

- **Initial attempt** + up to `maxRetries` additional attempts.
- **Delay formula**: `baseDelayMs * 2^attempt` (exponential backoff).
- **On exhaustion**: throws the last error encountered.

The datastore resolver inserts a 2-second delay between `ensureRole()` and `assumeScopedRole()` as an additional buffer for IAM propagation. The `assumeScopedRole()` method itself uses 3 retries with a 2-second base delay (so delays of 2s, 4s, 8s).

For cross-account assumes, the first hop uses 3 retries with a 1-second base delay.

### Property-Based Testing of Retry

The retry mechanism is validated with property-based tests (fast-check) that verify:

- Operations that fail ≤ `maxRetries` times then succeed → returns success.
- Operations that fail > `maxRetries` times → throws the last error.
- Delay between attempt `i` and `i+1` is approximately `baseDelayMs * 2^i`.

---

## CDK Infrastructure Grants

Each Lambda function that uses PolicyManager needs two sets of IAM permissions granted at the CDK level:

### 1. IAM Role Management Permissions

The grants are built by `roleMintingStatements()` in `backend/lib/permissions-boundaries.ts`. Each call returns three statements for one role family:

```typescript
// backend-stack.ts — datastore resolver
for (const statement of roleMintingStatements({
  family: 'datastore',
  account: this.account,
  environment: props.environment,
  managementActions: ['iam:DeleteRole', 'iam:GetRole', 'iam:DeleteRolePolicy',
                      'iam:TagRole', 'iam:ListRoleTags', 'iam:PassRole'],
})) {
  dataStoreResolverFunction.addToRolePolicy(statement);
}
```

| Statement | Actions | Condition |
|-----------|---------|-----------|
| `MintRolesWithFamilyBoundary` | `iam:CreateRole`, `iam:PutRolePolicy` on `role/citadel-<family>-*` | `StringEquals iam:PermissionsBoundary` = the family's boundary ARN |
| `ManageFamilyRoles` | the function's read, tag, delete and pass actions | none: none of them can widen a role |
| `DenyBoundaryTampering` (Deny) | `iam:PutRolePermissionsBoundary`, `iam:DeleteRolePermissionsBoundary` on every role in the account | none |

`iam:AttachRolePolicy` is never granted. If a grant ever includes it, it needs the same condition: the guard test treats `iam:CreateRole`, `iam:AttachRolePolicy` and `iam:PutRolePolicy` as the minting actions.

Which function holds which family:

| Stack | Function | Family |
|-------|----------|--------|
| `backend-stack.ts` | datastore resolver | `citadel-ds-*` |
| `arbiter-stack.ts` | agent credential vender, worker wrapper | `citadel-agent-*` |
| `gateway-stack.ts` | app publish handler | `citadel-agent-*` |
| `registry-stack.ts` | import resolver (mint, manage, assume) | `citadel-imp-*` |
| `backend-stack.ts` | agent configuration resolver (delete only), agent message handler (assume only) | `citadel-imp-*` |

The functions that run PolicyManager (the three TypeScript ones; the Python worker wrapper holds the grant but never mints) also get the family's boundary ARN as an environment variable (`PERMISSIONS_BOUNDARY_ARN_AGENT`, `PERMISSIONS_BOUNDARY_ARN_DATASTORE`). The integration resolver is the one function that mints `citadel-int-*` roles (CIT-782), so it holds the conditioned minting grant (`iam:CreateRole` and `iam:PutRolePolicy` only with the integration boundary), the management actions `iam:GetRole`, `iam:TagRole`, `iam:DeleteRole` and `iam:DeleteRolePolicy` on `role/citadel-int-*` (it undoes a role when an update or a create fails), and `PERMISSIONS_BOUNDARY_ARN_INTEGRATION`. The gateway registration handler holds `iam:DeleteRole` and `iam:DeleteRolePolicy` on `role/citadel-int-*` and nothing that creates or changes a role: it deletes the role when `deleteIntegration` tears the integration down. `backend/test/minting-grants-permissions-boundary.guard.test.ts` pins both grants. The import resolver is the one function that mints `citadel-imp-*` roles (CIT-218): it holds the same three statements for the import boundary (the conditioned `iam:CreateRole` and `iam:PutRolePolicy`, the management actions `iam:GetRole`, `iam:TagRole`, `iam:DeleteRole` and `iam:DeleteRolePolicy` on `role/citadel-imp-*`, and the tamper deny) and `PERMISSIONS_BOUNDARY_ARN_IMPORT`. No function holds `sts:AssumeRole` on `citadel-int-*` (the grant was removed in CIT-643 and nothing assumes these roles), and `backend/test/backend-stack-cross-account-assume-external-id.test.ts` fails if any function in the synthesised backend template gets an Allow for `sts:AssumeRole` on `role/citadel-int-*`.

### 2. STS Permissions

```typescript
new iam.PolicyStatement({
  actions: ['sts:AssumeRole', 'sts:GetCallerIdentity'],
  resources: ['*'],
})
```

`sts:AssumeRole` uses `resources: ['*']` because the scoped roles are created dynamically and their ARNs aren't known at deploy time. The actual access control is enforced by the trust policy on each scoped role, which only allows the specific Lambda execution role to assume it.

---

## Permissions Boundaries

Every role PolicyManager mints carries a permissions boundary. Without one, a Lambda that can call `iam:CreateRole` and `iam:PutRolePolicy` on `citadel-*` roles, and `sts:AssumeRole` on them, can write an administrator policy onto a role it just created and assume it. A boundary caps what the role can do whatever its inline policy says, and the grants only let a Lambda create a role, or write its policy, while the role carries the boundary.

### One boundary per family

`citadel-boundary-<agent|ds|int|imp>-<environment>` is a managed policy created in `BackendStack` (the stack deployed first), one for each role family. The documents are built by `buildBoundaryDocument()` in `backend/src/utils/permissions-boundary.ts`, sized from what each family is given today:

| Family | Allowed (cap) | Denied |
|--------|---------------|--------|
| `citadel-agent-*` | `bedrock:InvokeModel*` on foundation models and this account's inference profiles; `sts:AssumeRole` on this account's `citadel-ds-*` roles | `iam:*`, `organizations:*`, `account:*`; every `sts:*` on any resource except the `citadel-ds-*` role family |
| `citadel-ds-*` | the union of every adapter's `connect` policy, the S3 adapter's scoped `provision` policy and the Bedrock knowledge-base service role, on this account's resources in the stack region (S3 buckets and objects are account-neutral) | `iam:*`, `organizations:*`, `account:*`, `sts:*` |
| `citadel-int-*` | `secretsmanager:GetSecretValue`, `ssm:GetParameter`, `bedrock-agentcore:InvokeGatewayTarget` and `lambda:InvokeFunction` on this account's resources in the stack region; `lambda:InvokeFunctionUrl` on this account's `citadel-cap-*` functions in the stack region and on no other function | `iam:*`, `organizations:*`, `account:*`, `sts:*` |
| `citadel-imp-*` | `lambda:InvokeFunction`, `bedrock-agentcore:InvokeAgentRuntime` and `bedrock:InvokeAgent` on this account's functions, runtimes and agent aliases in any region | `iam:*`, `organizations:*`, `account:*`, `sts:*`; the same three invokes on every resource tagged `Project=Citadel` |

No Allow statement names `*` or a `service:*` action, none is open on `Resource: *`, and every allowed ARN names this account, an S3 bucket or a foundation model. A boundary never grants anything: a role can do only what its own policy and its boundary both allow. `src/utils/__tests__/permissions-boundary.test.ts` walks the adapter registry and fails when an adapter asks for an action or resource outside the datastore boundary, so a new adapter cannot ship a policy its role would be denied.

Things the cap changes:

- A legacy role whose inline policy still holds a pre-C3 wildcard (`dynamodb:DeleteTable` on `*`) loses it once the boundary is attached. `attach-permissions-boundaries.ts` lists these before it writes; `migrate-datastore-roles.ts` is the script that narrows the policy itself.
- An app's `PERMISSION#` rows (read by the publish handler) become part of an agent role's inline policy. Nothing in this repository writes them. Whatever is stored there is now capped to model invocation and assuming ds/int roles.
- `citadel-eval-*` (the `eval` scope) has no family, so `ensureRole` refuses it. No function holds a grant for it.

### Rolling out the boundaries

Roles minted before this change have no boundary, and the conditioned grants refuse `PutRolePolicy` on a role without one. `ensureRole` writes the policy of an existing role on every call, so the order matters:

1. Deploy the backend stack alone (`./deploy.sh citadel-backend-<env>`). It creates the four boundary policies and the datastore, integration and import grants.
2. Run the attach script immediately (dry run first):

   ```bash
   cd backend
   npx ts-node --project tsconfig.scripts.json scripts/attach-permissions-boundaries.ts \
     --environment <env> --region <region>            # lists roles and what the boundary will cut
   npx ts-node --project tsconfig.scripts.json scripts/attach-permissions-boundaries.ts \
     --environment <env> --region <region> --apply
   ```

   `--role-name <name>` limits a run to one role (canary). A role that holds a different boundary is reported as a conflict and never changed. The script is idempotent and exits 1 on any error or conflict.
3. Deploy the remaining stacks (arbiter, gateway). They carry the agent grants and the environment variables.

`deploy.sh` enforces this order. After the backend stack it runs the read-only `npm run boundaries:check --prefix backend -- --environment <env> --region <region>` (the script with `--check`) and refuses the gateway and arbiter stacks, and whatever depends on the arbiter, while a minted role lacks its boundary. A single-stack deploy of the arbiter or gateway stack runs the check first. It prints the attach commands above and fails the run; the stacks that mint no roles still deploy. `--allow-unbounded-roles` turns the refusal into a warning. `--check` exits 0 when every minted role carries its family boundary, 1 when a role lacks it or on any error or conflict, and 3 when the boundary policies do not exist yet (deploy `citadel-backend-<env>` first). It cannot be combined with `--apply` and ends with a machine-readable line, `BOUNDARY_CHECK attached=<n> missing=<n> conflicts=<n> errors=<n>`. See [Permissions boundary preflight](DEPLOYMENT.md#8-permissions-boundary-preflight).

Between steps 1 and 2 an existing `citadel-ds-*` role cannot have its policy rewritten, so a datastore connect that has to re-issue the role's policy fails with a `PermissionError` that names the missing boundary and this script. The window is the time it takes to run step 2. A new environment has no existing roles, so a plain `deploy.sh` is enough.

`migrate-datastore-roles.ts` and `resync-datastore-roles.ts` call `ensureRole`, so with `--apply` they need `PERMISSIONS_BOUNDARY_ARN_DATASTORE` set to the `citadel-boundary-ds-<environment>` ARN.

### Narrowing existing `citadel-ds-*` roles

`ensureRole` rewrites a role's policy only when a datastore is connected again, so a role minted before the connect-only policies keeps its old grant until then. `migrate-datastore-roles.ts` rewrites it for every AWS datastore type in the registry (`MIGRATED_TYPES`: S3, DynamoDB, RDS, Aurora, Redshift, OpenSearch, Neptune, Timestream, ElastiCache, Keyspaces, DocumentDB, Lake Formation, S3 Tables, SageMaker and knowledge bases). Snowflake, Databricks and the external types have no AWS role and are not scanned.

A role needs a rewrite when its policy holds a wildcard resource, a `Delete*`/`Create*`/`APIAccessAll` action, or any action or resource outside the adapter's connect policy (for example `cluster:*` where the connect policy names one cluster). A row whose config yields no connect grant (identifier missing or malformed) is skipped and its role is left unchanged.

```bash
cd backend
npx ts-node --project tsconfig.scripts.json scripts/migrate-datastore-roles.ts \
  --table <datastores-table> --region <region>                  # dry run: counts, writes nothing
npx ts-node --project tsconfig.scripts.json scripts/migrate-datastore-roles.ts \
  --table <datastores-table> --region <region> --apply          # needs PERMISSIONS_BOUNDARY_ARN_DATASTORE
```

The dry run is the count of affected roles: it reads policies and tags only, and ends with `Roles to narrow by type`. `--data-store-id <id>` limits a run to one datastore.

For every type except DynamoDB, RDS and knowledge bases (whose tags the script writes), the script also runs the adapter's `preflight` read-only with the caller's credentials, the same check the datastore resolver runs on connect, update and test. A datastore it refuses is printed as `WOULD FAIL CLOSED` and counted; the script exits 1 when any exist. The usual cause is a resource without the organisation's `citadel:orgId` tag: tag it before the resolver runs against it, or the datastore stops connecting. The script never writes those tags. The refusal is opaque, so it also appears when the resource does not exist or the caller cannot read its tags.

### Defence in depth outside this repository

An organisation SCP is a second layer, not a replacement: it cannot tell a role minted inside the allowed prefix from a legitimate one. For example, deny `iam:CreateRole` and `iam:PutRolePolicy` on `role/citadel-*` unless `iam:PermissionsBoundary` is one of the three `citadel-boundary-*` ARNs, and deny `iam:DeleteRolePermissionsBoundary` and `iam:PutRolePermissionsBoundary` for every principal except the deployment role.

### Guards

| Test | What it fails on |
|------|------------------|
| `test/minting-grants-permissions-boundary.guard.test.ts` | a statement in the backend, arbiter or gateway stack that allows `iam:CreateRole`, `iam:AttachRolePolicy`, `iam:PutRolePolicy` (or a wildcard that covers them) without `iam:PermissionsBoundary` equal to its family's ARN, any allow of a boundary change, a function that mints roles without the boundary ARN in its environment, and any raw minting action in `lib/` outside `permissions-boundaries.ts` |
| `test/create-role-call-sites-boundary.guard.test.ts` | a `CreateRoleCommand` or `.createRole()` call under `src/` or `scripts/` whose input does not name `PermissionsBoundary` |
| `src/utils/__tests__/policy-manager.permissions-boundary.test.ts` | `ensureRole` creating a role without the boundary, or minting when the variable is missing or belongs to another family |

---

## Error Handling

PolicyManager uses the `PermissionError` class from the unified error hierarchy (`backend/src/adapters/errors.ts`):

```typescript
class PermissionError extends ConnectorError {
  constructor(message: string, cause?: Error) {
    super(message, 'PERMISSION_ERROR', false, cause);
  }
}
```

Key error handling behaviors:

| Operation | Error | Behavior |
|-----------|-------|----------|
| `ensureRole` → `CreateRole` | `EntityAlreadyExistsException` | Silently continues (idempotent) |
| `ensureRole` → boundary lookup | Variable missing, blank or for another family; scope without a family (`eval`) | Throws `PermissionError` before any IAM call |
| `ensureRole` → `PutRolePolicy` | Any error | Throws `PermissionError`; on `AccessDenied` it reads the role and, when the role lacks its boundary, adds the boundary ARN and the attach script to the message |
| `deleteRole` → `DeleteRolePolicy` | `NoSuchEntityException` | Silently continues (idempotent) |
| `deleteRole` → `DeleteRole` | `NoSuchEntityException` | Silently continues (idempotent) |
| `assumeScopedRole` | Any error | Retries with exponential backoff, then throws |

`PermissionError` is marked `retryable: false` because IAM permission failures are typically configuration issues, not transient errors.

---

## Testing Strategy

The Policy Manager has three layers of test coverage:

### Unit Tests (`backend/src/adapters/__tests__/policy-manager.test.ts`)

Uses `aws-sdk-client-mock` to mock IAM and STS clients. Validates:

- Role creation with each scope prefix (`citadel-ds-`, `citadel-int-`, `citadel-agent-`).
- Backward compatibility (defaults to `datastore` scope when no scope is provided).
- `assumeScopedRole()` constructs the correct role ARN.
- `deleteRole()` calls the correct IAM commands with the correct role name.
- `buildPolicyDocument()` produces valid IAM policy JSON.
- `getRoleName()` returns the expected scoped name.

### Property-Based Tests (`backend/src/lambda/adapters/__tests__/policy-manager.property.test.ts`)

Uses `fast-check` to generate random inputs and verify invariants:

- **Property 2**: For any valid `dataStoreId` and `PolicyStatement[]`, `ensureRole` creates a role named `citadel-ds-{dataStoreId}` with an inline policy whose statements match the input 1:1.
- **Property 3**: When a cross-account role ARN is provided, the trust policy contains both principals as an array. When omitted, the trust policy contains a single string principal.
- **Property 4**: The retry mechanism correctly succeeds after transient failures and correctly fails after exhausting retries, with exponential backoff timing.

Each property runs 100 iterations (20 for timing-sensitive tests).

### Scope Naming Tests (`backend/src/adapters/__tests__/policy-scope-roles.test.ts`)

Validates that role naming patterns match what CDK stacks expect:

- Datastore roles match `^citadel-ds-`.
- Integration roles match `^citadel-int-`.
- Agent roles match `^citadel-agent-`.
- All three scopes produce distinct prefixes.

### Policy Helper Tests (`backend/src/utils/__tests__/policy-manager.test.ts`)

Validates `computeIntegrationPolicies()` and `computeAgentPolicies()`:

- Integration policies include secret-read, SSM-read, gateway invocation, and Lambda invocation as appropriate.
- Agent policies include Bedrock model invocation and `sts:AssumeRole` on datastore/integration roles.
- Empty permissions produce empty policy arrays.

### Integration Adapter Policy Tests (`backend/src/adapters/__tests__/integration-adapter-policies.test.ts`)

Validates that all 10 integration adapter types return correct policies through the `UnifiedRegistry`:

- SaaS connectors (Confluence, Jira, etc.) return secret-read and SSM-read policies.
- AgentCore connectors (AWS_LAMBDA, AWS_SMITHY, MCP_SERVER) return gateway target and Lambda invocation policies.
- All integration adapters return empty `provision` policies (integrations are never provisioned).
---
## Architectural Decisions

### 1. One Role Per Resource

Each datastore, integration, and agent gets its own dedicated IAM role rather than sharing roles. This means:
- Deleting a resource cleanly removes its permissions without affecting others
- Policy updates for one resource don't require coordinating with others
- Audit trails clearly show which resource performed which action

### 2. Inline Policies Over Managed Policies

The system uses a single inline policy (`DataStoreAccess`) per role rather than AWS managed policies. This avoids the 10-managed-policy-per-role limit and simplifies updates — `PutRolePolicy` is an atomic overwrite.

### 3. Scope-Based Prefix Convention

Rather than a single prefix for all dynamic roles, the three-prefix system (`citadel-ds-`, `citadel-int-`, `citadel-agent-`) enables CDK to grant each Lambda only the scope it needs. This is a defense-in-depth measure that limits blast radius if a Lambda is compromised.

### 4. Adapter-Driven Policy Declaration

Adapters own their policy requirements rather than having a central policy registry. This keeps policy definitions co-located with the code that uses them and makes it impossible to add a new adapter without declaring its permissions.

### 5. Provision vs. Connect Separation

The `RequiredPolicies` interface splits policies into `provision` (create infrastructure) and `connect` (use infrastructure). This ensures that a `CONNECT_EXISTING` operation never receives `CreateBucket` or `CreateTable` permissions.

### 6. Agent Permission Chaining

Agent roles don't get direct resource permissions. Instead, they get `sts:AssumeRole` on the datastore roles they declare; integrations add no statement of their own (CIT-678), and no agent role may assume a `citadel-int-*` role; a declared capability broker integration adds one `lambda:InvokeFunctionUrl` statement on that broker's function (CIT-826). This creates a two-hop permission chain that reuses the existing scoped roles and avoids duplicating policy definitions.

---

## Best Practice Alignment

### Principle of Least Privilege
Every scoped role contains only the permissions declared by the adapter's `requiredPolicies()` for the specific operation. Policies are resource-scoped to specific ARNs (bucket names, table names, function ARNs) rather than wildcards wherever possible.

### Defense in Depth
Four layers of access control:
1. CDK grants restrict which role name patterns each Lambda can manage, and let it create a role or write its policy only while the role carries its family's permissions boundary
2. The permissions boundary caps what any role in the family can ever do, whatever its inline policy says
3. Trust policies on scoped roles restrict which principals can assume them
4. Inline policies on scoped roles restrict what actions the assumed credentials can perform

### Temporary Credentials
All resource access uses STS temporary credentials from `AssumeRole`. No long-lived access keys are stored or passed around.

### Separation of Concerns
- Adapters declare what permissions they need (policy computation)
- PolicyManager handles how those permissions are provisioned (IAM operations)
- CDK stacks define who is allowed to use PolicyManager (infrastructure grants)

### Idempotency
All PolicyManager operations are safe to retry: `ensureRole` handles existing roles, `deleteRole` handles missing roles, and `PutRolePolicy` overwrites atomically.

### Auditability
Every scoped role is tagged with `ManagedBy=citadel`, `ResourceId`, and `Scope`, making it straightforward to identify and audit dynamically created roles via IAM or CloudTrail.

---

## Adding Policy Manager to a New Component

### Step 1: Define Required Policies

If creating a new adapter, implement `requiredPolicies()`:

```typescript
import { ConnectorAdapter, RequiredPolicies } from '../../adapters/base';

export class MyNewAdapter implements ConnectorAdapter {
  // ... category, spec, etc.

  requiredPolicies(config: Record<string, any>, accountId: string, region: string): RequiredPolicies {
    return {
      provision: [],
      connect: [
        {
          actions: ['myservice:ReadData', 'myservice:WriteData'],
          resources: [`arn:aws:myservice:${region}:${accountId}:resource/${config.resourceName}`],
        },
      ],
    };
  }
}
```

If computing policies outside the adapter pattern (like agent credentials), add a helper function to `backend/src/utils/policy-helpers.ts`.

### Step 2: Use PolicyManager in Your Lambda

```typescript
import { PolicyManager } from '../utils/policy-manager';

const policyManager = new PolicyManager();

export async function handler(event: any) {
  const { accountId, region } = await policyManager.getAccountContext();
  const adapter = getAdapter(event.type);
  const policies = adapter.requiredPolicies(config, accountId, region).connect;

  if (policies.length > 0) {
    await policyManager.ensureRole(resourceId, policies, accountId, 'datastore');
    const creds = await policyManager.assumeScopedRole(resourceId, accountId, 'datastore');
    await adapter.connect(config, creds);
  }
}
```

### Step 3: Add CDK IAM Grants

In your CDK stack, grant the Lambda permission to manage roles in the appropriate scope with `roleMintingStatements()`. Never write `iam:CreateRole` or `iam:PutRolePolicy` by hand: the guard test fails on a raw minting action in `lib/`.

```typescript
for (const statement of roleMintingStatements({
  family: 'datastore', // 'agent' | 'datastore' | 'integration'
  account: this.account,
  environment: props.environment,
  managementActions: ['iam:DeleteRole', 'iam:GetRole', 'iam:DeleteRolePolicy', 'iam:TagRole'],
})) {
  myLambda.addToRolePolicy(statement);
}

// PolicyManager reads the boundary ARN from the function's environment.
// Add it to the function's `environment`:
//   ...boundaryEnvironment(['datastore'], this.account, props.environment)

myLambda.addToRolePolicy(
  new iam.PolicyStatement({
    effect: iam.Effect.ALLOW,
    actions: ['sts:AssumeRole', 'sts:GetCallerIdentity'],
    resources: [`arn:aws:iam::${this.account}:role/citadel-ds-*`], // match your scope
  })
);
```

If the Lambda mints a role that is not in one of the four families' boundaries, extend the boundary document first (`buildBoundaryDocument()`); the new role's policy is capped by it.

### Step 4: Register in the Unified Registry (if adding an adapter)

Add your adapter to `buildDataStoreAdapters()` or `buildIntegrationAdapters()` in `backend/src/adapters/registry.ts`:

```typescript
function buildDataStoreAdapters(): Record<string, ConnectorAdapter> {
  return {
    // ... existing adapters
    MY_NEW_TYPE: new MyNewAdapter(),
  };
}
```

### Step 5: Handle Cleanup

Always delete the scoped role when the resource is deleted:

```typescript
try {
  await policyManager.deleteRole(resourceId, 'datastore');
} catch (error) {
  console.warn('Failed to delete IAM role:', error);
}
```

### Step 6: Adding a New Policy Scope

If you need a scope beyond `datastore`, `integration`, and `agent`:

1. Add the scope to the `PolicyScope` type and `SCOPE_PREFIXES` map in `policy-manager.ts`:
   ```typescript
   export type PolicyScope = 'datastore' | 'integration' | 'agent' | 'workflow';
   const SCOPE_PREFIXES: Record<PolicyScope, string> = {
     datastore: 'citadel-ds-',
     integration: 'citadel-int-',
     agent: 'citadel-agent-',
     workflow: 'citadel-wf-',
   };
   ```

2. Update the `isScope()` type guard to include the new value.

3. Add a boundary family for the new prefix (`BoundaryFamily`, `BOUNDARY_ROLE_PREFIX`, `buildBoundaryDocument()` and the environment variable in `permissions-boundary.ts`), a managed policy in `PermissionsBoundaries`, and the grants through `roleMintingStatements()`. `ensureRole` refuses a scope that has no family, so skipping this step makes the new scope unusable rather than unbounded.

4. Add a test in `policy-scope-roles.test.ts` to verify the naming convention.

