# Org-Scoping Architecture

Resource visibility in Citadel is scoped per organization. Governance evaluation
is intentionally org-uniform (see `GOVERNANCE_ROLLOUT_RUNBOOK.md`); only resource
lists and per-resource access checks honour `orgId`.

This document is the source of truth for how the scoping model works. If you're
adding a new resource type and wondering whether it needs `orgId`, start here.

## TL;DR

- **Identity**: each user's token carries a `custom:organization` claim (their
  org, as the canonical organisation NAME), minted server-side by the
  pre-token trigger from the `UserOrgMembership` DynamoDB table. The stored
  `custom:organization` attribute is display-only. Admin is determined SOLELY
  by membership in the Cognito `admin` group (`cognito:groups`).
  `custom:role` is a display/legacy attribute and never grants admin.
- **Source of truth**: AgentCore Registry for apps/agents, DynamoDB for tools
  and per-org tables (workflows, executions, integrations, datastores).
- **Read scaling**: AppsTable `#META` mirror + `OrgIndex` GSI eliminates the
  N+1 Registry scan in `listApps`.
- **Drift recovery**: a 6-hourly reconciler Lambda closes gaps between the
  Registry and the mirror.

## Trust model

Rules of thumb:

- A resolver resolves the caller's org from the JWT, not from the request
  payload. Inputs that include an `orgId` field are accepted only when the
  caller is an admin.
- `isAdminFromEvent(event)` recognises membership in the `admin` Cognito
  group ONLY (`cognito:groups`). A `custom:role === 'admin'` claim on its own
  is ignored (`39b2de8`).
- The 'All Organizations' selector in the frontend short-circuits the org
  filter only when `isAdminFromEvent` is true; non-admins sending the magic
  string get a permission error from the backend.

### Claim trust model

Finding 7aa877f8 showed that `custom:role` could not be trusted: the user pool
client had no `WriteAttributes` allow-list, so Cognito's permissive default let
any signed-in user set `custom:role=admin` on their own record through
`UpdateUserAttributes`. Two commits close this, and both must be deployed:

- `1c025bc` — the user pool client pins an explicit `writeAttributes`
  allow-list (`email`, `given_name`, `family_name`). `custom:role` and
  `custom:organization` are excluded, so only the Admin* API used by
  `assignUserRole` (`user-management-resolver.ts`) can write them.
- `39b2de8` — `isAdminFromEvent` / `isAdminFromHttpEvent` and the shared
  `deriveRoles()` in `auth-event.ts` derive admin from `cognito:groups` only.
  The pre-token trigger (`pre-token-generation.ts`) forces the promoted
  `custom:role` claim to `admin` for admin-group members and drops a stored
  `custom:role=admin` when the user is not in the group, so an unearned admin
  claim is never minted.

Consequences: a Cognito group is the sanctioned role carrier; `custom:role`
mirrors it for display; `custom:organization` is the canonical org NAME and is
validated against the organisations table at write time (`assertOrgNameExists`
in `utils/org-name.ts`). Stale attribute values left over from before these
commits are found and cleaned by
`backend/scripts/audit-cognito-custom-attributes.ts`
(see `docs/runbooks/cognito-attribute-sweep.md`).

#### The `custom:organization` claim is server-derived (decision 00d40a31)

The same reasoning was then applied to the org claim. Before this change the
pre-token trigger copied the stored `custom:organization` attribute into the
JWT, and `extractOrgFromEvent` fell back to `AdminGetUser` on the attribute
when a token had no claim. Both paths trusted a user-pool attribute as the
tenancy boundary. The `WriteAttributes` allow-list makes that attribute
admin-only today, but it is still one misconfigured pool client (or one hand
edit in the console) away from being a caller-controlled input.

The model is now:

- **`UserOrgMembership` table is authoritative.** A DynamoDB table
  (`backend/lib/backend-stack.ts`, pk `sub`, GSI `orgName-index`) holds
  `{ sub, orgName, updatedAt, updatedBy }`. `orgName` is the canonical
  organisation NAME (decision 228b3cc8), never an `orgId`.
