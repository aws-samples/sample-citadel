# Organisation Model (Tenancy)

Citadel is a multi-tenant platform. Every row in every table carries an `orgId` (or `organization`) attribute, and every read and write path enforces tenant isolation. There is no shared default organisation — for data access, an unresolvable org is a hard deny. The one exception is the governance enforcement mode, which falls back to the deployment mode (see [Per-organisation governance mode](#per-organisation-governance-mode)).

## Organisation source by caller type

| Caller type | Org resolution path |
|---|---|
| **Cognito (human user)** | The `custom:organization` JWT claim, minted at sign-in by the pre-token-generation trigger from the `UserOrgMembership` DynamoDB table. The claim is server-derived and immutable for the lifetime of the token. |
| **IAM (arbiter / runtime agent)** | The org is derived from the session's bound project — the arbiter threads `orgId` from the project row into the execution context, and `withSessionOrg` patches it onto the synthesised AppSync identity before calling downstream resolvers. |
| **System / seed Lambda** | Seeded records use sentinel org values (see Sentinels below). No fallback to a default org. |

## Fail-closed rule

If the caller's organisation cannot be resolved, the request is denied (this covers resolving the organisation that scopes data reads and writes; the governance enforcement mode is the exception described under [Per-organisation governance mode](#per-organisation-governance-mode)). There is no `"Default"` or `"default"` pooling organisation. The deny is implemented as `OrgUnresolvedError` (defined in `backend/src/utils/auth-event.ts`) and emits a `Citadel/Resolvers` → `OrgUnresolved` CloudWatch metric with a `resolver` dimension.

This rule applies uniformly:

- Cognito callers with a missing or empty `custom:organization` claim are denied.
- IAM callers that cannot resolve an org from the session's project are denied.
- No resolver, handler, or arbiter module falls back to a hardcoded org string.

## Per-organisation governance mode

An organisation row can carry an `enforcementMode` override and an `enforcementEffectiveAt` cutoff, set by the admin-only `setOrganizationEnforcementMode` mutation. The effective mode is the stricter of the deployment mode and the org override, so an organisation can tighten governance but never loosen it, and a failed org read falls back to the deployment mode. Callers that hold the org name (the tenancy key) resolve the override through the org's `NAME#<name>` reservation row. See [GOVERNANCE_POLICY_MODEL.md](GOVERNANCE_POLICY_MODEL.md) section 5.3.

The arbiter Lambdas (worker, step runner, supervisor, workflow timeout watchdog) hold the organisation read grant and apply the override at dispatch: `load_governance_state(org_id=<org name>)` in `arbiter/governance/hierarchy.py` reads the `NAME#<name>` reservation and the org row with attribute-restricted GetItem calls (the table also holds `EXTERNAL_ID#<name>` rows, whose `externalId` is never readable by these roles), caches the result for 300 seconds, and keys its state cache by `(registry id, effective mode)`. The worker resolves the execution's org before it builds the constitution gate snapshot, so the snapshot carries the org's effective mode and cutoff. An execution whose org cannot be resolved (no name, an empty name, or a name with no live organisation) uses the deployment mode; it is not refused (decision 43b0b1bb).

A failed read of the organisation row is handled the same way in both runtimes: the deployment mode applies, whatever an earlier read returned. The TypeScript reader (`backend/src/utils/governance-flag.ts`) and the Python reader (`_get_org_override` in `arbiter/governance/hierarchy.py`) never serve a previously read override after a failure, so an outage cannot keep an organisation's tightened mode in force. The Python reader logs the failure once, emits `GovernanceModeUnresolved` with `Reason=org_read_error`, and retries after 30 seconds without logging again. The workflow timeout watchdog resolves its deployment mode the same way as the worker, step runner and supervisor: it carries `ENVIRONMENT` and a `ssm:GetParameter` grant on the `enforce` and `effective_at` parameters of its environment, so its deployment mode follows the parameter and it consults the organisation override.

## Admin tier and cross-tenant role assignment (accepted risk, RR-08)

There is exactly one admin tier today: membership in the single, GLOBAL Cognito `admin` group — it is not org-scoped. Because of this, `assignUserRole` / `removeUserRole` in `backend/src/lambda/user-management-resolver.ts` perform no org reconciliation between the caller and the target user; an admin may assign or remove roles for a user in any organisation. `listUsers`, `listOrganizations`, `adminCreateUser`, `adminResetUserPassword`, `adminResendInvitation` and the admin bypass in `assertRowOrg` share the assumption. This is permitted by design while admin remains a single global tier, and is pinned by `backend/test/single-global-admin-tier-tripwire.test.ts` (finding 59e5a79c) — introducing an org-scoped admin tier requires revisiting both the test and this accepted risk.

`setPromotionPolicy` and `getPromotionPolicy` are not part of this risk. Since decision c5c8429a the promotion-policy resolver compares the supplied `orgId` with the caller's server-derived organisation before either operation and refuses a mismatch or an unresolvable caller org; an admin is not exempt. The tripwire pins that (P6).

`assignUserRole` validates `role` against the four platform roles (`admin`, `project_manager`, `architect`, `developer`) before it reads or writes anything, so an unknown group name can no longer fail after the target user has been removed from their groups.

**Review 2026-12-04 (CIT-567, decision f73e9c30): accepted, org-admin tier deferred.** The first tenant is a single organisation, so no org-scoped admin exists to abuse the bypasses, and building one now would fire pins P1, P3, P4 and P5 of the tripwire for no present benefit. The org-admin tier (a separate `org-admin` Cognito group whose organisation comes from the membership-backed `custom:organization` claim, with a platform-admin and an org-admin helper, every bypass site above decided one by one, and the Team page updated) is deferred until a second tenant is onboarded. Onboarding a second tenant, or delegating the `admin` group to tenant staff, is the trigger: either one makes this risk live, so do not do it before that tier exists. Next review: before the second tenant is onboarded, and no later than 2027-02-28 (the RR-08 review date in [RISK_REGISTER.md](RISK_REGISTER.md)).

## What a membership or role change closes (open subscriptions)

AppSync checks a subscription's authorization once, when the socket connects. A user who is removed from an organisation, given a new role, demoted from `admin`, or has a password reset would otherwise keep receiving events on an open stream until the token expires. The connect-time resolvers therefore register a `userSub` invalidation filter (the caller's Cognito `sub`), and `Mutation.invalidateUserSubscriptions(sub, part)` closes every stream registered under that `sub`.

The mutation is `@aws_iam` only. It is called best-effort by `revokeTargetSessions` in `user-management-resolver.ts` (`assignUserRole`, `removeUserRole`, `adminResetUserPassword`) and by the membership sweep in `organization-resolver.ts` (organisation deletion). A failed call is logged and never blocks the change; the live membership check at the next subscribe is the backstop.

Every `Subscription` field registers the filter, so the mutation closes all eleven:

| Owner stack | Fields |
|---|---|
| Projects | `onChatter`, `onDesignProgress`, `onAgentStatusUpdate`, `onConversationMessage`, `onProjectProgress`, `onAssessmentCompleted` |
| Registry | `onFabricationEvent` |
| Backend | `onWorkflowProgress`, `onAppStatusChange` |
| Governance | `onGovernanceEvent`, `onGovernanceFinding` (admin group only, no `orgId`) |

The two governance fields have a NONE data source resolver in `GovernanceStack` that only registers the filter and returns null, so a demoted admin's open governance stream is closed like the others. Their `@aws_cognito_user_pools(cognito_groups: ["admin"])` directive is unchanged.

**Per-request limit.** AppSync allows at most 5 `$extensions.invalidateSubscriptions()` calls in one request, and eleven fields register the filter. The mutation therefore takes an optional `part` argument (0-based, default 0) and each part invalidates at most 5 fields. `invalidateUserSubscriptions` in `backend/src/utils/appsync-publish.ts` sends one request per part (three today), in parallel, and a failed part does not stop the others. A `part` past the last one invalidates nothing. Calling the mutation by hand with only `sub` closes the first five fields only.

**Adding a subscription field.** List it in `USER_SUB_INVALIDATION_FIELDS` in `backend/src/utils/subscription-invalidation.ts` and give its resolver the `USER_SUB_INVALIDATION_FILTER_VTL` snippet from `backend/lib/subscription-invalidation.ts`. The one list builds the mutation's response template and sets the number of parts the caller sends. Tests fail if a field of `type Subscription` is missing from the list or if a stack's resolvers do not match its group.

## Guard primitives

| Primitive | Location | Purpose |
|---|---|---|
| `requireCallerOrg(event, resolverName)` | `backend/src/utils/auth-event.ts` | Extracts the caller's org and throws `OrgUnresolvedError` when absent. Used on list/create paths. Does NOT special-case admins. |
| `assertRowOrg(row, event)` | `backend/src/utils/auth-event.ts` | Verifies a fetched row's `orgId` matches the caller's org. Admin bypass. Throws `CrossOrgAccessError` on mismatch. |
| `withSessionOrg(event, orgId)` | `backend/src/lambda/intake-orchestration-resolver.ts` | Patches an IAM-authenticated event with the session-derived org so downstream resolver calls see a `custom:organization` identity claim. |
| `resolveProjectDocumentKey(projectId, orgId, ...)` | `backend/src/utils/document-key.ts` | Builds org-prefixed S3 document keys so documents are partitioned by tenant in the bucket namespace. |
| `tenant_guard` module | `arbiter/common/tenant_guard.py` | `require_same_org(record, bound_org)` for point reads, `filter_by_org(records, bound_org)` for scans. Fails closed on mismatch or missing orgId. Emits `TenantOrgMismatch` and `OrgUnknownRecord` CloudWatch metrics. |

## Sentinels

Two sentinel values exist for platform-owned records:

| Sentinel | Used by | Meaning |
|---|---|---|
| `"All Organizations"` | System-seeded agents and tools in the registry | Visible to all tenants. Read sites that need these records pass `allow_system=True` (arbiter) or include `"All Organizations"` in their filter condition (backend). Cannot be claimed by a tenant — `NameKeyCollision` metric fires if a tenant record collides with a system record's name key. |
| `"system"` | Seeded blueprints and eval suites | Visible to all tenants when listing published blueprints. The workflow resolver's list path includes `orgId = callerOrg OR orgId = 'system'` in its filter. |

Neither sentinel grants write access — they are read-only visibility markers.

## Backfill scripts

Backfill scripts in `backend/scripts/` stamp `orgId` onto legacy rows that predate per-table org tagging. Run them after schema changes that add org columns or when onboarding data from an un-tagged source.

| Script | Purpose |
|---|---|
| `backfill-project-org.ts` | Stamps `organization` on project rows. |
| `backfill-record-org.ts` | Stamps `orgId` on registry records. |
| `backfill-org-ids.ts` | Stamps `orgId` on remaining tables. |
| `backfill-user-org-membership.ts` | Creates `UserOrgMembership` rows from existing Cognito `custom:organization` attributes. |
| `backfill-membership-roles.ts` | Stamps `role` (the Cognito group name) on existing `UserOrgMembership` rows that lack one. |
| `backfill-org-name-reservations.ts` | Reserves org-scoped name keys in the approval cache. |

All scripts are idempotent and safe to re-run.

## Metrics to watch

| Metric | Namespace | Meaning |
|---|---|---|
| `OrgUnresolved` | `Citadel/Resolvers` | A caller reached a resolver with no resolvable org. Should be zero in steady state. Non-zero means a user was provisioned without an organisation or the pre-token-generation trigger failed. |
| `NameKeyCollision` | `Citadel/RegistrySync` | A registry sync attempted to write a name-keyed cache entry that conflicts with an existing row from a different org. Investigate whether a tenant is colliding with a system record or another tenant. |
| `TenantOrgMismatch` | `Citadel/Arbiter` | The arbiter's `tenant_guard` rejected a record whose `orgId` does not match the bound execution org. May indicate a misconfigured agent or a stale record reference. |
| `OrgUnknownRecord` | `Citadel/Arbiter` | A record has no `orgId` set (pre-tagging legacy). The guard fails closed — the record is excluded. Run the appropriate backfill script to tag it. |
| `MissingProjectOrg` | `Citadel/AgentMessages` | An agent message handler encountered a project with no `organization` attribute. Run `backfill-project-org.ts`. |
