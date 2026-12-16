/**
 * agentConfigService Tests
 * Focused on searchAgentConfigs semantic search and client-side fallback.
 */

jest.mock('../server', () => ({
  __esModule: true,
  default: {
    query: jest.fn(),
    mutate: jest.fn(),
    subscribe: jest.fn(),
  },
}));

import serverService from '../server';
import { agentConfigService } from '../agentConfigService';
import { clearAll as clearQueryCache } from '../queryCache';

describe('agentConfigService.searchAgentConfigs', () => {
  beforeEach(() => { jest.clearAllMocks(); clearQueryCache(); });

  it('calls the searchAgentConfigs GraphQL query and parses config JSON', async () => {
    const raw = [
      {
        agentId: 'a-1',
        config: JSON.stringify({ name: 'Alpha', description: 'first agent' }),
        state: 'active',
        categories: ['ops'],
      },
      {
        agentId: 'a-2',
        config: { name: 'Beta', description: 'second agent' },
        state: 'inactive',
        categories: ['dev'],
      },
    ];
    (serverService.query as jest.Mock).mockResolvedValue({ searchAgentConfigs: raw });

    const result = await agentConfigService.searchAgentConfigs('alpha');

    expect(serverService.query).toHaveBeenCalledWith(
      expect.stringContaining('searchAgentConfigs'),
      { query: 'alpha' }
    );
    expect(result).toHaveLength(2);
    expect(result[0].config).toEqual({ name: 'Alpha', description: 'first agent' });
    expect(result[1].config).toEqual({ name: 'Beta', description: 'second agent' });
  });

  it('falls back to client-side filtering via listAgentConfigs when search errors out', async () => {
    const all = [
      {
        agentId: 'weather-bot',
        config: JSON.stringify({ name: 'Weather Bot', description: 'forecasts' }),
        state: 'active',
        categories: ['utility'],
      },
      {
        agentId: 'finance-bot',
        config: { name: 'Finance Bot', description: 'handles invoices' },
        state: 'active',
        categories: ['finance'],
      },
    ];

    (serverService.query as jest.Mock).mockImplementation((q: string) => {
      if (q.includes('searchAgentConfigs')) {
        return Promise.reject(new Error('Registry search unavailable'));
      }
      if (q.includes('listAgentConfigs')) {
        return Promise.resolve({ listAgentConfigs: all });
      }
      return Promise.resolve({});
    });

    const result = await agentConfigService.searchAgentConfigs('WEATHER');

    expect(result).toHaveLength(1);
    expect(result[0].agentId).toBe('weather-bot');
  });

  it('fallback matches against agentId, config.name, config.description, and categories', async () => {
    const all = [
      {
        agentId: 'aaa',
        config: { name: 'unrelated', description: 'nothing' },
        state: 'active',
        categories: ['other'],
      },
      {
        agentId: 'bbb',
        config: { name: 'FindMeByName', description: 'nothing' },
        state: 'active',
        categories: ['other'],
      },
      {
        agentId: 'ccc',
        config: { name: 'x', description: 'FindMeByDescription here' },
        state: 'active',
        categories: ['other'],
      },
      {
        agentId: 'ddd',
        config: { name: 'x', description: 'y' },
        state: 'active',
        categories: ['FindMeByCategory'],
      },
    ];

    (serverService.query as jest.Mock).mockImplementation((q: string) => {
      if (q.includes('searchAgentConfigs')) {
        return Promise.reject(new Error('boom'));
      }
      return Promise.resolve({ listAgentConfigs: all });
    });

    const byName = await agentConfigService.searchAgentConfigs('findmebyname');
    expect(byName.map((a) => a.agentId)).toEqual(['bbb']);

    const byDesc = await agentConfigService.searchAgentConfigs('findmebydescription');
    expect(byDesc.map((a) => a.agentId)).toEqual(['ccc']);

    const byCategory = await agentConfigService.searchAgentConfigs('findmebycategory');
    expect(byCategory.map((a) => a.agentId)).toEqual(['ddd']);
  });

  it('fallback with empty query returns all agents', async () => {
    const all = [
      { agentId: 'a', config: { name: 'A' }, state: 'active', categories: [] },
      { agentId: 'b', config: { name: 'B' }, state: 'active', categories: [] },
    ];

    (serverService.query as jest.Mock).mockImplementation((q: string) => {
      if (q.includes('searchAgentConfigs')) {
        return Promise.reject(new Error('fail'));
      }
      return Promise.resolve({ listAgentConfigs: all });
    });

    const result = await agentConfigService.searchAgentConfigs('');
    expect(result).toHaveLength(2);
  });
});

