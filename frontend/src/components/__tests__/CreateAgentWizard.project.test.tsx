/**
 * CreateAgentWizard — the Project a Create Worker request is made under
 * (CIT-850).
 *
 * Under strict governance the fabricator refuses a request that carries no
 * Project id, and the wizard sent none. The Agent Details step now offers the
 * caller's organisation's projects and sends the chosen id as `projectId`.
 * The resolver stays the control: this picker only keeps the choice honest.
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
  integrationServiceBackend: { listIntegrations: jest.fn().mockResolvedValue([]) },
}));
jest.mock('../../services/datastoreService', () => ({
  datastoreService: { listDataStores: jest.fn().mockResolvedValue([]) },
  DataStoreStatus: { CONNECTED: 'CONNECTED' },
  DataStoreCategory: {},
  DataStoreUsage: {},
}));
jest.mock('../../services/tagPolicyService', () => ({
  tagPolicyService: { getTagPolicy: jest.fn().mockResolvedValue(null) },
}));
jest.mock('../../services/projectService', () => ({
  projectService: { listProjects: jest.fn() },
}));

let orgContext: Record<string, unknown> = {};
jest.mock('../../contexts/OrganizationContext', () => ({
  useOrganization: () => orgContext,
}));

import { CreateAgentWizard } from '../CreateAgentWizard';
import { fabricatorService } from '../../services/fabricatorService';
import { projectService } from '../../services/projectService';

const fab = fabricatorService as unknown as { requestAgentCreation: jest.Mock };
const listProjects = projectService.listProjects as jest.Mock;

const PROJECTS = [
  { id: 'proj-a', name: 'Alpha Project', organization: 'acme-org' },
  { id: 'proj-b', name: 'Beta Project', organization: 'acme-org' },
  { id: 'proj-x', name: 'Rival Project', organization: 'other-org' },
  { id: 'proj-old', name: 'Legacy Project' },
];

function asMember() {
  orgContext = {
    selectedOrganization: 'acme-org',
    currentUser: { organization: 'acme-org' },
    isAdmin: false,
    organizationClaim: undefined,
  };
}

async function renderWizard() {
  render(<CreateAgentWizard onBack={jest.fn()} onComplete={jest.fn()} />);
  fireEvent.change(screen.getByPlaceholderText('e.g., Customer Support Agent'), {
    target: { value: 'Settlement Worker' },
  });
  fireEvent.change(screen.getByPlaceholderText(/Describe what this agent/), {
    target: { value: 'Reconciles settlements' },
  });
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled(),
  );
}

async function submit() {
  const next = () => screen.getByRole('button', { name: 'Next' });
  fireEvent.click(next()); // tools
  fireEvent.click(next()); // data stores & integrations
  fireEvent.click(next()); // review
  fireEvent.click(await screen.findByText('Create Agent'));
}

describe('CreateAgentWizard — project (CIT-850)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    asMember();
    listProjects.mockResolvedValue(PROJECTS);
    fab.requestAgentCreation.mockResolvedValue({ success: true, requestId: 'r1' });
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('offers only the projects of the caller\'s organisation', async () => {
    await renderWizard();

    const select = await screen.findByLabelText('Project');
    await screen.findByRole('option', { name: 'Alpha Project' });
    const names = Array.from(select.querySelectorAll('option')).map((o) => o.textContent);
    expect(names).toEqual(['No project', 'Alpha Project', 'Beta Project']);
  });

  it('submits the chosen project id with the creation request', async () => {
    await renderWizard();
    await screen.findByRole('option', { name: 'Beta Project' });
    fireEvent.change(screen.getByLabelText('Project'), { target: { value: 'proj-b' } });

    await submit();

    await waitFor(() =>
      expect(fab.requestAgentCreation).toHaveBeenCalledWith(
        expect.objectContaining({ projectId: 'proj-b', agentName: 'Settlement Worker' }),
      ),
    );
  });

  it('sends no projectId when no project is chosen', async () => {
    await renderWizard();
    await screen.findByRole('option', { name: 'Alpha Project' });

    await submit();

    await waitFor(() => expect(fab.requestAgentCreation).toHaveBeenCalled());
    expect(fab.requestAgentCreation.mock.calls[0][0].projectId).toBeUndefined();
  });

  it('offers a platform admin only the projects of its own organisation claim', async () => {
    orgContext = {
      selectedOrganization: 'All Organizations',
      currentUser: { organization: 'other-org' },
      isAdmin: true,
      organizationClaim: 'acme-org',
    };
    await renderWizard();

    await screen.findByRole('option', { name: 'Alpha Project' });
    expect(screen.queryByRole('option', { name: 'Rival Project' })).not.toBeInTheDocument();
  });

  it('offers a platform admin without an organisation claim no project', async () => {
    orgContext = {
      selectedOrganization: 'All Organizations',
      currentUser: { organization: 'acme-org' },
      isAdmin: true,
      organizationClaim: null,
    };
    await renderWizard();

    await waitFor(() => expect(listProjects).toHaveBeenCalled());
    expect(screen.queryByRole('option', { name: 'Alpha Project' })).not.toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'No project' })).toBeInTheDocument();
  });

  it('tells the user where a design assessment is completed', async () => {
    await renderWizard();

    expect(
      await screen.findByText(/Complete design assessment/),
    ).toBeInTheDocument();
  });

  it('still lets the user create a worker when the projects cannot be loaded, and says so', async () => {
    listProjects.mockRejectedValue(new Error('Failed to load projects. Please try again.'));
    await renderWizard();

    expect(await screen.findByText(/projects could not be loaded/i)).toBeInTheDocument();
    await submit();
    await waitFor(() => expect(fab.requestAgentCreation).toHaveBeenCalled());
  });

  it('shows the resolver\'s refusal of a project in the error banner', async () => {
    fab.requestAgentCreation.mockRejectedValue(new Error('Access denied'));
    await renderWizard();
    await screen.findByRole('option', { name: 'Alpha Project' });
    fireEvent.change(screen.getByLabelText('Project'), { target: { value: 'proj-a' } });

    await submit();

    expect(await screen.findByText('Access denied')).toBeInTheDocument();
  });
});