- **The attribute is display-only.** `assignUserRole`
  (`user-management-resolver.ts`) writes the membership row FIRST and only
  then mirrors the value onto `custom:organization`. If the row write fails,
  the attribute is not touched and the user is not signed out, so the two
  can never disagree in the dangerous direction (attribute says X, claim says
  nothing). No authorization path reads the attribute. `listUsers` and `getUser` decide whether a
  user is in the caller's organisation from the target's membership row
  (`GetItem` by `sub`, `ConsistentRead`) and return `organization` from that
  row (CIT-855); a user with no row is in no organisation and only a platform
  admin sees it. The two owner-org derivation callers (intake-orchestration and
  release resolvers) also read the membership table (`GetItem` by the owner's
  `sub` via `utils/org-membership.ts`); `lookupUserOrganization` is retired
  (CIT-216), so no derivation path reads the attribute via `AdminGetUser`.
- **The trigger fails closed.** `pre-token-generation.ts` does a
  `GetItem` by `sub` (`ConsistentRead`, so a row written by `assignUserRole`
  milliseconds before a re-login is seen). Row present → claim minted from
  `row.orgName`. Row absent, `USER_ORG_MEMBERSHIP_TABLE` unset, or any
  DynamoDB error → the claim is **omitted from `claimsToAddOrOverride` and
  added to `claimsToSuppress`**, and a warning is logged. It never falls
  back to the stored attribute.
- **Suppression is load-bearing, not tidiness.** Cognito's default ID-token
  mapping copies every attribute in the pool client's `readAttributes` into
  the token, and that list includes `custom:organization`
  (`backend/lib/backend-stack.ts`, so `listUsers` and the admin UI can show
  it). If the trigger merely left the claim out, a user with no membership
  row (pre-backfill, swept by `deleteOrganization`, or a hand-edited
  attribute) would still get `custom:organization=<stored attribute>` in
  their ID token — which AppSync accepts and `extractOrgFromEvent` reads.
  The explicit `claimsToSuppress` entry is what makes "no row" mean "no
  claim". Any pre-existing suppress list is merged, never replaced.
- **Readers see the claim or nothing.** `extractOrgFromEvent` returns the
  `custom:organization` claim, or `null`. Every row-access gate in
  `auth-event.ts` (`canCallerSeeRow`, `resolveScopedOrgFromEvent`) and
  `row-org-access.ts` (`assertRowOrg`) treats `null` as "deny". A token minted while a
  user has no membership row therefore cannot reach any org-scoped data.
- **Deleting an organisation sweeps its rows.** `deleteOrganization`
  (`organization-resolver.ts`) queries `orgName-index` and batch-deletes the
  membership rows (best-effort), so a user whose org is gone stops receiving
  the claim on their next token.

Operational consequence: users assigned before this change have an attribute
and no row. Their next token after the deploy carries no org claim until
`backend/scripts/backfill-user-org-membership.ts` runs — see
`docs/runbooks/user-org-membership-backfill.md` for the deploy order and the
token window. The attribute sweep reports these users as `ORG_NO_MEMBERSHIP`
when `USER_ORG_MEMBERSHIP_TABLE` is set.

Pinned by `backend/test/cognito-claim-trust-tripwire.test.ts` (T5: the
trigger never reads `userAttributes["custom:organization"]`; T6:
`extractOrgFromEvent` never calls `lookupUserOrganization`; T8: the trigger
writes `claimsToSuppress`), the behavioural suppression tests for all three
omission paths in `backend/src/lambda/__tests__/pre-token-generation.test.ts`,
and `backend/test/backend-stack-user-org-membership-table.test.ts` (table
shape, env wiring, IAM grants).

Key helpers (`backend/src/utils/auth-event.ts`):

- `extractOrgFromEvent(event)`: reads the `custom:organization` JWT claim
  and ONLY the claim. Returns `null` when the token has no claim; there is no
  Cognito API fallback. Still `async` so the ~40 call sites are unchanged.
- `isAdminFromEvent(event)`: reads only the `cognito:groups` claim — no
  Cognito API call, no `custom:role`. Tolerant of
  array vs comma-separated-string serialisations of `cognito:groups`.

## Where orgId lives

