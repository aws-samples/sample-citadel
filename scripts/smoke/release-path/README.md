# Release-Path Smoke Fixture — README

Proves three real code paths run end to end in a dev deployment:

1. `cutAgentRelease` (backend/src/lambda/release-resolver.ts)
2. `promoteEnvironmentReleasePointer` (backend/src/lambda/environment-release-pointer-resolver.ts)
3. `resolve_release` (arbiter/governance/release_resolution.py) — the dispatch-side read

It arranges the *prerequisites* these two mutations only ever READ (all but
two, its project and its agent's registry record, which an operator creates once
and the harness only reads), then
exercises the mutations themselves for real through AppSync, then asserts
dispatch resolution sees the promoted release, in a **non-blocking**
governance mode. See [`RUNBOOK.md`](RUNBOOK.md) in this directory for how to run it; this file
explains what it does and why it is safe to run repeatedly.

## Files

| File | Purpose |
|---|---|
| `fixtures.ts` | Sentinel constants + idempotent arrange. It READS the operator-created Project and registry record (found by name; the record must be APPROVED, and its registry-assigned recordId is the agentTargetId; RUNBOOK.md, step 1d) and stops before any write when either is missing or unapproved. It creates the APPROVED exec spec (create, submit, approve; the payload it sends is a JSON string literal holding `{"marker":"SMOKE-RELEASE-FIXTURE-EXEC-SPEC"}`, because `execspec-resolver.ts` accepts only a string `structuredPayload` and AppSync parses an AWSJSON value before the resolver sees it), the throwaway FROZEN eval suite + case and the COMPLETED eval run, then runs post-arrange invariant assertions. |
| `eval-runs-ddb.ts` | The one direct DynamoDB write (the seeded COMPLETED eval run), in its own module so the test replaces it by path whichever `node_modules` the harness resolves. |
| `env.ts` | Reads operator-provisioned identity/config from the environment, and refuses a sign-in whose ID token has no organisation claim or whose groups do not cover the roles the steps need (`architect`, or `admin`). Never provisions anything itself. |
| `appsync-client.ts` | Minimal `fetch`-based AppSync GraphQL client (no new SDK dependency). |
| `run-smoke.ts` | Exercises the real `cutAgentRelease` then `promoteEnvironmentReleasePointer` through AppSync, asserting each stage and its idempotency. |
| `assert_dispatch_resolves.py` | Read-only: calls `resolve_release` and asserts `RESOLVED` with the matching `releaseId`. Needs `--release-id` and `--agent-target-id`, both printed by `run-smoke.ts`. |
| `RUNBOOK.md` | One-time operator setup + how to run. |

## Fixture identity and deployed names

`run-smoke.ts` signs in as one dedicated Cognito user that an operator creates
by hand; no script here creates it. The user pool signs in by e-mail, so the
username is an e-mail address (the placeholder in RUNBOOK.md is on the reserved
`example.invalid` domain). The harness does not store the password: it reads
`SMOKE_FIXTURE_PASSWORD` from the environment and never writes or logs it. An
operator who has lost it resets it with `aws cognito-idp
admin-set-user-password --permanent` (RUNBOOK.md, setup step 1a, which gives a
command that keeps the password out of shell history and argv).

Creating the user is not enough. The token's organisation comes only from a
`UserOrgMembership` row in `SMOKE-RELEASE-FIXTURE-ORG` and its role only from a
Cognito group; the `custom:organization` and `custom:role` attributes are not
read for authorisation. A platform admin must call `assignUserRole` for the
fixture user with `role: "architect"` and that organisation (RUNBOOK.md, step
1b; `docs/TENANCY.md`), which writes the row and adds the group. Without it the
first AppSync call fails with `Organisation could not be determined for this
account`, and `env.ts` stops the run earlier than that: `cognitoAuth` refuses
an ID token that has no `custom:organization` claim.

The `architect` group is enough for everything the harness writes: the spec,
eval, release and promotion steps need `spec:approve`, `eval:author`,
`eval:approve`, `release:cut` and `release:promote`, all held by `architect`
and `admin`. The harness does not call `createProject` (`project:create`, held
only by `project_manager` and `admin`) or `createAgentConfig`, so the fixture
user does not need `project_manager` and keeps no privilege beyond `architect`.
`cognitoAuth` checks the token's groups against that table and stops with
`Missing role: <group>` before any AppSync call.

