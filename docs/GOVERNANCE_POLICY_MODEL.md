# Governance Policy Model

This document describes what the governance engine does today, read from the code. Every claim carries a `file:line` citation, and paths are relative to the repository root. Where the code and a docstring disagree, the code is described and the disagreement is stated.

The engine is a pure function of four collections: authority units, composition contracts, case law, and constitutional layers (`arbiter/governance/engine.py:81-113`). It performs no I/O. Loading, caching, and enforcement happen around it (`arbiter/governance/engine.py:2-7`).

## 1. Entities

### 1.1 Authority units and scopes

An authority unit binds an `agent_id` to an `AuthorityScope` (`arbiter/governance/models.py:89-107`). An `agent_id` of `*` makes the unit platform-wide (`arbiter/governance/engine.py:93-97`). A unit is in force unless it is revoked or its `expiry_timestamp` is in the past (`arbiter/governance/models.py:109-120`).

A scope has four parts: `decision_type`, `domain`, `conditions`, and `limits` (`arbiter/governance/models.py:51-62`). `covers(request)` is true when all of these hold:

- `decision_type` equals `request.action_type` or is `*` (`arbiter/governance/models.py:66-67`).
- `domain` equals `request.domain` or is `*` (`arbiter/governance/models.py:68-69`).
- Every `conditions` entry equals the same key in `request.context`. A missing key reads as `None` and so fails any non-`None` expectation (`arbiter/governance/models.py:70-73`).
- Every `limits` entry is not exceeded. A limit is only checked when the context value exists and is an `int` or `float` (`arbiter/governance/models.py:74-77`).

Specificity is `len(conditions) + len(limits)` (`arbiter/governance/models.py:80-83`). The wildcards `*` do not count. A fully pinned `decision_type` and `domain` with no conditions has specificity 0, the same as a scope with two wildcards.

Scope rows are parsed in `_scope_from_item`. The `scope` attribute may be a dict or a JSON string, and a missing key defaults to `*` for `decision_type` and `domain` and to `{}` for `conditions` and `limits` (`arbiter/governance/hierarchy.py:242-249`, `arbiter/governance/hierarchy.py:202-216`). A unit row without `unitId` or `agentId` is skipped (`arbiter/governance/hierarchy.py:252-262`). An `expiryTimestamp` that is not a finite epoch-seconds number (text, a date string, a boolean, NaN or infinity) is a defect with code `expiry_not_numeric` (`arbiter/governance/policy_validation.py`, `parse_expiry`). In `strict` the loader drops the unit, so it grants nothing. In `shadow` and `permissive` the unit loads with no expiry, and the defect is logged and counted in `GovernancePolicyInvalid`. An absent or null attribute is not a defect: it means the unit never expires.

When the loader is given a `registry_id`, it keeps only units whose `registryId` equals that id or `*GLOBAL*`. Units with no `registryId` are dropped (`arbiter/governance/hierarchy.py:446-459`).

### 1.2 Constitutional layers and rules

A layer has a `layer_id`, `layer_type`, `applies_to`, a `rules` list, and a `parent_layer_id` (`arbiter/governance/models.py:165-177`). The engine reads only `layer_id` and `rules` (`arbiter/governance/engine.py:716-717`, `arbiter/governance/engine.py:761`). It never reads `layer_type`, `applies_to`, or `parent_layer_id`, so every layer applies to every request. The docstring at `arbiter/governance/models.py:169-171` says layers are evaluated "pairwise first, then domain, then global". The engine does not sort them, and the loader does not either (`arbiter/governance/hierarchy.py:429-438`). Layers run in table-scan order.

A rule is a dict with `field`, `operator` (default `eq`), and `value` (`arbiter/governance/engine.py:718-720`). The actual value is `request.context.get(field)` (`arbiter/governance/engine.py:721`). The six operators and the condition that marks a rule violated:

| Operator     | Violated when                            | Citation                               |
| ------------ | ---------------------------------------- | -------------------------------------- |
| `eq`         | `actual != expected`                     | `arbiter/governance/engine.py:724-725` |
| `neq`        | `actual == expected`                     | `arbiter/governance/engine.py:726-727` |
| `exists`     | `actual is None`                         | `arbiter/governance/engine.py:728-729` |
| `not_exists` | `actual is not None`                     | `arbiter/governance/engine.py:730-731` |
| `gt`         | `actual is None` or `actual <= expected` | `arbiter/governance/engine.py:732-735` |
| `lt`         | `actual is None` or `actual >= expected` | `arbiter/governance/engine.py:736-739` |

The first violated rule in the first violating layer produces a DENY with reason `constitutional_review:<layer_id>:invariant_violated:<field>`. The DENY keeps `scope_evaluated` and `contract_evaluated` from the permit it overrides (`arbiter/governance/engine.py:754-766`). With no layers loaded, the review returns `None` and nothing is overridden (`arbiter/governance/engine.py:713-714`). Under `strict` the loader never produces that state by accident: an unset policy table adds a refusal layer (see section 7, item 7).

The seed data ships one global layer with two rules: `audit.record_produced eq True` and `scope.expansion_under_unconfirmed_state eq False` (`arbiter/seedConfig/index.py:949-967`).

### 1.3 Case law

A case-law entry has a `pattern` dict, a `resolution` (an `ArbitrationDecision`), and an integer `precedence` (`arbiter/governance/models.py:300-325`). The engine sorts entries by descending precedence at construction. The sort is stable, so ties keep insertion order (`arbiter/governance/engine.py:105-109`). The loader also sorts by descending precedence (`arbiter/governance/hierarchy.py:415-426`).

A pattern matches when every key equals either an attribute of the request or, when the request has no such attribute, an entry in `request.context` (`arbiter/governance/engine.py:672-685`). The first matching entry wins (`arbiter/governance/engine.py:667-670`).

The keys a pattern can use are the `DispatchRequest` fields (`requesting_agent_id`, `target_agent_id`, `action_type`, `domain`, `workflow_id`, `agent_use_id`) and the six context keys the dispatch sites emit (`audit.record_produced`, `scope.expansion_under_unconfirmed_state`, `audit_record_type`, `audit_record_id`, `run_id`, `trace_id`). The admin CLI `arbiter/governance/case_law_admin.py encode` writes `requesting_agent_id` and `target_agent_id`. Rows written before CIT-465 used `agent` and `target`, which name no request field, so they never fired. The loader skips any row with a key outside that set, in every enforcement mode, logs one WARNING per row (`reason=unknown_pattern_key`, with the replacement key for the two legacy names) and counts it in `GovernancePolicyInvalid` (`Kind=case_law`, `Reason=unknown_pattern_key`). To find and fix existing legacy rows, the owner runs `python3 -m arbiter.governance.scripts.scan_legacy_case_law_keys` (read-only) and then `python3 -m arbiter.governance.scripts.migrate_legacy_case_law_keys` (dry run by default, `--apply` to write) with `--table` and `--region`. A migrated row starts to fire, so review the scan output first.

The loader drops revoked rows, rows missing `entryId` or `resolution`, and rows whose `resolution` is not an `ArbitrationDecision` value (`arbiter/governance/hierarchy.py:325-345`). `precedence` is coerced with `int()` (`arbiter/governance/hierarchy.py:351`). It truncates a `Decimal` such as 2.5 to 2 and parses a numeric string such as `'7'` as 7. A value `int()` rejects (`None`, or a string such as `'2.5'` or `'high'`) becomes 0 (`arbiter/governance/hierarchy.py:350-353`). The engine never reads `scope_of_applicability` (`arbiter/governance/models.py:323`).

### 1.4 Composition contracts

A contract names `party_a`, `party_b`, an `authority_precedence`, a `conflict_resolution`, and an optional `escalation_path` (`arbiter/governance/models.py:144-159`). The engine indexes each contract under both party orders (`arbiter/governance/engine.py:99-103`). It never reads `invariants` or `stop_rights`.

Lookup tries the exact `(requesting_agent_id, target_agent_id)` pair first. If none exists, it derives a domain for each agent from that agent's most specific valid non-wildcard unit that covers the request, and looks up the `(requester_domain, target_domain)` pair when the two domains differ (`arbiter/governance/engine.py:229-258`, `arbiter/governance/engine.py:260-292`).

`conflict_resolution` selects the arbitration pattern (`arbiter/governance/engine.py:323-367`):

| Value                   | Pattern                   | Result                                                                                                                                      | Citation                                                                       |
| ----------------------- | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `HALT_AND_ESCALATE`     | Deferred Authority        | DENY if state unconfirmed; PERMIT if both parties have covering units; otherwise ESCALATE to `escalation_path`                              | `arbiter/governance/engine.py:371-422`                                         |
| `DEFAULT_DENY`          | Unilateral Sovereignty    | DENY if state unconfirmed; otherwise the party named in `authority_precedence` decides alone; a sovereign that is neither party yields DENY | `arbiter/governance/engine.py:426-487`                                         |
| `PRECEDENCE_RESOLUTION` | Rivalrous Claim           | DENY if state unconfirmed; otherwise the named winner decides; no named winner yields DENY                                                  | `arbiter/governance/engine.py:491-565`                                         |
| any other value         | Collaborative Composition | DENY if state unconfirmed; PERMIT if both parties permit; otherwise DENY                                                                    | `arbiter/governance/engine.py:357-367`, `arbiter/governance/engine.py:569-617` |

The enum has three members (`arbiter/governance/models.py:28-31`), and the loader maps an unknown stored value to `DEFAULT_DENY` (`arbiter/governance/hierarchy.py:295-300`). Collaborative Composition is therefore unreachable from loaded data.

State counts as unconfirmed when the request context has a key `unconfirmed_<k>` and `<k>` names a condition or limit key on the best unit's scope or the contract's scope. Other `unconfirmed_*` keys are ignored (`arbiter/governance/engine.py:636-653`).

## 2. Evaluation order

