/**
 * Declaring an agent's integrations in the console (CIT-831).
 *
 * The agent's Details tab gets a labelled group of checkboxes that lists the
 * organisation's integrations, capability brokers included, and writes
 * config.requiredPermissions.integrations. Before, the only route was the raw
 * JSON text box of the generic config editor.
 */
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom';

jest.mock('../../services/integrationServiceBackend', () => ({
  integrationServiceBackend: { listIntegrations: jest.fn() },
}));

import { AgentConfigTab } from '../AgentConfig';
import { integrationServiceBackend } from '../../services/integrationServiceBackend';
import type { AgentConfig } from '../../services/agentConfigService';

const list = integrationServiceBackend.listIntegrations as jest.Mock;

const BROKER_ID = '5dc3b769-4838-46e2-92e1-207bfadd10c4';
const JIRA_ID = '0b9f1c2e-7f34-4d57-9d0e-2f6f1d3a8b11';
const OFF_ID = '9a1d6b0e-2c1b-4c7f-8f0f-3a5f7d1e2c44';
const BROKER_ARN = 'arn:aws:lambda:us-east-1:123456789012:function:citadel-cap-docparse-dev';

const integrations = [
  {
    integrationId: BROKER_ID,
    name: 'Document reader',
    integrationType: 'AWS_LAMBDA',
    status: 'TESTED',
    config: JSON.stringify({ lambdaArn: BROKER_ARN }),
  },
  {
    integrationId: JIRA_ID,
    name: 'Team Jira',
    integrationType: 'JIRA',
    status: 'CONNECTED',
    config: '{}',
  },
  {
    integrationId: OFF_ID,
    name: 'Old Slack',
    integrationType: 'SLACK',
    status: 'DISCONNECTED',
    config: '{}',
  },
];

const agent: AgentConfig = {
  agentId: 'agent-1',
  name: 'Test Agent',
  config: {},
  state: 'active',
  registryStatus: 'DRAFT',
  categories: [],
};

function renderTab(opts: {
  config?: any;
  isEditing?: boolean;
  isCreating?: boolean;
  agentOverride?: AgentConfig;
  orgId?: string | undefined;
  onFormDataChange?: jest.Mock;
}) {
  const onFormDataChange = opts.onFormDataChange ?? jest.fn();
  render(
    <AgentConfigTab
      agent={opts.agentOverride ?? agent}
      isCreating={opts.isCreating ?? false}
      isEditing={opts.isEditing ?? true}
      formData={{ agentId: 'agent-1', config: opts.config ?? { name: 'Test Agent' } }}
      onFormDataChange={onFormDataChange}
      onStartEdit={jest.fn()}
      onSave={jest.fn()}
      onCancel={jest.fn()}
      integrationsOrgId={'orgId' in opts ? opts.orgId : 'org-1'}
    />,
  );
  return onFormDataChange;
}

async function group() {
  return screen.findByRole('group', { name: 'Integrations' });
}

