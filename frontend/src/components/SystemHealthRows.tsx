/**
 * SystemHealthRows: the rows of the dashboard's System Health card (CIT-849).
 *
 * Every row shows a figure that is in the data the caller was served, or an
 * honest state. Nothing here renders a constant or a made-up percentage.
 *
 *  - Agents, Workflows, Integrations, Infrastructure: counts read from the
 *    lists the dashboard fetched (utils/systemHealth.ts). A list whose last
 *    call failed shows "Unavailable" with Retry, never its last value.
 *  - Overall Health, Security Status: counts of the platform alarms
 *    (Query.getPlatformAlarms), which only an administrator can read. Any other
 *    caller sees "Not available". Security Status reads the governance and
 *    evaluation alarms (lib/slo-subsystems.ts), Overall Health all of them.
 *  - Queues: QueueHealthRow, unchanged, fed by the same single alarm poll.
 *
 * Each row has the states loading, unavailable, empty (lists) and not
 * available, as the Queues row has.
 */
import React from 'react';
import { Activity, CheckCircle, Cpu, Plug, Workflow } from 'lucide-react';
import { useOrganization } from '../contexts/OrganizationContext';
import { usePlatformAlarms } from '../hooks/usePlatformAlarms';
import {
  readAgents,
  readInfrastructure,
  readIntegrations,
  readOverall,
  readSecurity,
  readWorkflows,
  type AlarmReading,
  type AlarmSeverity,
  type CountReading,
  type DashboardSources,
  type HealthItem,
} from '../utils/systemHealth';
import { QueueHealthRow } from './QueueHealthRow';
import { Button } from './ui/button';
import { Skeleton } from './ui/skeleton';

export interface SystemHealthRowsProps {
  agents: readonly HealthItem[];
  workflows: readonly HealthItem[];
  integrations: readonly HealthItem[];
  dataStores: readonly HealthItem[];
  /** Whether the latest call for each list succeeded (useDashboardData). */
  sources: DashboardSources;
  /** Reloads the lists. */
  onRetry: () => void;
}

const SEVERITY_BADGE: Record<AlarmSeverity, { label: string; className: string }> = {
  ok: { label: 'Healthy', className: 'bg-chart-1 text-surface-0' },
  unknown: { label: 'Not reporting', className: 'bg-chart-3 text-surface-0' },
  alarm: { label: 'Alarm', className: 'bg-destructive text-surface-0' },
};

const SECURITY_BADGE: Record<AlarmSeverity, { label: string; className: string }> = {
  ok: { label: 'All Clear', className: 'bg-chart-1 text-surface-0' },
  unknown: { label: 'Not reporting', className: 'bg-chart-3 text-surface-0' },
  alarm: { label: 'Warning', className: 'bg-destructive text-surface-0' },
};

function Bar({ fraction }: { fraction: number }) {
  const width = Math.max(0, Math.min(1, fraction)) * 100;
  return (
    <div className="w-full rounded-full bg-border-border h-2" aria-hidden="true">
      <div className="rounded-full bg-primary h-2" style={{ width: `${width}%` }} />
    </div>
  );
}

function RetryButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className="h-6 px-2 text-xs"
      aria-label={`Retry loading ${label}`}
      onClick={onClick}
    >
      Retry
    </Button>
  );
}

function Row({
  id,
  label,
  icon,
  emphasis,
  bar,
  children,
}: {
  id: string;
  label: string;
  icon?: React.ReactNode;
  emphasis?: boolean;
  bar?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div data-testid={`system-health-${id}`} className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2 shrink-0">
          {icon}
          <span className={emphasis ? 'text-foreground text-sm font-medium' : 'text-foreground text-sm'}>{label}</span>
        </div>
        <div
          data-testid={`system-health-${id}-value`}
          aria-live="polite"
          className="flex items-center justify-end gap-2 min-w-0 text-sm"
        >
          {children}
        </div>
      </div>
      {bar}
    </div>
  );
}

function StateText({ id, title, children }: { id: string; title?: string; children: React.ReactNode }) {
  return (
    <span data-testid={`system-health-${id}-state`} title={title} className="text-muted-foreground text-sm">
      {children}
    </span>
  );
}

