/**
 * AgentDetails code loading (CIT-809): getAgentCode takes the registry
 * record id, not the agent name, and a failed load reaches the Code tab
 * instead of being swallowed behind placeholder text.
 */
import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';

jest.mock('../AgentConfig', () => ({
  AgentConfigTab: () => React.createElement('div', null, 'config tab'),
}));
jest.mock('../AgentCode', () => ({
  AgentCodeTab: ({ agentCode, loadError, onRetry }: any) =>
    React.createElement(
      'div',
      null,
      React.createElement('pre', { 'data-testid': 'code' }, agentCode),
      loadError ? React.createElement('p', { role: 'alert' }, loadError) : null,
      onRetry ? React.createElement('button', { onClick: onRetry }, 'retry') : null,
    ),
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
  useOrganization: () => ({ currentUser: { organization: 'default', role: 'admin' } }),
}));
jest.mock('sonner', () => ({ toast: { error: jest.fn(), info: jest.fn(), success: jest.fn() } }));

import { AgentDetails } from '../AgentDetails';
import { agentConfigService } from '../../services/agentConfigService';

const svc = agentConfigService as unknown as Record<string, jest.Mock>;
const RECORD_ID = 'a1b2c3d4e5f6';

async function openCodeTab() {
  render(<AgentDetails agentId={RECORD_ID} onBack={jest.fn()} />);
  await waitFor(() => expect(screen.getByText('Code')).toBeInTheDocument());
  fireEvent.click(screen.getByText('Code'));
}

describe('AgentDetails code loading (CIT-809)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    svc.getAgentConfig.mockResolvedValue({
      agentId: RECORD_ID,
      name: 'Test Agent',
      config: { name: 'Test Agent' },
      state: 'active',
      categories: [],
    });
  });
  afterEach(() => jest.restoreAllMocks());

  it('asks for the code by record id, not by the agent name', async () => {
    svc.getAgentCode.mockResolvedValue({ agentId: RECORD_ID, code: 'print(1)' });

    await openCodeTab();

    await waitFor(() => expect(svc.getAgentCode).toHaveBeenCalledTimes(1));
    expect(svc.getAgentCode).toHaveBeenCalledWith(RECORD_ID);
    await waitFor(() => expect(screen.getByTestId('code')).toHaveTextContent('print(1)'));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('passes a failed load to the Code tab with the cause and the agent id', async () => {
    svc.getAgentCode.mockRejectedValue(new Error('ValidationException: recordId'));

    await openCodeTab();

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('ValidationException: recordId');
    expect(alert).toHaveTextContent(RECORD_ID);
  });

  it('retries the load and clears the error when it then succeeds', async () => {
    svc.getAgentCode
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce({ agentId: RECORD_ID, code: 'print(2)' });

    await openCodeTab();
    await screen.findByRole('alert');

    fireEvent.click(screen.getByText('retry'));

    await waitFor(() => expect(screen.getByTestId('code')).toHaveTextContent('print(2)'));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(svc.getAgentCode).toHaveBeenLastCalledWith(RECORD_ID);
  });
});