`GovernanceEngine.evaluate` is at `arbiter/governance/engine.py:119-185`. The comments in the code label its steps 1, 3, 4, 5, 6, 7, and 8. There is no block labelled step 2, although the module docstring lists one (`arbiter/governance/engine.py:12-19`). The code runs them in this order, using its own numbers:

- **Step 1, case law** (`arbiter/governance/engine.py:126-141`). If an entry matches, the finding takes its `resolution` and the reason `case_law:<case_id>`. If that resolution is PERMIT, constitutional review runs and may override it to DENY. A case-law PERMIT skips covering-unit discovery entirely. Any other case-law resolution is returned as is.
- **Step 3, covering units** (`arbiter/governance/engine.py:143-144`). Candidates are units for the requesting agent plus units for agent `*`. Each must be valid and cover the request (`arbiter/governance/engine.py:191-204`).
- **Step 4, residual-authority deny** (`arbiter/governance/engine.py:146-155`). No covering unit yields DENY with reason `residual_authority_denial:no_scope_covers_action` and `residual_authority_denial=True`. No constitutional review runs on this path.
- **Step 5, tightest-scope selection** (`arbiter/governance/engine.py:157-158`). See section 3.
- **Step 6, composition** (`arbiter/governance/engine.py:160-171`). If a contract governs the pair, its finding is returned, and a PERMIT from it goes through constitutional review.
- **Step 7, single-domain permit** (`arbiter/governance/engine.py:173-181`). With no contract, the finding is PERMIT with reason `scope_match:<unit_id>` and `scope_evaluated` set to the selected unit.
- **Step 8, constitutional review** (`arbiter/governance/engine.py:183-185`). A violated rule replaces the permit with a DENY.

Every path returns a `GovernanceFinding` (`arbiter/governance/models.py:203-221`). The engine does not raise on governance outcomes (`arbiter/governance/engine.py:121-124`).

## 3. Covering-unit selection and the tie-break

Selection is `min(units, key=lambda u: (-u.scope.specificity, u.unit_id))` (`arbiter/governance/engine.py:223`). Higher specificity wins. On equal specificity the lexicographically smaller `unit_id` wins (`arbiter/governance/engine.py:215-221`). The key is a total order over units with distinct ids, so the result does not depend on the order of the input list. The domain derivation for contract lookup uses the same key (`arbiter/governance/engine.py:289-291`).

The order-independence holds for the selection itself. It does not hold for the unit recorded when a contract's sovereign or winner is the target agent: that finding takes `target_units[0]`, the first covering target unit in list order, with no tie-break (`arbiter/governance/engine.py:470-472`, `arbiter/governance/engine.py:538-540`). The decision is unaffected, but `scope_evaluated` can differ between two orderings of the same units.

Otherwise only the selected unit is recorded as `scope_evaluated`. Under a contract, the "requester permits" flag is true when any covering unit exists, not only the selected one (`arbiter/governance/engine.py:317-318`).

## 4. Decision values

`ArbitrationDecision` has five members: `ArbitrationDecision.PERMIT`, `ArbitrationDecision.DENY`, `ArbitrationDecision.ESCALATE`, `ArbitrationDecision.HALT`, and `ArbitrationDecision.REQUIRE_APPROVAL` (`arbiter/governance/models.py:34-39`). The TypeScript port defines four. It has no `REQUIRE_APPROVAL` (`frontend/src/lib/governance-engine/models.ts:24-29`).

The engine constructs only three:

- PERMIT as a literal at `arbiter/governance/engine.py:174-181`, `arbiter/governance/engine.py:402-410`, and `arbiter/governance/engine.py:599-607`. Unilateral Sovereignty and Rivalrous Claim choose PERMIT or DENY through a computed `decision` variable (`arbiter/governance/engine.py:457-487`, `arbiter/governance/engine.py:522-565`).
- DENY at `arbiter/governance/engine.py:148-155`, in each unconfirmed-state branch, and in `_constitutional_review` (`arbiter/governance/engine.py:755-766`).
- ESCALATE only at `arbiter/governance/engine.py:413-422`, in Deferred Authority.

`ArbitrationDecision.HALT` and `ArbitrationDecision.REQUIRE_APPROVAL` are not constructed anywhere in `arbiter/governance/engine.py`. They reach an engine finding only through a case-law `resolution`, which the loader accepts for any enum value (`arbiter/governance/hierarchy.py:337-345`). `REQUIRE_APPROVAL` also reaches a worker finding through an approval policy (section 9). Consumers handle them: the supervisor treats ESCALATE and `ArbitrationDecision.HALT` alike, except that only ESCALATE can be parked for a human (`arbiter/supervisor/index.py`, the last branch of `governed_process_agent_call`; see section 9.3), and the worker tool hook handles `REQUIRE_APPROVAL` (`arbiter/workerWrapper/governance_tool_hook.py:328-457`).

## 5. Enforcement modes and grandfathering

### 5.1 Modes

The valid modes are `permissive`, `shadow`, and `strict` (`arbiter/governance/hierarchy.py:59`). The mode is read from the SSM parameter `/citadel/governance/enforce/{ENVIRONMENT}` (`arbiter/governance/hierarchy.py:557-559`) and cached for 300 seconds (`arbiter/governance/hierarchy.py:58`).

Resolution fails closed (`arbiter/governance/hierarchy.py:501-599`):

- `ENVIRONMENT` unset returns `strict` (`arbiter/governance/hierarchy.py:528-538`).
- An SSM error or an invalid value returns the last known good value, or `strict` when there is none. The read is retried after 30 seconds (`arbiter/governance/hierarchy.py:572-573`, `arbiter/governance/hierarchy.py:67`).

Both enforcement points treat `permissive` and `shadow` the same. They evaluate, write the finding, and proceed. Under `strict`, a non-PERMIT decision blocks (`arbiter/supervisor/index.py`, the mode branch of `governed_process_agent_call`; `arbiter/workerWrapper/constitution_gate.py:572-593`). The `ARBITER_GOVERNANCE_BYPASS` variable forces the shadow behaviour in both places (`arbiter/supervisor/index.py`, `bypass_override` in `governed_process_agent_call`; `arbiter/workerWrapper/constitution_gate.py:573`).

### 5.2 Grandfathering

The cutoff is read from `/citadel/governance/effective_at/{ENVIRONMENT}` (`arbiter/governance/hierarchy.py:664-666`). `is_grandfathered_pure(created_at, effective_at)` follows these rules (`arbiter/governance/grandfathering.py:44-83`):

- The unresolved sentinel returns False, so an unreadable cutoff never grandfathers anyone (`arbiter/governance/grandfathering.py:65-66`).
- A `None` or empty cutoff returns True: before the cutoff exists, everyone is grandfathered (`arbiter/governance/grandfathering.py:74-75`). This is the pure rule only. Callers that know the mode go through `decide_grandfathered(created_at, effective_at, mode)` (TypeScript: `decideGrandfathered`), which, under `shadow` or `strict`, treats a missing cutoff as not grandfathered with reason `cutoff_missing` (below).
- A `created_at` that is not a non-empty string returns True (`arbiter/governance/grandfathering.py:78-79`).
- Otherwise the result is `created_at < effective_at` as a string comparison, so a subject created exactly at the cutoff is not grandfathered (`arbiter/governance/grandfathering.py:82`, `arbiter/governance/grandfathering.py:58-59`).

**Missing cutoff under `shadow` and `strict` (G27).** A cutoff is missing when it is `None`, empty, the seeded `__EMPTY__`, the unresolved sentinel or not an ISO-8601 timestamp (`is_cutoff_missing` / `isCutoffMissing`). Python gates and the TypeScript project gates both use the effective (merged deployment and organisation) mode and cutoff: `isGrandfatheredDecision(project, env, { orgName })` in `backend/src/utils/is-grandfathered.ts` resolves them through `resolveEnforcementModeForOrgName` and `resolveEffectiveAtForOrgName`. When that mode is `shadow` or `strict` and the cutoff is missing, the decision is not grandfathered and carries the reason `cutoff_missing`. In the Python gates `strict` blocks and `shadow` records a would-block only (release gate, record-approval). The TypeScript project phase gates C3, C7 and C10 (`backend/src/lambda/project-resolver.ts`: `runPhaseGate`, used by `checkC3Assessment`, `checkC7Adr` and `checkC10Spec`) are mode-aware (CIT-623). A grandfathered project is allowed and emits `governance.grandfathered.bypass`. For any other project the pure `decideGateOutcome(mode, grandfathered)` (`backend/src/utils/governance-gate-decision.ts`) picks the outcome when the required artefact is missing: `strict` rejects with the `ValidationError`, `shadow` allows, logs `project-phase-gate: would_block` and counts `ProjectPhaseGateWouldBlock` (namespace `Citadel/Workflows`, dimensions `Gate` and `Mode`), and `permissive` allows without reading the artefact. The organisation is `project.organization`, else the caller's `custom:organization` claim. Under `shadow` with no cutoff every non-grandfathered project is therefore recorded and allowed, and `GovernanceModeUnresolved` still pages. `permissive` and any unknown mode keep the pure rule, so `permissive` still treats a missing cutoff as "grandfather everyone". The decision sits outside the `PARITY-GUARD` region, so the guarded rule and its pinned hashes are unchanged; the two implementations are pinned to one case table, `backend/src/utils/grandfathering-decision-parity-cases.json`. Each runtime emits `GovernanceModeUnresolved` with `Reason=cutoff_missing`, at most once per 30 seconds per environment (an unset `ENVIRONMENT` counts as `environment_unset` instead), and `citadel-governance-mode-unresolved` pages on it ([RUNBOOKS.md](RUNBOOKS.md#governance-cutoff-missing)). Call sites: the supervisor and step runner release gates, the record-approval `decide` matrix (`ApprovalDecision.grandfather_reason`), and the TypeScript project phase gates (`isGrandfatheredDecision`).

