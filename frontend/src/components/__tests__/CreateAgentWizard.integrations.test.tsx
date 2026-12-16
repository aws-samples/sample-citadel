/**
 * CreateAgentWizard — the ticked integrations are what is submitted (CIT-831).
 *
 * The step "Data Stores & Integrations" listed only CONNECTED integrations, so a
 * capability broker (TESTED, it has no Connect step) could not be ticked at all.
 */
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';

jest.mock('sonner', () => ({
  toast: { error: jest.fn(), info: jest.fn(), success: jest.fn() },
}));
jest.mock('../../services/fabricatorService', () => ({
  fabricatorService: { requestAgentCreation: jest.fn() },
}));
jest.mock('../../services/toolConfigService', () => ({
  toolConfigService: { listToolConfigs: jest.fn().mockResolvedValue([]) },
}));
jest.mock('../../services/integrationServiceBackend', () => ({
  integrationServiceBackend: { listIntegrations: jest.fn() },
}));
jest.mock('../../services/datastoreService', () => ({
  datastoreService: { listDataStores: jest.fn().mockResolvedValue([]) },
  DataStoreStatus: { CONNECTED: 'CONNECTED' },
  DataStoreCategory: {},
  DataStoreUsage: {},
}));
jest.mock('../../services/projectService', () => ({
  projectService: { listProjects: jest.fn().mockResolvedValue([]) },
}));
jest.mock('../../services/tagPolicyService', () => ({
  tagPolicyService: { getTagPolicy: jest.fn().mockResolvedValue(null) },
}));
jest.mock('../../contexts/OrganizationContext', () => ({
  useOrganization: () => ({ selectedOrganization: 'acme-org' }),
}));

import { CreateAgentWizard } from '../CreateAgentWizard';
import { fabricatorService } from '../../services/fabricatorService';
import { integrationServiceBackend } from '../../services/integrationServiceBackend';

const fab = fabricatorService as unknown as { requestAgentCreation: jest.Mock };
const list = integrationServiceBackend.listIntegrations as jest.Mock;

const BROKER_ID = '5dc3b769-4838-46e2-92e1-207bfadd10c4';
const JIRA_ID = '0b9f1c2e-7f34-4d57-9d0e-2f6f1d3a8b11';
const OFF_ID = '9a1d6b0e-2c1b-4c7f-8f0f-3a5f7d1e2c44';
const BROKER_ARN = 'arn:aws:lambda:us-east-1:123456789012:function:citadel-cap-docparse-dev';

async function toIntegrationsStep() {
  render(<CreateAgentWizard onBack={jest.fn()} onComplete={jest.fn()} />);
  fireEvent.change(screen.getByPlaceholderText('e.g., Customer Support Agent'), {
    target: { value: 'Doc Agent' },
  });
  fireEvent.change(screen.getByPlaceholderText(/Describe what this agent/), {
    target: { value: 'Reads a document' },
  });
  const next = () => screen.getByRole('button', { name: 'Next' });
  await waitFor(() => expect(next()).toBeEnabled()); // options loaded
  fireEvent.click(next()); // tools
  fireEvent.click(next()); // data stores & integrations
  await screen.findByText('Data Stores & Integrations', { selector: 'h2' });
}

describe('CreateAgentWizard — integrations (CIT-831)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    list.mockResolvedValue([
      {
        integrationId: BROKER_ID,
        name: 'Document reader',
        integrationType: 'AWS_LAMBDA',
        status: 'TESTED',
        config: JSON.stringify({ lambdaArn: BROKER_ARN }),
      },
      { integrationId: JIRA_ID, name: 'Team Jira', integrationType: 'JIRA', status: 'CONNECTED', config: '{}' },
      { integrationId: OFF_ID, name: 'Old Slack', integrationType: 'SLACK', status: 'DISCONNECTED', config: '{}' },
    ]);
    fab.requestAgentCreation.mockResolvedValue({ success: true, requestId: 'r1' });
  });

  it('offers a TESTED capability broker next to the connected integrations', async () => {
    await toIntegrationsStep();

    expect(await screen.findByText('Team Jira')).toBeInTheDocument();
    expect(screen.getByText('Document reader')).toBeInTheDocument();
  });

  it('asks for the organisation\'s integrations without a status filter', async () => {
    await toIntegrationsStep();
    await screen.findByText('Team Jira');

    // A TESTED broker is not CONNECTED: a status argument would hide it.
    expect(list).toHaveBeenCalledWith('acme-org');
    expect(list.mock.calls.every((call) => call.length === 1)).toBe(true);
  });

  it('does not offer a disconnected integration that is not a broker', async () => {
    await toIntegrationsStep();
    await screen.findByText('Team Jira');

    expect(screen.queryByText('Old Slack')).not.toBeInTheDocument();
  });

  it('submits the ticked broker id with the creation request', async () => {
    await toIntegrationsStep();
    fireEvent.click(await screen.findByText('Document reader'));
    fireEvent.click(screen.getByRole('button', { name: 'Next' })); // review
    fireEvent.click(await screen.findByText('Create Agent'));

    await waitFor(() =>
      expect(fab.requestAgentCreation).toHaveBeenCalledWith(
        expect.objectContaining({ integrations: [BROKER_ID] }),
      ),
    );
  });
});
