/**
 * App manifest write conflicts.
 *
 * Every app manifest write (components, bindings, config, access) takes a
 * per-app lock on the backend. When another writer holds it past the retry
 * budget, or the registry reports a concurrent change, the backend writes
 * nothing and fails with `AppManifestConflictError`: errorType
 * `AppManifestConflictError`, code `APP_MANIFEST_CONFLICT`, and a message that
 * starts with `app_manifest_conflict:`. Repeating the same call is safe.
 *
 * `server.ts` joins the GraphQL error messages and drops `errorType`, so the
 * message prefix is the signal that reaches the views (same approach as
 * `tag_policy_violation:` in tag-policy-errors.ts). The errorType and code
 * checks cover callers that still hold the original error object.
 *
 * This is distinct from the generic `Conflict: ... was modified concurrently`
 * optimistic-lock messages (stale `version`), where repeating the call cannot
 * succeed until the user reloads.
 */

/** Message prefix of the backend error. Keep in sync with the resolver. */
export const APP_MANIFEST_CONFLICT_PREFIX = "app_manifest_conflict:";

const APP_MANIFEST_CONFLICT_NAME = "AppManifestConflictError";
const APP_MANIFEST_CONFLICT_CODE = "APP_MANIFEST_CONFLICT";

/** Toast title shown with the Retry action. */
export const APP_MANIFEST_CONFLICT_TITLE = "Your change was not saved";
/** Toast body shown with the Retry action. */
export const APP_MANIFEST_CONFLICT_DESCRIPTION =
  "Someone else was changing this app at the same moment. Retry to apply your change.";

function field(err: unknown, key: string): string | null {
  if (err && typeof err === "object" && key in err) {
    const value = (err as Record<string, unknown>)[key];
    return typeof value === "string" ? value : null;
  }
  return null;
}

function extractMessage(err: unknown): string | null {
  if (typeof err === "string") return err;
  return field(err, "message");
}

/** True when `err` is the backend's retryable app manifest conflict. */
export function isAppManifestConflict(err: unknown): boolean {
  if (
    field(err, "name") === APP_MANIFEST_CONFLICT_NAME ||
    field(err, "errorType") === APP_MANIFEST_CONFLICT_NAME ||
    field(err, "code") === APP_MANIFEST_CONFLICT_CODE
  ) {
    return true;
  }
  const message = extractMessage(err);
  if (!message) return false;
  // server.ts joins several error messages with ", ".
  return message
    .split(", ")
    .some((segment) => segment.startsWith(APP_MANIFEST_CONFLICT_PREFIX));
}
