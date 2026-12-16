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

Candidates are records with top-level `citadelKind: "app"` that lack top-level
`orgId`, `createdBy` or both. A candidate is stamped only when its manifest
`orgId`/`createdBy` are present and agree with the AppsTable `#META` row's (and
with the organisations table, see below). Otherwise it is **refused** (nothing
written; the log shows the appId, a reason code and a fixed description, never
the org or user values): a top-level `origin`, `invocation` or
`governanceAttestation` marker; a present top-level field that differs from the
manifest; manifest identity missing; no `#META` row; `#META` differing from the
manifest; an organisation that is not in the table or matches two names; or the
record or `#META` row changing between the scan and the write. Every other
descriptor field is preserved. The plan per app (what is written, or why it is
refused) is printed before any write, and the record and `#META` row are re-read
and the plan recomputed right before each write; any difference is refused as
`changed-since-plan`.

**Organisation names and letter case.** Records and `#META` rows carry the
organisation _name_ in `orgId` (decision 228b3cc8). Apps from before the
server-side stamping can carry it in another case (manifest `default`, `#META`
`Default`). An organisation difference that is only letter case counts as equal,
and the stamped value is the canonical name from the organisations table
(`--organizations-table` or `ORGANIZATIONS_TABLE`). The table is read (strongly
consistent) and matched by the shared tombstone-aware matcher in
`src/utils/org-identity.ts`, the one the resolvers use (CIT-603): organisations
are compared by canonical id, and a name whose `NAME#` row is a tombstone belongs
to a deleted organisation, so it is refused (`organisation-not-found`) instead of
being mapped onto a live organisation that differs only by case. A `#META` name
that differs from the manifest's by case must denote the same live organisation,
otherwise `meta-differs-from-manifest`. The
reconciler compares the top-level `orgId` with `manifest.orgId` by exact string,
so for such an app the same write also sets `manifest.orgId` to the canonical
name (the plan line shows `manifestOrgId=default->Default`); every other manifest
field is kept. Without the table, only exactly equal values are accepted and a
case-only difference is refused (`organisations-table-required`). A difference of
more than letter case (for example `default-org` against `Default`) is a real
conflict: refused with `meta-differs-from-manifest` (or
`top-level-differs-from-manifest`), and it needs an owner decision. `createdBy`
is always compared exactly.

**Partial identity.** When exactly one top-level field is present, only the
missing one is written (`writes=createdBy` in the plan). The present field is
never rewritten and must equal the manifest's value (the organisation: the
canonical name), otherwise the app is refused.

**Approval.** The registry can demote a non-DRAFT record to DRAFT on a content
edit, and there is no status-preserving write path. Without `--restore-approval`
a non-DRAFT app (or one with no status) is refused with `non-draft-status`: it is
listed in the plan with its `registryStatus`, counted as refused (exit code 1)
and left untouched. A write that still changes a DRAFT app's status is logged as
`STATUS-CHANGED`.

With `--restore-approval`, an **APPROVED** app is written and then re-approved,
the same way `backfill-shared-org-marker.ts --restore-approval` does it: update,
then (when the registry demoted it) `submitForApproval`, then decide APPROVED
when still `PENDING_APPROVAL`, then a re-read that must show APPROVED, with the
`--delay-ms` pacing between the calls. The decision reason records the prior
APPROVED status. `PENDING_APPROVAL`, `REJECTED`, `DEPRECATED` and unknown
statuses stay refused. A restoration that does not end APPROVED is counted as
`needs-reapproval` (exit code 1) and logged by appId. Every `--apply
--restore-approval` run writes an evidence file (`--evidence-out`, default
`./backfill-app-record-identity.evidence.json`, gitignored) that lists those
apps as `{ id, kind, priorStatus: "APPROVED" }`. A stamped record is skipped by a
re-run, so the retry is a separate run:
`--restore-from-evidence <file>` does not scan. For each entry with
`priorStatus` APPROVED it checks that the record is an app with both top-level
fields stamped and no import marker, then runs submit and decide for a DRAFT
record (decide only for `PENDING_APPROVAL`). An already APPROVED app is a no-op;
any other status is refused. Dry-run by default.

