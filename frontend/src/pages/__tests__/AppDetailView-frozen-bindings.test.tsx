/**
 * AppDetailView frozen workflow bindings (follow-up to CIT-630).
 * A PUBLISHED app serves its workflow set, so Bind Workflow and Unbind are
 * disabled with a hint; DRAFT apps keep both actions.
 */
import React from 'react';
import { render, screen, fireEvent, waitFor, act, within } from '@testing-library/react';
import '@testing-library/jest-dom';

type Kids = { children?: React.ReactNode };

// Mock UI components to avoid versioned import issues
jest.mock('@/components/ui/badge', () => ({
  Badge: ({ children, className }: Kids & { className?: string }) => React.createElement('span', { className }, children),
}));

jest.mock('@/components/ui/button', () => ({
  Button: ({
    children,
    variant,
    // size is a styling prop, not a DOM attribute
    size: _size,
    ...props
  }: React.ComponentProps<'button'> & { variant?: string; size?: string }) =>
    React.createElement('button', { 'data-variant': variant, ...props }, children),
}));

// Stateful Tabs mock that tracks active tab
let tabsOnValueChange: ((v: string) => void) | null = null;
jest.mock('@/components/ui/tabs', () => ({
  Tabs: ({ children, value, onValueChange }: Kids & { value?: string; onValueChange: (v: string) => void }) => {
    tabsOnValueChange = onValueChange;
    return React.createElement('div', { 'data-testid': 'tabs', 'data-value': value }, children);
  },
  TabsList: ({ children }: Kids) => React.createElement('div', { role: 'tablist' }, children),
  TabsTrigger: ({ children, value, className }: Kids & { value: string; className?: string }) =>
    React.createElement('button', {
      role: 'tab',
      'data-value': value,
      className,
      onClick: () => tabsOnValueChange?.(value),
    }, children),
  TabsContent: ({ children, value }: Kids & { value: string }) =>
    React.createElement('div', { role: 'tabpanel', 'data-tab': value }, children),
}));

jest.mock('@/components/ui/dialog', () => ({
  Dialog: ({ children, open }: Kids & { open?: boolean }) => open ? React.createElement('div', { 'data-testid': 'dialog' }, children) : null,
  DialogContent: ({ children }: Kids) => React.createElement('div', null, children),
  DialogHeader: ({ children }: Kids) => React.createElement('div', null, children),
  DialogTitle: ({ children }: Kids) => React.createElement('h2', null, children),
  DialogDescription: ({ children }: Kids) => React.createElement('p', null, children),
  DialogFooter: ({ children }: Kids) => React.createElement('div', null, children),
}));

jest.mock('@/components/ui/textarea', () => ({
  Textarea: (props: React.ComponentProps<'textarea'>) => React.createElement('textarea', props),
}));

jest.mock('@/components/ui/input', () => ({
  Input: (props: React.ComponentProps<'input'>) => React.createElement('input', props),
}));

jest.mock('@/components/ModelOverrideSelect', () => ({
  ModelOverrideSelect: (props: { value?: string; onChange: (v: string) => void }) =>
    React.createElement('input', {
      'data-testid': 'model-override',
      value: props.value || '',
      onChange: (e: React.ChangeEvent<HTMLInputElement>) => props.onChange(e.target.value),
    }),
}));

// RunWorkflowDialog: render inline when open, expose a "confirm" button that
// invokes onRun(workflowId) so the Run flow tests can drive through it.
jest.mock('@/components/RunWorkflowDialog', () => ({
  RunWorkflowDialog: ({ open, onRun, workflowId }: { open: boolean; onRun: (wfId: string) => void; workflowId: string }) =>
    open
      ? React.createElement('div', { 'data-testid': 'run-workflow-dialog' },
          React.createElement('button', {
            'data-testid': 'run-dialog-confirm',
            onClick: () => onRun(workflowId),
          }, 'Run'))
      : null,
}));

jest.mock('@/contexts/OrganizationContext', () => ({
  useOrganization: () => ({ selectedOrganization: 'org-1' }),
}));

jest.mock('@/services/appApiService', () => ({
  appApiService: {
    getApp: jest.fn(),
    listApps: jest.fn(),
    updateApp: jest.fn(),
    removeAppComponent: jest.fn(),
    unbindWorkflowFromApp: jest.fn(),
    bindWorkflowToApp: jest.fn(),
    setAppConfigValues: jest.fn(),
    addAppComponent: jest.fn(),
    updateAgentBinding: jest.fn(),
  },
}));

jest.mock('@/services/workflowApiService', () => ({
  workflowApiService: {
    getWorkflow: jest.fn(),
    listWorkflows: jest.fn(),
    publishWorkflow: jest.fn(),
    unpublishWorkflow: jest.fn(),
  },
}));

jest.mock('@/services/agentConfigService', () => ({
  agentConfigService: {
    listAgentConfigs: jest.fn().mockResolvedValue([]),
  },
}));

