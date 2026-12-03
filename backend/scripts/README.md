# Backfill & Ops Scripts

One-off migration scripts for stamping missing attributes before
removing fallback code-paths. All scripts are **dry-run by default**.

## Region requirement

All scripts require an explicit AWS region — there is no silent default. Pass it one of three ways:

1. `--region <value>` CLI flag (highest precedence)
2. `AWS_REGION` environment variable
3. `AWS_DEFAULT_REGION` environment variable

If none of the above is set, the script exits with code 2 and a descriptive error.

## backfill-project-org

Stamps `organization` on project rows that lack it (or have it empty/null).

```bash
# Dry-run — see what would change
npx ts-node --project tsconfig.scripts.json scripts/backfill-project-org.ts \
  --org Default --table <projects-table>

# Apply
npx ts-node --project tsconfig.scripts.json scripts/backfill-project-org.ts \
  --org Default --table <projects-table> --apply
```

Flags: `--org` (required), `--table` (required), `--apply`, `--dry-run` (default).

## backfill-record-org

Stamps `orgId` on agents/tools projection rows and DRAFT registry records.

By default only considers rows with a `citadelKind` attribute (projection rows).
Keys starting `decision#` (bookkeeping, not records) and rows with
orgId `'All Organizations'` are **always** skipped.

