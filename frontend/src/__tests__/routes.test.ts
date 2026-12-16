/**
 * Route table and the mapping from a URL to the sidebar item that is current
 * (CIT-810). Grouping the navigation moves no URL; this pins all of them.
 */
import { ROUTE_PATHS, navIdToPath, pathToNavId } from '../routes';

describe('ROUTE_PATHS', () => {
  it('keeps every URL the console had before the navigation was grouped', () => {
    expect(ROUTE_PATHS).toEqual({
      dashboard: '/dashboard',
      'intake-requests': '/intake-requests',
      'agentic-studio': '/agentic-studio',
      'agent-apps': '/agent-apps',
      'agent-catalog': '/agent-catalog',
      tools: '/tools',
      governance: '/governance',
      integrations: '/integrations',
      'data-stores': '/data-stores',
      'model-config': '/model-config',
      team: '/team',
      approvals: '/approvals',
      observability: '/observability',
      cost: '/cost',
    });
  });

  it('maps an item id to its URL and an unknown id to the dashboard', () => {
    expect(navIdToPath('agent-catalog')).toBe('/agent-catalog');
    expect(navIdToPath('nope')).toBe('/dashboard');
  });
});

describe('pathToNavId', () => {
  it.each(Object.entries(ROUTE_PATHS))('maps %s to its own URL %s and back', (id, path) => {
    expect(pathToNavId(path)).toBe(id);
  });

  it('marks Blueprints (not Dashboard) on a workflow in the studio', () => {
    expect(pathToNavId('/agentic-studio/workflows/wf-1')).toBe('agentic-studio');
  });

  it('marks Blueprints on any studio sub-path', () => {
    expect(pathToNavId('/agentic-studio/anything/else')).toBe('agentic-studio');
  });

  it('does not treat a path that merely starts with the same letters as the studio', () => {
    expect(pathToNavId('/agentic-studiox')).toBe('dashboard');
    expect(pathToNavId('/agentic-studio-old/1')).toBe('dashboard');
  });

  it.each([
    ['/agent-apps/app-1', 'agent-apps'],
    ['/agent-apps/app-1/publish-confirmation', 'agent-apps'],
    ['/agent-apps/app-1/api-dashboard', 'agent-apps'],
    ['/agent-apps/new', 'agent-apps'],
    ['/implementation/p-1', 'agentic-studio'],
    ['/governance/ledger', 'governance'],
    ['/observability/trace/execution/e-1', 'observability'],
    ['/cost', 'cost'],
  ])('keeps %s on %s', (path, id) => {
    expect(pathToNavId(path)).toBe(id);
  });
});