jest.mock('@/services/executionApiService', () => ({
  executionApiService: {
    startExecution: jest.fn(),
    listExecutions: jest.fn(),
    cancelExecution: jest.fn(),
    getExecution: jest.fn(),
  },
}));

// Capture subscription callbacks (both onAppStatusChange and onWorkflowProgress)
jest.mock('@/services/server', () => ({
  __esModule: true,
  default: {
    subscribe: jest.fn(),
  },
}));

jest.mock('sonner', () => ({
  toast: {
    success: jest.fn(),
    error: jest.fn(),
  },
}));

// Import after mocks
import { AppDetailView } from '../AppDetailView';
import { appApiService } from '../../services/appApiService';
import { workflowApiService } from '../../services/workflowApiService';
import { executionApiService } from '../../services/executionApiService';
import serverService from '../../services/server';

const mockApp = {
  appId: 'app-123',
  orgId: 'org-1',
  name: 'Test App',
  description: 'A test application',
  status: 'DRAFT' as const,
  workflowIds: ['wf-1'],
  agentBindings: [],
  permissions: [],
  configSchema: null,
  configValues: null,
  createdBy: 'user-1',
  createdAt: '2024-01-01T00:00:00Z',
  updatedAt: '2024-01-15T00:00:00Z',
  version: 1,
};

const publishedApp = { ...mockApp, status: 'PUBLISHED' as const };
const FROZEN_HINT = 'Unpublish the app first: a published app serves its workflows';
const SERVER_MESSAGE =
  'App app-123 is PUBLISHED: unpublish the app before changing its workflows';

const defaultProps = {
  appId: 'app-123',
  onBack: jest.fn(),
  onNavigate: jest.fn(),
};