Two rows are created once by an operator (RUNBOOK.md, step 1d) and only read by
the harness (CIT-728): the project `SMOKE-RELEASE-FIXTURE-PROJECT` in the
fixture organisation, and the registry record of the agent
`smoke-release-fixture-agent`. The record must be `APPROVED` for
`cutAgentRelease`. A registry deployed without `registryAutoApproval=true`
leaves a new record `PENDING_APPROVAL` until an admin approves it, and the
harness never does. `arrange()` reads the project (`listProjects`) and the
record with its `registryStatus` (`listAgentConfigs`) first; when either is
missing or the record is not `APPROVED`, it stops before it writes anything,
names the row and points at step 1d. The cost is that `createProject` and
`createAgentConfig` are not smoked; the cut, the promotion and the dispatch
read still go through the real resolvers.

The stacks are `citadel-<stack>-<env>`. The three tables the harness touches
(`citadel-eval-runs-<env>`, `citadel-environment-release-pointers-<env>`,
`citadel-agent-releases-<env>`) are all in `citadel-backend-<env>` and have
fixed names. The harness reads no stack name, so there is nothing to configure
for that; only the table names and `AWS_REGION` come from the environment.

`SENTINEL_REGION` in `fixtures.ts` is the fixed `region` label in the
`cutAgentRelease` input. It is not used to choose where calls go (that is
`AWS_REGION`), so it does not have to match the deployment's region.

## Why every field is what it is

Every field this harness supplies to `cutAgentRelease` /
`promoteEnvironmentReleasePointer` was derived by reading the validation
in `release-resolver.ts` and `environment-release-pointer-resolver.ts`
directly (never guessed):

- `cutAgentRelease` needs, IN THIS ORDER: `release:cut` permission
  (the `architect` or `admin` Cognito group), a non-empty caller org
  (`extractOrgFromEvent`), an **APPROVED** registry record whose
  `customDescriptorContent.orgId` equals the caller's org and whose `recordId`
  equals `agentTargetId` (CIT-639; checked after the org check, before the
  status check), an **APPROVED**
  `ExecutionSpecification` whose project's owner resolves (via Cognito) to
  the caller's org, and a **COMPLETED** `EvalRun` whose `orgId` matches and
  whose `suiteVersion` matches its suite's current `version` — and that
  suite must also belong to the caller's org. `fixtures.ts`'s `arrange()`
  builds exactly this shape (requiring the operator-created project and
  approved record instead of creating them) and `assertArrangeInvariants()` re-checks every
  one of these predicates by reading the rows back through the API before
  `run-smoke.ts` ever calls `cutAgentRelease`.
  The registry assigns that `recordId` (the `agentId` that `createAgentConfig`
  is given is only a hint), so it is not the fixture agent's name. `arrange()`
  finds the operator-created record by name (`listAgentConfigs`) and returns the
  id the registry reports as both `registryRecordId` and `agentTargetId`. The
  eval suite, the seeded `EvalRun` (whose `agentTargetId` must also equal the
  release's), the cut and the pointer promotion all use that id.
  `backend/test/release-smoke-harness-record-id.test.ts` runs
  this code against an in-memory fake of AppSync and the real
  `cutAgentRelease`.
- `promoteEnvironmentReleasePointer` needs `release:promote` permission
  (same `architect`/`admin` grantee set), a non-empty caller org, and a
  target release that exists and belongs to that org — `run-smoke.ts`
  reads the current pointer first (to report the pre-promotion state) but
  never re-implements the optimistic-lock check itself; the store's
  `ConditionExpression` is the actual enforcement.
- `resolve_release` is a pure two-GetItem read
  (`EnvironmentReleasePointersTable` then `AgentReleasesTable`) that never
  raises; `assert_dispatch_resolves.py` asserts its `RESOLVED` outcome and
  the resolved `releaseId`, nothing more.

## Never references a shipped seed suite

`fixtures.ts` creates its **own** eval suite (`SMOKE-RELEASE-FIXTURE-SUITE`)
under a dedicated sentinel org (`SMOKE-RELEASE-FIXTURE-ORG`) and freezes
*that* suite before cutting a release against it. `markEvalSuiteReferenced`
(the permanent freeze — `references[]` never shrinks) only ever touches the
suite whose id this harness looked up or created, and that suite's name is
namespaced so it can never collide with, or be confused for, a shipped seed
suite. No shipped seed suite id, name, or org is ever referenced anywhere in
these files. Because the freeze is genuinely permanent, this is a one-way
door — which is exactly why the fixture suite must be, and is, one this
harness owns end to end rather than one that ships with the product.

## Why exactly one `AgentRelease` row can ever exist

`AgentReleasesTable` is content-addressed: `release-store.ts`'s
`putRelease` computes `releaseId = computeReleaseHash(constituents)` over
the release's constituents **only** (excluding volatile fields like
`createdAt`), then does a create-only conditional `Put` on
`attribute_not_exists(releaseId)`. `run-smoke.ts` supplies every
constituent — `agentConfig` (derived from the registry record's own
`customDescriptorContent`, which the operator creates with the same
literal marker payload, RUNBOOK.md step 1d), `promptVersions`, `modelConfigSnapshots`,
`toolConfigs`, `policySnapshot`, `execSpecId`/`execSpecVersion` (pinned to
the one APPROVED spec `arrange()` finds-or-creates), and `evalEvidence`
(pinned to the one COMPLETED run `arrange()` seeds deterministically) — as
fixed `SENTINEL_*` literals or as ids read back from the idempotently
arranged fixtures. None of these vary between runs once `arrange()` has
converged, so `computeReleaseHash` always produces the SAME `releaseId`,
and every rerun after the first hits the conditional Put's
already-exists branch and returns the existing row. **There is
structurally no way for this harness to produce a second
`AgentRelease` row**, short of deliberately changing one of the
`SENTINEL_*` constants in this directory.

