/**
 * AppApiDashboard: another organisation's API keys are read-only for the
 * platform admin (CIT-657 PR 3). Create, rotate and revoke are disabled with
 * the reason; the key list stays readable.
 */
import React from 'react';
import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';

type Kids = { children?: React.ReactNode };
const REASON = 'Read-only: belongs to another organisation';

jest.mock('recharts', () => ({
  ResponsiveContainer: ({ children }: Kids) => React.createElement('div', null, children),
  LineChart: ({ children }: Kids) => React.createElement('div', null, children),
  AreaChart: ({ children }: Kids) => React.createElement('div', null, children),
  Line: () => null, Area: () => null, XAxis: () => null, YAxis: () => null,
  CartesianGrid: () => null, Tooltip: () => null,
}));
jest.mock('../../services/costService', () => ({
  costService: { getCostSeries: jest.fn().mockRejectedValue(new Error('off')) },
}));
jest.mock('../../services/server', () => ({
  default: { subscribe: jest.fn().mockReturnValue(jest.fn()), query: jest.fn(), mutate: jest.fn() },
}));

let orgContext: Record<string, unknown>;
jest.mock('@/contexts/OrganizationContext', () => ({
  useOrganization: () => orgContext,
}));

jest.mock('@/services/appApiService', () => ({
  appApiService: {
    getApp: jest.fn(),
    listAppApiKeys: jest.fn(),
    getAppMetrics: jest.fn(),
    createAppApiKey: jest.fn(),
    revokeAppApiKey: jest.fn(),
    rotateAppApiKey: jest.fn(),
  },
}));

import { AppApiDashboard } from '../AppApiDashboard';
import { appApiService } from '../../services/appApiService';

const asUser = (role: string, organization: string | null, claim?: string | null) => {
  orgContext = {
    isAdmin: role === 'admin',
    organizationClaim: claim,
    currentUser: { userId: 'u1', role, organization },
  };
};

const open = async (orgId: string) => {
  (appApiService.getApp as jest.Mock).mockResolvedValue({
    appId: 'app-1', orgId, name: 'Claims App', status: 'PUBLISHED', endpointUrl: 'https://x.example',
  });
  (appApiService.listAppApiKeys as jest.Mock).mockResolvedValue([
    { keyId: 'k1', name: 'prod', status: 'ACTIVE', createdAt: '2024-01-01T00:00:00Z' },
  ]);
  (appApiService.getAppMetrics as jest.Mock).mockResolvedValue({
    totalRequests: 0, successCount: 0, clientErrorCount: 0, serverErrorCount: 0,
    p50Latency: 0, p95Latency: 0, p99Latency: 0, errorRate: 0, timeSeries: [],
  });
  render(<AppApiDashboard appId="app-1" onBack={jest.fn()} />);
  await screen.findByTitle('Revoke key');
};

beforeEach(() => jest.clearAllMocks());

describe('AppApiDashboard: platform admin and another organisation', () => {
  it('disables create, rotate and revoke on an org-B app for an org-A admin', async () => {
    asUser('admin', 'org-A', 'org-A');
    await open('org-B');
    for (const button of [
      screen.getByRole('button', { name: /Create API Key/ }),
      screen.getByTitle('Rotate key'),
      screen.getByTitle('Revoke key'),
    ]) {
      expect(button).toBeDisabled();
      expect(button).toHaveAccessibleDescription(REASON);
    }
    expect(screen.getByText('prod')).toBeInTheDocument();
  });

  it("leaves an org-A app's key actions enabled for an org-A admin", async () => {
    asUser('admin', 'org-A', 'org-A');
    await open('org-A');
    expect(screen.getByRole('button', { name: /Create API Key/ })).toBeEnabled();
    expect(screen.getByTitle('Revoke key')).toBeEnabled();
    expect(screen.queryByText(REASON)).not.toBeInTheDocument();
  });

  it('disables the key actions, with a notice, for an admin with no claim', async () => {
    asUser('admin', 'Default', null);
    await open('Default');
    expect(screen.getByTitle('Revoke key')).toBeDisabled();
    expect(screen.getByText(/An operator must assign a membership/)).toBeInTheDocument();
  });

  it('changes nothing for a developer', async () => {
    asUser('developer', 'org-B', 'org-B');
    await open('org-B');
    expect(screen.getByTitle('Revoke key')).toBeEnabled();
    expect(screen.queryByText(/Read-only/)).not.toBeInTheDocument();
  });
});