describe('parseAgentConfig (via listAgentConfigs)', () => {
  beforeEach(() => { jest.clearAllMocks(); clearQueryCache(); });

  it('parses a JSON string config into an object', async () => {
    const raw = [
      {
        agentId: 'json-str',
        config: JSON.stringify({ name: 'JsonAgent', description: 'from json string' }),
        state: 'active',
        categories: [],
      },
    ];
    (serverService.query as jest.Mock).mockResolvedValue({ listAgentConfigs: raw });

    const result = await agentConfigService.listAgentConfigs();
    expect(result[0].config).toEqual({ name: 'JsonAgent', description: 'from json string' });
  });

  it('passes through an already-parsed object config as-is', async () => {
    const raw = [
      {
        agentId: 'pre-parsed',
        config: { name: 'PreParsed', description: 'already an object' },
        state: 'active',
        categories: [],
      },
    ];
    (serverService.query as jest.Mock).mockResolvedValue({ listAgentConfigs: raw });

    const result = await agentConfigService.listAgentConfigs();
    expect(result[0].config).toEqual({ name: 'PreParsed', description: 'already an object' });
  });

  it('falls back to {} for a non-JSON string config', async () => {
    const raw = [
      {
        agentId: 'freetext',
        config: 'This is a plain text description, not JSON',
        state: 'active',
        categories: [],
      },
    ];
    (serverService.query as jest.Mock).mockResolvedValue({ listAgentConfigs: raw });

    const result = await agentConfigService.listAgentConfigs();
    expect(result[0].config).toEqual({});
  });

  it('falls back to {} for null/undefined config', async () => {
    const raw = [
      { agentId: 'null-cfg', config: null, state: 'active', categories: [] },
      { agentId: 'undef-cfg', state: 'active', categories: [] },
    ];
    (serverService.query as jest.Mock).mockResolvedValue({ listAgentConfigs: raw });

    const result = await agentConfigService.listAgentConfigs();
    expect(result[0].config).toEqual({});
    expect(result[1].config).toEqual({});
  });

  it('falls back to {} for a JSON primitive string (e.g. "42")', async () => {
    const raw = [
      { agentId: 'prim', config: '42', state: 'active', categories: [] },
    ];
    (serverService.query as jest.Mock).mockResolvedValue({ listAgentConfigs: raw });

    const result = await agentConfigService.listAgentConfigs();
    expect(result[0].config).toEqual({});
  });
});

