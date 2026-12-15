/**
 * constants.ts — names shared by the broker handlers (src/capabilities) and
 * the CDK constructs that provision what they use (lib/capability-broker.ts).
 * No imports, so the CDK app can load it without the AWS SDK.
 */

/** Function-name prefix of every broker; the integration roles may invoke only this family (CIT-782). */
export const CAPABILITY_FUNCTION_PREFIX = "citadel-cap-";

/** The integrations table index the broker resolves its caller on. */
export const INTEGRATION_ID_INDEX = "IntegrationIdIndex";

/** Counters table: partition key, counter and expiry attributes. */
export const COUNTER_KEY_ATTRIBUTE = "pk";
export const COUNTER_COUNT_ATTRIBUTE = "count";
export const COUNTER_TTL_ATTRIBUTE = "ttl";

/**
 * The agent config table (`citadel-agents-<env>`) as the brokers read it
 * (CIT-826, CIT-830). The one read is a GetItem by `agentId` (the key, taken
 * from the signed principal) that projects only `AGENT_RECORD_READ_ATTRIBUTES`.
 * The brokers' IAM grant allows exactly these attributes plus the key, so a
 * compromised broker cannot read the rest of a record. The projection in
 * agent-store.ts and the grant in lib/capability-broker.ts both use these.
 */
export const AGENT_RECORD_KEY_ATTRIBUTE = "agentId";
export const AGENT_RECORD_READ_ATTRIBUTES = ["orgId", "config"] as const;