```bash
# Dry-run (default): prints the plan per app and counts, writes nothing
npx ts-node --project tsconfig.scripts.json scripts/backfill-app-record-identity.ts \
  --registry-id <id> --apps-table <table> --organizations-table <table> \
  --region <region> --restore-approval

# Apply
npx ts-node --project tsconfig.scripts.json scripts/backfill-app-record-identity.ts \
  --registry-id <id> --apps-table <table> --organizations-table <table> \
  --region <region> --restore-approval --apply

# Retry the approvals a run left outstanding
npx ts-node --project tsconfig.scripts.json scripts/backfill-app-record-identity.ts \
  --registry-id <id> --region <region> \
  --restore-from-evidence ./backfill-app-record-identity.evidence.json --apply
```

Flags: `--registry-id` (required), `--apps-table` (required unless
`--restore-from-evidence`), `--organizations-table` (or `ORGANIZATIONS_TABLE`),
`--region` (or `AWS_REGION`), `--apply`, `--dry-run` (default),
`--restore-approval`, `--evidence-out`, `--restore-from-evidence`, `--delay-ms`
(default 250, between registry and DynamoDB calls). The organisations table is
read once at the start (a Scan of a table that holds one row per organisation
plus its name reservations); a table that cannot be read stops the run before any
write. Exit code 1 when any record was refused, any approval is outstanding or
any error occurred. Re-running is safe: stamped records are skipped.

## backfill-worker-state-ttl

Gives tracking rows in `citadel-worker-state-<env>` that have no `ttl` one (`now + 7 days`, the lifetime the supervisor gives a new row), so the supervisor watchdog's Scan reads a TTL-bounded table (CIT-656, [ADR 0004](../../docs/adr/0004-watchdog-tracking-table-scan.md)). The update is conditional on the row existing and still having no `ttl`; a row that has a `ttl` is never touched. Dry run is the default; `--environment` and a region are required. Procedure and expected output: [RUNBOOKS.md](../../docs/RUNBOOKS.md#worker-state-ttl-backfill).

```bash
npm run backfill:worker-state-ttl -- --environment <env> --region <region>          # dry run
npm run backfill:worker-state-ttl -- --environment <env> --region <region> --apply
```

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
`--organisations-table` (optional; without it, ids that differ only by letter
case, such as `default` and `Default`, are reported as `cross-org`; with it they
count as one organisation when the table proves it, as the bind guard does; the
name of a deleted organisation never counts as one, so it stays `cross-org`),
`--region`, `--delay-ms` (default 250).

Output is a count per class plus one `appId=... agentId=... <reason>` line per
finding. Organisation values are never printed. Classes: `ok`, `cross-org`,
`agent-no-org`, `not-agent`, `ambiguous`, `legacy-cross-org`, `legacy-no-org`,
`unresolved`, `app-org-unknown`. The exit code is 1 only when a registry read
failed; findings alone exit 0.

## scan-integration-types

Read-only scan (CIT-574). There is no `--apply`, and the script imports no
write command. It lists integrations-table rows whose `integrationType` is not a
key of `BACKEND_CONNECTOR_REGISTRY`: the rows of the removed `SHAREPOINT`,
`SALESFORCE` and `GITHUB` types, and rows with no type. Run it before deploying
the schema change that removed those enum values.

```bash
npm run integrations:scan-types -- --env <env> --region <region>
npm run integrations:scan-types -- --table <table-name> --region <region>
```

Flags: `--env` or `--table` (one is required), `--region` (see Region
requirement). Without `--table` the table name comes from the
`citadel-backend-<env>` stack output whose key contains `IntegrationsTable`,
else the fixed name `citadel-integrations-<env>`. Permissions:
`dynamodb:Scan` on the table and `cloudformation:DescribeStacks` on the stack.

