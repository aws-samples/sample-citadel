/**
 * Sizing limits for tenant-requested RDS instances.
 *
 * Single source of truth shared by RdsAdapter.provision (code-level refusal)
 * and backend-stack.ts (`rds:DatabaseClass` / `rds:StorageSize` conditions on
 * the platform role's CreateDBInstance grant), so the two cannot drift.
 * Pure constants: no AWS SDK imports, safe to import from CDK code.
 */

/** Instance classes a tenant may request. Burstable, small. */
export const RDS_ALLOWED_INSTANCE_CLASSES: readonly string[] = [
  "db.t3.micro",
  "db.t3.small",
  "db.t3.medium",
  "db.t4g.micro",
  "db.t4g.small",
  "db.t4g.medium",
];

export const RDS_DEFAULT_INSTANCE_CLASS = "db.t3.micro";

/** Allocated storage bounds, in GiB. */
export const RDS_MIN_ALLOCATED_STORAGE_GIB = 20;
export const RDS_DEFAULT_ALLOCATED_STORAGE_GIB = 20;
export const RDS_MAX_ALLOCATED_STORAGE_GIB = 100;
