import { AppSyncResolverEvent } from "aws-lambda";
import { getUserId } from "../utils/appsync";
import { assertProjectAccess } from "../utils/project-access";
import { checkLiveAuthority } from "../utils/live-authz-read";

/**
 * Shared subscription-connect authorization resolver for the four
 * project-keyed subscription fields that were previously ungated:
 *
 *   - onAgentStatusUpdate(projectId: ID!)
 *   - onConversationMessage(projectId: ID!)
 *   - onProjectProgress(projectId: ID!)
 *   - onAssessmentCompleted(projectId: ID!)
 *
 * All four share the identical `projectId: ID!` argument and the identical
 * gate — assertProjectAccess (admin bypass, else owner-or-same-org, else
 * deny). A single Lambda with a field-name switch handles all four so one
 * cold start serves any of them. Unknown field names fail closed.
 *
 * Mirrors the existing design-progress-subscription-authorizer.ts pattern
 * exactly (project-scoped via assertProjectAccess, not org-scoped).
 *
 * CIT-463: ALSO runs the live membership check (utils/live-authz-read.ts),
 * same as chatter-subscription-authorizer.ts — the UserOrgMembership row,
 * not the token's claim — and refuses the subscribe when the caller's
 * session has been revoked or their membership has moved, even though
 * assertProjectAccess passed on the token's stale claim. Always strict, no
 * SSM-staged mode (an open subscription is the leak this check exists to
 * close), and runs only after assertProjectAccess already allowed, so a
 * caller refused on project access never pays for the extra lookup.
 */
export class CrossProjectSubscriptionError extends Error {
  constructor(message = "Access denied: cross-project subscription") {
    super(message);
    this.name = "CrossProjectSubscriptionError";
  }
}

const ALLOWED_FIELDS = new Set([
  "onAgentStatusUpdate",
  "onConversationMessage",
  "onProjectProgress",
  "onAssessmentCompleted",
]);

interface SubscriptionArgs {
  projectId: string;
}

type SubscriptionAuthEvent = AppSyncResolverEvent<SubscriptionArgs>;

export const handler = async (event: SubscriptionAuthEvent): Promise<null> => {
  const fieldName = event.info?.fieldName;
  if (!fieldName || !ALLOWED_FIELDS.has(fieldName)) {
    throw new CrossProjectSubscriptionError();
  }

  const requestedProjectId = event.arguments?.projectId;
  if (!requestedProjectId) {
    throw new CrossProjectSubscriptionError();
  }

  const userId = getUserId(event.identity);

  try {
    await assertProjectAccess(
      requestedProjectId,
      userId,
      event,
      "content-read",
    );
  } catch {
    console.warn("Subscription refused: cross-project or unresolved access", {
      fieldName,
      requestedProjectId,
    });
    throw new CrossProjectSubscriptionError();
  }

  const liveDecision = await checkLiveAuthority(event);
  if (!liveDecision.allowed) {
    console.warn("Subscription refused: live membership check failed", {
      fieldName,
      reason: liveDecision.reason,
    });
    throw new CrossProjectSubscriptionError();
  }

  return null;
};
