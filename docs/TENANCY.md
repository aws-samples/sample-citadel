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

## Admin tiers and cross-tenant role assignment (RR-08)

There are two admin tiers (CIT-567 slice 2, decision record [adr/0003-org-admin-tier.md](adr/0003-org-admin-tier.md)). Both are Cognito groups, and both are exact-match on the group name (`readGroups` in `backend/src/utils/auth-event.ts`; `custom:role` is never read).

| Role (Cognito group) | Scope | Derivation | What it may do |
| --- | --- | --- | --- |
| `admin` | Platform: every organisation | `isAdminFromEvent` (unchanged) | Everything an admin could do before, including the cross-organisation bypasses listed in the ADR (group c, 47 sites after the count of 2026-12-07). |
| `org-admin` | One organisation: the one in the caller's membership-derived `custom:organization` claim | `isOrgAdminFromEvent` (`backend/src/utils/auth.ts`) | Manage the users of its own organisation (list, create, reset password, resend invitation, assign and remove roles below `admin` and `org-admin`), and change its own organisation's promotion policy and tag policy. Read-only governance views stay platform-only today. |
| `project_manager`, `architect`, `developer` | The caller's organisation | `hasRoleFromEvent` | Unchanged. |

`isAdminFromEvent` keeps meaning platform admin. An `org-admin` is not an admin to `assertRowOrg`, `canCallerSeeRow`, `resolveScopedOrgFromEvent`, `hasPermission`'s bypass, or any of the other bypass sites, so the row gates treat it as an ordinary member of its organisation.

