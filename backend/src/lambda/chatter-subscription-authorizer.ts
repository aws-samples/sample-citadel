import { AppSyncResolverEvent } from "aws-lambda";
import { extractOrgFromEvent, isAdminFromEvent } from "../utils/auth-event";
import { auditCrossOrg } from "../utils/platform-admin-audit";
import { adminContentReadRefused } from "../utils/platform-admin-confinement";
import { checkLiveAuthority } from "../utils/live-authz-core";

/**
 * Subscription-connect authorization resolver for `onChatter(orgId: ID!)`
 * and `onFabricationEvent(orgId: ID!)` (wave-2a tenancy fix, finding
 * 87a171ad section A).
 *
 * AppSync's enhanced/implicit subscription filtering (the `orgId`
 * argument matched against the mutation response's `orgId` field) gives
 * isolation ONLY if the connection-time `orgId` argument itself is
 * authorized against the caller's identity — otherwise a client can
 * simply subscribe with a victim org's id and the implicit filter will
 * happily match. This resolver is that authorization gate: it runs on the
 * `Subscription.onChatter` / `Subscription.onFabricationEvent` fields
 * themselves (a `subscribe` request), BEFORE AppSync registers the
 * connection's filter, and rejects the subscribe attempt outright when
 * the requested `orgId` does not belong to the caller.
 *
 * Rule: `event.arguments.orgId` must equal the caller's server-derived org
 * (`extractOrgFromEvent`). A platform admin (`isAdminFromEvent`) is judged by
 * the content-read confinement (CIT-657 PR 7, decisions 1bdd694c P2 B and
 * 67cfcecc P7 B): chatter is tenant content, so under the role-gate mode
 * `strict` an admin may subscribe only to its own organisation's streams (an
 * admin with no organisation claim to none), and `shadow` and `permissive`
 * allow it and count `PlatformAdminContentReadWouldBlock`. Fails closed —
 * a caller with no resolvable org is refused, not waved through.
 *
 * CIT-463: ALSO runs the live membership check (utils/live-authz-core.ts) —
 * the UserOrgMembership row, not the token's claim — and refuses the
 * subscribe when the row has moved the caller to a different organisation,
 * or when the token predates the row's `revokedBefore` watermark. Unlike
 * the privileged-resolver check in utils/live-authz.ts, this one is ALWAYS
 * strict and has no SSM-staged mode: an open subscription is exactly the
 * leak this check exists to close (MEDIUM finding 01a22962c85870), and it
 * runs once per subscribe, not once per mutation, so the extra cost is
 * small. An admin skips only the org comparison; the live check still runs
 * for them (an admin with no org claim has no row to compare, so only the
 * watermark applies, which is what refuses a demoted admin's stale token).
 *
 * Wired as the Lambda data source behind BOTH `Subscription.onChatter`
 * and `Subscription.onFabricationEvent` in the CDK (same handler, same
 * check — both fields declare the identical `orgId: ID!` tenancy
 * argument).
 */

export class CrossOrgSubscriptionError extends Error {
  constructor(message = "Access denied: cross-organization subscription") {
    super(message);
    this.name = "CrossOrgSubscriptionError";
  }
}

interface OnChatterArguments {
  orgId: string;
}

type SubscriptionAuthEvent = AppSyncResolverEvent<OnChatterArguments>;

export const handler = async (event: SubscriptionAuthEvent): Promise<null> => {
  const requestedOrgId = event.arguments?.orgId;

  // An admin's org comparison is the content-read confinement below, and the
  // live check after it still runs: a demoted admin's stale token still
  // carries the admin group, and only the revocation watermark refuses it.
  if (!isAdminFromEvent(event)) {
    const callerOrgId = await extractOrgFromEvent(event);

    if (!requestedOrgId || !callerOrgId || requestedOrgId !== callerOrgId) {
      console.warn("Subscription refused: cross-org or unresolved org", {
        fieldName: event.info?.fieldName,
        requestedOrgId,
        callerOrgResolved: Boolean(callerOrgId),
      });
      throw new CrossOrgSubscriptionError();
    }
  } else {
    if (
      await adminContentReadRefused(
        event,
        "chatter-subscription-authorizer#handler",
        requestedOrgId,
      )
    ) {
      throw new CrossOrgSubscriptionError();
    }
    auditCrossOrg(
      event,
      "chatter-subscription-authorizer#handler",
      "content-read",
      requestedOrgId,
    );
  }

  const liveDecision = await checkLiveAuthority(event);
  if (!liveDecision.allowed) {
    console.warn("Subscription refused: live membership check failed", {
      fieldName: event.info?.fieldName,
      reason: liveDecision.reason,
    });
    throw new CrossOrgSubscriptionError();
  }

  // Subscription resolvers return null on success — AppSync then applies
  // the implicit orgId filter registered from this same argument, and the
  // response mapping template additionally registers an invalidation
  // filter on the caller's sub (CDK wiring, projects-stack.ts /
  // registry-stack.ts).
  return null;
};
