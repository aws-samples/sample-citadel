/**
 * AgentDetails — role-gated Deprecate and Edit (CIT-660).
 *
 * The backend (updateAgentConfigRegistry, CIT-640) refuses to deprecate an
 * agent, or to edit a registry record whose status is not DRAFT, unless the
 * caller is admin or architect. The page mirrors that so it does not offer
 * what will be refused. The backend stays the control.
 */
import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';

let mockRole: string | undefined = 'admin';

jest.mock('../AgentConfig', () => ({
  AgentConfigTab: ({ canEdit }: { canEdit?: boolean }) =>
    React.createElement('div', null, canEdit === false ? 'details-read-only' : 'details-editable'),
}));
jest.mock('../AgentCode', () => ({
  AgentCodeTab: ({ canEdit }: { canEdit?: boolean }) =>
    React.createElement('div', null, canEdit === false ? 'code-read-only' : 'code-editable'),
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
jest.mock('../../contexts/OrganizationContext', () => ({
  useOrganization: () => ({ currentUser: { organization: 'default', role: mockRole } }),
}));
jest.mock('sonner', () => ({
  toast: { error: jest.fn(), info: jest.fn(), success: jest.fn() },
}));

import { AgentDetails } from '../AgentDetails';
import { agentConfigService } from '../../services/agentConfigService';

function registryAgent(state: string, registryStatus: string) {
  return {
    agentId: 'agent-1',
    name: 'Test Agent',
    config: { name: 'Test Agent' },
    state,
    categories: [],
    registryStatus,
  };
}

async function renderFor(role: string | undefined, agent: Record<string, unknown>) {
  mockRole = role;
  (agentConfigService.getAgentConfig as jest.Mock).mockResolvedValue(agent);
  render(<AgentDetails agentId={String(agent.agentId)} onBack={jest.fn()} />);
  await waitFor(() => expect(screen.getByText('Test Agent')).toBeInTheDocument());
}

describe('AgentDetails — role-gated Deprecate and Edit (CIT-660)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (agentConfigService.getAgentCode as jest.Mock).mockRejectedValue(new Error('no code'));
  });

  describe('non-draft registry record', () => {
    it.each(['developer', 'project-manager', 'org-admin', undefined])(
      'offers %s no Deprecate and a read-only details tab',
      async (role) => {
        await renderFor(role, registryAgent('active', 'APPROVED'));

        expect(screen.queryByText('Deprecate')).not.toBeInTheDocument();
        expect(screen.getByText('details-read-only')).toBeInTheDocument();
      },
    );

    it.each(['admin', 'architect'])('offers %s Deprecate and an editable details tab', async (role) => {
      await renderFor(role, registryAgent('active', 'APPROVED'));

      expect(screen.getByText('Deprecate')).toBeInTheDocument();
      expect(screen.getByText('details-editable')).toBeInTheDocument();
    });

    it('makes the code tab read-only for a developer', async () => {
      await renderFor('developer', registryAgent('active', 'APPROVED'));

      screen.getByRole('button', { name: /code/i }).click();

      expect(await screen.findByText('code-read-only')).toBeInTheDocument();
    });

    it('makes a REJECTED record read-only for a developer', async () => {
      await renderFor('developer', registryAgent('inactive', 'REJECTED'));

      expect(screen.getByText('details-read-only')).toBeInTheDocument();
    });
  });

  describe('DRAFT registry record', () => {
    it('keeps the details tab editable for a developer', async () => {
      await renderFor('developer', registryAgent('maintenance', 'DRAFT'));

      expect(screen.getByText('details-editable')).toBeInTheDocument();
    });
  });

  describe('legacy record with no registry status', () => {
    it('keeps the details tab editable for a developer', async () => {
      await renderFor('developer', {
        agentId: 'legacy-1',
        name: 'Test Agent',
        config: { name: 'Test Agent' },
        state: 'active',
        categories: [],
      });

      expect(screen.getByText('details-editable')).toBeInTheDocument();
    });
  });
});