| Resource                     | Storage                                       | orgId source               | Visibility check                                |
| ---------------------------- | --------------------------------------------- | -------------------------- | ----------------------------------------------- |
| RegistryAgentRecord (apps)   | AgentCore Registry + AppsTable `#META` mirror | `manifest.orgId`           | `OrgIndex` GSI Query (admin gets Scan)          |
| AgentConfig (catalog agents) | AgentCore Registry                            | `customMetadata.orgId`     | resolver filter, admin bypass                   |
| ToolConfig                   | AgentCore Registry                            | `customMetadata.orgId`     | resolver filter, admin bypass                   |
| Workflow                     | DynamoDB                                      | row attribute              | `OrgStatusIndex` GSI; resolver checks `userOrg` |
| Integration                  | DynamoDB                                      | composite PK `ORG#<orgId>` | implicit via PK                                 |
| DataStore                    | DynamoDB                                      | row attribute              | `OrgIndex` GSI                                  |
| Execution                    | DynamoDB                                      | row attribute              | resolver checks `userOrg`                       |
| Organization                 | DynamoDB                                      | PK                         | N/A (admin-only operations)                     |

### Reading one agent or tool config by id

With the registry enabled, `getAgentConfig` and `getToolConfig` (both the
registry read and its DynamoDB fallback) apply the organisation check first,
then the record-visibility rule, and answer `null` for a record the caller
may not read, so existence does not leak (CIT-738, decision 98fed078):

| Status                   | Who can read it by id                                  |
| ------------------------ | ------------------------------------------------------ |
| `DRAFT`                  | the creator and admins                                 |
| `PENDING_APPROVAL`       | the creator, architects of the organisation and admins |
| `APPROVED`, no status    | every member of the organisation                       |
| `REJECTED`, `DEPRECATED` | every member of the organisation (the list hides them) |

A status the registry lifecycle does not govern is treated as hidden. The
caller's own record is always readable, so the editor and the import flow can
load a draft they created.

`getAgentCode` applies the same rule after the organisation check and the
agent-kind check (CIT-757). A caller who may not read the record by id gets
`Access denied: agent <id> not found`, the message the kind guard uses, so
the source of another user's `DRAFT` or `PENDING_APPROVAL` agent is not served
and the refusal does not reveal that the agent exists. `updateAgentCode`
keeps its architect role gate and applies the same rule to a `DRAFT` (CIT-774):
only the creator or an admin replaces the code of a `DRAFT`, and any other
caller gets the same `Access denied: agent <id> not found`. A record that is
not `DRAFT` keeps the architect rule.

Things deliberately NOT org-scoped: ADRs, ProgramReviews,
ExecutionSpecifications, AgentDesignAssessments, AuthorityUnits, CaseLaw,
ConstitutionalLayers, GovernanceLedger, API keys. The first four are
cross-cutting governance entities; the last is per-app, not per-org.

## How write paths populate orgId

### Resolver path (synchronous)

`createApp` / `createAgentConfig` / `createToolConfig` resolvers all read the
caller's org via `extractOrgFromEvent(event)` and write it onto the new
record. They reject early when the caller has no org claim. Updates preserve
the existing `orgId`; the field is never editable cross-org.

The resolvers also write the AppsTable `#META` row synchronously after the
Registry write succeeds (or update it for the existing row). Failures log
and return `false` — the resolver does not retry; the reconciler closes any
drift.

### Fabricator path

The Python Fabricator (`arbiter/fabricator/index.py`) creates Registry agent
records directly via boto3, bypassing the resolver. It stamps `org_id` from the
SQS event on the record descriptor and writes no AppsTable `#META` row: a
fabricated agent is an agent record, not an Agent App, and appears in the agent
catalogue through registry-sync.

### Backfill (one-shot)

`backend/scripts/backfill-org-ids.ts` walks legacy Registry + DDB rows and
assigns `orgId` based on the row's `createdBy` Cognito attribute, falling
back to the sentinel `'system'` when no owner can be resolved. Run
`--dry-run` first, then `--apply`. Idempotent.

## Read scaling: AppsTable `#META` + OrgIndex GSI

AgentCore Registry lacks any GSI / index / query API on custom metadata. A
naive `listApps` would do `ListRegistryRecords` + `GetRegistryRecord` per
record + client-side filter — N+1 by total Registry size, not by the
caller's org.

