/**
 * AgentTray (the canvas palette) with a null list element (CIT-802).
 *
 * The real agentConfigService runs against a mocked transport that answers
 * with a null element. The palette lists the other agents and says how many
 * were skipped, instead of showing "Failed to load agents".
 */
import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';

jest.mock('@/services/server', () => ({
  __esModule: true,
  default: { query: jest.fn(), mutate: jest.fn(), subscribe: jest.fn() },
}));

jest.mock('sonner', () => ({
  toast: { success: jest.fn(), error: jest.fn() },
}));

import { AgentTray } from '../AgentTray';
import serverService from '../../services/server';
import { clearAll as clearQueryCache } from '../../services/queryCache';

const agent = (id: string) => ({
  agentId: id,
  config: JSON.stringify({ name: `Name ${id}` }),
  state: 'active',
  categories: [],
});

describe('AgentTray — a null element in the agent list', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    clearQueryCache();
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('lists the other agents and shows no load error', async () => {
    (serverService.query as jest.Mock).mockResolvedValue({
      listAgentConfigs: [agent('a-1'), null, agent('a-2')],
    });

    render(<AgentTray />);

    expect(await screen.findByText('Name a-1')).toBeInTheDocument();
    expect(screen.getByText('Name a-2')).toBeInTheDocument();
    expect(screen.queryByText(/failed to load agents/i)).not.toBeInTheDocument();
  });

  it('shows a notice with the number of skipped agents', async () => {
    (serverService.query as jest.Mock).mockResolvedValue({
      listAgentConfigs: [agent('a-1'), null, null],
    });

    render(<AgentTray />);

    expect(
      await screen.findByText('2 agents could not be loaded and are not shown.'),
    ).toBeInTheDocument();
  });

  it('shows no notice when no element is null', async () => {
    (serverService.query as jest.Mock).mockResolvedValue({
      listAgentConfigs: [agent('a-1')],
    });

    render(<AgentTray />);

    await screen.findByText('Name a-1');
    expect(screen.queryByText(/could not be loaded/i)).not.toBeInTheDocument();
  });
});
