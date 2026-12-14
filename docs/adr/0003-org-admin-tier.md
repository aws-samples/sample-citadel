# ADR 0003: Organisation-scoped admin tier (`org-admin`)

- Status: accepted (CIT-567 slice 2)
- Decisions: D22 A, D23 A, D24 A, D25 B, D27 B (board decisions for CIT-567 slice 2); builds on decision f73e9c30 (RR-08, review 2026-12-04) and decision c5c8429a (promotion-policy confinement)
- Risk register: RR-08 in [../RISK_REGISTER.md](../RISK_REGISTER.md)
- Related: [../TENANCY.md](../TENANCY.md#admin-tiers-and-cross-tenant-role-assignment-rr-08), `backend/test/single-global-admin-tier-tripwire.test.ts`

## Context

Until this change the only administrator was the Cognito group `admin`, a platform-wide tier. `isAdminFromEvent` (`backend/src/utils/auth-event.ts`) is an exact match on that group, and about ninety call sites use it, most of them to skip an organisation comparison. A tenant therefore could not get self-service user administration without being given cross-tenant power, and `assignUserRole`, `removeUserRole` and the other user-management mutations performed no organisation check at all. RR-08 accepted that while the first tenant was a single organisation, and deferred the org-scoped tier until a second tenant.

## Decision

1. **A new Cognito group `org-admin`** (CDK `OrgAdminGroup` in `backend/lib/backend-stack.ts`, precedence 1; `admin` gets precedence 0 so it outranks it). Its organisation is the membership-derived `custom:organization` claim, the same claim every other role uses. No new custom attribute, no membership-row-only role.
2. **`isAdminFromEvent` keeps meaning platform admin.** It is not widened. A new `isOrgAdminFromEvent` (`backend/src/utils/auth.ts`) is an exact match on `org-admin`. The row gates (`assertRowOrg`, `canCallerSeeRow`, `resolveScopedOrgFromEvent`) are not changed, so an `org-admin` is an ordinary member of its organisation there and only a platform admin bypasses them.
3. **One confinement primitive**: `assertCallerMayAdministerOrg(event, targetOrgName)` passes a platform admin, passes an org-admin only when its claim equals the target organisation, and refuses everyone else with `CrossOrgAccessError`. The target organisation is resolved from the TARGET user's `UserOrgMembership` row, never from client input. The pure decision `mayAdministerOrg` is property-tested.
4. **Confined resolvers (this slice only)**: `user-management-resolver.ts` (all five mutations, plus `listUsers`, `getUser` and `listOrganizations`, which already fall into the own-organisation branch for a non-platform caller) and the own-organisation settings of `organization-resolver.ts` (`updateTagPolicy`) and `promotion-policy-resolver.ts` (`setPromotionPolicy`, `getPromotionPolicy`). An org-admin may not grant or remove `admin` or `org-admin`, may not modify a user that holds either, may not change its own role, may not move a user to another organisation, and may not act on a user with no membership row. Every refusal is a read-only check that runs before the first Cognito or DynamoDB write. Organisation create and delete, enforcement mode, trusted accounts, external id and trust policy stay platform-admin only.
5. **The membership row carries the role** (`org-admin` is stamped like any other role), so `LiveRoleDivergence` covers it, and the live-membership write gate treats it as a non-admin platform role (`PLATFORM_ROLES`, `PLATFORM_ROLE_NAMES`, `selectMembershipRole` rank it after `admin`).
6. **`hasPermission`** gets an `org-admin` key with six own-organisation strings (`org:users:read`, `org:users:manage`, `org:settings:write`, `org:promotion-policy:write`, `org:approval-settings:write`, `org:governance:read`) and no wildcard. Folding the architect set into the tier (survey option B) is not done.
7. **The tripwire is rewritten** from "exactly one global tier" to the two-tier model (P1 to P7).

Not done on purpose: the two `@aws_cognito_user_pools(cognito_groups: ["admin"])` governance subscriptions are not widened to `org-admin` (they carry no `orgId`, RR-02), approval authority for tools and apps stays with the platform admin, and the UI is a separate change (PR12).

## Consequences

- A second tenant can have its own staff administer its users and its tag and promotion policy without holding any cross-tenant power.
- The platform admin's cross-organisation bypasses remain; its writes are confined to its own organisation since CIT-657 PRs 4 to 6 (strict mode), so the bypasses that remain are the reads. They are the residual of RR-08 and are listed below as group (c).
- Delegating the `admin` group to tenant staff stays unsafe and is invisible to code-level tests; use `org-admin`.
- A user holds one group (`assignUserRole` removes the others), so an `org-admin` holds no project, architect or developer permissions until an owner decision widens the tier.
- Only a platform admin changes an org-admin, so an org-admin cannot remove the last org-admin of its organisation (itself or a peer).

## Classification of the `isAdminFromEvent` call sites

Counted with a TypeScript AST walk over `backend/src` (production files, no tests, no comments or imports) on `origin/main` before this change: **90 call sites**. Every one is classified:

| Group | Meaning                                                                      | Count |
| ----- | ---------------------------------------------------------------------------- | ----- |
| (a)   | Confined in this slice                                                       | 8     |
| (b)   | Platform-only gates (or uses that do not decide access), correct as they are | 44    |
| (c)   | Cross-organisation bypasses, left unchanged for CIT-567 slice 3              | 38    |
| Total |                                                                              | 90    |

After this change the same walk finds 87 call sites: the five replaced gates in group (a) are gone, and two internal sites are new (`requireUserAdminScope` resolving the platform branch, and `assertCallerMayAdministerOrg` letting a platform admin pass). The sites in (b) and (c) are not changed by this PR. The `roles.includes("admin")` copies (`requireAdmin` in `organization-resolver.ts`, `eval-sampling-config-resolver.ts` and others) and `hasPermission`'s admin bypass are platform-only gates by the same rule and are not part of the count.

### (a) Confined in this slice (8)

The five mutations replaced their `isAdminFromEvent` gate with `requireUserAdminScope`; the three reads already confine a non-platform caller to its own organisation and now carry org-admin tests.

| File                                             | Function                 |
| ------------------------------------------------ | ------------------------ |
| `backend/src/lambda/user-management-resolver.ts` | `listUsers`              |
| `backend/src/lambda/user-management-resolver.ts` | `getUser`                |
| `backend/src/lambda/user-management-resolver.ts` | `assignUserRole`         |
| `backend/src/lambda/user-management-resolver.ts` | `removeUserRole`         |
| `backend/src/lambda/user-management-resolver.ts` | `listOrganizations`      |
| `backend/src/lambda/user-management-resolver.ts` | `adminResetUserPassword` |
| `backend/src/lambda/user-management-resolver.ts` | `adminCreateUser`        |
| `backend/src/lambda/user-management-resolver.ts` | `adminResendInvitation`  |

### (b) Platform-only gates, correct as is (44)

Admin (or admin and architect) role gates with no organisation dimension: governance platform views and mutations, agent-import role gates, platform model catalog, platform health, approval-policy table, approve and reject of tools and apps, plus audit-label and own-organisation uses that do not decide access (`deleteAgentConfigRegistry` and `deleteApp` actor labels, the `tool-run-resolver` effective organisation, which is the caller's own on both branches).

| File                                                   | Function                          |
| ------------------------------------------------------ | --------------------------------- |
| `backend/src/lambda/agent-config-resolver.ts`          | `deleteAgentConfigRegistry`       |
| `backend/src/lambda/agent-config-resolver.ts`          | `listPendingApprovalsHandler`     |
| `backend/src/lambda/agent-import-resolver.ts`          | `requireDiscoveryRole`            |
| `backend/src/lambda/agent-import-resolver.ts`          | `approveAdminPlatformTestTarget`  |
| `backend/src/lambda/agent-import-resolver.ts`          | `requireAdminForPlatformIdentity` |
| `backend/src/lambda/agent-import-resolver.ts`          | `importAgent`                     |
| `backend/src/lambda/agent-import-resolver.ts`          | `importAgent`                     |
| `backend/src/lambda/agent-import-resolver.ts`          | `attestAgentImport`               |
| `backend/src/lambda/agent-import-resolver.ts`          | `probeImportReachability`         |
| `backend/src/lambda/agent-import-resolver.ts`          | `loadImportForGatewayOp`          |
| `backend/src/lambda/agent-import-resolver.ts`          | `testImportedAgent`               |
| `backend/src/lambda/agent-import-resolver.ts`          | `probeAgentCandidate`             |
| `backend/src/lambda/agent-import-resolver.ts`          | `proposeAgentManifestTier3`       |
| `backend/src/lambda/agent-import-resolver.ts`          | `acceptProposedManifestTier3`     |
| `backend/src/lambda/approval-policy-resolver.ts`       | `assertCanRead`                   |
| `backend/src/lambda/approval-policy-resolver.ts`       | `assertCanWrite`                  |
| `backend/src/lambda/execution-resolver.ts`             | `assertAdminOrArchitect`          |
| `backend/src/lambda/fabricator-request-resolver.ts`    | `requireArchitectOrAdmin`         |
| `backend/src/lambda/governance-ui-resolver.ts`         | `getReconcilerStatus`             |
| `backend/src/lambda/governance-ui-resolver.ts`         | `getRolloutReadiness`             |
| `backend/src/lambda/governance-ui-resolver.ts`         | `getMismatchHeatmap`              |
| `backend/src/lambda/governance-ui-resolver.ts`         | `getEscalationMetricSeries`       |
| `backend/src/lambda/governance-ui-resolver.ts`         | `setGovernanceMode`               |
| `backend/src/lambda/governance-ui-resolver.ts`         | `markReadinessCheckVerified`      |
| `backend/src/lambda/governance-ui-resolver.ts`         | `listAuthorityUnits`              |
| `backend/src/lambda/governance-ui-resolver.ts`         | `listCompositionContracts`        |
| `backend/src/lambda/governance-ui-resolver.ts`         | `getRevokeImpact`                 |
| `backend/src/lambda/governance-ui-resolver.ts`         | `listConstitutionalLayers`        |
| `backend/src/lambda/governance-ui-resolver.ts`         | `getConstitutionalRuleStats`      |
| `backend/src/lambda/governance-ui-resolver.ts`         | `listCaseLaw`                     |
| `backend/src/lambda/governance-ui-resolver.ts`         | `assertAdmin`                     |
| `backend/src/lambda/governance-ui-resolver.ts`         | `listAuthorityGraphSnapshots`     |
| `backend/src/lambda/governance-ui-resolver.ts`         | `getAuthorityGraphSnapshot`       |
| `backend/src/lambda/governance-ui-resolver.ts`         | `getD4RetrospectiveReport`        |
| `backend/src/lambda/governance-ui-resolver.ts`         | `getTrustPath`                    |
| `backend/src/lambda/model-config-resolver.ts`          | `updateModelConfig`               |
| `backend/src/lambda/model-config-resolver.ts`          | `setModelCatalogEntryStatus`      |
| `backend/src/lambda/model-config-resolver.ts`          | `syncModelCatalog`                |
| `backend/src/lambda/platform-health-resolver.ts`       | `handler`                         |
| `backend/src/lambda/registry-agent-record-resolver.ts` | `preflight`                       |
| `backend/src/lambda/registry-agent-record-resolver.ts` | `deleteApp`                       |
| `backend/src/lambda/task-runner-resolver.ts`           | `requireArchitectOrAdmin`         |
| `backend/src/lambda/tool-config-resolver.ts`           | `updateToolConfigRegistry`        |
| `backend/src/lambda/tool-run-resolver.ts`              | `handler`                         |

### (c) Cross-organisation bypasses left for CIT-567 slice 3 (38)

The admin skips an organisation comparison, filter or role check. Each needs its own decision in slice 3: confine to the caller's organisation, or keep as a documented platform capability.

| File                                                    | Function                                            |
| ------------------------------------------------------- | --------------------------------------------------- |
| `backend/src/lambda/agent-code-resolver.ts`             | `assertAgentCodeAccess`                             |
| `backend/src/lambda/agent-config-resolver.ts`           | `getAgentConfigRegistry`                            |
| `backend/src/lambda/agent-config-resolver.ts`           | `listAgentConfigsRegistry`                          |
| `backend/src/lambda/agent-config-resolver.ts`           | `assertMayChangeAgent`                              |
| `backend/src/lambda/agent-config-resolver.ts`           | `publishAgentManifestRegistry`                      |
| `backend/src/lambda/agent-config-resolver.ts`           | `searchAgentConfigsRegistry`                        |
| `backend/src/lambda/agent-resolver.ts`                  | `getAgentStatus`                                    |
| `backend/src/lambda/agent-resolver.ts`                  | `updateAgentStatus`                                 |
| `backend/src/lambda/backend-subscription-authorizer.ts` | `authorizeWorkflowProgress`                         |
| `backend/src/lambda/backend-subscription-authorizer.ts` | `authorizeAppStatusChange`                          |
| `backend/src/lambda/chatter-subscription-authorizer.ts` | `handler`                                           |
| `backend/src/lambda/datastore-resolver.ts`              | `requireEffectiveOrgId`                             |
| `backend/src/lambda/eval-comparison-resolver.ts`        | `getEvalComparisonHydrated`                         |
| `backend/src/lambda/execution-resolver.ts`              | `listAwaitingApprovals`                             |
| `backend/src/lambda/governance-ui-resolver.ts`          | `listGovernanceFindings`                            |
| `backend/src/lambda/governance-ui-resolver.ts`          | `callerCanSeeRow`                                   |
| `backend/src/lambda/integration-resolver.ts`            | `requireEffectiveOrgId`                             |
| `backend/src/lambda/integration-resolver.ts`            | `createIntegration`                                 |
| `backend/src/lambda/organization-resolver.ts`           | `getTagPolicy`                                      |
| `backend/src/lambda/project-resolver.ts`                | `getProject`                                        |
| `backend/src/lambda/project-resolver.ts`                | `listProjects`                                      |
| `backend/src/lambda/registry-agent-record-resolver.ts`  | `getApp`                                            |
| `backend/src/lambda/registry-agent-record-resolver.ts`  | `listApps`                                          |
| `backend/src/lambda/registry-agent-record-resolver.ts`  | `callerMeetsManifestRole`                           |
| `backend/src/lambda/tool-config-resolver.ts`            | `listToolConfigsRegistry`                           |
| `backend/src/lambda/tool-config-resolver.ts`            | `getToolConfigRegistry`                             |
| `backend/src/lambda/tool-config-resolver.ts`            | `searchToolConfigs`                                 |
| `backend/src/lambda/tool-config-resolver.ts`            | `listToolConfigs`                                   |
| `backend/src/lambda/workflow-resolver.ts`               | `listWorkflows`                                     |
| `backend/src/lambda/workflow-resolver.ts`               | `listBlueprints`                                    |
| `backend/src/lambda/workflow-resolver.ts`               | `importBlueprint`                                   |
| `backend/src/utils/row-org-access.ts`                   | `assertRowOrg` (moved from `auth-event.ts` in PR 4) |
| `backend/src/utils/auth-event.ts`                       | `resolveScopedOrgFromEvent`                         |
| `backend/src/utils/auth-event.ts`                       | `canCallerSeeRow`                                   |
| `backend/src/utils/project-access.ts`                   | `assertProjectAccess`                               |
| `backend/src/utils/project-org-access.ts`               | `assertProjectOrgAccess`                            |
| `backend/src/utils/record-visibility.ts`                | `viewerFromEvent`                                   |
| `backend/src/utils/write-gate.ts`                       | `evaluateWorkflow`                                  |

## Addendum 2026-12-07 (CIT-657): the count, the owner's decision and the PR sequence

This addendum corrects the count above and records the decision for slice 3. The group tables above are left as written.

**The count is 47, not 38.** A walk of `backend/src` at `origin/main` finds 89 call sites of `isAdminFromEvent` and 6 of `isAdminFromHttpEvent`, 95 in all. Group (c), the cross-organisation bypasses, has 47 sites:

- the 38 sites listed above, all still present;
- 2 added after this ADR: `assertAppOwner` (`write-gate.ts`, CIT-630) and the `activateProjectAgents` case of `handler` (`agent-config-resolver.ts`, CIT-666), which passes an organisation of `undefined` for an admin;
- 4 sites in `agent-import-resolver.ts` listed above under group (b) (`attestAgentImport`, `probeImportReachability`, `loadImportForGatewayOp`, `acceptProposedManifestTier3`): the `isAdmin` variable also skips the record's organisation check, so by the group (c) rule they are bypasses;
- 3 sites of `isAdminFromHttpEvent` that the first walk did not count: `resolveScopedOrg` (`cost-http-shared.ts`), `handleByExecution` and `handleByConversation` (`trace-query-handler.ts`).

Group (a) now has 5 sites and group (b) has 43. `handleRawTraceId` (`trace-query-handler.ts`) was a group (b) gate that returned any organisation's trace; decision 1bdd694c P6 B removed it in PR 7, so group (b) has 42 sites and the walk finds 96 in all (90 of `isAdminFromEvent`, 6 of `isAdminFromHttpEvent`).

**Decision (owner, 2026-12-07): Option 3, "read across, write home".** The platform admin keeps cross-organisation reads (oversight, approval review, incident triage), which are to be audited. Its writes are to be confined to its own organisation. Option 1 (an ordinary member of its organisation on all 47 sites) stays reachable site by site. The cross-organisation reads that remain are the permanent residual of RR-08.

**Classification.** `backend/test/fixtures/platform-admin-sites.json` classifies every call site by file, enclosing function and marker (not by line): group, access (read; content-read for a read of tenant content; write; read+write for a shared gate; or content-read+write for the two project helpers, which have no plain read caller) and decision (`keep`; `keep-and-audit` for a cross-organisation metadata read; `confined` for a write path confined in PR 4, PR 5 or PR 6, or a tenant content read confined in PR 7 or PR 8). No group (c) write or content-read site is left unconfined, no row defers a confinement, and the guard rejects any other decision for one. `backend/test/platform-admin-sites.guard.test.ts` fails, naming file and function, when a call site exists that the fixture does not list, when the fixture lists one that no longer exists, or when a function's number of calls differs. It also fails on an aliased import of either marker and on a reference that is not a call, because the scan could not count those.

**PR sequence** (CIT-657, one PR each). PR 1 is the change that adds this addendum. PRs 1 to 6 are merged, PR 7 is raised and PR 8 is built:

| PR  | Content                                                                                                                                                                                                                                                                                                                                                                                              |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | The guard and fixture above, and the counts in this ADR, RR-08 and TENANCY. No resolver changes.                                                                                                                                                                                                                                                                                                     |
| 2   | An audit helper wired into all 47 sites (metric and log line per cross-organisation use), a write alarm, and `assertProjectOrgAccess` reading the project to learn its organisation.                                                                                                                                                                                                                 |
| 3   | A membership row for the seeded admin, and the UI shows other organisations' rows read-only.                                                                                                                                                                                                                                                                                                         |
| 4   | `assertRowOrg(row, event, access)` with a required access argument, and its callers; write callers are confined, staged under the role-gate mode (strict refuses, shadow and permissive count a would-block, an unreadable mode reads strict). The function moved to `utils/row-org-access.ts`. Closes sites 1, 4, 5 and the target-app check of 31. Built.                                          |
| 5   | `assertProjectAccess` and `assertProjectOrgAccess` take a required `access`; write callers are confined as in PR 4 (the same decision module). Closes plan sites 35 and 36. Built.                                                                                                                                                                                                                   |
| 6   | The resolver-local writes: `updateAgentStatus`, `createIntegration`, the write operations of app access (`callerMeetsManifestRole`), `evaluateWorkflow`, `assertAppOwner`, the `activateProjectAgents` case, and the four agent-import sites (an organisation check only, decision 67cfcecc P4 B). Closes plan sites 8, 18, 24, 38, 39, 40, 41, 42, 43 and 44. Built. RR-08's residual is rewritten. |
| 7   | The tenant content reads (decision 1bdd694c P2 B), staged under the role-gate mode as the writes are (67cfcecc P7 B): `adminContentReadRefused` and its HTTP twin in the decision module, applied to the chatter subscription connect (plan site 11) and the execution and conversation traces (sites 46 and 47); the raw trace id route is removed (P6 B). Built. |
| 8   | The project helpers' read callers (plan sites 35 and 36): `access` is `"content-read"` or `"write"` (no plain read), and a platform admin's content read of another organisation's project is confined as in PR 7 (the same decision module and role-gate staging). The five read-only Lambdas of the projects stack get the role-gate parameter and its read grant. Built. The fixture has no open site. |

After PR 8, RR-08 keeps its status (accepted) and its review date (2027-02-28). Every write and every read of tenant content by a platform admin is confined to its own organisation (under the role-gate mode `strict`), and the fixture has no open site. What remains is the cross-organisation metadata read of the 27 group (c) rows of access `read`, audited and kept by design ("read across, write home"), and the group (b) platform controls.