**Solution**: each app has a `#META` row in the existing `AppsTable`
(`partitionKey: appId`, `sortId: 'METADATA'` as a data attribute). The
`OrgIndex` GSI (PK=`orgId`, SK=`createdAt`, full projection) carries enough
fields to satisfy the `listApps` response shape directly. `listApps` becomes
a single Query against `OrgIndex` (Scan + filter for the admin all-orgs
path).

The Registry remains the source of truth. The `#META` row is a read
optimisation, kept in sync by:

1. **Resolver writes** (synchronous, eventually-consistent helper).
2. **Fabricator writes** (synchronous, swallowed on failure).
3. **Scheduled reconciler** (every 6h — see below).

For non-metadata rows in AppsTable (API keys at `${appId}#APIKEY#<id>`,
components at `${appId}#COMPONENT#<id>`), the `OrgIndex` GSI naturally
excludes them because they don't carry both `orgId` and `createdAt`.

## Reconciliation

### Scheduled (automated)

`ReconcileAppsMetaScheduledFunction` runs every 6h via EventBridge in
`--apply` mode. It walks the Registry and the AppsTable `#META` rows and
classifies each record:

| Classification | Meaning                                                             | Reconciler action                                          |
| -------------- | ------------------------------------------------------------------- | ---------------------------------------------------------- |
| `in-sync`      | both sides match on the comparison set                              | nothing                                                    |
| `missing`      | Registry record exists, no `#META` row                              | upserts the `#META` row                                    |
| `stale`        | both sides exist but `name` / `status` / `orgId` / `version` differ | rewrites the differing fields from the Registry projection |
| `orphan`       | `#META` row exists, no Registry record                              | logs only                                                  |
| `refused`      | `#META` row exists, its Registry record exists but was refused      | logs only                                                  |

A record is refused when its server-stamped `orgId` or `createdBy` is absent,
or when its manifest disagrees with them (rules in the header of
`backend/scripts/reconcile-apps-meta.ts`). The
`#META` row of a refused record is counted as `refused-meta` (`refusedMeta` in
the run summary), not as `orphan`, so a record that exists is never reported as
a deleted one. The record itself is counted in `refused`.

In apply mode a `stale` row has only its differing comparison fields (`name`,
`status`, `orgId`, `version`, `workflowIds`) rewritten, with the values of the
same Registry projection used to seed missing rows. Other fields are not
touched, and each repair counts in `fixed`. Dry run prints the planned repair
(app id and field names) and writes nothing. The Registry is the source of
truth, so a `#META` row that is ahead of its record (for example version 19
against 1) is moved back to the record's value.

The status of a row follows the Registry record, except `PUBLISHED`, which the
Registry does not hold and which lives on the `#META` row alone. The projection
takes `PUBLISHED` from the manifest and every other status from the record's
own status (a decision never writes the manifest, so its status goes stale). A
row that is `PUBLISHED` is never status drift, and the status of a repaired row
is written with a condition that refuses a `PUBLISHED` or absent row, so an app
published between the read and the write is left alone (the run logs the
refusal and counts neither a fix nor an error). A row whose status lags its
record, for example `APPROVED` after a binding edit returned the record to
`DRAFT`, is therefore corrected on the next run. A refused record is still left
alone.

`orphan` stays log-only by design: it could mean the deletion path's `#META`
cleanup failed but the user wants a tombstone rather than a silent
disappearance. Operators inspect logs and clean up manually.

### Apps the reconciler refuses (`server-fields-missing`)

An app created before `createApp` and intake stamped the identity fields has
`orgId` and `createdBy` only inside `manifest`. The owner-run
`backend/scripts/backfill-app-record-identity.ts` copies them to the top level
when the manifest and the `#META` row agree. Three details matter for
organisation scoping:

- The stamped `orgId` is the canonical organisation name from the organisations
  table, the same value `custom:organization` carries. An organisation value that
  differs only in letter case between the manifest and `#META` (`default` against
  `Default`) is treated as equal, and the app's `manifest.orgId` is rewritten to
  the canonical name in the same write, because the reconciler compares the
  top-level `orgId` with `manifest.orgId` by exact string. A difference of more
  than letter case is refused as a conflict and needs an owner decision; the
  script never picks a side.