describe('top-level description field propagation', () => {
  beforeEach(() => { jest.clearAllMocks(); clearQueryCache(); });

  it('preserves the top-level description from the GraphQL response', async () => {
    const raw = [
      {
        agentId: 'desc-agent',
        name: 'Described',
        description: 'Top-level description from resolver',
        config: JSON.stringify({ name: 'Described', description: 'config-level desc' }),
        state: 'active',
        categories: [],
      },
    ];
    (serverService.query as jest.Mock).mockResolvedValue({ listAgentConfigs: raw });

    const result = await agentConfigService.listAgentConfigs();
    expect(result[0].description).toBe('Top-level description from resolver');
  });

  it('preserves description as undefined when not present in the response', async () => {
    const raw = [
      {
        agentId: 'no-desc',
        config: { name: 'NoDesc' },
        state: 'active',
        categories: [],
      },
    ];
    (serverService.query as jest.Mock).mockResolvedValue({ listAgentConfigs: raw });

    const result = await agentConfigService.listAgentConfigs();
    expect(result[0].description).toBeUndefined();
  });
});
describe('a null list element (CIT-802)', () => {
  const good = (id: string) => ({
    agentId: id,
    config: JSON.stringify({ name: id }),
    state: 'active',
    categories: [],
  });

  beforeEach(() => {
    jest.clearAllMocks();
    clearQueryCache();
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('listAgentConfigs skips a null element and returns the other agents', async () => {
    (serverService.query as jest.Mock).mockResolvedValue({
      listAgentConfigs: [good('a-1'), null, good('a-2')],
    });

    const result = await agentConfigService.listAgentConfigs();

    expect(result.map((a) => a.agentId)).toEqual(['a-1', 'a-2']);
  });

  it('listAgentConfigs reports how many elements it skipped', async () => {
    (serverService.query as jest.Mock).mockResolvedValue({
      listAgentConfigs: [good('a-1'), null, null],
    });

    const result = await agentConfigService.listAgentConfigs();

    expect(result.skippedCount).toBe(2);
  });

  it('listAgentConfigs reports zero skipped when every element is present', async () => {
    (serverService.query as jest.Mock).mockResolvedValue({
      listAgentConfigs: [good('a-1')],
    });

    const result = await agentConfigService.listAgentConfigs();

    expect(result.skippedCount ?? 0).toBe(0);
  });

  it('listAgentConfigs returns an empty list when every element is null', async () => {
    (serverService.query as jest.Mock).mockResolvedValue({
      listAgentConfigs: [null, null],
    });

    const result = await agentConfigService.listAgentConfigs();

    expect(result).toEqual([]);
    expect(result.skippedCount).toBe(2);
  });

  it('listAgentConfigs keeps the count in the cached list', async () => {
    (serverService.query as jest.Mock).mockResolvedValue({
      listAgentConfigs: [good('a-1'), null],
    });

    await agentConfigService.listAgentConfigs();
    const second = await agentConfigService.listAgentConfigs();

    expect(serverService.query).toHaveBeenCalledTimes(1);
    expect(second.skippedCount).toBe(1);
  });

  it('listAgentConfigs logs the skipped count', async () => {
    (serverService.query as jest.Mock).mockResolvedValue({
      listAgentConfigs: [good('a-1'), null],
    });

    await agentConfigService.listAgentConfigs();

    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('1'), expect.anything());
  });

  it('searchAgentConfigs skips a null element and reports the count', async () => {
    (serverService.query as jest.Mock).mockResolvedValue({
      searchAgentConfigs: [good('a-1'), null],
    });

    const result = await agentConfigService.searchAgentConfigs('a');

    expect(result.map((a) => a.agentId)).toEqual(['a-1']);
    expect(result.skippedCount).toBe(1);
  });

  it('the client-side search fallback skips a null element too', async () => {
    (serverService.query as jest.Mock).mockImplementation((q: string) =>
      q.includes('searchAgentConfigs')
        ? Promise.reject(new Error('search unavailable'))
        : Promise.resolve({ listAgentConfigs: [good('a-1'), null] }),
    );

    const result = await agentConfigService.searchAgentConfigs('a-1');

    expect(result.map((a) => a.agentId)).toEqual(['a-1']);
  });
});

describe('updateAgentConfig mutation (CIT-848)', () => {
  beforeEach(() => { jest.clearAllMocks(); clearQueryCache(); });

  it('selects the registry status, so the caller sees the status the save left the agent in', async () => {
    (serverService.mutate as jest.Mock).mockResolvedValue({
      updateAgentConfig: {
        agentId: 'a-1',
        config: '{}',
        state: 'maintenance',
        registryStatus: 'DRAFT',
        updatedAt: '2026-12-16T06:59:28.565Z',
      },
    });

    const saved = await agentConfigService.updateAgentConfig({ agentId: 'a-1', config: {} });

    const document = (serverService.mutate as jest.Mock).mock.calls[0][0] as string;
    expect(document).toMatch(/updateAgentConfig\(input: \$input\) \{[^}]*registryStatus/);
    expect(saved.registryStatus).toBe('DRAFT');
  });
});
