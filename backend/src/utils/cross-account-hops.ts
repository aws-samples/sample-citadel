/**
 * The cross-account role hops that present the organisation's STS external
 * id, and where the platform publishes the execution role of each one.
 *
 * Dependency-free on purpose: the CDK stacks (lib/) and the Lambda bundles
 * both import it, and neither may pull in an AWS SDK client to read a list.
 *
 * A hop is "which code path assumes a customer role with the organisation's
 * id". Several hops can run in one Lambda (the four `import-*` hops other than
 * `import-invoke` and `import-attest` all run in the agent import resolver),
 * so several hops can publish the same role ARN.
 *
 * Adding a hop here makes the stack that owns its function publish the role
 * ARN (see `publishCrossAccountHop` in lib/cross-account-hops.ts) and makes
 * `organizationTrustPolicy` refuse to answer until that parameter exists.
 */
export const CROSS_ACCOUNT_HOPS = [
  "datastore",
  "import-invoke",
  "import-attest",
  "import-test",
  "import-discover",
  "import-describe",
  "import-propose",
] as const;

export type CrossAccountHop = (typeof CROSS_ACCOUNT_HOPS)[number];

/**
 * SSM path whose children are the hop parameters:
 * `<path>/<hop>` holds the execution role ARN of the Lambda that runs the hop.
 * No trailing slash.
 */
export function crossAccountHopsParameterPath(environment: string): string {
  return `/citadel/${environment}/cross-account-hops`;
}

export function isCrossAccountHop(value: string): value is CrossAccountHop {
  return (CROSS_ACCOUNT_HOPS as readonly string[]).includes(value);
}

/**
 * Who is about to assume a customer role, and how its trust policy can be
 * read (CIT-573, utils/cross-account-trust-guard.ts). Lives here, dependency
 * free, so PolicyManager can name the type without importing the guard.
 */
export interface CrossAccountTrustContext {
  hop: CrossAccountHop;
  /** The organisation NAME (the tenancy key). Undefined: deployment mode, no allowlist. */
  org: string | undefined;
  /**
   * Read-only role in the TARGET account whose credentials read the target
   * role's trust policy. Absent: the target cannot be inspected, which strict
   * mode refuses unless the target role ARN is registered for the organisation.
   */
  analysisRoleArn?: string;
}
