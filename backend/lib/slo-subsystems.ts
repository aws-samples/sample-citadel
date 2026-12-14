/**
 * Subsystem grouping of the telemetry stack's SLO alarms (CIT-565).
 *
 * Each subsystem becomes one composite alarm `citadel-slo-<id>-<env>` that is
 * in ALARM while any member is. `alarms` holds alarm names without the
 * environment suffix. Every SLO alarm of the stack belongs to exactly one
 * subsystem; test/telemetry-slo-composite-alarms.test.ts fails when an alarm is
 * added to the stack and not placed here, or placed twice.
 */
export interface SloSubsystem {
  /** Short id used in the composite's name. */
  readonly id: string;
  /** Human title for the dashboard and the runbook. */
  readonly title: string;
  /** Member alarm names, without the `-<env>` suffix. */
  readonly alarms: readonly string[];
}

export const SLO_SUBSYSTEMS: readonly SloSubsystem[] = Object.freeze([
  {
    id: "workflow",
    title: "Workflow execution",
    alarms: [
      "citadel-workflow-node-failure",
      "citadel-workflow-queue-wait",
      "citadel-dlq-not-empty",
      "citadel-dlq-not-empty-shared",
    ],
  },
  {
    id: "api",
    title: "API and app registry sync",
    alarms: [
      "citadel-appsync-5xx",
      "citadel-apps-meta-reconciler",
      "citadel-provisioner-role-sweeper",
      "citadel-deploy-smoke-failed",
    ],
  },
  {
    id: "cost",
    title: "Cost reconciliation",
    alarms: [
      "citadel-cost-reconciler-stalled",
      "citadel-cost-drift-high",
      "citadel-model-prices-stale",
    ],
  },
  {
    id: "governance",
    title: "Governance and evaluation",
    alarms: [
      "citadel-eval-drift",
      "citadel-role-gate-mode-unresolved",
      "citadel-live-membership-mode-unresolved",
      "citadel-platform-admin-cross-org-write",
      "citadel-release-dispatch-would-block",
      "citadel-separation-of-duties-would-block",
      "citadel-ledger-write-error",
    ],
  },
]);

/** Name of a subsystem's composite alarm in `environment`. */
export function sloCompositeName(
  subsystem: SloSubsystem,
  environment: string,
): string {
  return `citadel-slo-${subsystem.id}-${environment}`;
}
