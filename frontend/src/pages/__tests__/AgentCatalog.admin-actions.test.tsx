/**
 * AgentCatalog unit tests: Deprecate and Delete wiring for inactive records
 * (CIT-537).
 *
 * AgentCard offers Deprecate and Delete on REJECTED, failed and incomplete
 * records. onToggleState derives its target from the current state, so for
 * an inactive card it would send "active"; the catalogue passes dedicated
 * handlers instead. A refused delete comes back as { success: false,
 * message } (not a thrown error) and its message, which names the apps and
 * workflows that still use the agent, must reach the user.
 */
import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';

jest.mock('@/contexts/OrganizationContext', () => ({
  useOrganization: () => ({
    currentUser: { role: 'admin' },
    selectedOrganization: 'org-1',
  }),
}));

jest.mock('@/services/agentConfigService', () => ({
  agentConfigService: {
    listAgentConfigs: jest.fn(),
    updateAgentConfig: jest.fn(),
    deleteAgentConfig: jest.fn(),
  },
}));

jest.mock('@/hooks/useFabricatorQueue', () => ({
  useFabricatorQueue: () => ({
    queueItems: [],
    reload: jest.fn(),
    addPendingItem: jest.fn(),
  }),
}));

jest.mock('@/components/TaskRunner', () => ({
  TaskRunner: () => React.createElement('div', { 'data-testid': 'task-runner' }),
}));

// Expose each callback the catalogue passes, without the real card's dialogs
// (AgentCard.test.tsx covers those).
jest.mock('@/components/AgentCard', () => ({
  AgentCard: ({ agent, onDeprecate, onDelete, userRole }: any) =>
    React.createElement(
      'div',
      { 'data-testid': `card-${agent.agentId}`, 'data-role': userRole },
      React.createElement('button', { onClick: () => onDeprecate?.(agent) }, `deprecate-${agent.agentId}`),
      React.createElement('button', { onClick: () => onDelete?.(agent) }, `delete-${agent.agentId}`),
    ),
}));

import { AgentCatalog } from '../AgentCatalog';
import { agentConfigService } from '../../services/agentConfigService';

const rejected = {
  agentId: 'agent-1',
  name: 'Rejected Agent',
  state: 'inactive',
  categories: [],
  config: {},
  registryStatus: 'REJECTED',
};

async function renderCatalog(agents: unknown[] = [rejected]) {
  (agentConfigService.listAgentConfigs as jest.Mock).mockResolvedValue(agents);
  render(<AgentCatalog />);
  await waitFor(() => expect(screen.getByTestId('card-agent-1')).toBeInTheDocument());
}

describe('AgentCatalog: admin actions on inactive records', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (agentConfigService.updateAgentConfig as jest.Mock).mockResolvedValue({});
    (agentConfigService.deleteAgentConfig as jest.Mock).mockResolvedValue({ success: true, message: 'deleted' });
  });

  it('passes the signed-in role to the card', async () => {
    await renderCatalog();

    expect(screen.getByTestId('card-agent-1')).toHaveAttribute('data-role', 'admin');
  });

  describe('Deprecate', () => {
    it('sends the deprecate intent "maintenance" for an inactive registry record, not "active"', async () => {
      await renderCatalog();

      fireEvent.click(screen.getByText('deprecate-agent-1'));

      await waitFor(() =>
        expect(agentConfigService.updateAgentConfig).toHaveBeenCalledWith({
          agentId: 'agent-1',
          state: 'maintenance',
        }),
      );
    });

    it('reloads the list afterwards', async () => {
      await renderCatalog();

      fireEvent.click(screen.getByText('deprecate-agent-1'));

      await waitFor(() => expect(agentConfigService.listAgentConfigs).toHaveBeenCalledTimes(2));
    });

    it('shows the error when the update is refused', async () => {
      (agentConfigService.updateAgentConfig as jest.Mock).mockRejectedValue(new Error('transition not allowed'));
      await renderCatalog();

      fireEvent.click(screen.getByText('deprecate-agent-1'));

      expect(await screen.findByText('transition not allowed')).toBeInTheDocument();
    });
  });

  describe('Delete', () => {
    it('calls deleteAgentConfig with the agent id and reloads the list on success', async () => {
      await renderCatalog();

      fireEvent.click(screen.getByText('delete-agent-1'));

      await waitFor(() => expect(agentConfigService.deleteAgentConfig).toHaveBeenCalledWith('agent-1'));
      await waitFor(() => expect(agentConfigService.listAgentConfigs).toHaveBeenCalledTimes(2));
    });

    it('shows the refusal message, with the referrer list, when the backend answers success: false', async () => {
      const message =
        'Cannot delete agent agent-1: it is still used by app "Claims" (app-1), workflow "Intake" (wf-1). Remove those references first; nothing was deleted.';
      (agentConfigService.deleteAgentConfig as jest.Mock).mockResolvedValue({ success: false, message });
      await renderCatalog();

      fireEvent.click(screen.getByText('delete-agent-1'));

      expect(await screen.findByText(message)).toBeInTheDocument();
    });

    it('does not reload the list when the delete is refused', async () => {
      (agentConfigService.deleteAgentConfig as jest.Mock).mockResolvedValue({ success: false, message: 'no' });
      await renderCatalog();

      fireEvent.click(screen.getByText('delete-agent-1'));
      await screen.findByText('no');

      expect(agentConfigService.listAgentConfigs).toHaveBeenCalledTimes(1);
    });

    it('falls back to a generic message when a refusal carries none', async () => {
      (agentConfigService.deleteAgentConfig as jest.Mock).mockResolvedValue({ success: false });
      await renderCatalog();

      fireEvent.click(screen.getByText('delete-agent-1'));

      expect(await screen.findByText('Failed to delete agent')).toBeInTheDocument();
    });

    it('shows the error when the call throws', async () => {
      (agentConfigService.deleteAgentConfig as jest.Mock).mockRejectedValue(new Error('network down'));
      await renderCatalog();

      fireEvent.click(screen.getByText('delete-agent-1'));

      expect(await screen.findByText('network down')).toBeInTheDocument();
    });
  });
});