**How an org-admin is confined.** The helper `assertCallerMayAdministerOrg(event, targetOrgName)` in `backend/src/utils/auth.ts` passes a platform admin and passes an org-admin only when its claim equals `targetOrgName`; anyone else gets `CrossOrgAccessError` (`Access denied`, which does not name the target's organisation). In `user-management-resolver.ts` the target organisation is read from the TARGET user's `UserOrgMembership` row, never from client input and never from the `custom:organization` display attribute. For an org-admin caller, `assignUserRole`, `removeUserRole`, `adminResetUserPassword` and `adminResendInvitation` refuse, before the first Cognito or DynamoDB write:

- a target in another organisation, or one with no membership row;
- a target that holds `admin` or `org-admin` (an organisation keeps its last org-admin; only a platform admin changes an org-admin);
- granting or removing `admin` or `org-admin`;
- any change to the caller's own role (no self-grant, no self-demotion);
- moving a user to another organisation (`input.organization` other than the caller's own).

`adminCreateUser` accepts an org-admin only for its own organisation. `updateTagPolicy` in `organization-resolver.ts` accepts an org-admin only for its own organisation; every other organisation operation (create, delete, enforcement mode, trusted role ARNs, external id, trust policy) is platform-admin only. The cross-account allowlist of an organisation holds exact role ARNs (`setOrganizationTrustedRoleArns`, stored as `trustedCrossAccountRoleArns`), not whole accounts: a registered role skips the trust-policy inspection and no other role in its account does. Account ids stored by the earlier allowlist (`trustedCrossAccountIds`) exempt nothing; at deploy, roles in those accounts are inspected again, and under strict an unsafe one is refused until it is fixed or registered by ARN (see [AGENT_IMPORT.md](AGENT_IMPORT.md#trust-policy-inspection-before-a-cross-account-assume)). `setPromotionPolicy` and `getPromotionPolicy` accept an org-admin because `requireCallerOrgMatches` already confines every caller, admin included, to the caller's own organisation (decision c5c8429a; pinned by tripwire P6). The tripwire `backend/test/single-global-admin-tier-tripwire.test.ts` pins the two-tier model, and `backend/src/lambda/__tests__/user-management-resolver-org-admin-confinement.test.ts` proves each refusal makes no write.

When a platform admin assigns `org-admin`, the role is stamped on the user's membership row like any other role, so `LiveRoleDivergence` covers it, and the write gate counts it as a platform role. It holds none of the project permissions (`hasPermission` gives it only the six `org:*` strings). Because a user holds one group, an org-admin cannot also be an architect; whether to fold the architect permission set into the tier is an open owner decision, deliberately not taken in this slice.

**What is still open (RR-08 residual).** The platform admin's cross-organisation bypasses stay until CIT-567 slice 3. The ADR classifies every `isAdminFromEvent` call site: (a) confined in this slice, (b) platform-only gates that are correct as they are, (c) cross-organisation bypasses left for slice 3. The count of 2026-12-07 (ADR addendum) finds 47 group (c) sites among 95 call sites of `isAdminFromEvent` and `isAdminFromHttpEvent` (97 since CIT-657 PR 2 added the two audit helpers, group (b)), and `backend/test/fixtures/platform-admin-sites.json` classifies each one by file and function with its access (read or write) and its decision; `backend/test/platform-admin-sites.guard.test.ts` fails, naming file and function, when a call site is added or removed without a matching row. The owner's decision is "read across, write home": the platform admin keeps cross-organisation reads (audited) and its writes are to be confined to its own organisation in later PRs of CIT-657. Today nothing has changed in what a platform admin may do, but every use of another organisation's data is now recorded (next paragraph).

**Audit of platform-admin cross-organisation use (CIT-657 PR 2).** `backend/src/utils/platform-admin-audit.ts` records each use by a platform admin of a row or project of another organisation, at every group (c) site (`backend/test/platform-admin-audit-wiring.guard.test.ts` fails when a site has no audit call). One use emits one EMF metric `PlatformAdminCrossOrgAccess` in namespace `Citadel/Authz`, with dimensions `Site` (`<file name>#<function>`, for example `agent-config-resolver#getAgentConfigRegistry`) and `Access` (`read` or `write`; a second dimension set, `Access` alone, lets one alarm sum every site), and one structured WARN log line `platform_admin_cross_org_access` with the site, the access, the caller's organisation and the target organisations, never row content. Own-organisation use, non-admin callers, rows without an organisation and the shared `All Organizations` and `system` records emit nothing; a failure to emit never fails the request. A site reports once per access kind per request, so a list over many rows is one metric. The alarm `citadel-platform-admin-cross-org-write` pages when the sum of `Access=write` is 1 or more in 5 minutes, with the triage in [RUNBOOKS.md](RUNBOOKS.md#citadel-platform-admin-cross-org-write); reads are counted and logged but do not page. For the helpers `assertRowOrg`, `assertProjectAccess` and `assertProjectOrgAccess` the caller says whether it reads; a caller that does not say is reported as a write, so the write series may include reads of helper callers not yet classified until PRs 4 and 5 make the argument required. The two lookups that readers and writers share, `getWorkflow` in `workflow-resolver` and `getExecution` in `execution-resolver`, already require the access: the read handlers pass `read` and the update, delete, publish, unpublish, configuration, cancel, resume, pause, approve and deny paths pass `write`, so a cross-organisation change through them raises the alarm. Two audit reads are new for admins: `assertProjectOrgAccess` now reads the project (a project that does not exist fails for an admin as it does for a member), and the two backend subscription authorizers and the two write-gate admin paths read the target row or app once for the audit; none of these reads changes a decision. The one decision that changes is the missing project in `assertProjectOrgAccess`, which the audit needs (the project is read first) and which the owner asked for. Delegating the `admin` group itself to tenant staff is still unsafe and is not detectable by any code-level test; use `org-admin` for tenant staff. A second tenant may now be onboarded for user administration, but not for the surfaces in group (c).

**Other organisations' rows are read-only for the platform admin in the UI (CIT-657 PR 3).** The console disables the write controls of a row that belongs to another organisation when the signed-in user is a platform admin, and shows "Read-only: belongs to another organisation" next to them. The text is a focusable note and each disabled control points at it with `aria-describedby`, so a keyboard user can reach it and a screen reader reads it with the control. The test is the row's `orgId` against the admin's organisation claim, which is the `custom:organization` claim of its ID token (`organizationClaim` in `OrganizationContext`), not the Cognito attribute of the profile: the pre-token-generation trigger mints the claim only from a membership row, and the seeded admin has the attribute and no row. A row with no `orgId` and the shared `All Organizations` and `system` records are not another organisation's, so they stay as they were. Reads, navigation and approve or reject on the Approvals page are unchanged, and non-admins and `org-admin` see no difference. The decision lives in `frontend/src/utils/otherOrgReadOnly.ts`, read through `frontend/src/hooks/useOtherOrgReadOnly.ts`.

An admin whose token has no organisation claim sees every row read-only, with the notice "Your account has no organisation membership, so every row is read-only. An operator must assign a membership." Covered views: agents (catalogue cards), tools (cards, including the test run), apps (the list's Delete app, and on the app page the header actions, the add, bind, run, publish, unpublish, unbind, edit and remove controls of the agents, workflows, permissions and configuration tabs, and creating and revoking API keys; pause, approve and deny on the executions tab stay as they were), and the API key actions of the API dashboard. Agent and tool lists do not select `orgId`: it is non-null in the schema but absent on an unstamped record, so selecting it would null that row for the admin. A second query, run only for an admin that has a claim, names each row's organisation (`listAgentOrgIds`, `listToolOrgIds`); if it fails, the rows stay as they were. Not covered yet: the workflow canvas (save, publish, unpublish, run, cancel execution), which an admin reaches through another organisation's app, and the Data Stores and Integrations pages, which list only the caller's organisation today.

*Operator step: give the platform admin a membership.* The seeded admin gets no automatic membership (decision 67cfcecc, P5 B), so until an operator assigns one its token carries no organisation claim and the console shows every row read-only. Two existing routes create the row, and neither is new. (1) The backfill script writes a membership row from the `custom:organization` attribute that the seed set (`Default`), once an organisation of that name exists: from `backend/`, with `USER_POOL_ID`, `ORGANISATION_TABLE` and `USER_ORG_MEMBERSHIP_TABLE` set, run `npm run backfill:user-org-membership` (a dry run) and then `npm run backfill:user-org-membership -- --apply`. (2) A platform admin calls the `assignUserRole` mutation with the user's `userId`, `role: "admin"` and the `organization`, which writes the membership row and the attribute. The admin signs out and in again afterwards, because the claim is read from the token.

*What this does not do.* It changes no backend behaviour: the server still lets a platform admin write to any organisation. Write confinement arrives in PRs 4 to 6 of CIT-657 (`assertRowOrg`, the project helpers, the resolver-local writes), staged under the role-gate mode (`/citadel/authz/role-gate/<ENV>`, see [GOVERNANCE_POLICY_MODEL.md](GOVERNANCE_POLICY_MODEL.md)). This UI change only stops the console from offering the writes those PRs will refuse.

`setPromotionPolicy` and `getPromotionPolicy` are confined for every caller. Since decision c5c8429a the promotion-policy resolver compares the supplied `orgId` with the caller's server-derived organisation before either operation and refuses a mismatch or an unresolvable caller org; an admin is not exempt. The tripwire pins that (P6).

`assignUserRole` validates `role` against the five platform roles (`admin`, `org-admin`, `project_manager`, `architect`, `developer`) before it reads or writes anything, so an unknown group name can no longer fail after the target user has been removed from their groups.

**Review history.** 2026-12-04 (CIT-567, decision f73e9c30): accepted, org-admin tier deferred until a second tenant. Slice 2 (this change) builds the tier ahead of that. Next review: with CIT-567 slice 3, and no later than 2027-02-28 (the RR-08 review date in [RISK_REGISTER.md](RISK_REGISTER.md)).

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
| `activateProjectAgents(projectId, orgId)` | `backend/src/lambda/agent-config-resolver.ts` | With an `orgId` it drops cache rows whose `orgId` is absent or another organisation's (`All Organizations` is kept) before it reads or submits a record. The AppSync dispatch passes the caller's organisation after `assertProjectOrgAccess`; a platform admin passes none and sees every record under the project. A non-admin with no organisation claim is refused. |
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
