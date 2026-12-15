/**
 * Which integrations an agent may declare, and how the declared list is read
 * from and written to an agent's config (CIT-831).
 *
 * The backend decides for real (the credential vender and the capability
 * brokers check every id against the agent's organisation and the
 * integration's status); these helpers only keep the console from offering
 * what will be refused.
 */
import { isBrokerIntegration } from '../config/connectorRegistry';

/** Minimal shape of an integration row the console lists. */
export interface DeclarableIntegration {
  integrationId: string;
  name?: string;
  integrationType: string;
  status: string;
  config?: unknown;
}

/** Statuses in which a capability broker integration can be called. */
const BROKER_USABLE_STATUSES = ['CONFIGURED', 'TESTED', 'CONNECTED'];

/** True for an AWS_LAMBDA integration that names a platform capability broker. */
export function isCapabilityBrokerIntegration(i: DeclarableIntegration): boolean {
  return isBrokerIntegration(i.integrationType, i.config);
}

/**
 * True when an agent may declare the integration: any CONNECTED integration,
 * or a capability broker that is CONFIGURED, TESTED or CONNECTED (a broker has
 * no Connect step, so TESTED is its working state).
 */
export function isDeclarable(i: DeclarableIntegration): boolean {
  if (i.status === 'CONNECTED') return true;
  return isCapabilityBrokerIntegration(i) && BROKER_USABLE_STATUSES.includes(i.status);
}

/**
 * The declared integration ids of an agent config, or null when
 * `requiredPermissions` is present but not an object (the control then stays
 * out of the way and the raw config editor remains the only route).
 */
export function readDeclaredIntegrations(config: unknown): string[] | null {
  if (typeof config !== 'object' || config === null || Array.isArray(config)) return null;
  const rp = (config as Record<string, unknown>).requiredPermissions;
  if (rp === undefined || rp === null) return [];
  if (typeof rp !== 'object' || Array.isArray(rp)) return null;
  const list = (rp as Record<string, unknown>).integrations;
  if (!Array.isArray(list)) return [];
  return list.filter((id): id is string => typeof id === 'string');
}