describe('AgentConfigTab — integrations control (CIT-831)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    list.mockResolvedValue(integrations);
  });

  it('lists the organisation\'s integrations as labelled checkboxes, a capability broker among them', async () => {
    renderTab({});
    const g = await group();

    expect(list).toHaveBeenCalledWith('org-1');
    expect(within(g).getByRole('checkbox', { name: /Document reader/ })).toBeInTheDocument();
    expect(within(g).getByRole('checkbox', { name: /Team Jira/ })).toBeInTheDocument();
    expect(within(g).getByText('Capability broker')).toBeInTheDocument();
  });

  it('checks the integrations the agent already declares', async () => {
    renderTab({ config: { requiredPermissions: { integrations: [BROKER_ID] } } });
    const g = await group();

    expect(within(g).getByRole('checkbox', { name: /Document reader/ })).toBeChecked();
    expect(within(g).getByRole('checkbox', { name: /Team Jira/ })).not.toBeChecked();
  });

  it('writes the ticked id to requiredPermissions.integrations and keeps the other permissions', async () => {
    const onChange = renderTab({
      config: {
        name: 'Test Agent',
        requiredPermissions: { models: ['m1'], dataStores: ['ds1'], integrations: [] },
      },
    });
    const g = await group();

    fireEvent.click(within(g).getByRole('checkbox', { name: /Document reader/ }));

    expect(onChange).toHaveBeenCalledWith({
      agentId: 'agent-1',
      config: {
        name: 'Test Agent',
        requiredPermissions: { models: ['m1'], dataStores: ['ds1'], integrations: [BROKER_ID] },
      },
    });
  });

  it('removes an id when its box is unticked', async () => {
    const onChange = renderTab({
      config: { requiredPermissions: { integrations: [BROKER_ID, JIRA_ID] } },
    });
    const g = await group();

    fireEvent.click(within(g).getByRole('checkbox', { name: /Document reader/ }));

    expect(onChange.mock.calls[0][0].config.requiredPermissions.integrations).toEqual([JIRA_ID]);
  });

  it('creates requiredPermissions when the agent has none', async () => {
    const onChange = renderTab({ config: { name: 'Test Agent' } });
    const g = await group();

    fireEvent.click(within(g).getByRole('checkbox', { name: /Team Jira/ }));

    expect(onChange.mock.calls[0][0].config).toEqual({
      name: 'Test Agent',
      requiredPermissions: { integrations: [JIRA_ID] },
    });
  });

  it('does not offer the raw JSON box for requiredPermissions.integrations any more', async () => {
    renderTab({ config: { requiredPermissions: { integrations: [BROKER_ID] } } });
    await group();

    expect(screen.queryByDisplayValue(JSON.stringify([BROKER_ID]))).not.toBeInTheDocument();
  });

  it('keeps the other requiredPermissions fields editable as before', async () => {
    renderTab({ config: { requiredPermissions: { models: ['m1'], integrations: [] } } });
    await group();

    expect(screen.getByDisplayValue('["m1"]')).toBeInTheDocument();
  });

  it('disables every checkbox while the agent is not being edited', async () => {
    renderTab({
      isEditing: false,
      config: { requiredPermissions: { integrations: [BROKER_ID] } },
    });
    const g = await group();

    for (const box of within(g).getAllByRole('checkbox')) {
      expect(box).toBeDisabled();
    }
  });

  it('does not offer an integration that cannot be used, but lets an existing declaration be removed', async () => {
    const onChange = renderTab({
      config: { requiredPermissions: { integrations: [OFF_ID] } },
    });
    const g = await group();

    const off = within(g).getByRole('checkbox', { name: /Old Slack/ });
    expect(off).toBeChecked();
    expect(off).toBeEnabled();
    fireEvent.click(off);
    expect(onChange.mock.calls[0][0].config.requiredPermissions.integrations).toEqual([]);
  });

  it('disables an unused integration that is not connected', async () => {
    renderTab({ config: { requiredPermissions: { integrations: [] } } });
    const g = await group();

    expect(within(g).getByRole('checkbox', { name: /Old Slack/ })).toBeDisabled();
  });

  it('shows a declared id that is not in the list as unknown, so it can be removed', async () => {
    const onChange = renderTab({
      config: { requiredPermissions: { integrations: ['gone-1234'] } },
    });
    const g = await group();

    const box = within(g).getByRole('checkbox', { name: /Unknown integration gone-1234/ });
    expect(box).toBeChecked();
    fireEvent.click(box);
    expect(onChange.mock.calls[0][0].config.requiredPermissions.integrations).toEqual([]);
  });

  it('says so, and still shows the declared ids, when the list cannot be loaded', async () => {
    list.mockRejectedValue(new Error('boom'));
    renderTab({ config: { requiredPermissions: { integrations: [BROKER_ID] } } });

    expect(await screen.findByRole('alert')).toHaveTextContent(/Could not load integrations/);
    expect(
      screen.getByRole('checkbox', { name: new RegExp(`Unknown integration ${BROKER_ID}`) }),
    ).toBeChecked();
  });

  it('says that an approved agent returns to Draft when its integrations change', async () => {
    renderTab({ agentOverride: { ...agent, registryStatus: 'APPROVED' } });
    const g = await group();

    expect(within(g).getByText(/returns it to Draft/i)).toBeInTheDocument();
  });

  it('does not say it for a draft agent', async () => {
    renderTab({});
    const g = await group();

    expect(within(g).queryByText(/returns it to Draft/i)).not.toBeInTheDocument();
  });

  it('shows an empty-state line when the organisation has no integrations', async () => {
    list.mockResolvedValue([]);
    renderTab({});
    const g = await group();

    await waitFor(() => expect(within(g).getByText(/No integrations in this organisation/)).toBeInTheDocument());
  });

  it('leaves the raw editor alone when requiredPermissions is not an object', async () => {
    renderTab({ config: { requiredPermissions: 'oops' } });

    await waitFor(() => expect(screen.getByDisplayValue('oops')).toBeInTheDocument());
    expect(screen.queryByRole('group', { name: 'Integrations' })).not.toBeInTheDocument();
    expect(list).not.toHaveBeenCalled();
  });

  it('shows no control, and reads no integrations, when no organisation is given', async () => {
    renderTab({ orgId: undefined });

    expect(screen.queryByRole('group', { name: 'Integrations' })).not.toBeInTheDocument();
    expect(list).not.toHaveBeenCalled();
  });
});
