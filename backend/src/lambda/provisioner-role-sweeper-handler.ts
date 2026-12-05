/**
 * Orphan sweep for transient datastore provisioner roles (CIT-602).
 *
 * createDataStore mints a role `citadel-ds-prov-<dataStoreId>` for the length
 * of one provisioning call and deletes it in a `finally` (datastore-resolver).
 * A Lambda timeout or crash between ensureRole and that `finally`, or a
 * failed delete, leaves the role behind with the provision policies attached.
 * This EventBridge-scheduled handler removes such leftovers.
 *
 * A role is swept only when ALL of these hold:
 *   - its name starts with `citadel-ds-prov-`;
 *   - it carries the tag `citadel:transient` = `true` (set at creation by
 *     createDataStore, so a role without it was not minted as a provisioner);
 *   - CreateDate is older than MIN_AGE_MS, which sits above the datastore
 *     resolver's 10 minute timeout, so a role in use is never touched.
 *
 * Per run it deletes at most PROVISIONER_SWEEP_MAX_ROLES roles (default 25).
 * PROVISIONER_SWEEP_DRY_RUN=true only logs what would be swept. Each swept
 * role is logged, and the counts go to Citadel/Reconciler as
 * ProvisionerRolesSwept and ProvisionerRoleSweepErrors. A per-role failure is
 * counted and the sweep continues; a failure to list roles is counted and
 * re-thrown so the async DLQ sees the invocation.
 */
import {
  DeleteRoleCommand,
  DeleteRolePolicyCommand,
  DetachRolePolicyCommand,
  GetRoleCommand,
  IAMClient,
  ListAttachedRolePoliciesCommand,
  ListRolePoliciesCommand,
  ListRolesCommand,
  type Role,
} from "@aws-sdk/client-iam";
import {
  CloudWatchClient,
  PutMetricDataCommand,
  StandardUnit,
} from "@aws-sdk/client-cloudwatch";
import {
  DIMENSION_ENVIRONMENT,
  METRIC_NAMESPACE_RECONCILER,
  METRIC_PROVISIONER_ROLES_SWEPT,
  METRIC_PROVISIONER_SWEEP_ERRORS,
} from "../utils/metrics-constants";
import {
  PROVISIONER_ROLE_PREFIX,
  TRANSIENT_TAG_KEY,
  TRANSIENT_TAG_VALUE,
} from "../utils/provisioner-role";

/** Minimum role age. Above the 10 minute datastore resolver timeout. */
export const MIN_AGE_MS = 2 * 60 * 60 * 1000;
export const DEFAULT_MAX_ROLES = 25;

const LOG = "[provisioner-role-sweeper]";

export interface SweepConfig {
  dryRun: boolean;
  maxRoles: number;
  now: number;
}

export interface SweepSummary {
  dryRun: boolean;
  scanned: number;
  eligible: number;
  swept: number;
  skippedUntagged: number;
  errors: number;
}

/** The IAM calls the sweep makes; a subset of IAMClient so tests can stub it. */
export interface IamLike {
  send(command: unknown): Promise<unknown>;
}

function isNoSuchEntity(err: unknown): boolean {
  return (err as { name?: string })?.name === "NoSuchEntityException";
}

/** Every role in the account whose name starts with the provisioner prefix. */
async function listProvisionerRoles(iam: IamLike): Promise<Role[]> {
  const roles: Role[] = [];
  let marker: string | undefined;
  do {
    const page = (await iam.send(new ListRolesCommand({ Marker: marker }))) as {
      Roles?: Role[];
      IsTruncated?: boolean;
      Marker?: string;
    };
    for (const role of page.Roles ?? []) {
      if (role.RoleName?.startsWith(PROVISIONER_ROLE_PREFIX)) roles.push(role);
    }
    marker = page.IsTruncated ? page.Marker : undefined;
  } while (marker);
  return roles;
}

async function isTransient(iam: IamLike, roleName: string): Promise<boolean> {
  // ListRoles omits tags, so read them from GetRole.
  const out = (await iam.send(new GetRoleCommand({ RoleName: roleName }))) as {
    Role?: Role;
  };
  return (out.Role?.Tags ?? []).some(
    (t) => t.Key === TRANSIENT_TAG_KEY && t.Value === TRANSIENT_TAG_VALUE,
  );
}