Output is one `[FINDING] integrationId=... type=... organisation=...` line per
row and a count by type; credentials, configuration and secret ARNs are never
printed. Exit code 1 when any row has an unknown type, else 0.

## count-release-gate-refusals

Read-only count (CIT-732). There is no `--apply`, and the script imports no
write command. It lists the agents a `strict` release gate would refuse: rows
whose `createdAt` is at or after the `/citadel/governance/effective_at/<env>`
cutoff, or missing, with no release pointer for their organisation and the
environment (docs/RELEASE_RUNBOOK.md section 11). A seeded platform agent
(`orgId` = `All Organizations`) is looked up under that scope. Thin name-keyed
rows (`_canonicalRecordId`) are skipped. Run it before flipping the gate to
`strict`.

```bash
npm run release-gate:count-refusals -- --env <env> --region <region>
```

Flags: `--env` (required), `--agents-table` and `--pointers-table` (override
`citadel-agents-<env>` and `citadel-environment-release-pointers-<env>`),
`--region` (see Region requirement). Permissions: `ssm:GetParameter`,
`dynamodb:Scan` on the agents table, `dynamodb:GetItem` on the pointers table.

Output is one `[FINDING] agentId=... name=... organisation=... createdAt=...`
line per agent and a summary. The deployment cutoff is used; an
organisation-specific cutoff override is not covered. When the cutoff is absent,
empty, `__EMPTY__` or not an ISO-8601 timestamp, the gate grandfathers nobody
under `shadow` or `strict`, so the script grandfathers no row either and prints
`cutoff unusable (<value>)`. Exit code 1 only when a read failed.

## report-projects-without-assessment

Read-only report (CIT-735). There is no `--apply`, and the script imports no
write command. It counts, per organisation, the Projects whose design assessment
is not completed (no row, or a row without `completedAt`), the condition the C3
phase gate checks. Complete each one in the UI (Project page, **Complete design
assessment**).

```bash
npm run report:projects-without-assessment -- --env <env> --region <region> [--verbose]
npm run report:projects-without-assessment -- --projects-table <t> --assessments-table <t> --region <region>
```

`--env` derives `citadel-projects-<env>` and
`citadel-agent-design-assessments-<env>`; an explicit table flag wins.
Permissions: `dynamodb:Scan` on both tables. Output is
`organisation=... without=<n> of=<total>` per organisation (a Project with no
`organization` is listed under `(no organisation)`), and `--verbose` adds
`projectId=...` lines. Exit code 1 only when the report failed.

## report-registry-status-drift

Read-only report (CIT-780). There is no `--apply`, and the script imports no
write command. It scans the agents table and, for each row that has a registry
record, compares the row's `registryStatus` with the status the registry holds
(`GetRegistryRecord`, one call at a time). A row behind the registry is one the
old same-second stale-event guard left on an earlier status, for example
`PENDING_APPROVAL` after the approval.

```bash
npm run report:registry-status-drift -- --table <agents table> --registry-id <id> --region <region>
```

Permissions: `dynamodb:Scan` on the table and `GetRegistryRecord` on the
registry. Output is `agentId=<id> row=<status> registry=<status>` per row
behind and a summary (rows checked, legacy rows skipped, records not in the
registry, lookup errors). A row keyed by the record id is repaired, one record
at a time, by the owner-run `backfill-list-projection.ts --record-id <id>`
(next section); do not repair it with the whole-table `--apply`. A row keyed by
the agent name is repaired by the owner-run `reconcile-approval-cache.ts
--apply`, which copies the approval fields from the record-id row, so run it
after that row is current. Any later registry event for the record also
repairs both rows. Exit code 1 only when a lookup failed.

## backfill-list-projection --record-id (CIT-806)

Repairs the agents-table row of ONE agent record that lags the registry, the
way `registry-sync` would have if its event had not been dropped. It calls
`registry-sync`'s `handleGaUpsert`, an UpdateItem merge that sets the status,
state, `lastRegistryEventAt` and `registryRecordUpdatedAt` and never removes
`codeKey` or `codeSha256`, the code binding the worker reads from this row.

