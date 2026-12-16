/**
 * Pure readers for the dashboard's System Health card (CIT-849).
 *
 * Every figure the card shows is read here from data the caller was served:
 * the entity lists the dashboard already fetches, and the platform alarm list
 * (Query.getPlatformAlarms, admin only). A reader returns one of a few
 * states, never a number that is not in the data:
 *
 *  - loading        the source has not answered yet
 *  - unavailable    the source's last call failed (the card does not fall
 *                   back to the last good value)
 *  - not-available  this caller has no source for the component (a
 *                   non-admin has no alarm list; the platform has no alarm
 *                   for the group)
 *  - empty          the source answered with no items
 *  - ready          real counts
 */
import type { PlatformAlarm } from "../services/platformAlarmsService";
import type { PlatformAlarmsStatus } from "../hooks/usePlatformAlarms";

export type SourceState = "loading" | "ok" | "error";

/** The state of each list the dashboard fetches (useDashboardData). */
export interface DashboardSources {
  agents: SourceState;
  workflows: SourceState;
  integrations: SourceState;
  dataStores: SourceState;
}

export const LOADING_SOURCES: DashboardSources = {
  agents: "loading",
  workflows: "loading",
  integrations: "loading",
  dataStores: "loading",
};

export type CountReading =
  | { kind: "loading" }
  | { kind: "unavailable" }
  | { kind: "empty"; text: string }
  | {
      kind: "ready";
      good: number;
      total: number;
      /** e.g. "3 of 5 active" */
      text: string;
      /** e.g. "1 in error"; absent when there is nothing to flag. */
      problem?: string;
    };

/** One row of a list the card reads; a null row is skipped. */
export type HealthItem = Record<string, unknown> | null | undefined;
type Item = HealthItem;

function present(
  items: readonly Item[] | null | undefined,
): Record<string, unknown>[] {
  return (items ?? []).filter(
    (item): item is Record<string, unknown> => !!item,
  );
}

function upper(value: unknown): string {
  return typeof value === "string" ? value.toUpperCase() : "";
}

function readCounts(
  items: readonly Item[] | null | undefined,
  source: SourceState,
  emptyText: string,
  isGood: (item: Record<string, unknown>) => boolean,
  word: string,
  isProblem?: (item: Record<string, unknown>) => boolean,
  problemWord?: string,
): CountReading {
  if (source === "loading") return { kind: "loading" };
  if (source === "error") return { kind: "unavailable" };
  const rows = present(items);
  if (rows.length === 0) return { kind: "empty", text: emptyText };
  const good = rows.filter(isGood).length;
  const problems = isProblem ? rows.filter(isProblem).length : 0;
  return {
    kind: "ready",
    good,
    total: rows.length,
    text: `${good} of ${rows.length} ${word}`,
    ...(problems > 0 && problemWord
      ? { problem: `${problems} ${problemWord}` }
      : {}),
  };
}

/** Agents in the `active` state of the agents listed (the metric card's definition). */
export function readAgents(
  agents: readonly Item[] | null | undefined,
  source: SourceState,
): CountReading {
  return readCounts(
    agents,
    source,
    "No agents yet",
    (a) => a.state === "active",
    "active",
  );
}

/** Workflows in the PUBLISHED status of the workflows listed. */
export function readWorkflows(
  workflows: readonly Item[] | null | undefined,
  source: SourceState,
): CountReading {
  return readCounts(
    workflows,
    source,
    "No workflows yet",
    (w) => upper(w.status) === "PUBLISHED",
    "published",
  );
}

/** Integrations in the CONNECTED status of the integrations listed (the metric card's definition). */
export function readIntegrations(
  integrations: readonly Item[] | null | undefined,
  source: SourceState,
): CountReading {
  return readCounts(
    integrations,
    source,
    "No integrations yet",
    (i) => upper(i.status) === "CONNECTED",
    "connected",
    (i) => upper(i.status) === "CONNECTION_FAILED",
    "failed",
  );
}

/** Data stores in the CONNECTED status of the data stores listed. */
export function readInfrastructure(
  dataStores: readonly Item[] | null | undefined,
  source: SourceState,
): CountReading {
  return readCounts(
    dataStores,
    source,
    "No data stores yet",
    (d) => upper(d.status) === "CONNECTED",
    "connected",
    (d) => upper(d.status) === "ERROR",
    "in error",
  );
}

// ---------------------------------------------------------------------------
// Alarm based readings (administrators only)
// ---------------------------------------------------------------------------

export interface AlarmsView {
  status: PlatformAlarmsStatus;
  alarms: readonly PlatformAlarm[];
}

export type AlarmSeverity = "ok" | "unknown" | "alarm";

export type AlarmReading =
  | { kind: "loading" }
  | { kind: "unavailable" }
  | { kind: "not-available"; reason: string }
  | {
      kind: "ready";
      severity: AlarmSeverity;
      /** Alarms in OK, and alarms read. */
      ok: number;
      total: number;
      /** The alarms in ALARM or INSUFFICIENT_DATA. */
      attention: PlatformAlarm[];
    };

export const NOT_ADMIN_REASON =
  "Platform alarms are shown to administrators only";
const NOT_CONFIGURED_REASON =
  "Alarm monitoring is not configured for this environment";
const NO_ALARMS_REASON = "The platform reports no alarm for this component";

/**
 * Reads the alarms of `view` that `include` selects. A caller that is not an
 * administrator has no alarm list, so there is nothing to read.
 */
export function readAlarms(
  isAdmin: boolean,
  view: AlarmsView,
  include: (alarm: PlatformAlarm) => boolean = () => true,
): AlarmReading {
  if (!isAdmin) return { kind: "not-available", reason: NOT_ADMIN_REASON };
  if (view.status === "loading") return { kind: "loading" };
  if (view.status === "unauthorised") return { kind: "unavailable" };
  if (view.status === "not-configured") {
    return { kind: "not-available", reason: NOT_CONFIGURED_REASON };
  }
  const selected = view.alarms.filter(include);
  if (selected.length === 0)
    return { kind: "not-available", reason: NO_ALARMS_REASON };
  const attention = selected.filter((a) => a.state !== "OK");
  const hasAlarm = attention.some((a) => a.state === "ALARM");
  return {
    kind: "ready",
    severity: hasAlarm ? "alarm" : attention.length > 0 ? "unknown" : "ok",
    ok: selected.length - attention.length,
    total: selected.length,
    attention,
  };
}

/** Overall Health: every platform alarm the admin's list holds. */
export function readOverall(isAdmin: boolean, view: AlarmsView): AlarmReading {
  return readAlarms(isAdmin, view);
}

/** The subsystem of the platform's governance and evaluation alarms (lib/slo-subsystems.ts). */
export const SECURITY_SUBSYSTEM = "governance";

/** Security Status: the governance and evaluation alarms. */
export function readSecurity(isAdmin: boolean, view: AlarmsView): AlarmReading {
  return readAlarms(
    isAdmin,
    view,
    (alarm) => alarm.subsystem === SECURITY_SUBSYSTEM,
  );
}