/** Deletes inline policies, detaches managed ones, then deletes the role. */
async function deleteRoleAndPolicies(
  iam: IamLike,
  roleName: string,
): Promise<void> {
  let marker: string | undefined;
  do {
    const page = (await iam.send(
      new ListRolePoliciesCommand({ RoleName: roleName, Marker: marker }),
    )) as { PolicyNames?: string[]; IsTruncated?: boolean; Marker?: string };
    for (const policyName of page.PolicyNames ?? []) {
      await iam.send(
        new DeleteRolePolicyCommand({
          RoleName: roleName,
          PolicyName: policyName,
        }),
      );
    }
    marker = page.IsTruncated ? page.Marker : undefined;
  } while (marker);

  marker = undefined;
  do {
    const page = (await iam.send(
      new ListAttachedRolePoliciesCommand({
        RoleName: roleName,
        Marker: marker,
      }),
    )) as {
      AttachedPolicies?: Array<{ PolicyArn?: string }>;
      IsTruncated?: boolean;
      Marker?: string;
    };
    for (const policy of page.AttachedPolicies ?? []) {
      await iam.send(
        new DetachRolePolicyCommand({
          RoleName: roleName,
          PolicyArn: policy.PolicyArn,
        }),
      );
    }
    marker = page.IsTruncated ? page.Marker : undefined;
  } while (marker);

  await iam.send(new DeleteRoleCommand({ RoleName: roleName }));
}

/** The sweep itself, with the IAM client injected. Throws only when listing fails. */
export async function sweepProvisionerRoles(
  iam: IamLike,
  config: SweepConfig,
): Promise<SweepSummary> {
  const summary: SweepSummary = {
    dryRun: config.dryRun,
    scanned: 0,
    eligible: 0,
    swept: 0,
    skippedUntagged: 0,
    errors: 0,
  };

  const roles = await listProvisionerRoles(iam);
  summary.scanned = roles.length;

  const cutoff = config.now - MIN_AGE_MS;
  const old = roles
    .filter(
      (r) => r.CreateDate !== undefined && r.CreateDate.getTime() < cutoff,
    )
    .sort((a, b) => a.CreateDate!.getTime() - b.CreateDate!.getTime());

  for (const role of old) {
    if (summary.eligible >= config.maxRoles) {
      console.log(
        `${LOG} per-run cap of ${config.maxRoles} reached; the rest wait for the next run`,
      );
      break;
    }
    const roleName = role.RoleName!;
    try {
      if (!(await isTransient(iam, roleName))) {
        summary.skippedUntagged += 1;
        console.warn(
          `${LOG} skipping ${roleName}: no ${TRANSIENT_TAG_KEY} tag`,
        );
        continue;
      }
      summary.eligible += 1;
      const ageMinutes = Math.round(
        (config.now - role.CreateDate!.getTime()) / 60000,
      );
      if (config.dryRun) {
        console.log(
          `${LOG} dry run: would sweep ${roleName} (age ${ageMinutes} min)`,
        );
        continue;
      }
      await deleteRoleAndPolicies(iam, roleName);
      summary.swept += 1;
      console.log(`${LOG} swept ${roleName} (age ${ageMinutes} min)`);
    } catch (err) {
      if (isNoSuchEntity(err)) {
        // Deleted by createDataStore's finally or a parallel run since the listing.
        console.log(`${LOG} ${roleName} already gone`);
        continue;
      }
      summary.errors += 1;
      console.error(`${LOG} failed to sweep ${roleName}:`, err);
    }
  }
  return summary;
}

const cwClient = new CloudWatchClient({});

/** Best-effort: a CloudWatch failure is logged and never fails the run. */
async function publishMetrics(swept: number, errors: number): Promise<void> {
  const environment = process.env.ENVIRONMENT || "dev";
  const timestamp = new Date();
  const datum = (name: string, value: number) => ({
    MetricName: name,
    Value: value,
    Unit: StandardUnit.Count,
    Timestamp: timestamp,
    Dimensions: [{ Name: DIMENSION_ENVIRONMENT, Value: environment }],
  });
  try {
    await cwClient.send(
      new PutMetricDataCommand({
        Namespace: METRIC_NAMESPACE_RECONCILER,
        MetricData: [
          datum(METRIC_PROVISIONER_ROLES_SWEPT, swept),
          datum(METRIC_PROVISIONER_SWEEP_ERRORS, errors),
        ],
      }),
    );
  } catch (err) {
    console.error(`${LOG} failed to publish metrics:`, err);
  }
}

function maxRolesFromEnv(): number {
  const parsed = Number.parseInt(
    process.env.PROVISIONER_SWEEP_MAX_ROLES ?? "",
    10,
  );
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_ROLES;
}

export const handler = async (): Promise<SweepSummary> => {
  const config: SweepConfig = {
    dryRun: process.env.PROVISIONER_SWEEP_DRY_RUN === "true",
    maxRoles: maxRolesFromEnv(),
    now: Date.now(),
  };
  try {
    const summary = await sweepProvisionerRoles(new IAMClient({}), config);
    console.log(`${LOG} summary:`, JSON.stringify(summary));
    await publishMetrics(summary.swept, summary.errors);
    return summary;
  } catch (err) {
    console.error(`${LOG} failed:`, err);
    await publishMetrics(0, 1);
    throw err; // let the async DLQ see the invocation
  }
};
