/**
 * Cost page: Cost Over Time, By App, By Model, By Agent (CIT-845).
 *
 * The cost views moved here from the dashboard's lazy-loaded cost row. The
 * data and who sees it are unchanged: the same four costService calls (the
 * backend scopes every non-admin read to the caller's own organisation), no
 * organisation id sent, and no role flag on the page or its navigation item.
 *
 * This component owns its data fetching (via costService), as the dashboard's
 * chart rows do.
 *
 * Unconfigured deployments: when `costService.isAvailable()` is false there is
 * nothing to fetch. The dashboard hid the row silently; a page the user
 * navigated to must say why it is empty, so it shows a status message and makes
 * no fetch attempt.
 */
import { useEffect, useState } from 'react';
import { costService } from '../services/costService';
import type { CostSeriesResponse, CostSummaryResponse } from '../services/costService';
import { CostOverTimeChart } from '../components/cost/CostOverTimeChart';
import { CostByDimensionChart } from '../components/cost/CostByDimensionChart';
import { useMetricsAutoRefresh } from '../hooks/useMetricsAutoRefresh';
import { PageContainer } from '../components/PageContainer';

export function Cost() {
  const [available, setAvailable] = useState(() => costService.isAvailable());
  const [series, setSeries] = useState<CostSeriesResponse | null>(null);
  const [byApp, setByApp] = useState<CostSummaryResponse | null>(null);
  const [byModel, setByModel] = useState<CostSummaryResponse | null>(null);
  const [byAgent, setByAgent] = useState<CostSummaryResponse | null>(null);
  const [loading, setLoading] = useState(true);

  const fetchAll = async () => {
    if (!costService.isAvailable()) {
      setAvailable(false);
      return;
    }
    setAvailable(true);

    const [seriesResult, appResult, modelResult, agentResult] = await Promise.all([
      costService.getSeries('org', undefined, 'day'),
      costService.getSummary('app'),
      costService.getSummary('model'),
      costService.getSummary('agent'),
    ]);

    if (seriesResult.available) setSeries(seriesResult.data);
    if (appResult.available) setByApp(appResult.data);
    if (modelResult.available) setByModel(modelResult.data);
    if (agentResult.available) setByAgent(agentResult.data);
  };

  useEffect(() => {
    setLoading(true);
    fetchAll()
      .catch(() => {
        // Graceful degradation: a genuine fetch/auth error (as opposed to
        // "unconfigured") still shouldn't crash the page — panels
        // simply keep their last-known (or empty) state.
        console.warn('Cost: failed to load cost data');
      })
      .finally(() => setLoading(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useMetricsAutoRefresh({
    enabled: available,
    onRefresh: () => {
      fetchAll().catch(() => console.warn('Cost: failed to refresh cost data'));
    },
  });

  return (
    <PageContainer>
      <div className="mb-4">
        <h1 className="text-foreground text-2xl font-semibold mb-1">Cost</h1>
        <p className="text-muted-foreground text-sm">Estimated model invocation spend across the organization</p>
      </div>
      {!available ? (
        <p role="status" className="text-muted-foreground text-sm">
          Cost reporting is not configured for this deployment, so there is no spend to show.
        </p>
      ) : (
        <div data-testid="cost-chart-row">
          <section aria-labelledby="cost-over-time-heading" className="grid grid-cols-1 gap-4 mb-4">
            <h2 id="cost-over-time-heading" className="sr-only">Cost over time</h2>
            <CostOverTimeChart data={series} loading={loading} />
          </section>
          <section aria-labelledby="cost-by-dimension-heading" className="mb-4">
            <h2 id="cost-by-dimension-heading" className="sr-only">Cost by app, model and agent</h2>
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 mb-4">
              <CostByDimensionChart title="Cost by App" description="Estimated spend by app" data={byApp} loading={loading} />
              <CostByDimensionChart title="Cost by Model" description="Estimated spend by model" data={byModel} loading={loading} />
            </div>
            <div className="grid grid-cols-1 gap-4">
              <CostByDimensionChart title="Cost by Agent" description="Estimated spend by agent" data={byAgent} loading={loading} />
            </div>
          </section>
        </div>
      )}
    </PageContainer>
  );
}
