/**
 * Cost page tests (CIT-845)
 *
 * The cost views moved here from the dashboard. Covers: the page heading and
 * landmarks, the same four cost API calls the dashboard made, the unconfigured
 * state (no fetch, an explanation instead of a blank page), and a failed fetch.
 */
import { render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom';

jest.mock('recharts', () => {
  const Original = jest.requireActual('recharts');
  const MockResponsiveContainer = ({ children }: { children: React.ReactNode }) => (
    <div data-testid="responsive-container">{children}</div>
  );
  return { ...Original, ResponsiveContainer: MockResponsiveContainer };
});

jest.mock('../../services/costService', () => ({
  costService: {
    isAvailable: jest.fn(),
    getSummary: jest.fn(),
    getSeries: jest.fn(),
    listBudgets: jest.fn(),
    putBudget: jest.fn(),
  },
}));

import { costService } from '../../services/costService';
import { Cost } from '../Cost';

const series = {
  available: true,
  data: {
    dimension: 'org', bucket: 'day', from: '', to: '', currency: 'USD',
    estimate: true, truncated: false, unpricedCount: 0,
    points: [{ t: '2026-07-20', costMicros: 1_000_000, totalTokens: 10, rows: 1, unpricedRows: 0 }],
  },
};
const summary = {
  available: true,
  data: {
    groupBy: 'app', from: '', to: '', currency: 'USD', currencyMixed: false,
    totalCostMicros: 1_000_000, pricedRows: 1, unpricedRows: 0, estimate: true,
    truncated: false, buckets: [{ key: 'app-1', label: 'app-1', costMicros: 1_000_000, tokenCost: 1, totalTokens: 10, rows: 1, unpricedRows: 0 }],
  },
};

describe('Cost page', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (costService.isAvailable as jest.Mock).mockReturnValue(true);
    (costService.getSeries as jest.Mock).mockResolvedValue(series);
    (costService.getSummary as jest.Mock).mockResolvedValue(summary);
  });

  it('renders the cost content the dashboard used to show', async () => {
    render(<Cost />);

    await waitFor(() => expect(screen.getByTestId('cost-chart-row')).toBeInTheDocument());
    expect(screen.getByText('Cost by App')).toBeInTheDocument();
    expect(screen.getByText('Cost by Model')).toBeInTheDocument();
    expect(screen.getByText('Cost by Agent')).toBeInTheDocument();
    expect(screen.getByText('Cost Over Time')).toBeInTheDocument();
  });

  it('makes the same four cost API calls as before, with no organisation id', async () => {
    render(<Cost />);

    await waitFor(() => expect(costService.getSeries).toHaveBeenCalledTimes(1));
    expect(costService.getSeries).toHaveBeenCalledWith('org', undefined, 'day');
    expect(costService.getSummary).toHaveBeenCalledTimes(3);
    expect(costService.getSummary).toHaveBeenCalledWith('app');
    expect(costService.getSummary).toHaveBeenCalledWith('model');
    expect(costService.getSummary).toHaveBeenCalledWith('agent');
  });

  it('has one level-one heading named Cost', async () => {
    render(<Cost />);

    await waitFor(() => expect(screen.getByTestId('cost-chart-row')).toBeInTheDocument());
    const h1s = screen.getAllByRole('heading', { level: 1 });
    expect(h1s).toHaveLength(1);
    expect(h1s[0]).toHaveTextContent('Cost');
    expect(screen.getAllByRole('heading', { name: 'Cost' })).toHaveLength(1);
  });

  it('groups the charts in named regions: over time, and by app, model and agent', async () => {
    render(<Cost />);

    await waitFor(() => expect(screen.getByTestId('cost-chart-row')).toBeInTheDocument());
    const over = screen.getByRole('region', { name: 'Cost over time' });
    expect(within(over).getByText('Cost Over Time')).toBeInTheDocument();
    const by = screen.getByRole('region', { name: 'Cost by app, model and agent' });
    expect(within(by).getByText('Cost by App')).toBeInTheDocument();
    expect(within(by).getByText('Cost by Model')).toBeInTheDocument();
    expect(within(by).getByText('Cost by Agent')).toBeInTheDocument();
  });

  it('makes no fetch call and says why when the cost API is unconfigured', async () => {
    (costService.isAvailable as jest.Mock).mockReturnValue(false);

    render(<Cost />);

    expect(await screen.findByRole('status')).toHaveTextContent(/not configured/i);
    expect(screen.getByRole('heading', { level: 1, name: 'Cost' })).toBeInTheDocument();
    expect(costService.getSummary).not.toHaveBeenCalled();
    expect(costService.getSeries).not.toHaveBeenCalled();
    expect(screen.queryByTestId('cost-chart-row')).not.toBeInTheDocument();
  });

  it('keeps the page up and warns when a fetch fails', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    (costService.getSeries as jest.Mock).mockRejectedValue(new Error('boom'));

    render(<Cost />);

    await waitFor(() => expect(warn).toHaveBeenCalled());
    expect(screen.getByRole('heading', { level: 1, name: 'Cost' })).toBeInTheDocument();
    warn.mockRestore();
  });
});
