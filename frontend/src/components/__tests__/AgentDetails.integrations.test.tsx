/**
 * AgentDetails — saving an approved agent's integrations (CIT-831).
 *
 * Uses the real Details tab: ticking an integration and saving an approved
 * agent says that it returns to Draft, and the saved config carries the ids in
 * requiredPermissions.integrations.
 */
import React from 'react';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom';

jest.mock('../AgentCode', () => ({
  AgentCodeTab: () => React.createElement('div', null, 'code-tab'),
}));
jest.mock('../ApprovalHistory', () => ({ ApprovalHistory: () => null }));

jest.mock('../../services/agentConfigService', () => ({
  agentConfigService: {
    getAgentConfig: jest.fn(),
    updateAgentConfig: jest.fn(),
    deleteAgentConfig: jest.fn(),
    getAgentCode: jest.fn(),
    updateAgentCode: jest.fn(),
  },
}));
jest.mock('../../services/tagPolicyService', () => ({
  tagPolicyService: { getTagPolicy: jest.fn().mockResolvedValue(null) },
}));
jest.mock('../../services/integrationServiceBackend', () => ({
  integrationServiceBackend: { listIntegrations: jest.fn() },
}));
jest.mock('../../contexts/OrganizationContext', () => ({
  useOrganization: () => ({
    currentUser: { organization: 'org-1', role: 'architect' },
  }),
}));
jest.mock('sonner', () => ({
  toast: { error: jest.fn(), info: jest.fn(), success: jest.fn() },
}));

import { AgentDetails } from '../AgentDetails';
import { agentConfigService } from '../../services/agentConfigService';
import { integrationServiceBackend } from '../../services/integrationServiceBackend';

const BROKER_ID = '5dc3b769-4838-46e2-92e1-207bfadd10c4';
const BROKER_ARN = 'arn:aws:lambda:us-east-1:123456789012:function:citadel-cap-docparse-dev';

function agent(registryStatus: string, state = 'active') {
  return {
    agentId: 'agent-1',
    name: 'Test Agent',
    config: { name: 'Test Agent', version: '1', requiredPermissions: { integrations: [] } },
    state,
    categories: [],
    registryStatus,
  };
}

async function openEditor(registryStatus: string, state?: string) {
  (agentConfigService.getAgentConfig as jest.Mock).mockResolvedValue(agent(registryStatus, state));
  (agentConfigService.getAgentCode as jest.Mock).mockRejectedValue(new Error('no code'));
  (integrationServiceBackend.listIntegrations as jest.Mock).mockResolvedValue([
    {
      integrationId: BROKER_ID,
      name: 'Document reader',
      integrationType: 'AWS_LAMBDA',
      status: 'TESTED',
      config: JSON.stringify({ lambdaArn: BROKER_ARN }),
    },
  ]);
  render(<AgentDetails agentId="agent-1" onBack={jest.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
  const g = await screen.findByRole('group', { name: 'Integrations' });
  fireEvent.click(await within(g).findByRole('checkbox', { name: /Document reader/ }));
}

describe('AgentDetails — integrations (CIT-831)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (agentConfigService.updateAgentConfig as jest.Mock).mockResolvedValue({});
  });

  it("lists the integrations of the caller's own organisation", async () => {
    await openEditor('DRAFT', 'inactive');

    expect(integrationServiceBackend.listIntegrations).toHaveBeenCalledWith('org-1');
    expect(integrationServiceBackend.listIntegrations).not.toHaveBeenCalledWith('another-org');
  });

  it('asks before saving an approved agent and says it returns to Draft', async () => {
    await openEditor('APPROVED');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(await screen.findByText('Saving will require re-approval')).toBeInTheDocument();
    expect(screen.getByText(/moves it back to Draft/)).toBeInTheDocument();
    expect(agentConfigService.updateAgentConfig).not.toHaveBeenCalled();
  });

  it('saves the declared integration after the approved agent is confirmed', async () => {
    await openEditor('APPROVED');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(agentConfigService.updateAgentConfig).toHaveBeenCalled());
    const sent = (agentConfigService.updateAgentConfig as jest.Mock).mock.calls[0][0];
    expect(sent.config.requiredPermissions.integrations).toEqual([BROKER_ID]);
  });

  it('saves a draft agent without a confirmation', async () => {
    await openEditor('DRAFT', 'inactive');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(agentConfigService.updateAgentConfig).toHaveBeenCalled());
    const sent = (agentConfigService.updateAgentConfig as jest.Mock).mock.calls[0][0];
    expect(sent.config.requiredPermissions.integrations).toEqual([BROKER_ID]);
    expect(screen.queryByText('Saving will require re-approval')).not.toBeInTheDocument();
  });
});
