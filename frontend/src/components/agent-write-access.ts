import type { AgentConfig } from '../services/agentConfigService';

/**
 * Client-side mirror of the backend role gate on `updateAgentConfig` for a
 * Registry-backed agent (CIT-640, `assertMayChangeAgent` in
 * backend/src/lambda/agent-config-resolver.ts):
 *
 *  - Deprecating an agent needs admin or architect, at any status.
 *  - Changing a record whose Registry status is not DRAFT needs admin or
 *    architect, even when the call carries no content.
 *  - A DRAFT stays open to every member of the organisation.
 *  - The legacy (non-Registry) update path has no role check.
 *
 * The backend stays the control. These helpers only stop the UI from
 * offering an action the backend will refuse. A Registry-backed record is
 * one that carries `registryStatus` (see AgentCard's isRegistryBacked).
 */

function isAdminOrArchitect(role: string | null | undefined): boolean {
  return role === 'admin' || role === 'architect';
}

/** True when the role may deprecate an agent (any status). */
export function mayDeprecateAgent(role: string | null | undefined): boolean {
  return isAdminOrArchitect(role);
}

/**
 * True when the role may change this agent's content. Mirrors the backend:
 * only a Registry-backed record that is not DRAFT is restricted.
 */
export function mayEditAgent(
  agent: Pick<AgentConfig, 'registryStatus'> | null | undefined,
  role: string | null | undefined,
): boolean {
  const registryBacked =
    agent?.registryStatus !== undefined && agent?.registryStatus !== null;
  if (!registryBacked || agent?.registryStatus === 'DRAFT') return true;
  return isAdminOrArchitect(role);
}
