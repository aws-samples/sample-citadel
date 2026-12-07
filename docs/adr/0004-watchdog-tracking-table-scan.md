# ADR 0004: The supervisor watchdog keeps its Scan of the tracking table

- **Status:** Accepted deviation, with a review date.
- **Date:** 2026-12-07
- **Review by:** 2027-03-31
- **Decisions:** 17fbff87 (2026-12-07, two of three; the dissent preferred a sparse index), which confirms the earlier decision 534fc2ad, item D9. Backlog: CIT-656, the remainder of CIT-617.
- **Scope:** the stalled-tracking-row sweep in `arbiter/supervisorWatchdog/index.py` (`_scan_stalled_tracking_rows`), the `dynamodb:Scan` grant on the worker-state table in `backend/lib/arbiter-stack.ts`, and the legacy-row backfill `backend/scripts/backfill-worker-state-ttl.ts`.

## Context

CIT-617 replaced the watchdog's scan of the orchestration table with a Query on a sparse `status-index`. The other sweep still scans `citadel-worker-state-<env>` every five minutes and filters on `attribute_exists(orchestrationId) AND createdAt <= :cutoff`. A DynamoDB Scan reads every row whatever the filter, so its cost follows the table size.

The table stays small because the supervisor stamps every new tracking row with `ttl` (`TRACKING_ROW_TTL_SECONDS`, 7 days, `arbiter/supervisor/index.py`) and the table's TTL setting deletes it. That bound holds for rows written since PR #822. Rows written before it carry no `ttl` and no `createdAt`: they never expire, and the watchdog can neither age nor fail them.

## Decision

1. **The Scan stays.** The watchdog role keeps `dynamodb:Scan` on the tracking table. No sparse index is added. The table, the watchdog and the IAM statement are not changed.
2. **Legacy rows get a `ttl`.** `backend/scripts/backfill-worker-state-ttl.ts` sets `ttl = now + 7 days` on every row that has none, once per environment, run by the owner (dry run first). After it runs, the TTL bound holds for the whole table. The runbook is in [../RUNBOOKS.md](../RUNBOOKS.md#worker-state-ttl-backfill).
3. **Open legacy rows are not skipped.** A new row gets the same 7 days whether it is open, complete or parked, so a legacy row is held to the same rule. The rows that stay for ever are the stuck ones.

## Why not an index

A sparse index on open tracking rows, keyed by `createdAt`, would make the sweep a Query. It would also need a new attribute on every row, a GSI on a table that is deleted and recreated with its stack (`removalPolicy: DESTROY`), and a change to the supervisor's writers and the watchdog together. For a table that holds at most seven days of rows, the Scan is the smaller change. The dissent in decision 17fbff87 preferred the index; the review below is where that view is heard again.

## What reopens this

Review by 2027-03-31, or earlier if either of these happens:

- **Table size.** The item count of the worker-state table, which `DescribeTable` reports, grows well past one week of dispatch rounds, or rows without a `ttl` appear again after the backfill (a Scan with `attribute_not_exists(#ttl)` finds them).
- **Scan cost.** The watchdog's duration approaches its 2 minute timeout, or the table's consumed read capacity shows the five-minute Scan as a visible share of the table's reads.

If either happens, replace the Scan with a Query on a sparse index and remove the `dynamodb:Scan` grant, as CIT-617 did for the orchestration table.

## Consequences

- The Scan costs one full read of the table every five minutes in every environment.
- Until the owner runs the backfill in an environment, that environment's legacy rows stay unbounded and are read by every scan. The script has not been run anywhere by this change.
