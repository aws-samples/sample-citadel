/**
 * CIT-864: a publish refused with "not approved for publish" reloads the app.
 *
 * The page can show a status the registry no longer holds (an edit settles an
 * approved app on DRAFT). The refusal must not leave the Publish dialog open
 * with a Retry that repeats it: the app is reloaded, so the page shows the
 * real status ("Submit for review" instead of "Publish"), and the message is
 * shown as a toast. Other publish failures keep the dialog with Retry (see
 * AppDetailView-publish.test.tsx).
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- component-prop mocks, as in AppDetailView-publish.test.tsx */
import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';
import { toast } from 'sonner';
import { appApiService } from '../../services/appApiService';
import { workflowApiService } from '../../services/workflowApiService';

jest.mock('sonner', () => ({
  toast: { error: jest.fn(), success: jest.fn(), info: jest.fn() },
}));

// Mock clipboard API
const mockWriteText = jest.fn().mockResolvedValue(undefined);
Object.assign(navigator, { clipboard: { writeText: mockWriteText } });

// Mock UI components
jest.mock('@/components/ui/badge', () => ({
  Badge: ({ children, className }: any) => React.createElement('span', { className, 'data-testid': 'badge' }, children),
}));

jest.mock('@/components/ui/button', () => ({
  Button: ({ children, onClick, disabled, className, variant: _variant, size: _size, ...props }: any) =>
    React.createElement('button', { onClick, disabled, className, ...props }, children),
}));

let tabsOnValueChange: ((v: string) => void) | null = null;
jest.mock('@/components/ui/tabs', () => ({
  Tabs: ({ children, value, onValueChange }: any) => {
    tabsOnValueChange = onValueChange;
    return React.createElement('div', { 'data-testid': 'tabs', 'data-value': value }, children);
  },
  TabsList: ({ children }: any) => React.createElement('div', { role: 'tablist' }, children),
  TabsTrigger: ({ children, value, className }: any) =>
    React.createElement('button', {
      role: 'tab',
      'data-value': value,
      className,
      onClick: () => tabsOnValueChange?.(value),
    }, children),
  TabsContent: ({ children, value }: any) =>
    React.createElement('div', { role: 'tabpanel', 'data-tab': value }, children),
}));

jest.mock('@/components/ui/dialog', () => ({
  Dialog: ({ children, open }: any) => open ? React.createElement('div', { 'data-testid': 'dialog' }, children) : null,
  DialogContent: ({ children }: any) => React.createElement('div', null, children),
  DialogHeader: ({ children }: any) => React.createElement('div', null, children),
  DialogTitle: ({ children }: any) => React.createElement('h2', null, children),
  DialogDescription: ({ children }: any) => React.createElement('p', null, children),
  DialogFooter: ({ children }: any) => React.createElement('div', null, children),
}));

jest.mock('@/components/ui/textarea', () => ({
  Textarea: (props: any) => React.createElement('textarea', props),
}));

jest.mock('@/components/ui/input', () => ({
  Input: (props: any) => React.createElement('input', props),
}));

jest.mock('@/contexts/OrganizationContext', () => ({
  useOrganization: () => ({ selectedOrganization: 'org-1' }),
}));

jest.mock('@/services/appApiService', () => ({
  appApiService: {
    getApp: jest.fn(),
    updateApp: jest.fn(),
    removeAppComponent: jest.fn(),
    unbindWorkflowFromApp: jest.fn(),
    bindWorkflowToApp: jest.fn(),
    setAppConfigValues: jest.fn(),
    addAppComponent: jest.fn(),
    updateAgentBinding: jest.fn(),
    publishApp: jest.fn(),
    unpublishApp: jest.fn(),
    listAppApiKeys: jest.fn(),
    getAppMetrics: jest.fn(),
    createAppApiKey: jest.fn(),
    revokeAppApiKey: jest.fn(),
  },
}));

jest.mock('@/services/workflowApiService', () => ({
  workflowApiService: {
    getWorkflow: jest.fn(),
    listWorkflows: jest.fn(),
  },
}));

jest.mock('@/services/agentConfigService', () => ({
  agentConfigService: {
    listAgentConfigs: jest.fn().mockResolvedValue([]),
    // A binding the server did not name is looked up by id; not-found.
    getAgentConfig: jest.fn().mockResolvedValue(null),
  },
}));

