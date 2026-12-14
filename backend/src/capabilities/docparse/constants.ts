/**
 * constants.ts — the name of the document capability, shared by the handler
 * (handler.ts) and the CDK construct that deploys it
 * (lib/docparse-capability.ts). No imports, so the CDK app can load it without
 * the AWS SDK.
 */
export const DOCPARSE_CAPABILITY = "docparse";

/**
 * Name of the SSM parameter that holds the cap-docparse broker's role ARN. The
 * arbiter stack writes it; the data store resolver (backend stack) reads it, so
 * it can name the broker as a principal the read-only twin roles trust
 * (src/utils/ds-read-twin.ts). A name, not a reference, so the backend stack
 * needs no edge to the arbiter stack.
 */
export function docparseBrokerRoleParamName(environment: string): string {
  return `/citadel/docparse-broker-role-${environment}`;
}