Do not use the whole-table `backfill-list-projection.ts --apply` for this. It
replaces each row (except a seeder-owned one) with a PutItem built from the
registry record. That item carries no `codeKey`, `codeSha256` or
`lastRegistryEventAt`, so a bound agent loses its binding and the worker
refuses it until a later registry event writes the row again.

```bash
# dry run (the default): reads the record and the row, writes nothing
npx ts-node --project tsconfig.scripts.json scripts/backfill-list-projection.ts \
  --registry-id <id> --table-agents <agents table> --record-id <recordId> --region <region>
# the same, writing the one row
npx ts-node --project tsconfig.scripts.json scripts/backfill-list-projection.ts \
  --registry-id <id> --table-agents <agents table> --record-id <recordId> --region <region> --apply
```

`--record-id` takes exactly one registry record id (12 letters or digits). A
missing value, a second `--record-id`, a list, a wildcard, a name, and a
combination with `--limit` or `--seeded-names` are refused. The run refuses,
before any write, a record that is not in the registry, is not an agent record,
or whose row is seeder-owned (a `createdBy=seedConfig` row, or one a seeder
pointer row names). `--table-tools` is not needed and no tools row is touched.

Before `--apply`, save the row (`aws dynamodb get-item` on the agents table with
key `agentId`); putting that document back undoes the repair. The dry run prints
the status fields it would change and the names of the other attributes it
sets. After `--apply` the script reads the row back and exits 1 if the row
still holds another status or lost its code binding. Run
`report:registry-status-drift` afterwards to confirm no row is behind. A row
keyed by the agent name, if one exists, is repaired by
`reconcile-approval-cache.ts`. Permissions: read on the registry record, and
`dynamodb:GetItem` and `dynamodb:UpdateItem` on the agents table.

## scan-trusted-account-entries

