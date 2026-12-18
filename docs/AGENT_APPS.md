# Agent Apps Platform (Superseded)

> **STATUS: Superseded.** The Agent Apps Platform has been migrated to the
> AgentCore Registry as of PR 3 of the governance retrofit. Authoritative
> reference: [Agent Records](./AGENT_RECORDS.md).

## Migration Summary

- The legacy DynamoDB `AppsTable` has been replaced as the authoritative
  catalogue by the AWS Bedrock AgentCore Registry, accessed via
  `BedrockAgentCoreControlClient`. `AppsTable` itself is retained only for
  per-app agent bindings during the deprecation window — see
  [What Moved Where](#what-moved-where) for the boundary.
- The primary identifier `appId` has been replaced by the Registry-native
  `recordId` (12-alphanumeric, allocated by the Registry).
- The `AgentApp.status` enum (`DRAFT` / `ACTIVE` / `ARCHIVED`) has been
  replaced by `RegistryRecordStatus` (`DRAFT` / `PENDING_APPROVAL` /
  `APPROVED` / `REJECTED` / `DEPRECATED`). The new status domain aligns with
  governance Decision #3.
- The registry-backed resolver
  `backend/src/lambda/registry-agent-record-resolver.ts` preserves the
  `type AgentApp` GraphQL surface and the `citadel.apps` EventBridge
  event envelope during the `@deprecated` grace window (Decision #5, SPLIT
  verdict). Subscribers and clients require no code changes for the
  duration of the window.

## What Moved Where

| Legacy concept                                     | Registry equivalent                                                                      |
|----------------------------------------------------|------------------------------------------------------------------------------------------|
| `AppsTable` row (catalogue side)                   | `RegistryAgentRecord` in the AgentCore Registry (see [AGENT_RECORDS.md](./AGENT_RECORDS.md)) |
| Component table GSI (`AGENT#`, `PERMISSION#`, `CONFIG#`) | `customDescriptorContent.manifest` JSON on the registry record                     |
| `backend/src/lambda/app-resolver.ts`               | `backend/src/lambda/registry-agent-record-resolver.ts`                                   |
| `citadel-agent-{appId}` per-app IAM role           | Per-record workload-identity attribute on the registry record (Decision #6)              |
| `AuthorityUnit.appId`                              | `AuthorityUnit.registryId` (Decision #9)                                                 |

## Sunset Timeline

- PR 3 of the governance retrofit landed the registry-backed implementation
  and the `AgentApp` compatibility surface in
  `backend/src/lambda/registry-agent-record-resolver.ts`. `type AgentApp`
  carries the `@deprecated` directive in the GraphQL schema from PR 3 onward.
- The `@deprecated type AgentApp` GraphQL surface remains callable through
  PR 6 (post-MVP) to give downstream clients a migration window.
- PR 6 removes the `@deprecated` type and retires the compatibility
  surface. Gate conditions
  for PR 6: registry MVP stable for at least one release cycle, explicit
  frontend sign-off, and zero `@deprecated` `AgentApp` reads observed in
  client telemetry for a full rolling observation window.

## Workflows

> Unlike the superseded catalogue content above, this section and
> [Executions](#executions) describe **current** functionality on the app
> detail view. For the end-to-end journey (blueprint → canvas → publish →
> run → inspect), see [WORKFLOW_USER_GUIDE.md](./WORKFLOW_USER_GUIDE.md).

### Binding model

A workflow is bound to **at most one app** (1:1 binding). Attempting to bind a workflow that is already bound to a different app produces an error. To reuse the same blueprint in two apps, import it separately — each import creates an independent copy.

The binding state is stored on **two DynamoDB sides**:

| Side | Table | Field | Role |
|---|---|---|---|
| Workflow side | WORKFLOWS_TABLE | `workflow.appId` | Scalar back-reference (used by `startExecution` to stamp executions) |
| App side | AppsTable `#META` row | `workflowIds` list | Forward reference and the only owner of an app's workflow list (used by `getApp`, `listApps`, `listAppWorkflows`, the publish preconditions, app invoke) |

Both sides are written **atomically** in a single `TransactWriteCommand` by the shared binding service (`backend/src/services/app-workflow-binding.ts`). After the DynamoDB transaction succeeds, the Registry manifest `workflowIds` is updated as an **informational, best-effort mirror** with 3× retry. When the caller does not already hold the app's manifest lock (see [Manifest write conflicts](#manifest-write-conflicts)), the mirror takes it with a **bounded wait of 4 attempts and a 200 ms backoff base: 200 + 400 + 800 ms, about 1.4 s at most** (the manifest writers in the resolver wait 7 attempts, about 7 s). A mirror that cannot get the lock within that wait is skipped, not retried, and is treated like any other mirror failure. If the mirror write fails or is skipped:

- A `Citadel/Apps BindingMirrorFailed` CloudWatch metric is emitted.
- No reader is affected, because none reads the mirror (see below). Nothing repairs it.
- The failure is logged but **not thrown** — the bind/unbind mutation succeeds from the caller's perspective.

All callers that mutate the binding — `bindWorkflowToApp`, `unbindWorkflowFromApp`, `importBlueprint`, `deleteWorkflow`, `deleteApp` — go through the binding service. Direct writes to `workflowIds` or `workflow.appId` outside the service are a bug, enforced by a grep-guard test.

A `--reconcile-bindings` mode in `reconcile-legacy-rows` detects and optionally repairs: orphan `appId` (app deleted), missing-from-list, dangling list entries (workflow deleted), and cross-reference mismatches, comparing only the two DynamoDB sides.

**An app's workflow list comes from its `#META` row only.** `getApp`, `listApps`, the response of every app mutation (including bind and unbind), the publish preconditions and app invoke all read `#META.workflowIds`, and `getApp` returns an empty list when the row or the attribute is missing (an emptied list is never refilled from the manifest). `manifest.workflowIds` is written on bind and unbind but never read: `deleteWorkflow` clears the `#META` list and skips the mirror, so the manifest list goes stale. The key is kept because its presence marks a record as an app (`backend/src/utils/citadel-kind.ts`), and because the manifest rewrite on bind and unbind (which bumps `manifest.version` and invalidates an approved app's approval) is unchanged. A difference between the manifest list and the `#META` list is not drift: `reconcile-apps-meta` does not compare it, a row it creates for a missing app starts with an empty list, and `--reconcile-bindings` neither reports nor rewrites it.

The app detail view (Agent Apps → select an app) includes a **Workflows**
tab for managing the workflows bound to the app:

- Bind and unbind workflows to the app. While the app is `PUBLISHED` this
  is refused for everyone, the owner included; see
  [The workflow set is frozen while an app is PUBLISHED](#the-workflow-set-is-frozen-while-an-app-is-published).
- Binding a workflow that belongs to no app yet also needs the
  `registry:update` permission (platform roles `architect` and `admin`), on top
  of the editor role on the app, because the app's access list decides who may
  write the workflow once it is bound. The check follows the role gate's
  stage: refused under `strict`, logged and allowed under `shadow` and
  `permissive` (see `docs/GOVERNANCE_POLICY_MODEL.md`, section 5.4).
- Each workflow card carries per-card actions:
  - **Run** — gated on the workflow being `PUBLISHED`.
  - **Publish** — shown for `DRAFT` workflows; server-side validation
    errors are surfaced as a toast when publishing fails (the canvas
    shows the same errors inline).
  - **Open** — a deep link to the canvas at
    `/agentic-studio/workflows/:id`.
- A live run indicator (Pending / Running / Completed / Failed) updates via
  the `onWorkflowProgress` GraphQL subscription while a run is in flight.

Related app-level behaviour:

- The app publish dialog's preconditions include a **non-blocking** warning
  for unpublished workflows, pointing at the Workflows tab.
- App cards on the Agent Apps page show a **Run** quick-action when the app
  has at least one workflow, deep-linking to
  `/agent-apps/:id?tab=workflows`, and an **API dashboard** quick-action
  once the app is `PUBLISHED`. The status filter tabs include `PUBLISHED`.

### The workflow set is frozen while an app is PUBLISHED

The public endpoint serves `#META.workflowIds`, and the publish gate (owner
only, registry status `APPROVED`) runs once, when the app moves to
`PUBLISHED`. A change to the workflow set after that point would reach live
traffic without passing the gate, so the binding service
(`backend/src/services/app-workflow-binding.ts`) refuses `bind` and `unbind`
when the app's `#META.status` is `PUBLISHED`, for every caller:

> App `<appId>` is PUBLISHED: unpublish the app before changing its workflows

This covers `bindWorkflowToApp`, `unbindWorkflowFromApp` and
`importBlueprint` (which refuses before it writes the new workflow row, so no
orphan row is left). `deleteWorkflow` of a workflow bound to a `PUBLISHED` app
is refused with the same message instead of leaving its id in the live set.
`DRAFT`, `PENDING_APPROVAL`, `APPROVED` and other statuses are unchanged.
The change path is: unpublish the app, change the set, get the app approved
again, publish.

Publishing a workflow that is bound to a `PUBLISHED` app makes it callable on
the endpoint, so `publishWorkflow` additionally requires the caller to be that
app's owner (or an admin), on top of the workflow publish gate. A workflow
with no app, or bound to an app in any other status, keeps the workflow
publish gate only. The status is read before the binding write and is not part
of the transaction, so an app published in the same instant as a bind is not
caught.

## Config schema limits

An app's config schema is written by any editor of the app, so it is checked before Ajv compiles it (`backend/src/utils/app-config-validator.ts`, used by `setAppConfigSchema`, `setAppConfigValues` and the publish handler's config check). The schema is refused when it uses `pattern`, `patternProperties` or `format: "regex"` (they run a backtracking regular expression), nests deeper than 64 levels of objects and arrays, or is larger than 64 KB as JSON. The error names the keyword. A property that is only named `pattern` or `format` under `properties` is allowed, and so are the other formats such as `email` and `date-time`. A schema stored before this check that uses a refused keyword is refused the next time it is saved or used to validate values, and it blocks publishing the app until a new schema is set.

## Manifest write conflicts

Every write to an app's registry manifest (agent components and bindings, permissions, config schema and values, auth config, access grants and revokes, `updateApp`) is a read-modify-write of the whole manifest. Writers therefore serialise on a per-app lock row in the AppsTable (`<appId>#LOCK`, `backend/src/utils/app-manifest-lock.ts`). The lock lives 15 s and is renewed before a slow write.

A writer that cannot get the lock waits with capped exponential backoff: **7 attempts, 200 ms base, 2 s cap, 200 + 400 + 800 + 1600 + 2000 + 2000 ms, about 7 s in the worst case** (jitter only shortens it). If the lock is still held after that, or was lost before the write (it expired and another writer took it), or the registry answers with its own `ConflictException`, the resolver **writes nothing** and fails with `AppManifestConflictError` (PR #792).

| Where | Value |
|---|---|
| Error class | `AppManifestConflictError` (backend `registry-agent-record-resolver.ts`) |
| Code | `APP_MANIFEST_CONFLICT` (`error.code`, in-process callers) |
| `errorType` | `AppManifestConflictError` (the error's `name`, as AppSync reports it) |
| Message | starts with `app_manifest_conflict:`, for example `app_manifest_conflict: app <appId> was modified concurrently (7 attempts). Please retry.` |

The frontend's `server.ts` joins the GraphQL error messages and drops `errorType`, so the **message prefix is the signal that reaches the views**. `isAppManifestConflict` (`frontend/src/lib/app-manifest-conflict.ts`) matches the name, `errorType`, `code` or the prefix.

**Repeating the same call is safe**, because nothing was written. This differs from the `Conflict: ... was modified concurrently` messages of the optimistic `version` check (stale `version`), where repeating cannot succeed until the user reloads the app.

How the UI handles it:

- **App detail view**: a toast "Your change was not saved" with a **Retry** action that repeats the same mutation.
- **App builder wizard**: Create App is a chain (create the app, then add agents, bind workflows, add permissions, set config). The wizard remembers the app the create returned and the parts it has already saved. On a conflict it shows a message and **Retry**, which continues at the part that failed; it never calls `createApp` a second time, so a retry cannot produce a duplicate app. This also applies to any other failure after the create. From that point the wizard offers **Leave** instead of Back and disables the step links, because the remembered parts must match the form. If the create itself conflicted, nothing exists yet and Retry repeats the create. If the user leaves, the partly built app stays in the app list and can be finished or deleted there.

## Deleting an App

`deleteApp` is owner-or-admin only and permanent: the registry record cannot be restored in place (a re-created app gets a new id). Deprecating an app (`updateApp` with status `DEPRECATED`) retires it but keeps the record and its audit trail.

**Guards.** Before any write, the resolver refuses when:

- the record is not an app (an agent or tool id answers "App not found");
- the caller is not an owner or admin;
- the app is still published: its metadata status is `PUBLISHED`, an `apiId` is still attached, any API key row is not `REVOKED`, or `manifest.status` is `PUBLISHED`. If the metadata row or key rows cannot be read, the delete is refused as well (deleting the metadata row of a published app would lose the `apiId` and orphan the API Gateway endpoint). Unpublish first. The frontend does this in one dialog: unpublish, then delete.
- the delete audit row (ledger scope `app-delete`, kept 365 days at least) cannot be written. The row is written before the first destructive step. It lists ids and counts only, never key hashes.

**Cascade, in order.** Revoke the app's authority unit (the revoked row is kept). Clear `appId` on the app's workflows (the workflows are kept, as org-level workflows). Delete the `REVOKED` API key rows. Delete the registry record, which is the point of no return. Then delete the app's agents-table projection row and its metadata row, and emit `app.deleted` with the cascade counts. A failure before the registry delete leaves the app in place and can be retried. A failure to remove the projection row after it is reported as a warning. Agents bound to the app are not deleted, because other apps and workflows can use them.

**In the UI.** Delete is in the app detail header and in the menu on each card in Agent Apps. It is shown to admins and to the app's creator; the server still decides, so an owner who was granted access later can delete through the API. The dialog lists what will happen. For an approved, pending-approval or published app it asks for the app name to be typed. For a published app it unpublishes, then deletes; if the unpublish fails, nothing is deleted.

**Warnings.** `deleteApp` returns `warnings`. When executions of the app's workflows are not in a terminal status, it says how many are still in progress. The check reads the newest 50 executions of at most 25 workflows, and says "at least" when it hit a limit. It never blocks the delete, and reports that it could not check when the read fails.

## Executions

The app detail view's **Executions** tab lists executions of the app's
workflows. Clicking a row opens the execution detail sheet:

- Result output as pretty-printed JSON, with a copy button.
- An error block for failed executions.
- A per-node step timeline — status, agent, duration, and retry count per
  node, with expandable output and error per step.
- The execution's input, collapsible.

The sheet refreshes live while the execution is still running.

## Invoking a Published App

> Like [Workflows](#workflows) and [Executions](#executions), this section
> describes **current** functionality: the HTTP invoke path a `PUBLISHED`
> app exposes to external callers.

### Prerequisites

- The app is `PUBLISHED`. Publishing provisions a per-app API Gateway
  HTTP API (`provisionApiGateway` in
  `backend/src/lambda/app-publish-handler.ts`) and returns the endpoint
  URL and the default API key.
- The workflow to run is `PUBLISHED` and bound to the app on its
  [Workflows](#workflows) tab. Anything else fails closed — see
  [Denial behaviour](#denial-behaviour).

### Endpoint and authentication

The endpoint is `https://<apiId>.execute-api.<region>.amazonaws.com` with
a single route, `POST /invoke`, served from the `$default` stage — there
is no stage segment in the URL. The URL is returned at **Confirm
Publish** and stored on the app as `endpointUrl`.

Auth is an `x-api-key` header validated by a Lambda authorizer against
the app's key records (`backend/src/lambda/app-api-authorizer.ts`):

- The default key's plaintext is shown exactly once, at **Confirm
  Publish**; only its keyed hash is stored (HMAC-SHA-256 with a server-side
  pepper held in SSM, `backend/src/utils/api-key-hash.ts`), so it can never be
  retrieved again. Keys issued before the pepper was introduced carry a plain
  SHA-256 hash, which the authorizer still accepts during a migration window.
- Create, rotate, revoke, and list keys via the `createAppApiKey`,
  `rotateAppApiKey`, `revokeAppApiKey`, and `listAppApiKeys` GraphQL
  operations (`backend/src/lambda/app-api-key-management.ts`). Rotation
  atomically creates the replacement and revokes the old key, returning
  the new plaintext once; up to 10 keys may be `ACTIVE` per app.
- A missing key is rejected with `401`; an unknown, revoked, or expired
  key with `403`. The authorizer result cache is off (TTL 0,
  `backend/src/utils/app-authorizer-ttl.ts`), so every request reads the key
  row and a revoked, rotated or expired key stops working on the next
  request. This costs one authorizer invocation and one key lookup per
  request. Apps published before the cache was turned off still have a 300
  second cache until `backend/scripts/set-app-authorizer-ttl.ts` is run (see
  below).

### Calling the endpoint

```bash
curl -X POST "https://<apiId>.execute-api.<region>.amazonaws.com/invoke" \
  -H "x-api-key: <api-key>" \
  -H "Content-Type: application/json" \
  -d '{"workflowId": "<workflowId>", "input": {"message": "hello"}}'
```

The JSON body (64 KiB max, sanitized on receipt):

- `workflowId` — optional. Selects among the app's bound workflows:
  required (and must be one of the bound IDs) when more than one workflow
  is bound; optional with exactly one bound workflow, but if supplied it
  must match that workflow.
- Every other field is recorded as the execution's input — `workflowId`
  is stripped before storage, and an otherwise-empty body stores a `null`
  input. There is no fixed input schema; the `input` wrapper above is a
  convention, not a requirement.

### Async semantics

The route is an API Gateway → EventBridge integration: a `200` means the
invoke event was accepted onto the bus, NOT that the workflow ran or
completed — the response carries no execution id. The consumer
(`backend/src/lambda/app-invoke-handler.ts`) then creates the execution
(`status: pending`, `triggeredBy: app-invoke:<appId>`, `orgId` taken from
the app itself) and hands off to the Step Runner exactly as a UI-started
run. Consumption is idempotent on the EventBridge event id — a
redelivered event cannot create a duplicate execution.

Results appear in the [Executions](#executions) tab alongside UI-started
runs, or via `getExecution(executionId)` once the execution id is known.

### Denial behaviour

After the `200`, every consumer-side validation failure fails closed: the
event is dropped with a CloudWatch warning and no execution is created —
the caller sees nothing beyond the original `200`. Dropped cases: app not
found or not `PUBLISHED`; zero bound workflows; more than one bound
workflow with a missing or non-bound `workflowId`; a `workflowId` that
does not match the single bound workflow; workflow not `PUBLISHED`, in a
different org than the app, or bound to a different app; body over
64 KiB. If invokes silently produce no executions, check the
app-invoke-handler logs.

### Apps published before stage-variable support

The invoke path reads its trusted appId from a stage variable stamped
onto the `$default` stage at publish time. Apps published before this
existed lack the variable, so their invoke events are dropped. Fix with
the idempotent backfill script —
`ts-node backend/scripts/backfill-app-stage-vars.ts --apply` (dry-run by
default without `--apply`; no key rotation, no downtime) — or by
re-publishing the app, which also works but rotates the default API key
and changes the endpoint URL.

### Apps published before the authorizer cache was turned off

An app published earlier has an authorizer with a 300 second result cache
keyed on the `x-api-key` value. A revoked, rotated or expired key can keep
starting executions on that app for up to 5 minutes after the change. Run
`npm run apps:set-authorizer-ttl --prefix backend -- --apply` (script
`backend/scripts/set-app-authorizer-ttl.ts`; dry-run without `--apply`;
needs `APPS_TABLE` and a region) to set every published app's authorizer to
TTL 0. It calls `UpdateAuthorizer`, which is an AWS write, so the environment
owner runs it. It changes only the TTL, needs no key rotation and no
downtime, and a second run updates nothing. Re-publishing the app also fixes
it but rotates the default key and changes the endpoint URL.

The event contract behind this path is cataloged under App Invoke Events
in [EVENTBRIDGE_CATALOG.md](./EVENTBRIDGE_CATALOG.md).

## Intake Post-Fabrication Path

> Like [Workflows](#workflows) and [Executions](#executions), this section
> describes **current** functionality. It is how an Agent App comes into
> existence when the intake conversation drives the process end to end.

After a fabrication completes, the intake agent
(`service/agent_intake_single`) closes the loop conversationally. While a
fabrication is in flight the agent polls build status at the start of every
turn (it cannot receive push notifications), and offers activation once all
agents are terminal — a partial success still offers to activate the agents
that built. The flow
is consent-gated — the agent never skips a step or auto-proceeds; each step
runs only on the user's explicit confirmation, "Not now" defers, and a
decline stops the flow. It is also resumable: each tool reports what is
already done, and re-running a completed step is safe.

The conversational steps map onto four IAM-only AppSync mutations served by
a dedicated resolver Lambda
(`backend/src/lambda/intake-orchestration-resolver.ts` — see the
intake-orchestration pattern in [RESOLVER_GUIDE.md](./RESOLVER_GUIDE.md)):

| Conversational step | Mutation | What it does |
|---------------------|----------|--------------|
| Activate agents | `intakeActivateProjectAgents(sessionId)` | Activates the fabricated agents. Matches the fabricator-stamped `sourceProjectId` by session id first, falling back to the conversations-linked project id; the result's `matchedBy` field reports which key matched (`null` when neither did) |
| Create the app | `intakeCreateApp(sessionId, name, description)` | Creates the Agent App as a registry record in `DRAFT`. The agent proposes a name from the project — pre-sanitized to the registry-safe form, so it matches what gets created — and the user confirms or renames before this runs. Idempotent: a retry returns the session's existing app |
| Generate the blueprint | `intakeCreateBlueprint(sessionId, name, definition)` | Composes a process blueprint from the technical design and fabrication plan, with real fabricated agents as steps, and creates + publishes it in one call. An `AGENTS_SYNCING` result is the retryable registry-sync race, surfaced to the user as "Try again" |
| Import the workflow | `intakeImportBlueprintToApp(sessionId, blueprintId, appId, name)` | Imports the published blueprint into the app as a `DRAFT` workflow on the app's Workflows tab, and ensures the app's agent bindings. Re-running returns the existing workflow instead of duplicating it |

All four mutations are declared `@aws_iam` only — they are called
exclusively by the intake AgentCore runtime over SigV4 and are unreachable
from user-pool clients.

### App naming and idempotent creation

The app is a registry record, and the AgentCore Registry constrains record
names to `^[a-zA-Z0-9][a-zA-Z0-9_\-./]*$` — spaces are illegal. The shared
service layer sanitizes every name to that form at creation
(`backend/src/utils/registry-name.ts`: illegal characters map to hyphens,
hyphen runs collapse, the result is never empty), and the intake agent
applies the identical rules to its proposal
(`service/agent_intake_single/tools/registry_name.py`), so the consent gate
shows exactly the name that will be created — a project called "Test -
Ingest" is proposed as "Test-Ingest" up front, never silently renamed after
the fact.

App creation is idempotent by session. `intakeCreateApp` stamps the app
with a server-derived `sourceProjectId` (the session id) and looks the app
up by that same key before creating anything, so a consented retry — for
example after a client timeout on a call that had in fact persisted the
app — returns the session's existing app instead of minting a duplicate.

By design, creation performs no agent binding pass (an inline binding pass
previously consumed the creation call's timeout budget, and the resulting
retries are what produced duplicate apps). The import step is the binding
point: `intakeImportBlueprintToApp` ensures every agent the workflow
references is bound to the app with a `READY` binding — on the first import
and again on any conversational re-trigger, which also heals apps whose
workflow predates app-level bindings. The practical effect is that the
app's Agents tab populates at import time rather than at creation.

### Build-phase progress

The flow reports progress into the project header's Build segment as it
goes. Confirming the fabrication plan marks the segment at 10; per-agent
fabrication events scale within 10–60 while the builds run; and each
completed step then lands a fixed milestone — agents activated 70, app
created 80, blueprint published 85, workflow imported 90. Publishing the
app completes the segment at 100 (emitted by the backend publish handler
for intake-created apps). All of these writes are monotonic — progress only
ever advances, so an idempotent re-run, a stale event, or out-of-order
delivery can never move the segment backwards — and a failed agent build is
a signal the updater ignores, not a regression. The event contract is
cataloged under Intake Progress Events in
[EVENTBRIDGE_CATALOG.md](./EVENTBRIDGE_CATALOG.md).

### The living fabrication plan document

The fabrication plan written at plan confirmation does not go stale — the
flow keeps it a living document
(`service/agent_intake_single/tools/plan_doc.py`). Whenever the agent
checks build status and finds the builds terminal, and again at every
post-fabrication milestone, it refreshes the plan document in place. The
refresh regenerates only the sections it owns: the per-agent status table,
recomputed from live build-job and registry state in plain phrases
("Built", "Active — ready to use"), and a Delivered Artifacts section
listing the activated agents, the app, the published blueprint with its
step count, and the imported workflow, each entry keeping its
first-recorded timestamp. Everything else in the document — including the
authored agent specifications — is preserved byte for byte, an unchanged
document is not rewritten, and a failed refresh never fails the step that
triggered it.

### Regenerating the blueprint

Once the blueprint is published, asking the agent to generate it again does
not silently rebuild it — the agent offers an explicit "Regenerate the
blueprint" action instead. On consent, it composes and publishes a fresh
blueprint and re-opens the import gate; importing then adds a fresh
workflow to the app (a fresh blueprint means the already-imported detection
treats the import as new rather than returning the earlier workflow). The
workflow imported from the prior blueprint stays on the app until the user
removes it there.

Starting states after the flow completes: the app is a `DRAFT` registry
record and the imported workflow is a `DRAFT` on the app's **Workflows**
tab. Neither is auto-published — the agent has no tool that publishes a
workflow or an app. Instead, the conversation relays the real click-path as
guidance:

1. Open the app and go to its **Workflows** tab.
2. **Publish** the workflow (from its card or the canvas) — publishing the
   workflow is what enables **Run**.
3. **Activate** the app — Activate submits it for approval
   (`PENDING_APPROVAL`); registry auto-approval when configured, or an admin
   decision, makes it `APPROVED`, and only then does the app-level
   **Publish** button appear.
   The `publishApp` mutation enforces the same rule server-side: it refuses
   any app whose registry record is not `APPROVED` (or whose status cannot be
   read) before provisioning anything.
   An edit to an approved app (binding or changing an agent or workflow,
   for example) returns its registry record to `DRAFT` and invalidates the
   approval, so repeat this step after the last edit. `getApp` takes the
   status from the registry record; only `PUBLISHED`, which lives on the
   AppsTable metadata row alone, comes from the row. The app page therefore
   shows `DRAFT` and **Submit for review** again, and no **Publish** button.
   The mutations that go through `commitManifestMutation` (component,
   binding, access, config and auth edits) and the workflow bind and unbind
   also write `DRAFT` to the row, unless it is `PUBLISHED`, so the app list
   agrees. The scheduled `reconcile-apps-meta` run corrects a row that went
   stale before this (see `docs/ORG_SCOPING.md`). A refused publish says to
   submit the app for review and have an administrator approve it, and the
   console reloads the app instead of offering a retry.
4. **Publish**, then **Confirm Publish** — this returns the endpoint URL and
   the API key, which is shown only once.
5. After publishing, the **API Dashboard** appears in the app.
6. The app is now callable over HTTP with the endpoint URL and API key
   from step 4 — see [Invoking a Published App](#invoking-a-published-app).

Note the workflow-publish step gates **Run** only; the app publish dialog
treats unpublished workflows as a non-blocking warning, as described under
[Workflows](#workflows).

## Where To Go Next

- [docs/WORKFLOW_USER_GUIDE.md](./WORKFLOW_USER_GUIDE.md) — task-oriented
  walkthrough of building, publishing, running, and inspecting workflows,
  including the app detail Workflows and Executions tabs.
- [docs/AGENT_RECORDS.md](./AGENT_RECORDS.md) — authoritative data model for
  the AgentCore Registry, lifecycle, governance integration, and adapter APIs.
- [docs/GOVERNANCE_ROLLOUT_RUNBOOK.md](./GOVERNANCE_ROLLOUT_RUNBOOK.md) —
  operational procedure for rolling the governance gate from permissive
  through shadow to strict in production.
- [docs/EVENTBRIDGE_CATALOG.md](./EVENTBRIDGE_CATALOG.md) — specifically the
  `App Lifecycle Events (source: citadel.apps)` section for the registry-
  backed event envelope contract.

## Historical Note

The original 52 KB architecture, component-management, and test-strategy
documentation for the Agent Apps platform is preserved in git history at
commit `1748d9b` for archaeological reference. Use `git show 1748d9b:docs/AGENT_APPS.md`
to retrieve the pre-retrofit content.