The resolver returns `None` for an unset environment, a missing parameter, an empty value, or `__EMPTY__` (`arbiter/governance/hierarchy.py:644-646`, `arbiter/governance/hierarchy.py:668-669`, `arbiter/governance/hierarchy.py:676-677`). It returns the sentinel when the read fails or the value is invalid and no last known good value exists (`arbiter/governance/hierarchy.py:687`). The rule is mirrored in the TypeScript helper, and the shared region is hash-guarded (`arbiter/governance/grandfathering.py:67-72`).

### 5.3 Per-organisation mode

An organisation can carry its own enforcement mode, which can only tighten the deployment mode. The admin-only mutation `setOrganizationEnforcementMode(orgId, mode)` (`backend/src/lambda/organization-resolver.ts:198`, `backend/src/lambda/organization-resolver.ts:799`) writes two optional attributes on the organisation row, exposed as `Organization.enforcementMode` and `Organization.enforcementEffectiveAt`.

Rules:

- The effective mode is the stricter of the deployment mode and the org override, ordered `permissive` < `shadow` < `strict`. An unset, unknown or weaker override changes nothing (`backend/src/utils/governance-flag.ts:278`, `arbiter/governance/hierarchy.py:732`).
- The org cutoff `enforcementEffectiveAt` is written with `if_not_exists` the first time the mode becomes `shadow` or `strict`. It is never moved afterwards. Setting `permissive`, or passing a null mode to clear the override, leaves the cutoff in place.
- The effective grandfathering cutoff is the earliest non-null of the deployment and org cutoffs. An earlier cutoff grandfathers fewer subjects, so the org can only tighten. An unresolved deployment cutoff stays unresolved (`backend/src/utils/governance-flag.ts:307`, `arbiter/governance/hierarchy.py:761`).
- Any failure reading the org row (unset table, DynamoDB error, missing or non-org row, invalid stored value) yields the deployment value. Reads go through a per-org cache of 60 seconds, and a failed read is retried after 30 seconds (`backend/src/utils/governance-flag.ts:431`, `backend/src/utils/governance-flag.ts:447`, `backend/src/utils/governance-flag.ts:463`).
- Both runtimes are pinned to one table, `backend/test/fixtures/governance-org-mode-parity.json`, read by `backend/test/governance-org-mode-parity.test.ts` and `arbiter/governance/__tests__/test_hierarchy_org_mode.py`.

TypeScript consumers that hold the caller's org name use the override: tag-policy enforcement (`backend/src/lambda/tag-policy-check.ts:229`), the import-time attestation stamp (`backend/src/lambda/agent-import-resolver.ts:1357`) and the import activation gate (`backend/src/lambda/agent-config-resolver.ts:978`). The project phase gates C3, C7 and C10 (`backend/src/lambda/project-resolver.ts`, `runPhaseGate`) use both the mode and the cutoff override, through `isGrandfatheredDecision(..., { orgName })`; the Lambda carries `ORGANIZATIONS_TABLE`, `dynamodb:GetItem` on the organisations table and `ssm:GetParameter` on the `enforce` and `effective_at` parameters. These stay on the deployment mode:

- The trust-path attestation mismatch check in `agent-config-resolver.ts`: no org is in scope on that call path.
- `app-publish-handler.ts`: the approval gate reads the mode before the app's `orgId` is threaded to it.
- `registry-agent-record-resolver.ts`: its Lambda has no `ORGANIZATIONS_TABLE` variable or read grant.
- `environment-release-pointer-resolver.ts` and `governance-ui-resolver.ts`: the mode is a property of the environment there, and the UI reports the deployment mode.
- The `project-resolver.ts` bypass telemetry (`emitBypass`) reports the deployment cutoff as `effectiveAt`; the gate decision itself uses the organisation's effective cutoff. `resolveEffectiveAtForOrg` (by UUID) has no TypeScript consumer; the project gates use `resolveEffectiveAtForOrgName`.

