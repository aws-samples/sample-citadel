# Runbook: membership role backfill

> **Last verified against code:** 2026-12-04, for file references only. `scripts/verify-doc-claims.js` checks in CI that every repository path this document cites exists. Behaviour claims were last read against the code when the section that makes them last changed.

Script: `backend/scripts/backfill-membership-roles.ts`
(`npm run backfill:membership-roles`). CIT-551, decision 9ebd57b4 (option A).

## Purpose

The role gate (`backend/src/utils/write-gate.ts`) is moving from the token's
`cognito:groups` claim to the caller's live role, read from the caller's
`UserOrgMembership` row. The row carries `role`, the name of the Cognito group
the member holds. `assignUserRole` and `removeUserRole` write it from the
deploy of the writers onward; a member whose groups last changed before that
deploy has a row without `role`. In strict live-membership mode the gate
refuses such a member, so this script stamps the role once from the member's
Cognito groups.

Cognito groups are the source of truth for the role. The script only fills
gaps:

| Outcome                 | Meaning                                                  | Write?                                                                                          |
| ----------------------- | -------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `WRITE`                 | row has no `role`, member holds a group                  | `UpdateItem SET role, updatedAt, updatedBy: 'backfill'`, only if the row exists and has no role |
| `ALREADY_PRESENT`       | row `role` equals the group                              | no (idempotent)                                                                                 |
| `SKIPPED_ROLE_MISMATCH` | row `role` differs from the group (or the group is gone) | no. Reconcile with `assignUserRole` or `removeUserRole`                                         |
| `NO_MEMBERSHIP_ROW`     | the member has no row                                    | no. Run `backfill:user-org-membership` (or assign an organisation), then re-run                 |
| `NO_GROUPS`             | no group and no stored role                              | no. Counted only: the member has no platform role                                               |
| `NO_SUB`                | user record has no `sub`                                 | no. Manual                                                                                      |

The script never creates a row, so it cannot take the place of the org
backfill's `attribute_not_exists` Put. A member who holds several groups gets
`admin` when present, otherwise the first group. `assignUserRole` leaves a
member in one group, so the rule only matters for a hand-edited pool.

## Order of operations

```
1. deploy the writers (assignUserRole / removeUserRole stamp the role)
2. npm run backfill:user-org-membership -- --apply   (if rows are missing)
3. npm run backfill:membership-roles                 (dry-run; read the findings)
4. npm run backfill:membership-roles -- --apply
5. npm run backfill:membership-roles                 (expect exit 0)
```

Step 5 must exit `0` before the live-membership parameter moves to `strict`:
in strict mode the role gate refuses a member whose row has no role.

## Flags, exit codes, pacing

- No flag: dry-run. `--dry-run` is an explicit alias and cannot be combined
  with `--apply`.
- Exit `0`: nothing left to do. `3`: work remains (planned writes in a
  dry-run, or findings). `1`: a call failed or a fatal error; re-run, it is
  idempotent.
- Required env: `USER_POOL_ID`, `USER_ORG_MEMBERSHIP_TABLE`; `AWS_REGION`
  defaults to `us-west-2`.
- One `AdminListGroupsForUser` and one consistent `GetItem` per member with a
  row, 100 ms apart. A throttled call counts as an error and the run goes on.
- Only `username` and `sub` are printed.
