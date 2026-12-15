/**
 * The `citadel-int-<integrationId>` role of an AWS_LAMBDA integration (CIT-782).
 *
 * A capability broker is a platform Lambda named `citadel-cap-<name>-<env>`
 * with an AWS_IAM function URL. An organisation registers one as an AWS_LAMBDA
 * integration, and this module mints the role that may call that one broker.
 * The role name carries the integration id, so a broker that reads the caller
 * ARN of a signed request can map it to the integration and its organisation.
 *
 * Only an ARN that names a broker of this account, region and environment
 * gets a role. Any other AWS_LAMBDA integration (a customer function behind
 * the AgentCore gateway) gets none. The role holds one statement,
 * `lambda:InvokeFunctionUrl` on that broker, and sits under the integration
 * permissions boundary, which allows that action on `citadel-cap-*` only.
 *
 * The role trusts the Lambda that mints it and never an agent role. Nothing
 * in this module lets an agent assume it.
 */
import type { PolicyStatement } from "../adapters/base";
import type { PolicyManager } from "./policy-manager";

/** Name prefix of the platform capability brokers. */
export const CAPABILITY_BROKER_PREFIX = "citadel-cap-";

/** Where the brokers live: the account, region and environment of this stack. */
export interface BrokerContext {
  readonly accountId: string;
  readonly region: string;
  readonly environment: string;
}

/** What identifies one integration's role. */
export interface IntegrationRoleInput {
  readonly integrationId: string;
  readonly orgId: string;
  /** The integration's `config.lambdaArn`, as stored. */
  readonly lambdaArn: unknown;
}

// A UUID is 36 characters; `citadel-int-` plus 50 stays under IAM's 64.
const INTEGRATION_ID = /^[A-Za-z0-9-]{1,50}$/;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function assertIntegrationId(integrationId: string): void {
  if (
    typeof integrationId !== "string" ||
    !INTEGRATION_ID.test(integrationId)
  ) {
    throw new Error(
      "Refusing an integration id that is not a plain identifier",
    );
  }
}

/**
 * The function ARN when `lambdaArn` names a capability broker of this
 * account, region and environment, else `undefined`. The ARN is rebuilt from
 * the parsed parts, so the returned string is never the caller's raw input.
 * Version and alias qualifiers, wildcards and every other shape are refused.
 */
export function capabilityBrokerArn(
  lambdaArn: unknown,
  ctx: BrokerContext,
): string | undefined {
  if (typeof lambdaArn !== "string" || !ctx.accountId || !ctx.region) {
    return undefined;
  }
  const parts = lambdaArn.split(":");
  if (parts.length !== 7) return undefined;
  const [arn, partition, service, region, account, resourceType, name] = parts;
  if (
    arn !== "arn" ||
    partition !== "aws" ||
    service !== "lambda" ||
    region !== ctx.region ||
    account !== ctx.accountId ||
    resourceType !== "function"
  ) {
    return undefined;
  }
  const namePattern = new RegExp(
    `^${escapeRegExp(CAPABILITY_BROKER_PREFIX)}[a-z0-9][a-z0-9-]*-${escapeRegExp(ctx.environment)}$`,
  );
  if (!namePattern.test(name)) return undefined;
  return `arn:aws:lambda:${ctx.region}:${ctx.accountId}:function:${name}`;
}

/**
 * True for a broker integration (CIT-813): an AWS_LAMBDA row whose `lambdaArn`
 * names a broker of this account, region and environment and that holds no
 * secret. A broker row skips the gateway path, so it has no secret, no
 * parameters and no gateway target. A row that has a secret took the gateway
 * path before this kind existed and keeps it.
 */
export function isBrokerIntegrationRow(
  row: {
    readonly integrationType?: unknown;
    readonly secretArn?: unknown;
    readonly config?: unknown;
  },
  ctx: BrokerContext,
): boolean {
  if (row.integrationType !== "AWS_LAMBDA" || row.secretArn) return false;
  const config = row.config;
  if (config === null || typeof config !== "object") return false;
  return (
    capabilityBrokerArn((config as Record<string, unknown>).lambdaArn, ctx) !==
    undefined
  );
}

/** The whole inline policy of an integration role: invoke one broker URL. */
export function computeBrokerRolePolicies(
  brokerArn: string,
): PolicyStatement[] {
  return [{ actions: ["lambda:InvokeFunctionUrl"], resources: [brokerArn] }];
}

/**
 * Create (or update) the role of an integration that names a broker.
 * Returns `false`, with no IAM call, when the ARN is not a broker. Throws
 * when IAM refuses, so a create that cannot get its role does not succeed.
 */
export async function mintIntegrationRole(
  policyManager: PolicyManager,
  input: IntegrationRoleInput,
  ctx: BrokerContext,
): Promise<boolean> {
  assertIntegrationId(input.integrationId);
  const brokerArn = capabilityBrokerArn(input.lambdaArn, ctx);
  if (!brokerArn) return false;
  if (typeof input.orgId !== "string" || input.orgId.length === 0) {
    throw new Error(
      "Refusing to mint an integration role without an organisation",
    );
  }
  await policyManager.ensureRole(
    input.integrationId,
    computeBrokerRolePolicies(brokerArn),
    ctx.accountId,
    "integration",
    undefined,
    undefined,
    undefined,
    { orgId: input.orgId, agentId: input.integrationId },
  );
  return true;
}

/** Delete the role of an integration. A role that is already gone is success. */
export async function removeIntegrationRole(
  policyManager: PolicyManager,
  integrationId: string,
): Promise<void> {
  assertIntegrationId(integrationId);
  await policyManager.deleteRole(integrationId, "integration");
}

/**
 * Make the role match the integration's current `lambdaArn`: mint it for a
 * broker ARN, remove it for anything else (an update that pointed the
 * integration away from a broker). Safe to repeat.
 */
export async function syncIntegrationRole(
  policyManager: PolicyManager,
  input: IntegrationRoleInput,
  ctx: BrokerContext,
): Promise<void> {
  const minted = await mintIntegrationRole(policyManager, input, ctx);
  if (!minted) {
    await removeIntegrationRole(policyManager, input.integrationId);
  }
}
