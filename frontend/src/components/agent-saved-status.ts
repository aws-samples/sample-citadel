import type { AgentConfig } from '../services/agentConfigService';

/**
 * What a save answered about an agent's status (CIT-848).
 *
 * A save can change the status: it returns an approved agent to Draft. The
 * catalog lists from the agents-table projection, which registry-sync writes a
 * few seconds after the registry record, so a list read right after the save
 * can still carry the old status. The save response is the newer fact.
 */
export interface SavedAgentStatus {
  registryStatus: string;
  state: AgentConfig['state'];
  /** The registry record's `updatedAt` after the save. */
  updatedAt: string;
}

/** Keep the status of a save response, or nothing when it cannot be ordered. */
export function savedStatusOf(
  saved: Pick<AgentConfig, 'registryStatus' | 'state' | 'updatedAt'> | undefined | null,
): SavedAgentStatus | undefined {
  if (!saved || !saved.registryStatus || !saved.updatedAt) return undefined;
  if (Number.isNaN(Date.parse(saved.updatedAt))) return undefined;
  return {
    registryStatus: saved.registryStatus,
    state: saved.state,
    updatedAt: saved.updatedAt,
  };
}

/**
 * Show a saved status over a list row that is older than the save. A row
 * projected at or after the save update time is newer, and shows as listed. A
 * row without a usable update time counts as older.
 */
export function withSavedStatus(
  agents: AgentConfig[],
  saved: Record<string, SavedAgentStatus>,
): AgentConfig[] {
  if (Object.keys(saved).length === 0) return agents;
  return agents.map((agent) => {
    const status = saved[agent.agentId];
    if (!status) return agent;
    const listed = agent.updatedAt ? Date.parse(agent.updatedAt) : Number.NaN;
    if (!Number.isNaN(listed) && listed >= Date.parse(status.updatedAt)) {
      return agent;
    }
    return { ...agent, registryStatus: status.registryStatus, state: status.state };
  });
}
