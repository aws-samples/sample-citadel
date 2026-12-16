/**
 * Dashboard Chart Row 4: System Health, Recent Activity, Quick Actions
 * Lazy-loaded — rendered when scrolled into view.
 */
import React from 'react';
import {
  Workflow, Plug, Zap, Clock,
  Plus, Users, BarChart3,
} from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../../components/ui/card';
import { Skeleton } from '../../components/ui/skeleton';
import { Button } from '../../components/ui/button';
import { SystemHealthRows } from '../../components/SystemHealthRows';
import type { DashboardSources, HealthItem } from '../../utils/systemHealth';

interface ChartRow4Props {
  agents: readonly HealthItem[];
  workflows: readonly HealthItem[];
  integrations: readonly HealthItem[];
  dataStores: readonly HealthItem[];
  /** Whether the latest call for each list succeeded (useDashboardData). */
  sources: DashboardSources;
  /** Reloads the lists. */
  onRetry: () => void;
}

const ENTITY_COLORS: Record<string, string> = {
  project: 'bg-chart-1', agent: 'bg-chart-2', workflow: 'bg-chart-4', integration: 'bg-chart-3',
};
const ENTITY_TAGS: Record<string, string> = {
  project: 'request', agent: 'agent', workflow: 'workflow', integration: 'integration',
};

function relativeTime(ts: string): string {
  const diff = Date.now() - new Date(ts).getTime();
  const mins = Math.floor(diff / 60000);
  if (mins < 60) return `${mins} min ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs} hour${hrs > 1 ? 's' : ''} ago`;
  const days = Math.floor(hrs / 24);
  return `${days} day${days > 1 ? 's' : ''} ago`;
}

export default function ChartRow4({ agents, workflows, integrations, dataStores, sources, onRetry }: ChartRow4Props) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- dead endpoint stub
  const activity: any[] = [];
  const activityLoading = false;

  // getRecentActivity was removed (no resolver was ever wired).
  // Activity feed is empty until a real endpoint is built.

  return (
    <div data-testid="chart-row-4">
      <div className="flex gap-6 mt-5">
        <Card className="w-1/2 bg-accent">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Zap className="size-5" />
              System Health
            </CardTitle>
            <CardDescription>Real-time status of your AI factory components</CardDescription>
          </CardHeader>
          <CardContent>
            <SystemHealthRows
              agents={agents}
              workflows={workflows}
              integrations={integrations}
              dataStores={dataStores}
              sources={sources}
              onRetry={onRetry}
            />
          </CardContent>
        </Card>

        <Card className="w-1/2 bg-accent">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Clock className="size-5" />
              Recent Activity
            </CardTitle>
            <CardDescription>Latest updates across your AI factory</CardDescription>
          </CardHeader>
          <CardContent>
            <div className="flex flex-col gap-4">
              {activityLoading ? (
                <div className="flex flex-col gap-4">{[1,2,3].map(i => <Skeleton key={i} className="h-16 w-full" />)}</div>
              ) : activity.length === 0 ? (
                <div className="h-[200px] flex items-center justify-center text-muted-foreground text-sm">No recent activity</div>
              ) : (
                activity.map((item, i) => (
                  <ActivityItem key={item.entityId || i}
                    color={ENTITY_COLORS[item.entityType] || 'bg-muted'}
                    title={item.title} description={item.description}
                    tag={ENTITY_TAGS[item.entityType] || item.entityType}
                    time={relativeTime(item.timestamp)}
                    noBorder={i === activity.length - 1} />
                ))
              )}
              <Button
                type="button"
                variant="outline"
                className="w-full mt-4 rounded-lg text-sm font-medium"
              >
                View All Activity
              </Button>
            </div>
          </CardContent>
        </Card>
      </div>

      <Card className="mt-5">
        <CardHeader>
          <CardTitle>Quick Actions</CardTitle>
          <CardDescription>Get started with common tasks</CardDescription>
        </CardHeader>
        <CardContent>
          <div className="flex flex-wrap gap-3">
            <QuickActionButton icon={<Plus className="size-4" />} label="Deploy New Agent" />
            <QuickActionButton icon={<Workflow className="size-4" />} label="Create Workflow" />
            <QuickActionButton icon={<Plug className="size-4" />} label="Add Integration" />
            <QuickActionButton icon={<Users className="size-4" />} label="Invite Team Member" />
            <QuickActionButton icon={<BarChart3 className="size-4" />} label="View Analytics" />
          </div>
        </CardContent>
      </Card>
    </div>
  );
}

function ActivityItem({ color, title, description, tag, time, noBorder }: {
  color: string; title: string; description: string; tag: string; time: string; noBorder?: boolean;
}) {
  return (
    <div className={`flex items-start gap-3 pb-4 ${noBorder ? '' : 'border-b border-border'}`}>
      <div className={`size-2.5 rounded-full mt-1.5 flex-shrink-0 ${color}`} />
      <div className="flex-1 min-w-0">
        <div className="flex items-start justify-between gap-2 mb-1">
          <p className="text-foreground text-sm font-medium">{title}</p>
          <span className="px-2 py-0.5 bg-accent text-muted-foreground text-xs rounded-md whitespace-nowrap">{tag}</span>
        </div>
        <p className="text-muted-foreground text-xs">{description}</p>
        <div className="flex items-center gap-1 mt-1">
          <Clock className="size-3 text-muted-foreground" />
          <span className="text-muted-foreground text-xs">{time}</span>
        </div>
      </div>
    </div>
  );
}

function QuickActionButton({ icon, label }: { icon: React.ReactNode; label: string }) {
  return (
    <Button
      type="button"
      variant="outline"
      className="bg-accent rounded-lg text-sm font-medium"
    >
      {icon}{label}
    </Button>
  );
}