/** Loading and unavailable, the states every row shares. */
function CommonState({
  id,
  label,
  kind,
  onRetry,
}: {
  id: string;
  label: string;
  kind: 'loading' | 'unavailable';
  onRetry: () => void;
}) {
  if (kind === 'loading') {
    return <Skeleton data-testid={`system-health-${id}-loading`} className="h-4 w-24" />;
  }
  return (
    <>
      <StateText id={id}>Unavailable</StateText>
      <RetryButton label={label} onClick={onRetry} />
    </>
  );
}

function CountRow({
  id,
  label,
  icon,
  reading,
  onRetry,
}: {
  id: string;
  label: string;
  icon: React.ReactNode;
  reading: CountReading;
  onRetry: () => void;
}) {
  if (reading.kind === 'ready') {
    return (
      <Row id={id} label={label} icon={icon} bar={<Bar fraction={reading.good / reading.total} />}>
        <span className="text-foreground">{reading.text}</span>
        {reading.problem && <span className="text-destructive">{reading.problem}</span>}
      </Row>
    );
  }
  return (
    <Row id={id} label={label} icon={icon}>
      {reading.kind === 'empty' ? (
        <StateText id={id}>{reading.text}</StateText>
      ) : (
        <CommonState id={id} label={label} kind={reading.kind} onRetry={onRetry} />
      )}
    </Row>
  );
}

function AlarmRow({
  id,
  label,
  icon,
  reading,
  badges,
  onRetry,
}: {
  id: string;
  label: string;
  icon?: React.ReactNode;
  reading: AlarmReading;
  badges: Record<AlarmSeverity, { label: string; className: string }>;
  onRetry: () => void;
}) {
  if (reading.kind === 'ready') {
    const badge = badges[reading.severity];
    return (
      <Row id={id} label={label} icon={icon} emphasis bar={<Bar fraction={reading.ok / reading.total} />}>
        <span className="text-foreground">
          {reading.ok} of {reading.total} alarms OK
        </span>
        <span className={`px-2 py-0.5 text-xs rounded-full font-medium ${badge.className}`}>{badge.label}</span>
      </Row>
    );
  }
  return (
    <Row id={id} label={label} icon={icon} emphasis>
      {reading.kind === 'not-available' ? (
        <StateText id={id} title={reading.reason}>
          Not available
        </StateText>
      ) : (
        <CommonState id={id} label={label} kind={reading.kind} onRetry={onRetry} />
      )}
    </Row>
  );
}

export function SystemHealthRows({
  agents,
  workflows,
  integrations,
  dataStores,
  sources,
  onRetry,
}: SystemHealthRowsProps) {
  const { isAdmin } = useOrganization();
  // One poll of the alarm list for the three alarm rows.
  const alarms = usePlatformAlarms({ enabled: isAdmin });
  const view = { status: alarms.status, alarms: alarms.alarms };

  const overall = readOverall(isAdmin, view);
  const security = readSecurity(isAdmin, view);

  return (
    <div className="flex flex-col gap-4">
      <AlarmRow
        id="overall"
        label="Overall Health"
        reading={overall}
        badges={SEVERITY_BADGE}
        onRetry={alarms.refresh}
      />
      <CountRow
        id="agents"
        label="Agents"
        icon={<Cpu className="size-4 text-muted-foreground" aria-hidden="true" />}
        reading={readAgents(agents, sources.agents)}
        onRetry={onRetry}
      />
      <CountRow
        id="workflows"
        label="Workflows"
        icon={<Workflow className="size-4 text-chart-4" aria-hidden="true" />}
        reading={readWorkflows(workflows, sources.workflows)}
        onRetry={onRetry}
      />
      <CountRow
        id="integrations"
        label="Integrations"
        icon={<Plug className="size-4 text-destructive" aria-hidden="true" />}
        reading={readIntegrations(integrations, sources.integrations)}
        onRetry={onRetry}
      />
      <CountRow
        id="infrastructure"
        label="Infrastructure"
        icon={<Activity className="size-4 text-chart-2" aria-hidden="true" />}
        reading={readInfrastructure(dataStores, sources.dataStores)}
        onRetry={onRetry}
      />
      <QueueHealthRow result={alarms} />
      <div className="pt-4 border-t border-border">
        <AlarmRow
          id="security"
          label="Security Status"
          icon={<CheckCircle className="size-4 text-chart-1" aria-hidden="true" />}
          reading={security}
          badges={SECURITY_BADGE}
          onRetry={alarms.refresh}
        />
      </div>
    </div>
  );
}

export default SystemHealthRows;
