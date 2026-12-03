/**
 * Pure app-ACL evaluation shared by the registry app resolver
 * (`assertManifestAccess`) and the write gate (`write-gate.ts`).
 *
 * The registry record manifest's `access` map is the sole app ACL store.
 * This module holds the role hierarchy and the decision rule only; it does
 * no I/O, so every caller applies byte-identical semantics.
 */

export type AppRole = "viewer" | "editor" | "owner";

/** Role hierarchy: owner > editor > viewer. */
export const APP_ROLE_LEVEL: Record<string, number> = {
  viewer: 1,
  editor: 2,
  owner: 3,
};

export interface AppManifestAcl {
  orgId?: string;
  createdBy?: string;
  access?: Record<string, { role: string }>;
}

/**
 * Extracts the manifest from a registry record's `customDescriptorContent`
 * JSON. Malformed or absent content yields an empty manifest (fail closed:
 * an empty manifest has no org, so no non-admin caller matches it).
 */
export function readAppManifest(
  record: { customDescriptorContent?: string } | null | undefined,
): AppManifestAcl {
  if (!record?.customDescriptorContent) return {};
  try {
    const parsed = JSON.parse(record.customDescriptorContent);
    const manifest =
      parsed && typeof parsed === "object" ? parsed.manifest : undefined;
    if (manifest && typeof manifest === "object" && !Array.isArray(manifest)) {
      return manifest as AppManifestAcl;
    }
  } catch (err) {
    console.error("readAppManifest: malformed descriptor", err);
  }
  return {};
}

/**
 * True when the caller is in the manifest's org AND either holds
 * `requiredRole` (or higher) in `access`, or is the recorded creator of an
 * app that has no explicit owner entry yet (implicit creator-owner, kept for
 * apps created before owner entries were populated).
 *
 * The implicit creator-owner applies only while the creator has NO entry of
 * their own in `access`. An entry, whatever role it holds, is the creator's
 * explicit grant: a creator demoted to editor/viewer (or holding an entry with
 * an unrecognised role) gets exactly that role, and must not regain owner
 * through the fallback just because no other user is an owner.
 *
 * The organisation check is exact equality. `callerOrgMatches` is for a caller
 * whose organisation differs from the app's only by letter case: the caller
 * passes true when the live organisation list proves the two names are one
 * organisation (utils/org-identity.ts). This function does no I/O, so it never
 * decides that itself; it defaults to false, which keeps the check exact.
 */
export function callerMeetsAppRole(
  manifest: AppManifestAcl,
  callerId: string,
  callerOrgId: string | null | undefined,
  requiredRole: AppRole,
  callerOrgMatches = false,
): boolean {
  if (!callerId || callerId === "anonymous") return false;
  if (!callerOrgId) return false;
  if (callerOrgId !== manifest.orgId && !callerOrgMatches) return false;

  const callerRole = manifest.access?.[callerId]?.role;
  const meetsExplicitRole =
    !!callerRole &&
    (APP_ROLE_LEVEL[callerRole] ?? 0) >= (APP_ROLE_LEVEL[requiredRole] ?? 0);

  const hasAnyOwnerEntry = Object.values(manifest.access ?? {}).some(
    (entry) => entry?.role === "owner",
  );
  // Own-property check: an inherited name such as "constructor" is not an
  // entry, but a present key (even with a null value) is.
  const callerHasExplicitEntry =
    !!manifest.access &&
    Object.prototype.hasOwnProperty.call(manifest.access, callerId);
  const isImplicitCreatorOwner =
    !hasAnyOwnerEntry &&
    !callerHasExplicitEntry &&
    !!manifest.createdBy &&
    manifest.createdBy === callerId;

  return meetsExplicitRole || isImplicitCreatorOwner;
}

export type RevokeBlockedReason = "last_owner" | "creator_would_regain_owner";

/**
 * Why revoking `targetUserId`'s access entry must be refused, or null when it
 * may go ahead.
 *
 * `callerMeetsAppRole` hands the recorded creator an implicit owner while the
 * app has no owner entry and the creator has no entry of their own. A revoke
 * that removes the last owner entry therefore does not remove ownership: it
 * returns it to the creator, or leaves a non-creator's app with no owner, so
 * it is refused:
 *   - `last_owner`: the target holds the only owner entry.
 *   - `creator_would_regain_owner`: the app has no owner entry, and the target
 *     is the creator holding a non-owner entry; deleting it would hand them
 *     the implicit owner.
 * Grant another owner first, then revoke.
 */
export function revokeBlockedReason(
  manifest: AppManifestAcl,
  targetUserId: string,
): RevokeBlockedReason | null {
  const access = manifest.access;
  if (!access || !Object.prototype.hasOwnProperty.call(access, targetUserId)) {
    return null;
  }
  const ownerCount = Object.values(access).filter(
    (entry) => entry?.role === "owner",
  ).length;
  if (access[targetUserId]?.role === "owner") {
    return ownerCount === 1 ? "last_owner" : null;
  }
  if (
    ownerCount === 0 &&
    !!manifest.createdBy &&
    manifest.createdBy === targetUserId
  ) {
    return "creator_would_regain_owner";
  }
  return null;
}

export type GrantBlockedReason = "last_owner" | "creator_implicit_owner_ends";

/**
 * Why granting `targetUserId` the role `newRole` must be refused, or null when
 * it may go ahead. The counterpart of {@link revokeBlockedReason}: a grant
 * writes the target's entry, so a grant below owner removes an owner exactly as
 * a revoke does.
 *   - `last_owner`: the target holds the only owner entry and the new role is
 *     not owner.
 *   - `creator_implicit_owner_ends`: the app has no owner entry, and the target
 *     is the creator with no entry of their own. They are the app's owner only
 *     through the implicit creator fallback; an explicit entry below owner ends
 *     that and leaves the app without an owner.
 * Grant owner to another user first, then lower the role.
 */
export function grantBlockedReason(
  manifest: AppManifestAcl,
  targetUserId: string,
  newRole: string,
): GrantBlockedReason | null {
  if (newRole === "owner") return null;
  const access = manifest.access;
  const hasEntry =
    !!access && Object.prototype.hasOwnProperty.call(access, targetUserId);
  const ownerCount = Object.values(access ?? {}).filter(
    (entry) => entry?.role === "owner",
  ).length;
  if (hasEntry) {
    return access?.[targetUserId]?.role === "owner" && ownerCount === 1
      ? "last_owner"
      : null;
  }
  if (
    ownerCount === 0 &&
    !!manifest.createdBy &&
    manifest.createdBy === targetUserId
  ) {
    return "creator_implicit_owner_ends";
  }
  return null;
}