// Mock recharts to avoid rendering issues in jsdom
jest.mock('recharts', () => ({
  ResponsiveContainer: ({ children }: any) => React.createElement('div', { 'data-testid': 'responsive-container' }, children),
  LineChart: ({ children }: any) => React.createElement('div', { 'data-testid': 'line-chart' }, children),
  AreaChart: ({ children }: any) => React.createElement('div', { 'data-testid': 'area-chart' }, children),
  Line: () => null,
  Area: () => null,
  XAxis: () => null,
  YAxis: () => null,
  CartesianGrid: () => null,
  Tooltip: () => null,
  Legend: () => null,
}));

import { AppDetailView } from '../AppDetailView';

const baseApp = {
  appId: 'app-123',
  orgId: 'org-1',
  name: 'My Publish App',
  description: 'App for publish testing',
  workflowIds: ['wf-1'],
  agentBindings: [
    { agentId: 'agent-1', status: 'READY' as const, addedAt: '2024-01-01T00:00:00Z' },
  ],
  permissions: [
    { permissionId: 'perm-1', actions: ['s3:GetObject'], resources: ['arn:aws:s3:::bucket/*'], description: 'S3 read' },
  ],
  configSchema: JSON.stringify({ type: 'object' }),
  configValues: JSON.stringify({ key: 'val' }),
  createdBy: 'user-1',
  createdAt: '2024-01-01T00:00:00Z',
  updatedAt: '2024-01-15T00:00:00Z',
  version: 1,
};

const activeApp = { ...baseApp, status: 'APPROVED' as const };
const draftApp = { ...baseApp, status: 'DRAFT' as const };

const defaultProps = {
  appId: 'app-123',
  onBack: jest.fn(),
  onNavigate: jest.fn(),
};


const NOT_APPROVED =
  'App app-123 is not approved for publish (status: DRAFT). Submit it for review from the app page and have an administrator approve it, then publish.';

describe('AppDetailView — publish refused because the app is not approved (CIT-864)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    tabsOnValueChange = null;
    (workflowApiService.getWorkflow as jest.Mock).mockResolvedValue({
      workflowId: 'wf-1', name: 'Test WF', status: 'PUBLISHED', nodes: [{ id: 'n1' }],
    });
    (appApiService.listAppApiKeys as jest.Mock).mockResolvedValue([]);
    (appApiService.getAppMetrics as jest.Mock).mockResolvedValue({
      totalRequests: 0, successCount: 0, clientErrorCount: 0, serverErrorCount: 0,
      p50Latency: 0, p95Latency: 0, p99Latency: 0, timeSeries: [],
    });
  });

  async function openPublishDialogAndConfirm() {
    render(<AppDetailView {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText('Publish')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByText('Publish'));
    await waitFor(() => {
      expect(screen.getByText('Confirm Publish')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByText('Confirm Publish'));
  }

  it('reloads the app and ends on "Submit for review" with no Publish button', async () => {
    (appApiService.getApp as jest.Mock)
      .mockResolvedValueOnce(activeApp)
      .mockResolvedValue(draftApp);
    (appApiService.publishApp as jest.Mock).mockRejectedValue(new Error(NOT_APPROVED));

    await openPublishDialogAndConfirm();

    await waitFor(() => {
      expect(screen.getByText('Submit for review')).toBeInTheDocument();
    });
    expect(screen.queryAllByText('Publish')).toHaveLength(0);
    expect(appApiService.getApp).toHaveBeenCalledTimes(2);
  });

  it('shows the refusal message and offers no Retry', async () => {
    (appApiService.getApp as jest.Mock)
      .mockResolvedValueOnce(activeApp)
      .mockResolvedValue(draftApp);
    (appApiService.publishApp as jest.Mock).mockRejectedValue(new Error(NOT_APPROVED));

    await openPublishDialogAndConfirm();

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ description: NOT_APPROVED }),
      );
    });
    expect(screen.queryByText('Retry')).not.toBeInTheDocument();
    expect(screen.queryByText('Confirm Publish')).not.toBeInTheDocument();
  });

  it('keeps the dialog with Retry for any other publish failure', async () => {
    (appApiService.getApp as jest.Mock).mockResolvedValue(activeApp);
    (appApiService.publishApp as jest.Mock).mockRejectedValue(new Error('API Gateway provisioning failed'));

    await openPublishDialogAndConfirm();

    await waitFor(() => {
      expect(screen.getByText(/API Gateway provisioning failed/)).toBeInTheDocument();
    });
    expect(screen.getByText('Retry')).toBeInTheDocument();
    expect(appApiService.getApp).toHaveBeenCalledTimes(1);
  });
});