- When only one top-level field is present, only the missing one is written.
- A registry content update resets approval. An APPROVED app is written only with
  `--restore-approval`, which re-submits and re-approves it and records any app it
  could not re-approve in an evidence file (`--restore-from-evidence` retries
  those).

See the `backfill-app-record-identity` section of `backend/scripts/README.md` for
flags and the plan output.

### Manual (one-shot CLI)

Same logic, same classifications, but invoked from a developer machine:

```bash
npx ts-node --project backend/tsconfig.scripts.json \
  backend/scripts/reconcile-apps-meta.ts --dry-run
# review output, then
npx ts-node --project backend/tsconfig.scripts.json \
  backend/scripts/reconcile-apps-meta.ts --apply
```

Use the manual path for inspection / forensics. The scheduled Lambda always
runs in apply mode.

## Admin bypass

The frontend's `OrganizationContext` shows admins an `'All Organizations'`
selector. Selecting it sends the literal string `'All Organizations'` to the
backend. The backend honours the bypass only when `isAdminFromEvent(event)`
is true:

- Non-admin sending the magic string → permission error from `listApps`.
- Admin sending the magic string → `Scan + filter sortId='METADATA'` over
  AppsTable, returns every app in every org.

For `listAgentConfigs` / `listToolConfigs` the same bypass applies but via
resolver-side filtering (no separate index).

## Re-auth requirements

Deploys that change the pre-token Lambda or add new claims require users to
re-auth before their tokens carry the new claims. Phase 1 (`ee3c443`) added
`custom:organization` and `custom:role` to issued JWTs.

There is no longer an `AdminGetUser` fallback in `extractOrgFromEvent`
(decision 00d40a31): a token without the claim resolves to `null` and every
org-scoped gate denies. Two windows follow from this:

