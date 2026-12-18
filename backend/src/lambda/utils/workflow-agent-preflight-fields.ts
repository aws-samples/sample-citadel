/**
 * The agents-table attributes the workflow start pre-flight reads (CIT-863),
 * kept apart from the reader so that the CDK stack can name the same list in
 * the IAM condition without importing the AWS SDK clients.
 */

/** The key the pre-flight names in each BatchGet key. */
export const AGENT_PREFLIGHT_KEY_ATTRIBUTE = "agentId";

/**
 * The attributes the pre-flight projects: the display name, the denormalized
 * registry status (arbiter/governance/record_approval.py reads the same
 * `registryStatus` and `createdAt` fields), and the code binding the worker
 * requires (`codeKey` and `codeSha256`). `_canonicalRecordId` is the thin
 * pointer a seeded agent's name-keyed row holds (arbiter/seedConfig/index.py);
 * the worker follows it to the canonical row for the binding, and so does the
 * pre-flight, which then reads `codeKey` and `codeSha256` of that row (both
 * already in this list).
 */
export const AGENT_PREFLIGHT_READ_ATTRIBUTES = [
  "name",
  "registryStatus",
  "codeKey",
  "codeSha256",
  "createdAt",
  "_canonicalRecordId",
] as const;