`EnvironmentReleasePointersTable` is the one row that is *intentionally*
mutable (it is the cursor, not the audit record): every successful
promotion increments its `version` by exactly 1 via the
optimistic-lock `ConditionExpression`, and `run-smoke.ts` asserts that
increment explicitly. Re-running this harness therefore converges to
**exactly one pointer row** (keyed by
`(SENTINEL_ORG, <the agent's registry recordId>#DEV)`) whose `version` grows by 1
per run — bounded, monotonic growth of a single row's counter, not
row accumulation.

`EvalSuitesTable`/`EvalCasesTable`/`ExecutionSpecificationsTable` rows are
found-by-sentinel-name-if-present, so those stay at one row each too (see `fixtures.ts`'s module doc for why these ids
can't be pinned deterministically the way the release/eval-run ids can,
and how "create-if-absent" is implemented as "list, match by sentinel
name, create only if absent" instead).

## Never weakens the release-store choke point

Neither this harness nor its dependencies (`arbiter/governance/release_resolution.py`)
ever imports a write command against `AgentReleasesTable` or
`EnvironmentReleasePointersTable`. The only direct-DynamoDB write in this
directory is `fixtures.ts`'s seed of a `COMPLETED` `EvalRun` row into
`EVAL_RUNS_TABLE` — a table `cutAgentRelease` only ever `GetItem`s, and
which is not covered by `release-store-choke-point.guard.test.ts` (that
guard scopes to `AgentReleasesTable` specifically). Every read this
harness needs against the release/pointer tables goes through the API:
`cutAgentRelease`'s return value, `getCurrentEnvironmentReleasePointer`,
and — on the dispatch side — the existing read-only
`resolve_release` Python module, which is itself IAM-floored to
GetItem/Query only (see that module's own docstring). No table is read
directly where an API read would do, and the one direct read
(`assert_dispatch_resolves.py` calling `resolve_release`) mirrors the
exact call the real dispatch gate (`_check_release_gate` in
`arbiter/stepRunner/executor.py`) already makes in production — it is not
a new read path.

## Namespacing

Every string this harness creates carries a `SMOKE-RELEASE-FIXTURE`
marker, `SMOKE-RELEASE-FIXTURE-ORG`, or both — see `fixtures.ts`'s
`SENTINEL_*` constants. A table scan or console browse can distinguish
every row this harness ever writes from real tenant data at a glance.

## Dependency pinning note

`package.json` in this directory pins exact, package-manager-resolved
versions of `@aws-sdk/client-cognito-identity-provider`,
`@aws-sdk/client-dynamodb`, `@aws-sdk/lib-dynamodb`, `typescript`,
and `@types/node` — resolved via `npm install` against the
same `^`-ranges `backend/package.json` already depends on, then pinned
to the exact versions npm actually installed (never hand-typed from
memory). `dependency_check` reported zero known advisories for every one
of these exact versions at pin time. If you bump these here, re-run
`npm install` to resolve the new version and `npm audit` to confirm
zero vulnerabilities before pinning it.