describe('AppDetailView — frozen workflow bindings', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    tabsOnValueChange = null;
    (appApiService.getApp as jest.Mock).mockResolvedValue(mockApp);
    (appApiService.listApps as jest.Mock).mockResolvedValue({ items: [] });
    (workflowApiService.getWorkflow as jest.Mock).mockResolvedValue({
      workflowId: 'wf-1',
      name: 'Test Workflow',
      status: 'PUBLISHED',
      nodes: [{ id: 'n1' }],
    });
    (workflowApiService.listWorkflows as jest.Mock).mockResolvedValue({ items: [] });
    (executionApiService.listExecutions as jest.Mock).mockResolvedValue({ items: [] });
    (serverService.subscribe as jest.Mock).mockImplementation(() => jest.fn());
  });

  const openWorkflowsTab = async () => {
    render(<AppDetailView {...defaultProps} />);
    await waitFor(() => expect(screen.getByText('Test App')).toBeInTheDocument());
    fireEvent.click(screen.getByText('Workflows'));
    await waitFor(() => expect(screen.getByText('Test Workflow')).toBeInTheDocument());
  };

  describe('app is PUBLISHED', () => {
    beforeEach(() => {
      (appApiService.getApp as jest.Mock).mockResolvedValue(publishedApp);
    });

    it('disables the Bind Workflow button and Unbind with the hint as title', async () => {
      await openWorkflowsTab();

      const bind = screen.getByRole('button', { name: /bind workflow/i });
      expect(bind).toBeDisabled();
      expect(bind).toHaveAttribute('title', FROZEN_HINT);

      const unbind = screen.getByRole('button', { name: 'Unbind Test Workflow' });
      expect(unbind).toBeDisabled();
      expect(unbind).toHaveAttribute('title', FROZEN_HINT);
    });

    it('does not open the bind dialog or call the services when the buttons are clicked', async () => {
      await openWorkflowsTab();

      fireEvent.click(screen.getByRole('button', { name: /bind workflow/i }));
      fireEvent.click(screen.getByRole('button', { name: 'Unbind Test Workflow' }));

      expect(screen.queryByTestId('dialog')).not.toBeInTheDocument();
      expect(appApiService.bindWorkflowToApp).not.toHaveBeenCalled();
      expect(appApiService.unbindWorkflowFromApp).not.toHaveBeenCalled();
    });

    it('shows the frozen hint under the header', async () => {
      await openWorkflowsTab();

      expect(screen.getByTestId('workflows-frozen-hint')).toHaveTextContent(FROZEN_HINT);
    });

    it('disables the empty-state Bind Workflow button when no workflows are bound', async () => {
      (appApiService.getApp as jest.Mock).mockResolvedValue({ ...publishedApp, workflowIds: [] });
      render(<AppDetailView {...defaultProps} />);
      await waitFor(() => expect(screen.getByText('Test App')).toBeInTheDocument());
      fireEvent.click(screen.getByText('Workflows'));
      await waitFor(() =>
        expect(screen.getByText('No workflows bound to this app.')).toBeInTheDocument(),
      );

      const buttons = screen.getAllByRole('button', { name: /bind workflow/i });
      expect(buttons).toHaveLength(2);
      buttons.forEach((b) => {
        expect(b).toBeDisabled();
        expect(b).toHaveAttribute('title', FROZEN_HINT);
      });
    });

    it('does not open the dialog or call bindWorkflowToApp when either empty-state Bind Workflow button is clicked', async () => {
      (appApiService.getApp as jest.Mock).mockResolvedValue({ ...publishedApp, workflowIds: [] });
      render(<AppDetailView {...defaultProps} />);
      await waitFor(() => expect(screen.getByText('Test App')).toBeInTheDocument());
      fireEvent.click(screen.getByText('Workflows'));
      await waitFor(() =>
        expect(screen.getByText('No workflows bound to this app.')).toBeInTheDocument(),
      );

      const buttons = screen.getAllByRole('button', { name: /bind workflow/i });
      expect(buttons).toHaveLength(2);
      buttons.forEach((b) => fireEvent.click(b));

      expect(screen.queryByTestId('dialog')).not.toBeInTheDocument();
      expect(workflowApiService.listWorkflows).not.toHaveBeenCalled();
      expect(appApiService.bindWorkflowToApp).not.toHaveBeenCalled();
    });

    it('disables the per-row Bind button in an open picker dialog once the app becomes PUBLISHED', async () => {
      // Start as DRAFT, open the picker with one unbound workflow, then flip
      // the app to PUBLISHED through the status subscription.
      (appApiService.getApp as jest.Mock).mockResolvedValue(mockApp);
      (workflowApiService.listWorkflows as jest.Mock).mockResolvedValue({
        items: [{ workflowId: 'wf-2', name: 'Unbound Workflow', status: 'PUBLISHED', version: 1 }],
      });
      await openWorkflowsTab();

      fireEvent.click(screen.getByRole('button', { name: /bind workflow/i }));
      const row = await screen.findByTestId('picker-workflow-wf-2');
      const rowBind = within(row).getByRole('button', { name: /bind/i });
      expect(rowBind).not.toBeDisabled();
      expect(rowBind).not.toHaveAttribute('title');

      const statusCallback = (serverService.subscribe as jest.Mock).mock.calls[0][2] as (
        data: Record<string, unknown>,
      ) => void;
      act(() => {
        statusCallback({
          onAppStatusChange: {
            appId: 'app-123',
            previousStatus: 'DRAFT',
            newStatus: 'PUBLISHED',
            timestamp: '2024-01-16T00:00:00Z',
          },
        });
      });

      await waitFor(() =>
        expect(within(screen.getByTestId('picker-workflow-wf-2')).getByRole('button', { name: /bind/i })).toBeDisabled(),
      );
      const frozenRowBind = within(screen.getByTestId('picker-workflow-wf-2')).getByRole('button', { name: /bind/i });
      expect(frozenRowBind).toHaveAttribute('title', FROZEN_HINT);

      fireEvent.click(frozenRowBind);
      expect(appApiService.bindWorkflowToApp).not.toHaveBeenCalled();
    });
  });

  describe('app is DRAFT', () => {
    it('enables Bind Workflow and Unbind and shows no hint', async () => {
      await openWorkflowsTab();

      const bind = screen.getByRole('button', { name: /bind workflow/i });
      const unbind = screen.getByRole('button', { name: 'Unbind Test Workflow' });
      expect(bind).not.toBeDisabled();
      expect(unbind).not.toBeDisabled();
      expect(bind).not.toHaveAttribute('title');
      expect(unbind).not.toHaveAttribute('title');
      expect(screen.queryByTestId('workflows-frozen-hint')).not.toBeInTheDocument();
    });

    it('opens the bind dialog when Bind Workflow is clicked', async () => {
      await openWorkflowsTab();

      fireEvent.click(screen.getByRole('button', { name: /bind workflow/i }));

      await waitFor(() => expect(screen.getByTestId('dialog')).toBeInTheDocument());
    });

    it('calls unbindWorkflowFromApp when Unbind is clicked', async () => {
      (appApiService.unbindWorkflowFromApp as jest.Mock).mockResolvedValue(undefined);
      await openWorkflowsTab();

      fireEvent.click(screen.getByRole('button', { name: 'Unbind Test Workflow' }));

      await waitFor(() =>
        expect(appApiService.unbindWorkflowFromApp).toHaveBeenCalledWith('app-123', 'wf-1'),
      );
    });

    it('maps the backend PublishedAppBindingError message to the hint and keeps the raw message in console.warn', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      (appApiService.unbindWorkflowFromApp as jest.Mock).mockRejectedValue(new Error(SERVER_MESSAGE));
      await openWorkflowsTab();

      fireEvent.click(screen.getByRole('button', { name: 'Unbind Test Workflow' }));

      await waitFor(() => expect(screen.getByText(FROZEN_HINT)).toBeInTheDocument());
      expect(screen.queryByText(SERVER_MESSAGE)).not.toBeInTheDocument();
      expect(warn).toHaveBeenCalledWith(expect.any(String), SERVER_MESSAGE);
      warn.mockRestore();
    });
  });
});
