/**
 * listAgentOrgIds and listToolOrgIds (CIT-657 PR 3): the organisation of each
 * row, read apart from the list. `orgId` is non-null in the schema, so an
 * unstamped record comes back as a null element; it is skipped, not fatal.
 */
jest.mock('../server', () => ({ __esModule: true, default: { query: jest.fn() } }));

import serverService from '../server';
import { agentConfigService } from '../agentConfigService';
import { toolConfigService } from '../toolConfigService';

const query = serverService.query as jest.Mock;

beforeEach(() => jest.clearAllMocks());

describe('listAgentOrgIds', () => {
  it('maps agentId to orgId and skips null elements', async () => {
    query.mockResolvedValue({
      listAgentConfigs: [{ agentId: 'a1', orgId: 'org-A' }, null, { agentId: 'a2', orgId: 'org-B' }],
    });
    await expect(agentConfigService.listAgentOrgIds()).resolves.toEqual({ a1: 'org-A', a2: 'org-B' });
    expect(query.mock.calls[0][0]).toMatch(/listAgentConfigs\s*\{\s*agentId\s+orgId\s*\}/);
  });

  it('returns an empty map when the list is null', async () => {
    query.mockResolvedValue({ listAgentConfigs: null });
    await expect(agentConfigService.listAgentOrgIds()).resolves.toEqual({});
  });

  it('rejects when the query fails, so the caller can leave the rows as they were', async () => {
    query.mockRejectedValue(new Error('boom'));
    await expect(agentConfigService.listAgentOrgIds()).rejects.toThrow('boom');
  });
});

describe('listToolOrgIds', () => {
  it('maps toolId to orgId and skips null elements', async () => {
    query.mockResolvedValue({
      listToolConfigs: [null, { toolId: 't1', orgId: 'org-A' }],
    });
    await expect(toolConfigService.listToolOrgIds()).resolves.toEqual({ t1: 'org-A' });
    expect(query.mock.calls[0][0]).toMatch(/listToolConfigs\s*\{\s*toolId\s+orgId\s*\}/);
  });
});
