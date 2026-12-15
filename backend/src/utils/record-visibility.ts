/**
 * Record-visibility policy for catalog registry records, plus the bridge from
 * an AppSync resolver event to a {@link Viewer}.
 *
 * The pure policy (Viewer, isRecordVisible, canReadRecordById, ...) lives in
 * ./record-visibility-policy and is re-exported here unchanged; see there for
 * the visibility matrix (decision fa3f8363, PR-3, CIT-738).
 */
import {
  canReadRecordById,
  isOpenToOrganisation,
  type Viewer,
  type VisibleRecord,
} from "./record-visibility-policy";

export * from "./record-visibility-policy";

// ---------------------------------------------------------------------------
// Event → Viewer factory — bridges the AppSync identity to the Viewer type
// ---------------------------------------------------------------------------

// Import lazily to keep the core policy functions above dependency-free.
// These imports are used ONLY by viewerFromEvent, which is the single call
// site that bridges an AppSync event into the pure Viewer value.
import {
  extractOrgFromEvent,
  isAdminFromEvent,
  deriveRoles,
} from "./auth-event";
import { extractUserIdFromEvent } from "./auth";

/**
 * Constructs a {@link Viewer} from an AppSync resolver event.
 *
 * Combines the auth helpers scattered across auth-event.ts and auth.ts into
 * a single factory so every list/search call site can build a Viewer in one
 * call instead of four.
 */
export async function viewerFromEvent(event: unknown): Promise<Viewer> {
  const [orgId] = await Promise.all([extractOrgFromEvent(event)]);
  return {
    isAdmin: isAdminFromEvent(event),
    roles: deriveRoles(event),
    orgId,
    userId: extractUserIdFromEvent(event),
  };
}

/**
 * By-id read gate for an AppSync resolver event: true when the caller may read
 * `record` (see {@link canReadRecordById}). Call it AFTER the organisation
 * check. Builds the viewer only for a status that needs it, so a read of an
 * APPROVED record costs nothing extra.
 */
export async function callerMayReadRecordById(
  event: unknown,
  record: VisibleRecord,
): Promise<boolean> {
  if (isOpenToOrganisation(record.status)) return true;
  return canReadRecordById(await viewerFromEvent(event), record);
}

/**
 * By-id write gate for an AppSync resolver event (CIT-774): a write to a DRAFT
 * record follows the by-id read rule, so only its creator or an admin may
 * change it. A caller who fails gets `notFoundMessage` (the text the resolver
 * gives for a missing record), so the record's existence does not leak, and
 * nothing may be written. A record that is not DRAFT is not judged here: the
 * caller's own role gate decides (an architect may still change an APPROVED
 * agent, which returns it to DRAFT).
 *
 * Every by-id agent mutator calls this after its organisation check and kind
 * guard; `agent-mutator-draft-guard.test.ts` fails when one does not. Fails
 * closed on a missing event.
 */
export async function assertMayWriteRecordById(
  event: unknown,
  record: VisibleRecord,
  notFoundMessage: string,
): Promise<void> {
  if (record.status !== "DRAFT") return;
  if (
    event === undefined ||
    event === null ||
    !(await callerMayReadRecordById(event, record))
  ) {
    throw new Error(notFoundMessage);
  }
}
