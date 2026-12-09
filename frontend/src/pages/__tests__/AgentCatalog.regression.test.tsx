import React from 'react';
import { render, waitFor, fireEvent, screen } from '@testing-library/react';
import '@testing-library/jest-dom';

jest.mock('@/contexts/OrganizationContext', () => ({
  useOrganization: () => ({
    currentUser: { role: 'admin', organization: 'org-1' },
    selectedOrganization: 'org-1',
  }),
}));

jest.mock('@/services/agentConfigService', () => ({
  agentConfigService: {
    listAgentConfigs: jest.fn(),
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

import { AgentCatalog } from '../AgentCatalog';
import { agentConfigService } from '../../services/agentConfigService';

describe('AgentCatalog — regression: renders then vanishes', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('survives multiple state updates after agents load (search, filter, search again)', async () => {
    (agentConfigService.listAgentConfigs as jest.Mock).mockResolvedValue([
      {
        agentId: 'agent-1',
        state: 'active',
        categories: ['analytics', 'built-in', 'worker'],
        config: { name: 'Test Agent', description: 'desc', version: 'v1.0.0' },
      },
      {
        agentId: 'agent-2',
        state: 'inactive',
        categories: ['nlp'],
        config: { name: 'NLP Agent', description: 'desc2', version: 'v0.1.0' },
      },
    ]);
    const { container } = render(<AgentCatalog />);
    await waitFor(() =>
      expect(agentConfigService.listAgentConfigs).toHaveBeenCalled(),
    );
    await new Promise((r) => setTimeout(r, 100));
    expect(container.textContent).toContain('Test Agent');

    // Type in search box
    const searchInput = container.querySelector('input[type="search"]') as HTMLInputElement;
    expect(searchInput).not.toBeNull();
    fireEvent.change(searchInput, { target: { value: 'NLP' } });
    await new Promise((r) => setTimeout(r, 50));
    expect(container.textContent).toContain('NLP Agent');

    // Clear search
    fireEvent.change(searchInput, { target: { value: '' } });
    await new Promise((r) => setTimeout(r, 50));
    expect(container.textContent).toContain('Test Agent');
    expect(container.textContent).toContain('NLP Agent');

    // Click Analytics category
    const analyticsBtn = screen.queryByRole('button', { name: /Analytics/i });
    if (analyticsBtn) {
      fireEvent.click(analyticsBtn);
      await new Promise((r) => setTimeout(r, 50));
    }

    // Page should still be rendered and not crashed
    expect(container.textContent).toContain('AI Agents');
  });
});

describe('AgentCatalog — search and category filters match what the cards show', () => {
  const mockList = agentConfigService.listAgentConfigs as jest.Mock;

  const settle = () => new Promise((r) => setTimeout(r, 50));

  const renderCatalog = async (agents: unknown[]) => {
    mockList.mockResolvedValue(agents);
    const utils = render(<AgentCatalog />);
    await waitFor(() => expect(mockList).toHaveBeenCalled());
    await settle();
    return utils;
  };

  const search = async (container: HTMLElement, value: string) => {
    const input = container.querySelector(
      'input[type="search"]',
    ) as HTMLInputElement;
    fireEvent.change(input, { target: { value } });
    await settle();
  };

  const testAgent = {
    agentId: 'agent-1',
    state: 'active',
    categories: ['analytics'],
    config: { name: 'Test Agent', description: 'desc', version: 'v1.0.0' },
  };

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('matches a top-level registry name when config is empty', async () => {
    const { container } = await renderCatalog([
      testAgent,
      {
        agentId: 'reg-2',
        state: 'active',
        name: 'NLP Agent',
        description: 'registry text',
        config: {},
      },
    ]);

    await search(container, 'nlp');

    expect(screen.queryAllByText('NLP Agent')).toHaveLength(1);
    expect(screen.queryByText('Test Agent')).toBeNull();
  });

  it('matches a top-level registry description when config is empty', async () => {
    const { container } = await renderCatalog([
      testAgent,
      {
        agentId: 'reg-2',
        state: 'active',
        name: 'Reg Agent',
        description: 'Summarises tickets',
        config: '{}',
      },
    ]);

    await search(container, 'tickets');

    expect(screen.queryAllByText('Reg Agent')).toHaveLength(1);
    expect(screen.queryByText('Test Agent')).toBeNull();
  });

  it('matches case-insensitively', async () => {
    const { container } = await renderCatalog([testAgent]);

    await search(container, 'TEST');

    expect(screen.queryAllByText('Test Agent')).toHaveLength(1);
  });

  it('ignores leading and trailing whitespace in the query', async () => {
    const { container } = await renderCatalog([testAgent]);

    await search(container, ' test ');

    expect(screen.queryAllByText('Test Agent')).toHaveLength(1);
  });

  it('treats a whitespace-only query as no filter', async () => {
    const { container } = await renderCatalog([
      testAgent,
      {
        agentId: 'agent-2',
        state: 'active',
        categories: ['nlp'],
        config: { name: 'NLP Agent' },
      },
    ]);

    await search(container, '   ');

    expect(screen.queryAllByText('Test Agent')).toHaveLength(1);
    expect(screen.queryAllByText('NLP Agent')).toHaveLength(1);
  });

  it('shows only the selected category and the count badge equals the cards', async () => {
    await renderCatalog([
      testAgent,
      {
        agentId: 'agent-2',
        state: 'active',
        categories: ['nlp'],
        config: { name: 'NLP Agent' },
      },
      {
        agentId: 'agent-3',
        state: 'active',
        categories: ['Analytics'],
        config: { name: 'Second Analytics' },
      },
    ]);

    const analyticsButton = screen.getByRole('button', { name: /^analytics/i });
    fireEvent.click(analyticsButton);
    await settle();

    expect(screen.queryAllByText('Test Agent')).toHaveLength(1);
    expect(screen.queryAllByText('Second Analytics')).toHaveLength(1);
    expect(screen.queryByText('NLP Agent')).toBeNull();
    expect(analyticsButton).toHaveTextContent('2');
  });

  it('merges categories that differ only by case into one button', async () => {
    await renderCatalog([
      testAgent,
      {
        agentId: 'agent-3',
        state: 'active',
        categories: ['Analytics'],
        config: { name: 'Second Analytics' },
      },
    ]);

    expect(screen.getAllByRole('button', { name: /^analytics/i })).toHaveLength(
      1,
    );
  });

  it('renders the category icon instead of the generic bot icon on category buttons', async () => {
    await renderCatalog([testAgent]);

    const analyticsButton = screen.getByRole('button', { name: /^analytics/i });

    expect(analyticsButton.querySelector('svg.lucide-bot')).toBeNull();
    expect(analyticsButton.querySelector('svg')).not.toBeNull();
  });

  it('renders duplicate agentIds once without a duplicate-key warning', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    try {
      await renderCatalog([testAgent, { ...testAgent }]);

      expect(screen.queryAllByText('Test Agent')).toHaveLength(1);
      const keyWarnings = errorSpy.mock.calls.filter((call) =>
        /same key|unique "key"/i.test(String(call[0])),
      );
      expect(keyWarnings).toHaveLength(0);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('resets to all agents when the selected category disappears after a reload', async () => {
    mockList.mockResolvedValueOnce([
      {
        agentId: 'agent-1',
        state: 'active',
        categories: ['nlp'],
        config: { name: 'NLP Agent' },
      },
      {
        agentId: 'agent-2',
        state: 'active',
        categories: ['analytics'],
        config: { name: 'Test Agent' },
      },
    ]);
    mockList.mockResolvedValue([
      {
        agentId: 'agent-2',
        state: 'active',
        categories: ['analytics'],
        config: { name: 'Test Agent' },
      },
    ]);
    (agentConfigService.updateAgentConfig as jest.Mock).mockResolvedValue({});
    render(<AgentCatalog />);
    await waitFor(() => expect(mockList).toHaveBeenCalled());
    await settle();

    fireEvent.click(screen.getByRole('button', { name: /^nlp/i }));
    await settle();
    expect(screen.queryAllByText('NLP Agent')).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: /deactivate/i }));
    await waitFor(() => expect(mockList).toHaveBeenCalledTimes(2));
    await settle();

    expect(screen.queryAllByText('Test Agent')).toHaveLength(1);
    expect(screen.queryByText('No agents found')).toBeNull();
    expect(
      screen.getByRole('button', { name: /^all agents/i }).className,
    ).toContain('bg-primary');
  });
});
