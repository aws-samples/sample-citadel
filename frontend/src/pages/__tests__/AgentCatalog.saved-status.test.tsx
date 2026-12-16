/**
 * AgentCatalog: the card shows the status a save returned (CIT-848).
 *
 * A save returns an approved agent to Draft. The catalog re-lists straight
 * away, and the list reads the projection row, which registry-sync writes a
 * few seconds later, so the first list still says APPROVED. The card must show
 * what the save answered until the projection catches up.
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
    listAgentOrgIds: jest.fn().mockResolvedValue({}),
    updateAgentConfig: jest.fn(),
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

// A card that only shows its status and offers a configure and a toggle button.
jest.mock('@/components/AgentCard', () => ({
  AgentCard: ({ agent, onConfigure, onToggleState }: any) =>
    React.createElement(
      'div',
      null,
      React.createElement('span', { 'data-testid': 'status' }, String(agent.registryStatus)),
      React.createElement('button', { onClick: () => onConfigure(agent.agentId) }, 'configure'),
      React.createElement('button', { onClick: () => onToggleState(agent) }, 'toggle'),
    ),
}));

// A details page whose save reports the response the service returned.
jest.mock('@/components/AgentDetails', () => ({
  AgentDetails: ({ onSave }: any) =>
    React.createElement(
      'button',
      {
        onClick: () =>
          onSave({
            agentId: 'agent-1',
            registryStatus: 'DRAFT',
            state: 'maintenance',
            updatedAt: '2026-12-16T06:59:28.565Z',
          }),
      },
      'save',
    ),
}));

import { AgentCatalog } from '../AgentCatalog';
import { agentConfigService } from '../../services/agentConfigService';

const approvedRow = {
  agentId: 'agent-1',
  name: 'Settlement',
  state: 'active',
  categories: [],
  config: {},
  registryStatus: 'APPROVED',
  updatedAt: '2026-12-12T04:57:11.000Z',
};

describe('AgentCatalog: status after a save (CIT-848)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (agentConfigService.listAgentConfigs as jest.Mock).mockResolvedValue([approvedRow]);
  });

  it('shows Draft when the list read after the save still says APPROVED', async () => {
    render(<AgentCatalog />);
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('APPROVED'));

    fireEvent.click(screen.getByText('configure'));
    fireEvent.click(await screen.findByText('save'));

    await waitFor(() => expect(screen.getByTestId('status')).toBeInTheDocument());
    expect(screen.getByTestId('status')).toHaveTextContent('DRAFT');
  });

  it('shows the list again once the projection row is newer than the save', async () => {
    render(<AgentCatalog />);
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('APPROVED'));
    fireEvent.click(screen.getByText('configure'));
    (agentConfigService.listAgentConfigs as jest.Mock).mockResolvedValue([
      { ...approvedRow, registryStatus: 'APPROVED', updatedAt: '2026-12-16T07:30:00.000Z' },
    ]);

    fireEvent.click(await screen.findByText('save'));

    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('APPROVED'));
  });

  it('shows the status a toggle returned over an older list row', async () => {
    (agentConfigService.updateAgentConfig as jest.Mock).mockResolvedValue({
      agentId: 'agent-1',
      registryStatus: 'DEPRECATED',
      state: 'maintenance',
      updatedAt: '2026-12-16T08:00:00.000Z',
    });
    render(<AgentCatalog />);
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('APPROVED'));

    fireEvent.click(screen.getByText('toggle'));

    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('DEPRECATED'));
  });
});
