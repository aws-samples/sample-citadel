/**
 * Policy Helpers
 *
 * Computes dynamic PolicyStatement arrays for integrations and agents.
 * Used with PolicyManager to vend scoped IAM roles at runtime.
 */

import { PolicyStatement } from "../adapters/base";
import { PolicyManager } from "./policy-manager";

const AGENTCORE_TYPES = ["AWS_LAMBDA", "AWS_SMITHY", "MCP_SERVER"];

/**
 * Compute scoped IAM policies for an integration connector.
 *
 * @param integrationId - Unique integration ID
 * @param integrationType - Connector type (CONFLUENCE, AWS_LAMBDA, etc.)
 * @param context - Object containing secretArn, ssmParameterPrefix, gatewayTargetId, config
 * @param accountId - AWS account ID
 * @param region - AWS region
 */
export function computeIntegrationPolicies(
  integrationId: string,
  integrationType: string,
  context: {
    secretArn?: string;
    ssmParameterPrefix?: string;
    gatewayTargetId?: string;
    config?: Record<string, unknown>;
  },
  accountId: string,
  region: string,
): PolicyStatement[] {
  const policies: PolicyStatement[] = [];

  if (!integrationType) return policies;

  // 1. Scoped secret read access
  if (context.secretArn) {
    policies.push({
      actions: ["secretsmanager:GetSecretValue"],
      resources: [context.secretArn],
    });
  }

  // 2. Scoped SSM parameter read access
  if (context.ssmParameterPrefix) {
    policies.push({
      actions: ["ssm:GetParameter"],
      resources: [
        `arn:aws:ssm:${region}:${accountId}:parameter${context.ssmParameterPrefix}/*`,
      ],
    });
  }

  // 3. AgentCore gateway target invocation
  if (AGENTCORE_TYPES.includes(integrationType) && context.gatewayTargetId) {
    policies.push({
      actions: ["bedrock-agentcore:InvokeGatewayTarget"],
      resources: [
        `arn:aws:bedrock-agentcore:${region}:${accountId}:gateway/*/target/${context.gatewayTargetId}`,
      ],
    });
  }

  // 4. Lambda invocation for AWS_LAMBDA type
  if (integrationType === "AWS_LAMBDA" && context.config?.lambdaArn) {
    policies.push({
      actions: ["lambda:InvokeFunction"],
      resources: [context.config.lambdaArn as string],
    });
  }

  return policies;
}

export interface AgentPermissions {
  /** Bedrock model IDs the agent is allowed to invoke */
  models?: string[];
  /** Pre-computed IAM resource ARNs (foundation-model + inference-profile).
   *  When provided, used directly instead of deriving from `models`. */
  modelResources?: string[];
  /** DataStore IDs the agent can access (will get sts:AssumeRole on the ds role) */
  dataStores?: string[];
  /** Integration IDs the agent declares. They are checked for organisation
   *  ownership by the credential vender and add no statement by themselves. */
  integrations?: string[];
  /** Function ARNs of the capability brokers the agent may call (CIT-826).
   *  Set by the credential vender from rows of the request's organisation,
   *  never from the request: the vender drops any value the caller sends. */
  capabilityBrokerArns?: string[];
}

const CAPABILITY_BROKER_ARN_RE =
  /^arn:aws:lambda:([a-z0-9-]+):(\d{12}):function:citadel-cap-[a-z0-9][a-z0-9-]*$/;

/**
 * Compute scoped IAM policies for an agent based on its declared permissions.
 *
 * @param agentId - Unique agent ID
 * @param permissions - Declared permission requirements
 * @param accountId - AWS account ID
 * @param region - AWS region
 */
export function computeAgentPolicies(
  agentId: string,
  permissions: AgentPermissions,
  accountId: string,
  region: string,
): PolicyStatement[] {
  const policies: PolicyStatement[] = [];

  // 1. Bedrock model invocation scoped to declared models
  if (permissions.models && permissions.models.length > 0) {
    // Defence in depth (CIT-626): the credential vender resolves ARNs from the
    // model catalog, but this helper must never emit a wildcard grant itself.
    for (const value of [
      ...permissions.models,
      ...(permissions.modelResources ?? []),
    ]) {
      if (typeof value !== "string" || /[*?]/.test(value)) {
        throw new Error(
          `Refusing wildcard or non-string Bedrock model entry: ${JSON.stringify(value)}`,
        );
      }
    }
    const resources =
      permissions.modelResources && permissions.modelResources.length > 0
        ? permissions.modelResources
        : permissions.models.map(
            (modelId) =>
              `arn:aws:bedrock:${region}::foundation-model/${modelId}`,
          );
    policies.push({
      actions: ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"],
      resources,
    });
  }

  // 2. AssumeRole on datastore scoped roles
  if (permissions.dataStores && permissions.dataStores.length > 0) {
    policies.push({
      actions: ["sts:AssumeRole"],
      resources: permissions.dataStores.map(
        (dsId) =>
          `arn:aws:iam::${accountId}:role/${PolicyManager.getRoleName(dsId, "datastore")}`,
      ),
    });
  }

  // Integrations get no AssumeRole grant (CIT-678): no agent role may assume a
  // `citadel-int-*` role (the roles CIT-782 mints are for capability brokers),
  // so a grant on one would name a role the agent must not use.
  // `permissions.integrations` is still checked for org ownership by the
  // credential vender; it adds no statement here.

  // 3. Capability brokers (CIT-826): the agent signs a call to a broker's
  // function URL with its own session. One statement, on exactly the brokers
  // of this account and region that the vender resolved. Never a wildcard.
  if (permissions.capabilityBrokerArns?.length) {
    const arns: string[] = [];
    for (const arn of permissions.capabilityBrokerArns) {
      const m = typeof arn === "string" ? CAPABILITY_BROKER_ARN_RE.exec(arn) : null;
      if (!m || m[1] !== region || m[2] !== accountId) {
        throw new Error(
          `Refusing an ARN that is not a capability broker of this account and region: ${JSON.stringify(arn)}`,
        );
      }
      if (!arns.includes(arn)) arns.push(arn);
    }
    policies.push({
      actions: ["lambda:InvokeFunctionUrl"],
      resources: arns,
    });
  }

  return policies;
}