Read-only scan (CIT-651). There is no `--apply`, and the script imports no write command. The per-organisation cross-account allowlist used to hold whole accounts (`trustedCrossAccountIds`) and now exempts exact role ARNs (`trustedCrossAccountRoleArns`); a stored account entry exempts nothing, so roles in a previously listed account are inspected again at deploy, and under strict an unsafe one is refused until it is fixed or registered by ARN. The scan lists, for each organisation that still stores account entries, those accounts and the cross-account role ARNs its data stores (`config.crossAccountRoleArn` only; the guard never decides on a data store's analysis role) and imported agents (`invocation.roleArn`, `invocation.analysisRoleArn`) use in them, so an administrator can register them in Team, Manage Organizations, Trusted Roles. Run it before the deploy that carries CIT-651, and keep its output: registering needs the new mutation or panel, which exist only after that deploy, and under strict a data store whose `crossAccountRoleArn` is in a previously listed account is refused from the deploy until it is registered (see `docs/DATASTORES_INTEGRATIONS.md`).

```bash
npm run organizations:scan-trusted-accounts -- --env <env> --registry-id <id> --region <region>
npm run organizations:scan-trusted-accounts -- --organisations-table <t> --datastores-table <t> --registry-id <id> --region <region>
```

Flags: `--env` derives `citadel-organisations-<env>` and `citadel-datastores-<env>`, and an explicit `--organisations-table` or `--datastores-table` wins; `--registry-id` (required, the agent registry); `--delay-ms` (default 250, between registry reads); `--region` (see Region requirement). Permissions: `dynamodb:Scan` on the two tables and the registry read permissions of `scan-cross-org-agent-bindings`. Output is one `[ORG]` line per organisation with stored account entries, one `[ACCOUNT]` line per stored account, one `[REGISTER]` (or `[REGISTERED]`, when that ARN is already on the list) line per role ARN with the resources that use it, and `[NO-ROLE-IN-USE]` for an account in which nothing uses a role. It prints organisation names, account ids and role ARNs, which an administrator needs to re-enter them, and no credential, external id, secret ARN or other configuration. A discovery role is typed in at import time and is not stored, so the scan cannot list it. Exit code 1 only when a registry read failed; findings alone exit 0.

## scan-s3-datastore-tags

Read-only scan (CIT-624). There is no `--apply`, and the script imports no write command. It lists the `citadel-*` buckets in the region, reads their tags and the S3 rows of the datastores table, and reports buckets whose `citadel:dataStoreId` / `citadel:orgId` tags do not match the datastore record, and platform buckets (CDK tags `Project=Citadel`, `ManagedBy=cdk`) that carry `citadel:dataStoreId`. Run it once per environment, us-east-1 first.

```bash
npm run datastores:scan-s3-tags -- --env <env> --region <region>
npm run datastores:scan-s3-tags -- --table <datastores-table> --region <region>
```

Flags: `--table`, or `--env` for the fixed name `citadel-datastores-<env>`; `--bucket-prefix` (default `citadel-`); `--region` (see Region requirement). Permissions: `s3:ListAllMyBuckets`, `s3:GetBucketTagging`, `dynamodb:Scan`. Output is one `[FINDING] <reason> bucket=<name> dataStoreId=<id>` line per finding and a count per reason; organisation and tag values are never printed. Exit code 1 on any finding or read error. Triage steps are in [docs/RUNBOOKS.md](../../docs/RUNBOOKS.md#s3-datastore-bucket-tag-scan).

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

## backfill-datastore-read-twins

Makes the read-only twin role `citadel-ds-ro-{id}` (`s3:GetObject` on the store's bucket, nothing else) of each connected S3 data store that has none (CIT-787, part 2). The `cap-docparse` broker reads documents through it ([docs/DOCUMENT_BROKER.md](../../docs/DOCUMENT_BROKER.md#how-the-object-is-read)). The data store resolver makes the twin of a store created or connected after the resolver is deployed; this script covers the stores that already exist.

It creates missing twins, writes the policy again when a twin names another bucket, **reports** a twin whose trust is not `[resolver role, broker role]` and changes nothing about it, and **lists** twin roles that no connected S3 store names (orphans). It never deletes a role and never changes the trust of an existing one. A store with a `crossAccountRoleArn`, or a bucket name that is not a plain bucket name, is skipped.

```bash
# Dry run: reads the table and IAM, writes nothing
npx ts-node --project tsconfig.scripts.json scripts/backfill-datastore-read-twins.ts \
  --table <datastores-table> \
  --resolver-role-arn <role arn of the datastore resolver function> \
  --broker-role-arn <role arn of the citadel-cap-docparse function>

# One store first, then all
PERMISSIONS_BOUNDARY_ARN_DATASTORE=<citadel-boundary-ds-env policy arn> \
  npx ts-node --project tsconfig.scripts.json scripts/backfill-datastore-read-twins.ts \
  --table <datastores-table> --resolver-role-arn <arn> --broker-role-arn <arn> \
  --data-store-id <id> --apply
```

Flags: `--table`, `--resolver-role-arn`, `--broker-role-arn` (all required; both roles must be roles of the account and not `citadel-agent-*`), `--data-store-id` (one store; no orphan listing), `--apply`, `--dry-run` (default). `--apply` needs `PERMISSIONS_BOUNDARY_ARN_DATASTORE`. The operator running it is not put in any trust policy: the trusted principals are exactly the two roles named. Idempotent: a second run finds every twin as it should be and changes nothing. Exit code 1 when a store failed.

## backfill-code-validation (CIT-833)

Records the code validator's result on existing agent records that have bound code and no result for their current digest, so the Approvals page does not show them as "code not checked". Procedure and what it writes: [docs/RUNBOOKS.md, Recording code validator results](../../docs/RUNBOOKS.md#recording-code-validator-results).

```bash
npm run agents:backfill-code-validation -- --environment <env> --region <region> \
  --registry-id <id> --bucket <code bucket> [--function <name>] [--limit <n>]
npm run agents:backfill-code-validation -- ... --apply --ledger <file>
```

Dry run by default (reads the registry; does not call the validator). It writes only `codeValidation`, only on DRAFT records, and never changes code, digest or status; APPROVED and PENDING_APPROVAL records are counted as `notDraft` and left alone. It never deletes. Exit codes: 0 nothing to fill; 1 failure; 3 a dry run found records `--apply` would fill. Tests: `backend/scripts/__tests__/backfill-code-validation.test.ts`.

## mint-import-invoke-roles (CIT-218, CIT-824)

Makes the invoke role `citadel-imp-<recordId>` of each existing imported agent that has none. An import written after PR #1037 gets its role when the import resolver writes the record; a record imported before it has the platform-account marker (`invocation.platformTargetApproval`) but no role, and it fails to invoke until it has one. See [AGENT_IMPORT.md](../../docs/AGENT_IMPORT.md) and [POLICY_MANAGER.md](../../docs/POLICY_MANAGER.md#import-invoke-roles-cit-218).

**What it reads.** The agent records of the Registry, one record at a time (`scripts/lib/registry-sequential-reader.ts`, as the other backfill scripts do): a pause of `--delay-ms` between reads and a backoff on throttling. A record that cannot be read stops the run with "The registry listing is incomplete (n record(s) not read). Nothing was changed; run again.", exit code 1, before any IAM call. It also reads IAM (`GetRole`, `GetRolePolicy`, and without `--record-id` `ListRoles`).

**What it writes (only with `--apply`).** For each record that has the server-stamped approval of a platform-account `AGENTCORE_RUNTIME`, `LAMBDA_INVOKE` or `BEDROCK_AGENT` target:

- no role: creates `citadel-imp-<recordId>`. Trust is the import resolver role and the message handler role, and nothing else; the permissions boundary is `PERMISSIONS_BOUNDARY_ARN_IMPORT`; the one inline policy `DataStoreAccess` allows the one invoke action of the protocol on the one approved target.
- role exists and its policy differs: **rewrites the one-statement policy** with the one the record needs.
- role exists and its trust is not `[resolver role, handler role]`: reports it and changes nothing about it, policy included.

A record without the approval (cross-account, HTTP, MCP, other protocols) gets no role. It never deletes a role: without `--record-id` it lists `citadel-imp-*` roles that no record needs (orphans) and leaves them. It never changes the trust or the boundary of an existing role, and writes no registry record, table or event.

```bash
# Dry run: reads the Registry and IAM, writes nothing
npx ts-node --project tsconfig.scripts.json scripts/mint-import-invoke-roles.ts \
  --registry-id <registry id> \
  --resolver-role-arn <role arn of the import resolver function> \
  --handler-role-arn <role arn of the agent message handler function>

# Canary: one record
PERMISSIONS_BOUNDARY_ARN_IMPORT=<citadel-boundary-imp-env policy arn> \
  npx ts-node --project tsconfig.scripts.json scripts/mint-import-invoke-roles.ts \
  --registry-id <id> --resolver-role-arn <arn> --handler-role-arn <arn> \
  --record-id <recordId> --apply

# Then all
PERMISSIONS_BOUNDARY_ARN_IMPORT=<arn> \
  npx ts-node --project tsconfig.scripts.json scripts/mint-import-invoke-roles.ts \
  --registry-id <id> --resolver-role-arn <arn> --handler-role-arn <arn> --apply
```

Flags: `--registry-id`, `--resolver-role-arn`, `--handler-role-arn` (all required; both must be IAM role ARNs, different, and not `citadel-agent-*`), `--record-id` (one record; no orphan listing; the Registry is still read in full first), `--apply`, `--dry-run` (default), `--delay-ms` (pause between registry reads, default 250). Env: `AWS_REGION` or `AWS_DEFAULT_REGION`; `--apply` also needs `PERMISSIONS_BOUNDARY_ARN_IMPORT`. The operator running it is not put in any trust policy. Idempotent: a second run finds every role as it should be and changes nothing. Exit code 1 when the Registry could not be read in full or a record failed.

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