**Dual-key cache twin resolution** (PR #369): an agent/tool may have two
rows — one keyed by a recordId (UUID) and one keyed by its display name
(`agentId == name`). For each candidate, the script looks up the twin row;
if the twin carries a non-absent `orgId`, the candidate inherits that value
(including `'All Organizations'`). Otherwise the `--org` flag value is stamped.
Dry-run output includes the resolved `orgId` and its source (`twin` | `flag`)
for each candidate.

```bash
# Dry-run
npx ts-node --project tsconfig.scripts.json scripts/backfill-record-org.ts \
  --org Default --registry-id <id> --table-agents <table> --table-tools <table>

# Also consider rows lacking citadelKind
npx ts-node --project tsconfig.scripts.json scripts/backfill-record-org.ts \
  --org Default --registry-id <id> --table-agents <table> --table-tools <table> \
  --include-unkinded

# Apply
npx ts-node --project tsconfig.scripts.json scripts/backfill-record-org.ts \
  --org Default --registry-id <id> --table-agents <table> --table-tools <table> \
  --include-unkinded --apply
```

Flags: `--org` (required), `--registry-id` (required), `--table-agents` (required),
`--table-tools` (required), `--apply`, `--dry-run` (default), `--include-unkinded`
(also consider rows lacking `citadelKind` whose orgId is absent — `decision#` keys
and orgId `'All Organizations'` rows are never touched).

## backfill-app-record-identity

Owner-run, one-off. Stamps top-level `orgId` and `createdBy` on existing app
registry records so the strict reconciler (`reconcile-apps-meta.ts`), which takes
identity only from those server-stamped fields, can mirror them (decision
12fac259, option A). Apps created since `createApp`/intake started stamping the
fields are skipped.

Candidates are records with top-level `citadelKind: "app"` and neither
top-level `orgId` nor `createdBy`. A candidate is stamped only when its
manifest `orgId`/`createdBy` are present and equal the AppsTable `#META` row's.
Otherwise it is **refused** (nothing written; the log shows the appId and a
reason code, never the org or user values): a top-level `origin`, `invocation`
or `governanceAttestation` marker; one of the two top-level fields present, or
top-level values that differ from the manifest; manifest identity missing; no
`#META` row; `#META` differing from the manifest; or the record or `#META` row
changing between the scan and the write. Every other descriptor field is
preserved. The planned set (appId, orgId, createdBy, registryStatus) is printed
before any write, and the record and `#META` row are re-read and compared right
before each write.

**Only DRAFT apps are stamped.** The registry can demote a non-DRAFT record to
DRAFT on a content edit, and there is no status-preserving write path. As in
`backfill-citadel-kind.ts` (reports non-DRAFT records, does not rewrite them) and
`backfill-record-org.ts` (writes registry records only when DRAFT), a non-DRAFT
app (or one with no status) is refused with reason `non-draft-status`: it is
listed in the plan with its `registryStatus`, counted as refused (exit code 1),
and left untouched. A record that leaves DRAFT between the scan and the write is
refused as `changed-since-plan`. Such apps need their identity fields set by
another route. A write that still changes a record's status is logged as
`STATUS-CHANGED`.

```bash
# Dry-run (default): prints the planned set and counts, writes nothing
npx ts-node --project tsconfig.scripts.json scripts/backfill-app-record-identity.ts \
  --registry-id <id> --apps-table <table> --region <region>

# Apply
npx ts-node --project tsconfig.scripts.json scripts/backfill-app-record-identity.ts \
  --registry-id <id> --apps-table <table> --region <region> --apply
```

Flags: `--registry-id` (required), `--apps-table` (required), `--region` (or
`AWS_REGION`), `--apply`, `--dry-run` (default), `--delay-ms` (default 250,
between registry and DynamoDB calls). Exit code 1 when any record was refused or
any error occurred. Re-running is safe: stamped records are skipped.

## sweep-kind-mismatches

Owner-run (CIT-544, CIT-517). The registry stores apps and agents under one
`agent` resource type, and two writers ignored the kind. This script removes the
rows they left behind. The code fixes that stop new rows (the fabricator no
longer writes `#META` rows, `registry-sync` projects only agent records, and
`listApps` filters on the kind) must be deployed first.

Two sweeps, selected with `--target` (default `all`):

- `apps-meta`: apps-table `#META` rows (`sortId = METADATA`) whose registry
  record is **not an app**. `listApps` reads only these rows, so each one shows
  an agent in Agent Apps.
- `agents`: agents-table rows whose registry record **is an app** (an app
  projected into the agent catalogue). Rows keyed by name are matched through
  `registryRecordId` or `_canonicalRecordId`.

The kind of a registry record is its explicit `citadelKind`, else the shape
inference in `citadel-kind.ts`. A hybrid record (an agent that also holds
`agentBindings`, or carries a stray top-level `appId`) reads as an app unless it
is stamped `citadelKind: "agent"`. Stamp such a record first if its rows must not
be touched; the dry run shows `registryKind` and the reason for every target.

A row is a target only when its registry record was read and its kind puts it in
the wrong table. A row with no registry record (legacy rows, deleted records) is
counted as `no-registry-record` and is never deleted, so a failed or partial
registry read can only shrink the plan.

```bash
# Dry run (default): prints each target (table, key, name, registry kind,
# reason) and the counts. Nothing is written.
npx ts-node --project tsconfig.scripts.json scripts/sweep-kind-mismatches.ts \
  --registry-id <id> --apps-table <apps-table> --agents-table <agents-table> \
  --region <region>

# Apply: --backup-dir is required
npx ts-node --project tsconfig.scripts.json scripts/sweep-kind-mismatches.ts \
  --registry-id <id> --apps-table <apps-table> --agents-table <agents-table> \
  --region <region> --apply --backup-dir ~/citadel-sweep-backups
```

Flags: `--registry-id`, `--apps-table` and `--agents-table` (the table for a sweep
that is not selected may be omitted), `--region` (or `AWS_REGION`), `--target
all|apps-meta|agents`, `--delay-ms` (default 250, between registry reads),
`--dry-run` (default), `--apply` (needs `--backup-dir`).

With `--apply`, each target row is written to
`<backup-dir>/sweep-<UTC stamp>/<table>__<key>__<n>.json` (never overwriting an
existing file, mode 0600) **before** it is deleted. The JSON holds the table, key,
registry kind, reason, time and the whole row, so a row can be put back with a
`PutItem`. A row whose backup fails is not deleted. The delete is conditional:
`sortId = :meta` for an apps-table row, the row's `state` for an agents-table
row. A row that changed since the scan is skipped and counted as
`changed-since-scan`. Re-running is safe: the second run finds nothing. Exit
code 1 when any registry read, backup or delete failed.

Suggested order: dry run, read the target list, apply `--target apps-meta`, then
`--target agents`, then run `reconcile-apps-meta.ts --dry-run` and check that the
`orphan` count fell.

## scan-cross-org-agent-bindings

Read-only scan (CIT-486 follow-up). There is no `--apply`, and the script
imports no write command. It lists app agent bindings that point at an agent
outside the app's organisation, which the bind-time guard
(`assertAgentBindableToApp`) did not check for bindings made before it shipped.
`publishApp` now re-checks every binding, so a listed app cannot publish until
the binding is fixed.

```bash
npx ts-node --project tsconfig.scripts.json scripts/scan-cross-org-agent-bindings.ts \
  --registry-id <id> --agents-table <legacy-agents-table>
```

Flags: `--registry-id` (required), `--agents-table` (optional legacy agents
table; without it, bindings to legacy agents are reported as `unresolved`),
`--region`, `--delay-ms` (default 250).

Output is a count per class plus one `appId=... agentId=... <reason>` line per
finding. Organisation values are never printed. Classes: `ok`, `cross-org`,
`agent-no-org`, `not-agent`, `ambiguous`, `legacy-cross-org`, `legacy-no-org`,
`unresolved`, `app-org-unknown`. The exit code is 1 only when a registry read
failed; findings alone exit 0.

## resync-datastore-roles

Re-issues the scoped IAM inline policy for each S3 datastore's `citadel-ds-{id}` role **and** backfills Citadel ownership tags on the S3 buckets. After the S3 adapter's `requiredPolicies` was tightened to scope `DeleteBucket`/`DeleteObject` to the specific bucket ARN (instead of `*`), existing roles still carry the old wildcard grants. Additionally, the new tag-based adoption guard requires `citadel:dataStoreId` + `citadel:orgId` tags on every bucket — existing buckets created before the guard have none.

**Policy resync:** calls `PolicyManager.ensureRole` (IAM `PutRolePolicy` upsert) for each connected S3 row.

**Tag backfill:** reads each bucket's tags via `GetBucketTagging`. If the required Citadel tags are absent and the DynamoDB row proves ownership, applies `ManagedBy=citadel`, `citadel:dataStoreId`, and `citadel:orgId` via `PutBucketTagging`, merging with any pre-existing tags (never dropping foreign tags). If tags exist with a **different** `dataStoreId`/`orgId`, prints CONFLICT and skips (never overwrites).

```bash
# Dry-run — shows current vs proposed policy per role + tag actions
npx ts-node --project tsconfig.scripts.json scripts/resync-datastore-roles.ts \
  --table <datastores-table>

# Apply — re-issues inline policy + tags buckets (idempotent)
npx ts-node --project tsconfig.scripts.json scripts/resync-datastore-roles.ts \
  --table <datastores-table> --apply
```

Flags: `--table` (required), `--apply`, `--dry-run` (default). Idempotent.

## reconcile-seeded-rows

Collapses twin DDB rows for seeded agents into a canonical recordId-keyed
row + thin name-keyed pointer, copies S3 modules to scoped keys, and
rewrites seeded blueprint definitions to reference agents by recordId
instead of friendly name. Fixes orgId `'Default'` → `'All Organizations'`
on agent rows and `'Default'` → `'system'` on seeded blueprint rows only
(user-created blueprints are never touched by the org rewrite).

The seeded blueprint set is imported from `seed-blueprints` via
`SEEDED_BLUEPRINT_IDS` — this is the single source of truth for which
workflow IDs are seeded.

Seeded agents are identified by `createdBy = 'seedConfig'` on the
recordId-keyed row.

```bash
# Dry-run — see what would change
npx ts-node --project tsconfig.scripts.json scripts/reconcile-seeded-rows.ts \
  --table <AGENT_CONFIG_TABLE> --workflows-table <WORKFLOWS_TABLE> \
  --bucket <AGENT_BUCKET_NAME>

# Apply (idempotent — safe to re-run)
npx ts-node --project tsconfig.scripts.json scripts/reconcile-seeded-rows.ts \
  --table <AGENT_CONFIG_TABLE> --workflows-table <WORKFLOWS_TABLE> \
  --bucket <AGENT_BUCKET_NAME> --apply
```

### Reverting non-seeded blueprint orgId

If the previous (buggy) version of this script already ran and rewrote
user-created blueprint orgId values from `'Default'` to `'system'`, use
`--revert-nonseeded-org` to undo the damage. This sets orgId back to the
specified value for every blueprint that is NOT in the seeded set and whose
orgId is currently `'system'`.

```bash
# Dry-run first — see which rows would revert
npx ts-node --project tsconfig.scripts.json scripts/reconcile-seeded-rows.ts \
  --table <AGENT_CONFIG_TABLE> --workflows-table <WORKFLOWS_TABLE> \
  --bucket <AGENT_BUCKET_NAME> \
  --revert-nonseeded-org Default

# Apply the revert (idempotent)
npx ts-node --project tsconfig.scripts.json scripts/reconcile-seeded-rows.ts \
  --table <AGENT_CONFIG_TABLE> --workflows-table <WORKFLOWS_TABLE> \
  --bucket <AGENT_BUCKET_NAME> \
  --revert-nonseeded-org Default --apply
```

Flags: `--table` (required), `--workflows-table` (required), `--bucket`
(required), `--apply`, `--dry-run` (default), `--org-sentinel` (default
`'All Organizations'`), `--names` (comma-separated, restricts to listed agents),
`--revert-nonseeded-org <org>` (revert non-seeded blueprints with orgId
`'system'` to the given org; dry-run default; idempotent).

## reconcile-legacy-rows --delete-placeholder-copies (CIT-288)

Identifies and optionally deletes non-blueprint DRAFT workflow copies whose definition still contains nodes with `agentId` starting `placeholder-`. These are intermediate copies created during the fabrication flow that were never finalised — the placeholder agent IDs were never replaced with real agent IDs.

Selection criteria (all must hold):

- `isBlueprint` is NOT `'true'` (copies, not source blueprints)
- `status` is `'DRAFT'`
- At least one node in the parsed `definition` has an `agentId` starting `placeholder-`
- No execution references exist in the executions table (via WorkflowIndex GSI)

Exclusions:

- **Blueprints** (`isBlueprint = 'true'`) are never touched
- **PUBLISHED** rows are never touched
- **Bound workflows** (workflow has an `appId` attribute set, or appears in any app's `workflowIds` array) are reported as `BOUND, SKIPPED`

```bash
# Dry-run — list candidates
npx ts-node --project tsconfig.scripts.json scripts/reconcile-legacy-rows.ts \
  --delete-placeholder-copies \
  --table-workflows citadel-workflows-dev \
  --table-executions citadel-executions-dev \
  [--table-apps citadel-apps-dev] \
  --region us-west-2

# Apply — delete eligible rows
npx ts-node --project tsconfig.scripts.json scripts/reconcile-legacy-rows.ts \
  --delete-placeholder-copies \
  --table-workflows citadel-workflows-dev \
  --table-executions citadel-executions-dev \
  [--table-apps citadel-apps-dev] \
  --region us-west-2 \
  --apply
```

Flags: `--delete-placeholder-copies` (required), `--table-workflows` (required),
`--table-executions` (required), `--table-apps` (optional — enables app-bound
detection via `workflowIds`), `--apply`, `--dry-run` (default). Idempotent.

## reconcile-legacy-rows --delete-untitled-drafts

Identifies and optionally deletes non-blueprint DRAFT workflows whose name starts with a configurable prefix (default `Untitled Workflow`), that have never been executed and are not bound to any app. These are leftover draft workflows created during exploratory canvas sessions that were abandoned without being named, executed, or published.

Selection criteria (all must hold):

- `isBlueprint` is NOT `'true'`
- `status` is `'DRAFT'`
- `name` starts with the `--name-prefix` string (default `Untitled Workflow`)
- Older than `--min-age-hours` (default 24)
- No execution references exist in the executions table (via WorkflowIndex GSI)
- Not bound to any app (neither via `appId` attribute nor via any app's `workflowIds` array)

Exclusions:

- **Blueprints** (`isBlueprint = 'true'`) are never touched
- **PUBLISHED** rows are never touched
- **Executed** workflows (any row in the executions table referencing the workflowId) are never touched
- **Bound** workflows (appId attribute set, or listed in an app's workflowIds) are silently skipped
- **Recent** rows (younger than `--min-age-hours`) are skipped

Dry-run output lists each candidate with workflowId, name, createdAt, and nodeCount.

```bash
# Dry-run — list candidates
npx ts-node --project tsconfig.scripts.json scripts/reconcile-legacy-rows.ts \
  --delete-untitled-drafts \
  --table-workflows citadel-workflows-dev \
  --table-executions citadel-executions-dev \
  [--table-apps citadel-apps-dev] \
  --region us-west-2

# Apply — delete eligible rows
npx ts-node --project tsconfig.scripts.json scripts/reconcile-legacy-rows.ts \
  --delete-untitled-drafts \
  --table-workflows citadel-workflows-dev \
  --table-executions citadel-executions-dev \
  [--table-apps citadel-apps-dev] \
  --region us-west-2 \
  --apply

# Custom name prefix and age threshold
npx ts-node --project tsconfig.scripts.json scripts/reconcile-legacy-rows.ts \
  --delete-untitled-drafts \
  --table-workflows citadel-workflows-dev \
  --table-executions citadel-executions-dev \
  --name-prefix "Draft-" \
  --min-age-hours 48 \
  --region us-west-2
```

Flags: `--delete-untitled-drafts` (required), `--table-workflows` (required), `--table-executions` (required), `--table-apps` (optional — enables app-bound detection via `workflowIds`), `--name-prefix` (optional, default `Untitled Workflow`), `--min-age-hours` (optional, default 24), `--apply`, `--dry-run` (default). Idempotent.

## reconcile-legacy-rows --reconcile-bindings (CIT-286)

Reports and optionally repairs mismatches between the two sides of the app↔workflow binding: `workflow.appId` (scalar on the workflows table) and `workflowIds` (list on the apps table).

Detected mismatch classes:

- **Orphan appId** — `workflow.appId` points at an app that doesn't exist (deleted app, incomplete cleanup). `--apply` clears the `appId` attribute from the workflow.
- **Missing from list** — `workflow.appId = X` but app X's `workflowIds` doesn't include the workflow. `--apply` appends the workflowId to the app's `workflowIds` list.
- **Dangling entry** — An app's `workflowIds` contains a workflowId for a workflow that no longer exists. `--apply` removes the entry from the app's list.
- **Cross-ref mismatch** — App A's `workflowIds` lists workflow W, but `W.appId` points at a different app B. `workflow.appId` is authoritative: `--apply` removes W from app A's `workflowIds` list (app B's list is unchanged).

```bash
# Dry-run — report mismatches
AWS_REGION=<region> npx ts-node --project tsconfig.scripts.json scripts/reconcile-legacy-rows.ts \
  --reconcile-bindings \
  --table-workflows <workflows-table> \
  --table-apps <apps-table>

# Apply — fix mismatches
AWS_REGION=<region> npx ts-node --project tsconfig.scripts.json scripts/reconcile-legacy-rows.ts \
  --reconcile-bindings \
  --table-workflows <workflows-table> \
  --table-apps <apps-table> \
  --apply
```

Flags: `--reconcile-bindings` (required), `--table-workflows` (required), `--table-apps` (required), `--apply`, `--dry-run` (default). Idempotent.
