/**
 * Naming and tagging contract of the transient datastore provisioner role
 * (CIT-585, CIT-602), shared by the role's creator (datastore-resolver) and the
 * orphan sweeper (provisioner-role-sweeper-handler) so the two cannot drift.
 */

/** Role-name prefix: PolicyManager's `citadel-ds-` + the `prov-<dataStoreId>` resource id. */
export const PROVISIONER_ROLE_PREFIX = "citadel-ds-prov-";

/** Tag that marks a role as a transient provisioner. */
export const TRANSIENT_TAG_KEY = "citadel:transient";
export const TRANSIENT_TAG_VALUE = "true";

/**
 * Tags for the provisioner role: the tenant's provisioning tags plus the
 * transient marker, which always wins over a tenant-supplied value.
 */
export function provisionerRoleTags(
  tenantTags: Record<string, string> | undefined,
): Record<string, string> {
  return { ...(tenantTags ?? {}), [TRANSIENT_TAG_KEY]: TRANSIENT_TAG_VALUE };
}