- **Already-issued tokens stay valid** until they expire (access/ID tokens:
  1 hour by default) or the user is signed out with `AdminUserGlobalSignOut`.
  Their existing claim keeps working. The shared tenancy primitives compare it
  with the live membership row, staged by the live-membership mode (CIT-801,
  [TENANCY.md](TENANCY.md#live-membership-check-in-the-shared-primitives-cit-801)),
  and a path that reads the claim directly is not re-evaluated mid-token.
- **Freshly minted tokens reflect the membership table at mint time.** If a
  user has no row (pre-existing user before the backfill has run), the new
  token carries no org claim and the user is locked out of org-scoped data
  until the row exists and they re-authenticate. This is why the backfill
  must run immediately after the stack deploy — see
  `docs/runbooks/user-org-membership-backfill.md`.

## Operational runbook

### Deploying a change that touches org-scoping

1. Run unit tests in the affected layer (utils, lambda, services, scripts).
2. `cdk synth` to confirm no IAM regressions.
3. Deploy.
4. If the change required new claims (rare — only when modifying the
   pre-token Lambda), force or wait for re-auth. If the change touches how
   the org claim is derived (membership table), run
   `npm run backfill:user-org-membership -- --apply` IMMEDIATELY after the
   deploy, before users start re-minting tokens
   (`docs/runbooks/user-org-membership-backfill.md`).
5. Smoke-test as both an admin and a non-admin user.
6. The 6-hourly reconciler will catch any drift introduced during the
   deploy window. To verify sooner, invoke it manually:
   ```bash
   aws lambda invoke --function-name citadel-backend-dev-ReconcileAppsMetaScheduled... /tmp/out.json && cat /tmp/out.json
   ```
   or run the CLI script with `--apply`.

### Adding org-scoping to a new resource type

1. Add `orgId: String!` to the GraphQL type. Inputs do NOT carry `orgId` —
   the backend pulls from the JWT.
2. In the create / update / delete resolvers:
   - `const orgId = await extractOrgFromEvent(event)`
   - reject if `!orgId`
   - store on the record
   - never let updates rewrite `orgId` cross-org
3. In the list resolver:
   - `const admin = isAdminFromEvent(event)`
   - filter by `orgId` unless admin
4. In the get resolver:
   - return 404 (not 403) on cross-org access for non-admins
5. If the resource is created via a non-resolver path (Fabricator, scheduled
   job), thread `orgId` through that path the same way the Fabricator does
   for the record descriptor.
6. Decide whether the resource needs a read-side index. Only the apps path
   needed one because of Registry's lack of query support; DDB-backed
   resources can usually rely on an existing GSI.

### Investigating a missing record

1. Did the backend reject the request with a 4xx? Check the resolver logs
   for `Only admins may list apps across all organizations`.
2. Is the user's `cognito:groups` claim populated? Decode their ID token and
   check.
3. Is the resource's `orgId` what you expect? Read it directly from the
   Registry / DDB.
4. For apps specifically, is the `#META` row present? Check AppsTable with
   `Key={ appId }`. If not, the reconciler will fix it within 6h, or run
   the CLI script with `--apply` now.

## Commit history reference

| Commit              | Topic                                                                                                                                                                                                                                                                          |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ee3c443`           | Phase 1: JWT claims (`custom:organization`, `custom:role`) + auth-event helpers + admin bypass gating                                                                                                                                                                          |
| `43a6f49`           | Phase 2: `orgId` on AgentConfig + ToolConfig resolvers + backfill script                                                                                                                                                                                                       |
| `1872391`           | Phase 3: AppsTable `#META` mirror + `listApps` via `OrgIndex` GSI + reconciler CLI                                                                                                                                                                                             |
| `104b0e6`           | Phase 3 schema fix: align with AppsTable's actual key shape                                                                                                                                                                                                                    |
| `2165036`           | Fabricator-emitted `#META` at agent creation                                                                                                                                                                                                                                   |
| `b279257`           | `isAdminFromEvent` recognises `cognito:groups`                                                                                                                                                                                                                                 |
| (this commit)       | Scheduled reconciler Lambda + `ORG_SCOPING.md` doc                                                                                                                                                                                                                             |
| `1c025bc`           | User pool client `writeAttributes` allow-list excludes `custom:role` / `custom:organization` (finding 7aa877f8, layer 1)                                                                                                                                                       |
| `39b2de8`           | Admin determination group-authoritative; pre-token trigger drops unearned `custom:role=admin` (finding 7aa877f8, layer 2)                                                                                                                                                      |
| (decision 00d40a31) | `UserOrgMembership` table; pre-token trigger mints `custom:organization` from it and fails closed; `extractOrgFromEvent` claim-only (no `AdminGetUser` fallback); `assignUserRole` writes row before attribute; membership backfill script + `ORG_NO_MEMBERSHIP` sweep finding |

## Limits / known gaps

- The 25 records backfilled on first deploy of Phase 2 all carry
  `orgId='system'`. Admin sees them; non-admin org users see none. If you
  want any of them assigned to a specific org, do a one-time DDB
  `UpdateItem` against the relevant table or extend the backfill script.
- `resolveRecordId` pages the Registry for a name-based agent lookup (bounded
  by a time budget and a page cap) and caches the hit for 60 seconds per
  process. Registry names are shared across organisations, so the app binding
  paths (`addAppComponent`, `updateAgentBinding` including the READY gate, and
  `publishApp`) pass the app's organisation: a name then resolves only to a
  record of that organisation or of `All Organizations`, the organisation is
  part of the cache key, and a miss throws the usual not-found error, so the
  caller falls through to the legacy agents-table row. Another organisation's
  record with the same name therefore cannot hide that row. A call without a
  scope (any other caller) still matches the first record with the name,
  whatever its organisation.
- `ORG_MISSING` users (in a group, no `custom:organization`) are reported by
  the attribute sweep but not auto-fixed; an admin must assign the org.
- `ORG_NO_MEMBERSHIP` users (attribute set, no membership row) are reported
  by the sweep when `USER_ORG_MEMBERSHIP_TABLE` is set, and fixed by the
  membership backfill, not by the sweep itself.
- The membership backfill never overwrites an existing row: a row whose
  `orgName` disagrees with the attribute is reported as
  `SKIPPED_ROW_MISMATCH` for manual reconciliation (the table is
  authoritative, so the attribute is the suspect side).
- `deleteOrganization`'s membership sweep is best-effort; a failed batch
  leaves rows pointing at a deleted org. Those users still receive a claim
  naming a non-existent org, which no live row can match, so access is
  denied — but the stale rows are only cleaned up by re-running the delete
  or by hand.
