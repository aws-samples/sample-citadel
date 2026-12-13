/**
 * The live-membership check for the shared tenancy and admin primitives
 * (CIT-801), read once per AppSync event.
 *
 * `extractOrgFromEvent` and the admin branches of `assertProjectAccess`,
 * `assertProjectOrgAccess`, `assertRowOrg`, `canCallerSeeRow` and
 * `resolveScopedOrgFromEvent` take the organisation and the `admin` group
 * from the token, which lives for 1 h. Each calls this first. It runs
 * `assertLiveAuthority` (utils/live-authz.ts), so the staged mode is the
 * privileged resolvers' mode, the `LIVE_MEMBERSHIP_PARAMETER` value:
 * permissive reads nothing, shadow records a denial and proceeds, strict
 * throws {@link LiveAuthorityError}. A failure to read the row is a denial.
 *
 * One resolver call goes through several of these primitives (a project gate,
 * then the org, then a row gate), so the outcome is memoised on the event
 * object: one strongly consistent GetItem by `sub` per call, and a refusal
 * stays a refusal for the rest of the call. An event that is not an object
 * cannot be keyed and is checked every time.
 *
 * Only a user's token is checked. An event whose identity carries neither
 * `claims` nor `sub` is not a user session: AppSync gives an IAM caller
 * (the intake orchestration, which patches in the organisation it derived
 * itself, `withSessionOrg`) an identity without them. It has no membership
 * row and no `iat` to compare, so it is not read, and it adds no
 * `LiveAuthzDenied` evidence. A Cognito identity cannot lose both keys: it
 * has `claims`, and a token without `sub` is refused by the check.
 *
 * Direct `isAdminFromEvent` and `readGroups` reads in handlers do not pass
 * through here; docs/TENANCY.md lists them.
 */
import { assertLiveAuthority } from "./live-authz";

const outcomes = new WeakMap<object, Promise<void>>();

function carriesUserToken(event: unknown): boolean {
  const identity = (event as { identity?: unknown } | null | undefined)
    ?.identity;
  if (typeof identity !== "object" || identity === null) return false;
  const bag = identity as { claims?: unknown; sub?: unknown };
  return (
    (typeof bag.claims === "object" && bag.claims !== null) ||
    typeof bag.sub === "string"
  );
}

export function assertLiveAuthorityOnce(event: unknown): Promise<void> {
  if (!carriesUserToken(event)) return Promise.resolve();
  if (typeof event !== "object" || event === null) {
    return assertLiveAuthority(event);
  }
  let outcome = outcomes.get(event);
  if (!outcome) {
    outcome = assertLiveAuthority(event);
    outcomes.set(event, outcome);
  }
  return outcome;
}