The arbiter has the pure functions and an optional supplier on `_resolve_enforcement_mode` and `_resolve_effective_at`. Slice 2 reads the organisation row at dispatch (`load_governance_state(org_id=...)`, see [TENANCY.md](TENANCY.md#per-organisation-governance-mode)). A failed read yields the deployment value in the arbiter as it does in TypeScript; the arbiter does not serve a previously read override after a failure.

The mutation writes one ledger row per change (`org-enforcement-mode`, `backend/src/lambda/organization-resolver.ts`, `setOrganizationEnforcementMode`; see "Human approval and intake audit rows" in section 6). The row is filed under the organisation's name, records the previous and new mode, the cutoff and the acting admin, and is written after the organisation row is updated. It fails closed like the other ledger writers: a `LedgerWriteError` fails the mutation, with the change already applied and an `enforcement_mode_set` log line emitted first, so a retry of the same call is safe.

### 5.4 Role gate mode (write authorization)

The role gate is separate from the governance mode above. It decides whether a caller's role may run a project, workflow, tool-config, execution, intake message, consent record, agent status or data store write (`backend/src/utils/write-gate.ts`), and has its own SSM parameter, `/citadel/authz/role-gate/{ENVIRONMENT}`, with the same three values.

- **Seed.** The backend stack seeds `shadow` only when the parameter is absent: a create-only custom resource calls `ssm:PutParameter` with `Overwrite=false` and ignores `ParameterAlreadyExists`, and defines no update or delete call (`backend/lib/backend-stack.ts:1205`). The template holds no `AWS::SSM::Parameter` for it, so a deploy never rewrites an operator's value. The mode is changed with `aws ssm put-parameter ... --overwrite` (procedure in [RUNBOOKS.md](RUNBOOKS.md#role-gate-strict-flip)).
- **Behaviour per mode.** `permissive` and `shadow` log the denial (`role_gate_denied`), count it (`RoleGateDenied`) and let the write proceed. Only `strict` throws (`assertWriteAllowed` in `backend/src/utils/write-gate.ts`).
- **Fails closed.** A read error, a missing or out-of-allowlist value, or an unset `ROLE_GATE_PARAMETER` resolves to `strict`, whatever an earlier read returned (`backend/src/utils/role-gate-mode.ts:25`). Each unresolved read emits `RoleGateModeUnresolved` (dimension `Reason`: `ssm_error`, `invalid_value`, `not_configured`) and one `role_gate_mode_unresolved` log line (`backend/src/utils/role-gate-mode.ts:86`). A good read is cached for 300 seconds and an unresolved read for 30 seconds, so the parameter is not read again on every call (`backend/src/utils/role-gate-mode.ts:26-27`).
- **Intake messages and consent records.** `sendMessage` (and `sendMessageToAgent`, which delegates to it) in `backend/src/lambda/conversation-resolver.ts` and `recordIntakeConsent` in `backend/src/lambda/intake-consent-resolver.ts` use the `conversation` kind with the `write` action. The kind checks the caller's groups directly instead of a matrix permission: every platform role (`admin`, `project_manager`, `architect`, `developer`) may send an intake message and pass this check for a consent record (the action rules in the next bullet then narrow it), and only a caller with none of them (an unknown group, or no group) is refused. Under `strict` that caller gets `UnauthorizedError` before the message is stored or dispatched, or before the consent record is written. Under `permissive` and `shadow` the call is logged (`role_gate_denied`, `Kind` = `conversation`, `Field` = the AppSync field name, `reason` = `missing_platform_role`) and counted, and proceeds. The `project` kind and `project:update` are not used here, because `developer` does not hold `project:update`. The tenant check runs first in both resolvers, so a cross-organisation caller keeps the organisation denial. `recordIntakeConsent` also passes the project the session is linked to, so the gate re-runs the project access check for it; that project differs from the `projectId` argument when that argument is an intake session id.
- **Consent actions (CIT-720).** `recordIntakeConsent` then applies a rule per action, from `CONSENT_ACTION_RULES` in `backend/src/lambda/intake-consent-resolver.ts`, so the intake path never grants more than the resolver that does the same work directly. `plan_fabrication`, `confirm_fabrication_plan` and `retry_failed_fabrication` need `admin` or `architect`, the predicate of `requestAgentCreation` (`isArchitectOrAdminFromEvent` in `backend/src/utils/auth-event.ts`). It is a hard check that the role-gate mode does not stage, and `org-admin` does not qualify, as in `requestAgentCreation`. `generate_process_blueprint` must pass the `workflow` kind gate for `create` and then `publish` with no app, the gate `createWorkflow` and `publishWorkflow` get at dispatch. That gate is staged, so only `strict` refuses a caller without `registry:create` and `registry:update` (`architect` and `admin` hold them), and the other modes log it. `activate_agents`, `create_agent_app` and `import_blueprint_to_app` keep the platform-role check above: their direct twins are organisation-gated, and the consent record carries no app id for an app ACL check. An action with no entry in the table is refused (`consentRuleFor` throws), and a test fails when an action in `VALID_ACTIONS` has no entry. The consent record also stores `grantedBy` (the caller's sub) and `grantedRole`. The intake runtime still performs the consented step under its own IAM identity; this change does not propagate the consenting user to it.
- **Agent status.** `updateAgentStatus` in `backend/src/lambda/agent-resolver.ts` uses the `project` kind with the `update` action and the target `projectId`, as its sibling mutations `updateProject` and `uploadDocument` do (CIT-599, owner decision 2026-12-05; CIT-584 first gated it with the `conversation` kind). The kind needs the `project:update` grant, so the role matrix for this mutation is:

  | Caller group      | `project:update`                   | `updateAgentStatus` under `strict`                                                       |
  | ----------------- | ---------------------------------- | ---------------------------------------------------------------------------------------- |
  | `admin`           | yes (admin holds every permission) | allowed                                                                                  |
  | `org-admin`       | no                                 | refused with `UnauthorizedError: project:update permission required to update a project` |
  | `project_manager` | yes                                | allowed                                                                                  |
  | `architect`       | yes                                | allowed                                                                                  |
  | `developer`       | no                                 | refused with `UnauthorizedError: project:update permission required to update a project` |
  | no platform group | no                                 | refused with the same error                                                              |

  The gate also runs the project access check for `projectId`, and the resolver's own organisation check still follows it. Under `strict`, a `projectId` that names no project is denied by the gate (`project_access_denied`) instead of reaching the resolver's `null` answer. Under `permissive` and `shadow` a denial is logged (`role_gate_denied`, `Kind` = `project`, `Field` = `updateAgentStatus`) and counted, and the write proceeds. The gate runs before any read or write, so a refused caller reaches neither the project read, the status write nor the event. `getAgentStatus` is a read and is not gated.

- **Data store create, update, delete, connect, disconnect and test.** `createDataStore`, `updateDataStore`, `deleteDataStore`, `connectDataStore`, `disconnectDataStore` and `testDataStoreConnection` in `backend/src/lambda/datastore-resolver.ts` use the `datastore` kind, which applies the grants `integration-resolver.ts` applies to integration writes: `registry:create` to create, `registry:update` to update, delete, connect, disconnect and test (there is no `registry:delete` grant). Only `architect` and `admin` hold them. Under `strict` a `project_manager`, `developer` or a caller with no group is refused with `UnauthorizedError` before any organisation lookup, Secrets Manager, IAM or DynamoDB access. Under `permissive` and `shadow` the call is logged (`Kind` = `datastore`, `Field` = the AppSync field name) and counted, and proceeds. The reads are not role-gated.
- **Org-level workflow run, cancel and resume.** Running, cancelling and resuming an org-level workflow (`appId` null) need `registry:update`, which only `architect` and `admin` hold. Under `strict` a `developer` or `project_manager` is refused with `UnauthorizedError`, with no exception for these actions. Under `permissive` and `shadow` the same call is logged and counted and proceeds. An app-bound workflow takes the app editor rule instead (app editor or higher in the app manifest, or `admin`). The execution resolver passes the action (`run`, `cancel`, `resume`) from `gateExecutionWrite` in `backend/src/lambda/execution-resolver.ts`.

### 5.5 Live role for the role gate (membership row)

The role gate judges a role. By default that role is the `cognito:groups` claim of the caller's token, which lives as long as the token (1 hour), so a demoted caller keeps the old role until it expires. CIT-551 (decision 9ebd57b4, option A) adds a second source: the caller's live role, read from the `UserOrgMembership` row. The row carries `role`, the name of the Cognito group the member holds, next to `sub`, `orgName` and `revokedBefore`.

The source is staged by its own SSM parameter, `/citadel/authz/live-membership/{ENVIRONMENT}`, the one that already stages the privileged-resolver membership check (`backend/src/utils/live-membership-mode.ts`). It is read once per mode cache window, and `assertWriteAllowed` reads the row once per invocation (`readLiveMembershipRole` in `backend/src/utils/live-authz-read.ts`, one strongly consistent `GetItem` by `sub`). Every gate consumer (agent status, conversation, data store, document upload, execution, intake consent, project, tool config and workflow resolvers) carries `LIVE_MEMBERSHIP_PARAMETER`, `USER_ORG_MEMBERSHIP_TABLE`, a read of that one parameter and `dynamodb:GetItem` on the table (`backend/lib/live-membership.ts`).

- **`permissive`.** The claim role decides. The row is not read. Behaviour and logs are unchanged.
- **`shadow`.** The claim role decides. When the live role differs from the claim role (`admin` first, otherwise the first group), or cannot be had, the gate logs `live_role_divergence` (`reason`: `role_differs`, `sub_missing`, `membership_missing`, `role_missing` or `lookup_failed`) and counts `Citadel/Authz LiveRoleDivergence` with dimensions `Kind` and `Field`. It never changes the outcome. A shadow window with no divergence on real write traffic is the evidence for the flip.
- **`strict`.** The live role decides: every check in the gate (permission matrix, admin bypass of the app ACL, the platform-role check on conversations, the tenant check) sees an event whose groups are exactly the live role. A missing membership row, a row without `role`, a missing `sub` and a failed read are denials (reasons `live_membership_missing`, `live_role_missing`, `live_role_lookup_failed`). The read error fails closed. The refusal message does not say which case it was. The `role_gate_denied` log line carries `roleSource: "live"`.
- **A live denial is an ordinary denial.** It then follows the role-gate mode of section 5.4: under `strict` it throws, under `permissive` and `shadow` it is logged and counted and the write proceeds. The two parameters are independent: the live-membership parameter picks the role, the role-gate parameter picks whether a denial is enforced.
- **An unresolved live-membership mode** reads as `shadow` (last known good, else the default), never `strict`, so a broken parameter cannot lock every writer out. The role-gate mode keeps its fail-closed reading. Because the fallback is the weaker mode, `citadel-live-membership-mode-unresolved` pages on `LiveMembershipModeUnresolved` ([RUNBOOKS.md](RUNBOOKS.md#citadel-live-membership-mode-unresolved)); it is the only signal that a `strict` flip has stopped applying.

Who writes `role`: `assignUserRole` (the whole-row `Put` when an organisation is given, otherwise an `UpdateItem`, in both cases as the first write, before any Cognito group changes) and `removeUserRole` (the group that remains, `admin` first, or no `role` when none remains). `adminCreateUser` writes no `role`: a new user holds no group until `assignUserRole` gives one. `removeUserRole` does not skip the session revocation when the role write fails; the error is rethrown afterwards and the admin retries.

`assignUserRole` (CIT-568) is ordered so a failure part-way never leaves a user without a role: it validates the role (an existing Cognito group) and organisation, writes a `user-role-assignment` audit row (fail closed, kept 365 days at least, filed under the user's organisation), writes the membership row, adds the new group, removes the other groups, updates the `custom:organization` mirror, then revokes sessions. A failed add rolls the membership row back; a failure at a later step is reported by name with what was completed and what was not, sessions are still revoked, and repeating the assignment finishes the job. A user with no organisation on record needs one passed in `organization`. Between the add and the remove the user briefly holds both the old and the new group. Rows written before the writers shipped get their role from `backend/scripts/backfill-membership-roles.ts` ([runbook](runbooks/membership-role-backfill.md)). `backfill-user-org-membership.ts` creates rows without `role`; run the role backfill after it.

Before moving the parameter to `strict`: run the role backfill until it exits 0, then check that `LiveRoleDivergence` is 0 over a window with gated writes (Kind and Field show which resolvers).

## 6. Ledger evidence contract

The worker constitution gate runs the same engine and state loader as the supervisor, on each tool dispatch (`arbiter/workerWrapper/constitution_gate.py:1-8`). It builds a request with `action_type='invoke_tool'` and target `tool:<name>` (`arbiter/workerWrapper/constitution_gate.py:510-519`). It supplies two evidence fields (`arbiter/workerWrapper/constitution_gate.py:464-471`):

- `audit.record_produced` is True only when the execution record for the execution id exists (`arbiter/workerWrapper/constitution_gate.py:466-467`, `arbiter/workerWrapper/constitution_gate.py:363-377`).
- `scope.expansion_under_unconfirmed_state` is True when the tool is not in the declared tool set or the execution or node status is `awaiting_approval` (`arbiter/workerWrapper/constitution_gate.py:468-471`, `arbiter/workerWrapper/constitution_gate.py:77-78`, `arbiter/workerWrapper/constitution_gate.py:452-462`).

An unknown declared-tool list (`None`) puts every tool out of scope. An empty list puts every tool in scope (`arbiter/workerWrapper/constitution_gate.py:123-130`). The environment reader returns `None` only when `CITADEL_DECLARED_TOOLS` is unset (`arbiter/workerWrapper/constitution_gate.py:596-600`). An unreadable execution record withholds the audit evidence (`arbiter/workerWrapper/constitution_gate.py:440-447`), and the seeded layer then denies (`arbiter/seedConfig/index.py:955-958`).

Fail-closed behaviour in the gate, in every mode:

- A state or engine failure refuses (`arbiter/workerWrapper/constitution_gate.py:503-508`, `arbiter/workerWrapper/constitution_gate.py:522-527`).
- A finding that cannot be written or queued refuses (`arbiter/workerWrapper/constitution_gate.py:557-570`).

The agent subprocess has the worker's AWS credentials scrubbed. The parent therefore loads the state and execution record before spawning and passes them through a private file (`arbiter/workerWrapper/constitution_gate.py:22-29`, `arbiter/workerWrapper/constitution_gate.py:164-257`). The subprocess appends findings to an outbox file, and the parent writes them to the ledger (`arbiter/workerWrapper/constitution_gate.py:31-38`, `arbiter/workerWrapper/constitution_gate.py:299-315` (`prepare_findings_outbox`) and `:443-546` (`drain_findings_outbox`)).

The agent's own code runs in that subprocess and can read the file, so the parent writes a projection of the state, not the whole state (CIT-642, `project_for_requesting_agent` in `arbiter/governance/hierarchy.py`, called from `prepare_governance_snapshot`). For the dispatching agent the state in the file holds:

- authority units whose `agent_id` is that agent, `*` or a `tool:` target, with `delegation_source` blanked;
- composition contracts for that agent and a `tool:` target, or between a domain of that agent's units and a domain of a `tool:` unit;
- case-law entries whose pattern does not name another requesting agent, another action type or a target that is not a `tool:` target, with `encoded_by` and `scope_of_applicability` blanked;
- every constitutional layer (id, type, rules, parent), with `applies_to` blanked, the enforcement mode and the cutoff, and the state's `loaded_at` time and `registry_id` load filter (`None` in the snapshot). The child's gates read the mode and none of the others.

The engine can reach no other row for an `invoke_tool` request on a `tool:` target, and nothing in the engine or in the child's gates reads the four blanked fields (they are read only by the loader and the seed and admin tools), so its decisions do not change (a property test compares the engine on the full and the projected state, with values in the blanked fields). The authority unit ids that the outbox drain accepts as `scope_evaluated` come from the same projection.

The file also holds three things that are not part of the state (the execution record and the policy rows are narrowed to what the child's gates read):

- `execution`: the stored item for this execution id cut down to what the child's gates read (CIT-679, `narrow_execution_for_gates`, `arbiter/workerWrapper/constitution_gate.py:282-316`, applied at `:216-218`; the lookup is `:694`). The child reads whether the row exists, its `status` and `nodeResults.<node>.status` of the dispatching node (`ConstitutionGate._unconfirmed_state`, `build_context`). The file holds exactly those: `status`, and `nodeResults` with the dispatching node's `status`. Everything else is absent, not blanked: no `approvalRequests` (so no `resumeToken` and no `decidedBy` user id), no node `output`, no other node. A stored shape the gate reads in a particular way (a status that is not a string, a `nodeResults` entry that is not a mapping) is written as a neutral value that reads the same, so the gate decides as before.
- `org_id`: the organisation of the execution. The child does not read it; it takes the organisation from `CITADEL_ORG_ID` (`arbiter/workerWrapper/approval_policy_gate.py:389`, `arbiter/workerWrapper/constitution_gate.py:961`).
- `approval_policies`: the approval policy rows of that organisation that can cover the dispatching agent (CIT-679, `narrow_rows_for_agent`, `arbiter/governance/approval_policy.py:458-490`). A row stays when its selector names this agent or `*` and its organisation is empty or the execution's. The tool, risk class and arguments belong to a future call, so they never exclude a row. A row the gate would reject as malformed is not written. Each kept row is rewritten by `policy_to_dict` without `description`, which no decision reads. The key is present when `APPROVAL_POLICIES_TABLE` is set; `approval_policies_error` replaces it when the rows could not be read or narrowed.

No gate decision changes: `arbiter/workerWrapper/__tests__/test_snapshot_narrowing_equivalence.py` builds the real file for generated policies, agents, tools, arguments, modes and executions (including malformed ones) and requires `ApprovalPolicyGate` and `ConstitutionGate`, built as the child builds them, to decide the same as on the full evidence.

Still visible to agent code: every constitutional layer and its rule text, the `*` units, the `tool:` units, generic case law, the approval policies that name this agent or `*` (without their description), and this execution's `status` and the dispatching node's `status`. The agent code gains read access to that rule text and those rows. It gains no AWS credential from the file: the parent adds none. The subprocess has the worker's AWS credentials scrubbed and holds only its scoped agent credentials, or none for `credentialMode: none` (`arbiter/workerWrapper/credential_guard.py:8-16`). The file holds no approval resume token, no approver id and no node output. Before CIT-679 it held the whole execution row and every policy of the organisation, with their text. Units, contracts and case law bound to another agent are not in the file, and neither are another agent's policies, another organisation's policies or execution records, or any other node's results. The `*` units and `tool:` units are kept whatever their `registryId`, because the snapshot is loaded without a registry filter (`arbiter/workerWrapper/index.py:1794-1797`); today the only writer seeds them as `*GLOBAL*` (`arbiter/seedConfig/index.py:910-911`). Generic case law and layers are deployment-wide too, so every agent's file holds them. This exposure is recorded as RR-13 in [RISK_REGISTER.md](RISK_REGISTER.md); the owner has not yet accepted it. `arbiter/workerWrapper/__tests__/test_constitution_gate_scope_and_snapshot.py` (`TestSnapshotContentsArePinned`) pins the keys of the file, the fields of each row type, the exact execution and policy rows, and what the projection keeps, so a change to any of them has to change the test, this section and the register entry together.

**Organisation on supervisor findings.** The supervisor stamps `orgId` on the two findings it writes per dispatch, the authority finding and the record-approval finding, from the orchestration row's `orgId` (`arbiter/supervisor/index.py`, `governed_process_agent_call`, CIT-566). That is the organisation name, the same value that call uses to resolve the per-organisation mode in section 5.3, so a tenant sees the governance decisions made about its own agents. The stamp is best-effort and never changes a decision. An orchestration with no usable `orgId` writes rows without one; those rows are visible to admins only. The supervisor does not substitute `RELEASE_DEFAULT_ORG_ID`, which scopes release pointers for the deployment and is not a tenant.

### Human approval and intake audit rows

Eight row types are written as write-once ledger rows with `backend/src/utils/governance-ledger-writer.ts` (`writeAuditRow`), and four more scopes of the same writer are described where they apply (`approval-policy-put` and `approval-policy-delete` in section 9, `user-role-assignment` in section 5.4, `datastore-delete-trust-refused` in [DATASTORES_INTEGRATIONS.md](DATASTORES_INTEGRATIONS.md#cross-account-roles-and-the-organisation-external-id)). The row uses the same attribute names as the Python finding (`findingId`, `workflowId`, `timestamp`, `decision` of `permit` or `deny`, `requesting_agent`, `target_agent`, `reason`, `scope_evaluated`, `orgId`). A failed write raises `LedgerWriteError` and fails the mutation. Most rows are written after the mutation has succeeded; `app-delete`, `agent-delete` and the four scopes named above are written before it, so a failed write changes nothing (a refused data store delete leaves the data store in place). The `scope_evaluated` values are:

- `registry-approval`: an admin approved or rejected an app (`registry-agent-record-resolver.ts`) or a tool (`tool-config-resolver.ts`). `permit` is APPROVED and `deny` is REJECTED.
- `app-publish-approval`: `publishApp` published an app (`app-publish-handler.ts`). The row is always `permit`.
- `workflow-publish-approval`: `publishWorkflow` published a workflow (`workflow-resolver.ts`). The row is always `permit`.
- `workflow-unpublish`: `unpublishWorkflow` moved a published workflow back to draft, or `updateWorkflow` changed the definition of a published workflow and reset it to draft (`workflow-resolver.ts`, CIT-588). The row is always `permit`.
- `org-enforcement-mode`: an admin set or cleared an organisation's enforcement-mode override (`organization-resolver.ts`, section 5.3). The row is `permit`, `requesting_agent` is the scope, `target_agent` and `orgId` are the organisation name, `decided_by` is the admin's sub, and the reason reads `org <name> enforcement mode <before> -> <after>; cutoff <iso>; set by <sub>`.
- `intake-privileged-mutation`: one of `intakeActivateProjectAgents`, `intakeCreateApp`, `intakeCreateBlueprint` or `intakeImportBlueprintToApp` completed (`intake-orchestration-resolver.ts`). `requesting_agent` is `intake` and `workflowId` is the intake session id.
- `app-delete` and `agent-delete`: an app or an agent record is being deleted. Delete paths call `recordDeleteAudit` (same file) BEFORE their first destructive write, so a `LedgerWriteError` aborts the delete with nothing removed (fail closed). This differs from the other scopes, which are written after the mutation. `requesting_agent` is the scope, `target_agent` is the record id, `decided_by` is the caller's sub, and the row is always `permit`. A retry after a partial cascade writes another row, so a row means the delete was committed to, not that it ran exactly once. Every ledger row, these included, is kept for 365 days by default (CIT-569; it was 90 for every scope except the delete and approval-policy ones). The `LEDGER_RETENTION_DAYS` setting (CIT-649) changes that per environment, to between 30 and 3650 days: a row stays in the table for the days the setting held when it was written, and changing the setting does not rewrite the `ttl` of rows already written ([DEPLOYMENT.md](DEPLOYMENT.md#ledger-retention-cit-649)). `RETENTION_DAYS_BY_SCOPE` can only extend that for a scope, never shorten it: the delete, approval-policy and role-assignment scopes stay at 365 days or more, whatever the setting. The scheduled ledger export keeps a copy of every row in an Object Lock bucket beyond the table's TTL ([DEPLOYMENT.md](DEPLOYMENT.md#ledger-export-cit-569)). The Ledger page shows them as "App deleted" and "Agent deleted"; any other scope string is shown as is.

The writer also accepts an optional `details` attribute, a JSON string that is added to the row only when the caller passes it. The delete rows carry `kind`, `recordId`, `actor` (`sub` and `role`), `ids` (related record ids such as bound agents, workflows and key ids) and `cascade` (summary counts). Ids and counts only: object keys that look like secrets (hash, secret, token, password, credential, api key, authorization, signature) and string values that look like a digest, bearer token or JWT are replaced with `[REDACTED]` at any depth, arrays are cut at 50 entries (with a `<key>Omitted` count), and details over 8192 characters are refused. `details` is not part of the GraphQL `GovernanceFinding` type, so the UI does not show it yet; it is readable in the ledger table.

## 7. Known fail-open behaviours

Each item below lets a malformed or missing policy input widen what is permitted, in some or all enforcement modes. The validator for these inputs (CIT-407) is in place: `arbiter/governance/policy_validation.py` holds one set of checks that both the loader (`arbiter/governance/hierarchy.py`, `_note_policy_defect`) and the engine use, so the two cannot disagree on what a valid rule is. Every defective row is logged as a WARNING with `governance_policy_invalid` and counted in the `GovernancePolicyInvalid` metric (`Kind`, `Reason`). What the validator does with the row depends on the mode:

- **`strict`**: the row stops widening anything. A defective authority unit or case-law row is dropped, a defective constitutional rule is flagged so the engine treats it as violated (a deny), an unset policy table adds a refusal layer, and a layer with unusable `rules` gets one always-violated rule.
- **`shadow` and `permissive`**: the row loads as it did before the validator existed, with the warning and the count as the only change. The one exception is a case-law row whose pattern uses a key the engine can never match: it is inert, so it is skipped in every mode (`UNKNOWN_PATTERN_KEY`, `always_skip` in `_note_policy_defect`).

Items 1 to 5, 8 and 9 below describe the behaviour the validator leaves in `shadow` and `permissive`; each is closed in `strict` by the rule above. Items 6, 7, 10, 11 and 12 say so for themselves.

1. **Unknown constitutional operator.** The rule is treated as not violated and a warning is logged (`arbiter/governance/engine.py:740-752`). A typo in an operator disables that rule in `shadow` and `permissive`. In `strict` the loader reports `unknown_operator` and flags the rule, and the engine treats a flagged rule that still fails validation as violated, so the dispatch is denied with `constitutional_review:<layer>:invariant_violated:<field>`.
2. **Scope keys default to `*`.** A scope row missing `decision_type` or `domain` becomes a wildcard (`arbiter/governance/hierarchy.py:244-246`). A missing `scope` attribute yields a fully wildcard scope with no conditions (`arbiter/governance/hierarchy.py:243`). This applies to contracts too (`arbiter/governance/hierarchy.py:309`). For authority units, `strict` drops the row (`missing_decision_type`, `missing_domain`, `scope_missing`, validated by `validate_unit_scope`). Composition contracts are not validated, so a contract scope still defaults to `*` in every mode.
3. **Corrupt scope JSON.** `_maybe_json` returns the default `{}` on a parse error (`arbiter/governance/hierarchy.py:211-215`), so an unparsable `scope` becomes the same fully wildcard scope as item 2. The validator now logs a WARNING in every mode (`governance_policy_invalid`, `scope_unparsable`), and `strict` drops the unit.
4. **Limits with non-numeric values.** A limit is skipped when the request's value is missing or is not an `int` or `float` (`arbiter/governance/models.py:76`). The loader does not check the type of the stored limit (`arbiter/governance/hierarchy.py:247-248`). A non-numeric limit compared against a numeric request value raises `TypeError` at `arbiter/governance/models.py:76`. The worker gate catches this and refuses (`arbiter/workerWrapper/constitution_gate.py:522-527`). In `strict` the unit is dropped (`non_numeric_limit`, `validate_unit_scope`); in the other modes it loads as before.
5. **Empty case-law patterns.** `_matches_pattern` iterates the pattern's keys and returns True when there are none (`arbiter/governance/engine.py:681-685`). The loader substitutes `{}` for a missing or corrupt `pattern` (`arbiter/governance/hierarchy.py:346`). An entry with an empty pattern matches every request, so a PERMIT resolution skips covering-unit discovery (`arbiter/governance/engine.py:127-141`). In `strict` the row is dropped (`empty_pattern`, `pattern_unparsable`, `pattern_not_object`; `validate_case_law`). A pattern with a key the engine can never match (`unknown_pattern_key`, including the legacy `agent` and `target` keys) is dropped in every mode.
6. **Non-numeric expiry.** Closed in `strict` by CIT-576 (see section 1.1): the unit is dropped. In `shadow` and `permissive` a stored `expiryTimestamp` that is not a finite number still loads as `None`, meaning the unit never expires, with a WARNING and a `GovernancePolicyInvalid` count (`Kind=unit`, `Reason=expiry_not_numeric`). The Governance UI projections in `backend/src/lambda/governance-ui-resolver.ts` still show a non-numeric expiry as "no expiry" in every mode.
7. **Missing constitutional layers.** An unset policy table variable (`AUTHORITY_UNITS_TABLE`, `COMPOSITION_CONTRACTS_TABLE`, `CASE_LAW_TABLE` or `CONSTITUTIONAL_LAYERS_TABLE`) loads that domain as an empty list with a warning (`arbiter/governance/hierarchy.py`, `_scan_table_by_env`), and with no layers the engine skips the review (`arbiter/governance/engine.py:713-714`). In `strict`, CIT-576 adds one refusal layer per unset variable (`_unset_table_layers`): every dispatch the other steps would permit is denied with a reason ending in `policy_table_unset:<variable>`. In every mode the loader counts a `GovernancePolicyInvalid` defect (`Kind=table`, `Reason=table_unset`). A layer row without `layerId` is skipped (`arbiter/governance/hierarchy.py`, `_constitutional_layer_from_item`).
8. **Rules with a missing `field`.** The actual value becomes `context.get(None)`, which is `None` (`arbiter/governance/engine.py:718-721`). A `not_exists` rule written that way can never fire. The validator reports `missing_field`; in `strict` the rule is flagged and the engine treats it as violated, in the other modes it stays as described.
9. **`gt` and `lt` with string operands.** Two strings compare lexicographically, so `'10'` is less than `'9'` and a numeric-looking threshold stored as a string gives the wrong answer without an error (`arbiter/governance/engine.py:732-739`). Only a mix of types, such as a string against a number, raises `TypeError` (see the note below). The validator reports `non_numeric_operand`; in `strict` the rule is flagged and treated as violated, in the other modes it stays as described.
10. **Layer with missing or corrupt `rules`.** A missing or `null` `rules` attribute is a defect (`rules_missing`), as are an unparsable string (`rules_unparsable`) and a value that is not a list (`rules_not_list`). In `strict` (CIT-576) the layer gets one always-violated rule, so every dispatch the other steps would permit is denied with reason `constitutional_review:<layer_id>:invariant_violated:policy_rule_invalid`. In `shadow` and `permissive` the layer loads with no rules and enforces nothing, with a WARNING and a `GovernancePolicyInvalid` count (`Kind=rule`). An explicit empty list is valid and means "no rules".

`GovernancePolicyInvalid` also carries a series without dimensions, the total per state load. `citadel-governance-policy-invalid` alarms on it (see [RUNBOOKS.md](RUNBOOKS.md#citadel-governance-policy-invalid)).

11. **Mode read in `setGovernanceMode`.** The resolver reads the current mode straight from SSM before it checks the transition matrix. A read error, an unrecognised value or a response with no value used to read as `permissive`, so a `strict → shadow` request passed as `permissive → shadow`. Since CIT-576 only `ParameterNotFound` reads as `permissive` (a new environment before its seed); every other outcome refuses the transition with a message that names the error class (`readCurrentModeFromSsm` in `backend/src/lambda/governance-ui-resolver.ts`).

12. **Missing grandfathering cutoff.** Closed under `shadow` and `strict` by G27. A cutoff that is absent, `__EMPTY__` or unparseable used to grandfather every project and agent, so a mode flipped outside `setGovernanceMode` (which stamps `effective_at`) applied the newer gates to nobody, silently. Now nothing is grandfathered, the decision reason is `cutoff_missing`, and `GovernanceModeUnresolved` fires with that `Reason` until the cutoff is stamped (section 5.2). `permissive` still treats a missing cutoff as no cutoff, because it only records telemetry. Under `shadow` the Python gates and the TypeScript project phase gates C3, C7 and C10 record would-block and allow (`ProjectPhaseGateWouldBlock` for the TypeScript gates); only `strict` rejects, so with no cutoff `strict` rejects every project that lacks the required artefact. Stamp `effective_at` before moving `enforce` to `strict`.

### Fail-closed by accident

A non-comparable operand in `gt` or `lt` raises `TypeError` (`arbiter/governance/engine.py:732-739`), and `evaluate` does not catch it (`arbiter/governance/engine.py:121-124`). The worker gate catches the exception and refuses the dispatch (`arbiter/workerWrapper/constitution_gate.py:522-527`). The supervisor calls `evaluate` with no guard (`arbiter/supervisor/index.py`, `governed_process_agent_call`), so the exception propagates and the dispatch fails. Both paths deny, but neither is a designed policy decision. The non-numeric limit case in item 4 behaves the same way.

## 8. Why not Cedar

Decision 1c535c96 rejected Cedar as the policy language. This section gives the reasons and the code each one rests on.

Cedar fits two parts of the model: `covers()` (`arbiter/governance/models.py:64-78`) and constitutional review (`arbiter/governance/engine.py:691-766`). Both are stateless predicates over a request. The rest of the engine is not a permit/forbid decision over a single request:

- **Selection.** The engine chooses one covering unit by `(-specificity, unit_id)` (`arbiter/governance/engine.py:223`). Cedar evaluates all policies and combines them, and it has no notion of a selected winner.
- **Five decision values.** The engine's vocabulary has five values (`arbiter/governance/models.py:34-39`) and uses three of them (section 4). Cedar returns allow or deny.
- **Composition.** The arbitration patterns depend on the contract's `conflict_resolution`, the sovereign party, state confirmation, and an escalation target (`arbiter/governance/engine.py:294-617`).
- **Case law.** Entries are ordered by precedence and the first match short-circuits the pipeline (`arbiter/governance/engine.py:105-109`, `arbiter/governance/engine.py:126-141`).
- **Enforcement modes.** The mode changes what the caller does with the same decision (`arbiter/supervisor/index.py`, `governed_process_agent_call`), and it is resolved from SSM with a fail-closed fallback (`arbiter/governance/hierarchy.py:501-599`).
- **Reason strings.** The ledger records reason strings such as `scope_match:<unit_id>` and `constitutional_review:<layer>:invariant_violated:<field>` (`arbiter/governance/engine.py:179`, `arbiter/governance/engine.py:760-763`). Cedar diagnostics report policy ids, not these strings.
- **Credential-scrubbed subprocess.** The gate runs in a subprocess without AWS credentials and reads a snapshot file the parent wrote (`arbiter/workerWrapper/constitution_gate.py:22-29`). A Cedar evaluator would need the same snapshot plumbing and a second runtime in the worker bundle.

## 9. Approval policies (tool-call gate)

Approval policies let an organisation say which tool calls need a human, which are pre-approved and which are refused, per agent, tool and risk class. They are a separate layer from sections 1 to 8: the engine, the constitutional layers and case law are not involved, and a policy never changes an engine decision. Policies are rows in a new DynamoDB table, `citadel-approval-policies-{env}`, keyed by `orgId` and `policyId`. The worker evaluates them on each tool call inside the agent subprocess (`arbiter/workerWrapper/approval_policy_gate.py:126-331`).

The phase is off until the worker function has `APPROVAL_POLICIES_TABLE` set. CDK sets it on the worker (`backend/lib/arbiter-stack.ts:1207`) and on the admin API's resolver (section 9.8), and on no other function. Unset, the parent writes no policy data to the snapshot, sets no flag for the child, and the child builds no gate, so a tool call behaves exactly as it did before the feature (`arbiter/workerWrapper/constitution_gate.py:152-161`, `arbiter/workerWrapper/agent_runner.py:752-773`).

### 9.1 Policy shape

| Field                | Values                                               | Notes                                                                                                                                                    |
| -------------------- | ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `orgId`, `policyId`  | strings                                              | Table key. `policyId` matches `[A-Za-z0-9_.:-]{1,128}`.                                                                                                  |
| `version`            | integer, at least 1                                  | Optimistic-lock counter; the finding records it.                                                                                                         |
| `enabled`            | boolean                                              | A disabled row is ignored.                                                                                                                               |
| `priority`           | integer 0 to 1000                                    | Lower runs first among equally specific rows. Default 500.                                                                                               |
| `selector.agentId`   | exact id or `*`                                      | Exact match.                                                                                                                                             |
| `selector.toolName`  | exact name, trailing glob such as `aws_s3_*`, or `*` | No regular expressions. Case and `-` versus `_` are folded on both sides (`arbiter/governance/approval_policy.py:135-137`).                              |
| `selector.riskClass` | `low`, `medium`, `high`, `critical`, or `*`          | Resolved from the interim map in 9.6.                                                                                                                    |
| `selector.argMatch`  | up to 5 entries of `{path, op, value}`               | `path` is dotted and at most 3 deep. `op` is `eq`, `in`, `prefix` or `exists`. All entries must match (`arbiter/governance/approval_policy.py:280-318`). |
| `action`             | `require_approval`, `auto_approve`, `deny`           | Required. There is no default, so a damaged row cannot become an approval.                                                                               |
| `cache`              | `call` (default) or `execution`                      | See 9.5.                                                                                                                                                 |
| `timeoutSeconds`     | 60 to 604800, optional                               | Becomes `expiresAt` on the approval request.                                                                                                             |
| `approverRole`       | `architect` (default) or `admin`                     | Stamped on the approval request.                                                                                                                         |

An organisation default is a row whose selector is all wildcards. There is no platform-wide layer. A row that fails validation is dropped and counted in the log, and contributes nothing (`arbiter/governance/approval_policy.py:326-425`).

### 9.2 Evaluation order

`evaluate_approval_policy` is pure and does not depend on the order of its input (`arbiter/governance/approval_policy.py:550-580`):

1. Keep enabled rows of the caller's organisation whose selector matches the call.
2. The most specific selector wins. Specificity compares, in this order: the tool (exact, then a glob by prefix length, then `*`), an exact agent, a risk class, and the number of `argMatch` entries (`arbiter/governance/approval_policy.py:523-538`). So an exact agent with an exact tool beats an exact tool, which beats a glob, which beats a risk class, which beats the all-wildcard default.
3. Among equally specific rows, the lower `priority` number wins, then `deny` over `require_approval` over `auto_approve`, then the lexicographically smaller `policyId` (`arbiter/governance/approval_policy.py:77`, `arbiter/governance/approval_policy.py:541-547`).
4. No match returns `none`. The gate then writes no finding and does nothing.

### 9.3 Where it runs

The policy phase sits inside the REQUIRE_APPROVAL phase of the composed tool hook, after the deny-list and before everything else (`arbiter/workerWrapper/tool_idempotency_hook.py:717-728`, `arbiter/workerWrapper/governance_tool_hook.py:328-457`). The order for one call is:

1. Deny-list (`DENIED_TOOLS`), absolute.
2. Approval policy.
3. Breaker pre-check, when a breaker exists.
4. Legacy pre-grant gate (`APPROVAL_REQUIRED_TOOLS`, `docs/APPROVAL_GATING.md`), unchanged.
5. Constitution gate.
6. Idempotency reserve.

A parked or refused call never reaches the breaker, the reserve or the tool, so it leaves no ledger row and is not counted as a tool outcome. `auto_approve` only means the policy layer has no objection: the deny-list, the breaker, the legacy pre-grant gate and the constitution still apply.

The in-child gate covers workflow-node dispatches. The supervisor task path has no node to park, no execution record and no snapshot, so the child runs no gate (`arbiter/workerWrapper/agent_runner.py:752-773`). The worker covers that path from the parent instead (CIT-628, `arbiter/workerWrapper/supervisor_path_policy.py`). When `APPROVAL_POLICIES_TABLE` is set, it reads the organisation's policies and effective enforcement mode before it spawns the child, and then:

- `strict` (or any unrecognised mode): every declared or exactly named tool a `deny` or `require_approval` policy covers for this agent is added to the denied-tool set, and one `worker-tool-policy` finding with reason `supervisor_path_policy:<action>:<policyId>:<tool>` is written per match. The worker also passes the child every blocking selector that applies to the agent (enabled, this organisation, `*` or this agent id, argument conditions dropped, most specific first) in the `DENIED_TOOL_SELECTORS` environment variable, a JSON list of `{policyId, agentId, toolName, riskClass}`. The child checks every tool call against the denied-tool set with names folded on both sides, then against each selector with `selector_matches` (`arbiter/workerWrapper/governed_tool_handler.py`), so a glob, `*`, a risk class or a differently spelled name stops the tool at call time. A refusal by selector names the policy id in the tool result and in the `worker-tool-handler` finding (`tool_denied:approval_policy:<policyId>:<tool>`). The child reads the variable once, when it builds its governance hook (like `DENIED_TOOLS`), so tool code that later changes its own environment does not lift a selector. If the variable is set but cannot be parsed, the child refuses every tool call (`tool_denied:denied_tool_selectors_unreadable:<tool>`). `require_approval` is refused, not parked, because this path has no node to park. The orchestration escalation described below is a separate mechanism.
- `shadow`, `permissive` or `ARBITER_GOVERNANCE_BYPASS=true`: the match is logged and counted as `ApprovalPolicyWouldBlock`. A blocking policy that applies to the agent but matches no declared or exactly named tool (a glob, `*` or risk-class selector) is logged and counted once too, because it could only stop a tool at call time. No tool is denied, no selector is passed to the child and no finding is written.
- The policies, the mode or a required finding cannot be read or written while the table is configured: the dispatch is refused in every mode (`CredentialRefusal` `APPROVAL_POLICIES_UNAVAILABLE`, a `credential_refusal_fail_closed` finding, and a failed `task.completion`), before any credential is vended.

The parent cannot see the arguments of a future call, so a selector with `argMatch` matches as if its conditions held, and a `deny` or `require_approval` match is not lifted by a more specific `auto_approve`. A policy whose `argMatch` limits it to some arguments therefore denies the tool for every call on this path. The denied-tool set holds the agent's declared tools and every exact tool name a `deny` or `require_approval` policy names that the policy covers; the selectors passed to the child cover the tools the agent's code names at run time. A call is therefore refused whenever the node-path evaluator would block it, and some calls the node path would let through (those a `deny` policy limits by `argMatch`, or those a more specific `auto_approve` lifts).

This over-blocking is an accepted residual (CIT-663, decision cd49f3ee, RR-12 in [RISK_REGISTER.md](RISK_REGISTER.md)). The path over-blocks and never under-blocks. What a policy author should do:

- Do not rely on `argMatch` to keep a tool usable on this path. A `deny` or `require_approval` limited by `argMatch` blocks the tool for the whole task.
- Do not rely on a more specific `auto_approve` to lift a `deny` on this path. A `deny *` (all agents, all tools) with `auto_approve` exceptions blocks every tool of every supervisor task it covers.
- To keep a tool usable, narrow the `deny` itself by `agentId`, `toolName` or `riskClass`, so that it does not cover that tool.
- The workflow-node path evaluates the real arguments and is not affected.

The policy form shows the same rule next to the **Argument matches** field (`frontend/src/pages/governance/ApprovalPolicies.tsx`).

The supervisor task path has its own wait, which is not an approval policy: an engine `ESCALATE` with `APPROVAL_GATE_ENABLED=true` parks the orchestration (CIT-032). The request lives on the orchestration row (scope `orchestration`, `metadata.calls` = the escalated calls of the turn, `expiresAt`), one decision covers every held call, and a human decides it through `approveExecution` / `denyExecution` with `nodeId` `__orchestration__`. The supervisor then:

1. verifies the row (org, resume token in constant time, each held call's input hash against the persisted conversation);
2. writes one write-once ledger finding per held call (`scope_evaluated` `supervisor-escalation-decision`, `PERMIT` for an approval, `DENY` for a denial or an expiry, a deterministic id);
3. decides the request with one conditional write (it must still be `awaiting_approval`, carry the token and org, and have its dispatch round saved);
4. on approval, runs the record-approval gate again and sends each held call at most once; on denial, answers the model with an error `toolResult` for each held call.

It fails closed everywhere: a decision that cannot be verified, recorded or dispatched runs nothing, and an undecided request is failed by the supervisor watchdog at `expiresAt` with `ApprovalTimeout`. The engine is not consulted again on resume: the ledger finding of the human decision is the authority for the held call. Granting a case-law entry from an approval (a permanent `PERMIT` that skips authority-unit discovery) is deliberately not part of this and needs its own decision. Events and metrics: [EVENTBRIDGE_CATALOG.md](EVENTBRIDGE_CATALOG.md#supervisor-escalation-wait-events-cit-032).

### 9.4 Modes and outcomes

The effective mode is `state.enforcement_mode` from the governance snapshot, the same value the constitution gate reads (`arbiter/workerWrapper/approval_policy_gate.py:199-216`). Mode changes what is enforced, never what is evaluated: every matched policy writes a `worker-tool-policy` finding in every mode.

| Situation                                                   | `deny`                                    | `require_approval`                                               | `auto_approve`           |
| ----------------------------------------------------------- | ----------------------------------------- | ---------------------------------------------------------------- | ------------------------ |
| `strict` (or any unrecognised mode)                         | call refused                              | node parked, unless `APPROVAL_GATE_ENABLED` is off, then refused | proceeds, PERMIT finding |
| `shadow`, `permissive`, or `ARBITER_GOVERNANCE_BYPASS=true` | proceeds, finding reason `would_deny:...` | proceeds, finding reason `would_require_approval:...`            | proceeds, PERMIT finding |
| `eval_run_id` set, any mode                                 | call blocked, `would_deny:...`            | call blocked and not parked, `would_require_approval:...`        | proceeds                 |

The worker counts `would_*` findings as the `ApprovalPolicyWouldBlock` metric when it drains the findings outbox (`arbiter/workerWrapper/constitution_gate.py:497-503`, `arbiter/workerWrapper/constitution_gate.py:520-527`). The metric is the signal to read before moving an organisation from shadow to strict. `eval_run_id` records and blocks so an eval run observes the decision without waiting for a human (`arbiter/workerWrapper/approval_policy_gate.py:250-251`). The workflow-node path does not set `CITADEL_EVAL_RUN_ID` today, so this row applies only to a dispatch that supplies one.

Policy `deny` follows the mode. An organisation in `shadow` is not blocked by its own explicit `deny`.

### 9.5 Park, approve and resume

A parked call is reported to the parent in the subprocess result. The parent sanitises the list and emits `workflow.node.awaiting_approval` with every held call. Each call carries `policyId`, `policyVersion`, `riskClass`, `cacheScope`, `approverRole` and `timeoutSeconds` when a policy held it (`arbiter/common/approval_requests.py:82-100`). The step runner records them on the request: `metadata.approverRole` is the strictest role of the held calls, `metadata.policyId` and `metadata.riskClass` come from the first call, and `expiresAt` is the request time plus the shortest `timeoutSeconds`, which the timeout watchdog already enforces (`arbiter/stepRunner/executor.py:1098-1125`).

Approving the request stores what was approved, in the same fenced write that flips the node back to pending:

- `cache: call`: the call key (a hash of the tool name and the canonical arguments) under `nodeResults.<node>.toolApprovals`. Only that exact call resumes, and only once per turn: the policy gate spends the key on the first matching call, and a second identical call parks again. When a policy gate is configured it is the only place an approved call key is spent.
- `cache: execution`: also the tool's scope key under `toolApprovalsExecution` on the execution row (`arbiter/stepRunner/executor.py:2058-2080`, `arbiter/common/approval_requests.py:71-79`). Any later call to that tool in the execution resumes, with any arguments, in any node. The approval belongs to the tool, not to the policy: a different agent's call to the same tool under another `execution` policy also resumes.

At the next dispatch the parent reads both maps with a strongly consistent read and passes the keys to the child (`arbiter/workerWrapper/index.py:2297-2349`). A call whose key is present is not parked again, and the finding says `policy_approved:...`. A tool scope key counts only for a call whose current policy has `cache: execution`. An approval never overrides a `deny`, and it does not apply in an eval run.

### 9.6 Risk classes (interim)

No tool config or registry record carries a risk class today. The classes come from two module constants, `INTERIM_TOOL_RISK_CLASSES` (tool names and trailing globs) and `INTERIM_CATEGORY_RISK_CLASSES` (`ToolConfig.categories` strings), resolved by `resolve_risk_class` (`arbiter/governance/approval_policy.py:96-183`). A tool with no entry has no class and matches only `riskClass: '*'` rows. The worker passes no categories, so only the name map applies at the gate. These constants are a stopgap until a stored source exists, and nothing else should read them.

### 9.7 Failure behaviour

The gate fails closed (`arbiter/workerWrapper/approval_policy_gate.py:199-245`):

- State that cannot be loaded, an evaluator error, or a call that cannot be keyed refuses the call in every mode.
- A finding that cannot be queued refuses the call in every mode, including `auto_approve`.
- A policy set the parent could not read, or a snapshot without one while `APPROVAL_POLICIES_TABLE` is set, refuses the call under `strict`. Under `shadow` and `permissive` it logs a warning and proceeds.
- More than 1000 policies for one organisation is a load error, not a truncation (`arbiter/governance/approval_policy_store.py:39`).

### 9.8 Administering policies

An admin manages the organisation's policies through three AppSync operations and the **Approval policies** page under Governance (`/governance/approval-policies`). The resolver is `backend/src/lambda/approval-policy-resolver.ts`; the page is `frontend/src/pages/governance/ApprovalPolicies.tsx`.

| Operation                                   | Admin | Architect | Others  |
| ------------------------------------------- | ----- | --------- | ------- |
| `listApprovalPolicies(orgId)`               | yes   | yes       | refused |
| `putApprovalPolicy(input)` (create, update) | yes   | refused   | refused |
| `deleteApprovalPolicy(orgId, policyId)`     | yes   | refused   | refused |

Decision d13e33a0 (D4): an approver does not edit the rules that bind them, so an architect reads and an admin writes. The role comes from the `cognito:groups` claim only, never from `custom:role` (`backend/src/lambda/approval-policy-resolver.ts:82-91`). The gate runs before any table or ledger call, and the schema carries the matching `@aws_cognito_user_pools` directives as defence in depth (`backend/src/schema/schema.graphql`).

**Organisation.** The organisation is derived from the caller's token (`extractOrgFromEvent`). The `orgId` in the arguments must equal it, admins included, and rows are keyed by the derived value (`backend/src/lambda/approval-policy-resolver.ts:103-109`). An admin therefore manages their own organisation's policies only, not the organisation chosen in the admin organisation picker, and a caller with no organisation claim is refused. A policy binds one tenant's tool calls, so there is no platform-wide or cross-organisation write.

**Validation.** `validateApprovalPolicyInput` applies the worker's own rules, so a row the API accepts is a row the worker applies (`backend/src/lambda/utils/approval-policy-validation.ts:277`). The limits are the constants in `arbiter/governance/approval_policy.py` (pinned by a test). `action` is required and must be one of `require_approval`, `auto_approve`, `deny`; `toolName` is `*`, an exact name, or a name with one trailing `*`; `argMatch` takes at most 5 entries with an AWSJSON `value` that must fit its `op`. The API is stricter than the worker in two places: a trailing newline in a tool pattern or policy id is refused (the worker's regular expressions accept it), and an agent id is limited to printable ASCII without spaces. The enum fields are Strings in the schema, validated in the resolver, because `*` is not a valid GraphQL enum value.

**Server-owned fields.** `version`, `createdBy`, `createdAt`, `updatedBy` and `updatedAt` are set by the resolver; the validator copies only the known body fields, so no input can set them. A create omits `expectedVersion` and is conditioned on the id not existing. An update names the `expectedVersion` it read and the write is conditioned on it, so a stale editor gets a `ConflictError` instead of overwriting a newer edit. `policyId` is generated (`pol-<uuid>`) when a create omits it. Deleting a policy that is not there answers `deleted: false`, changes nothing and writes no audit row.

**Limit per organisation.** The API refuses a create once an organisation holds 500 policies (`backend/src/lambda/approval-policy-resolver.ts:64`). The worker's loader treats more than 1000 as a load error and, under `strict`, refuses every tool call (section 9.7), so the API stops at half of that to leave room for creates that raced past the count.

**Audit.** Every change writes one governance-ledger row, `approval-policy-put` or `approval-policy-delete`, kept for 365 days at least, with the organisation, the acting user's subject, the policy id and a `details` object of ids and enums (the action, the selector, the versions before and after). Argument match values are never written to it (`backend/src/lambda/approval-policy-resolver.ts:308-332`). The row is written BEFORE the table change and fails the mutation closed: if the ledger write fails, nothing is changed. A policy edit can loosen enforcement, so an unaudited change is the worse failure. The cost is that a change which then loses a race leaves a `permit` row saying it was requested; the resolver adds a second row with decision `deny` saying it was not applied (`backend/src/lambda/approval-policy-resolver.ts:339-355`). Attempts refused at the role gate are not written to the ledger.

**Rows the worker ignores.** The list returns every row of the organisation, including one the worker's parser would reject (written outside the API, or damaged), with `valid: false`. The page marks it "Ignored by workers" so an admin can fix or delete it instead of seeing an organisation with no policy while a broken row sits in the table.

**Infrastructure.** The resolver is its own Lambda, `ApprovalPolicyResolverFn`, with its own data source, so the governance UI resolver's role does not widen (`backend/lib/arbiter-stack.ts:3999-4043`). Its role holds `GetItem`, `Query`, `PutItem` and `DeleteItem` on the policy table and `PutItem` on the ledger, and nothing else: no `Scan`, `UpdateItem` or batch action, no index ARN (`backend/lib/arbiter-stack.ts:4024-4043`). The worker keeps its read-only grant (`backend/lib/arbiter-stack.ts:1407-1413`). `APPROVAL_POLICIES_TABLE` is set on the worker and on this Lambda only (`backend/lib/arbiter-stack.ts:4010`).

### 9.9 Limits

- `approverRole` is recorded on the approval request but not yet enforced when the request is approved or denied: an architect can still decide a request whose policy names `admin`. The page says so next to the field. Enforcement in `approveExecution` and `denyExecution` is a follow-up.
- There is no preview of which policy a given call would hit.
- On the supervisor task path a `deny` or `require_approval` limited by `argMatch` blocks the tool for the whole task, and a more specific `auto_approve` does not lift it (section 9.3, RR-12).
- A policy edit reaches a warm worker after the 60-second per-organisation cache expires, on the next dispatch. This includes edits that loosen a policy, and a delete (`arbiter/governance/approval_policy_store.py:38`).
- With `APPROVAL_GATE_ENABLED` off, a `require_approval` outcome is a refusal, not a park.
- Risk classes still come from the interim map in 9.6, so a tool that is not on it matches only `riskClass: '*'`.
