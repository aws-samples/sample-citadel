/**
 * What a save returned about an agent shows over a list row that is older than
 * the save (CIT-848).
 */
import { savedStatusOf, withSavedStatus } from '../agent-saved-status';
import type { AgentConfig } from '../../services/agentConfigService';

const row = (over: Partial<AgentConfig> = {}): AgentConfig => ({
  agentId: 'agent-1',
  config: {},
  state: 'active',
  registryStatus: 'APPROVED',
  updatedAt: '2026-12-12T04:57:11.000Z',
  ...over,
});

describe('savedStatusOf', () => {
  it('keeps the registry status, state and update time of a save response', () => {
    expect(
      savedStatusOf({
        registryStatus: 'DRAFT',
        state: 'maintenance',
        updatedAt: '2026-12-16T06:59:28.565Z',
      }),
    ).toEqual({
      registryStatus: 'DRAFT',
      state: 'maintenance',
      updatedAt: '2026-12-16T06:59:28.565Z',
    });
  });

  it('keeps nothing when the response has no registry status or no usable update time', () => {
    expect(savedStatusOf(undefined)).toBeUndefined();
    expect(savedStatusOf({ state: 'active' } as AgentConfig)).toBeUndefined();
    expect(
      savedStatusOf({ registryStatus: 'DRAFT', state: 'active', updatedAt: 'x' }),
    ).toBeUndefined();
  });
});

describe('withSavedStatus', () => {
  const saved = {
    'agent-1': {
      registryStatus: 'DRAFT',
      state: 'maintenance' as const,
      updatedAt: '2026-12-16T06:59:28.565Z',
    },
  };

  it('shows the saved status over a row that was projected before the save', () => {
    const [out] = withSavedStatus([row()], saved);

    expect(out.registryStatus).toBe('DRAFT');
    expect(out.state).toBe('maintenance');
  });

  it('keeps the other fields of the row', () => {
    const [out] = withSavedStatus([row({ categories: ['ops'] })], saved);

    expect(out.categories).toEqual(['ops']);
    expect(out.updatedAt).toBe('2026-12-12T04:57:11.000Z');
  });

  it('shows the row once it was projected after the save', () => {
    const projected = row({
      registryStatus: 'APPROVED',
      updatedAt: '2026-12-16T07:30:00.000Z',
    });

    expect(withSavedStatus([projected], saved)[0]).toBe(projected);
  });

  it('shows a row that has no update time as older than the save', () => {
    const [out] = withSavedStatus([row({ updatedAt: undefined })], saved);

    expect(out.registryStatus).toBe('DRAFT');
  });

  it('leaves other agents and an empty record alone', () => {
    const other = row({ agentId: 'agent-2' });
    const list = [other];

    expect(withSavedStatus(list, saved)[0]).toBe(other);
    expect(withSavedStatus(list, {})).toBe(list);
  });
});
