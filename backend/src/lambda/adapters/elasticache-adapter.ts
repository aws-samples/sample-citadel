import {
  ElastiCacheClient,
  CreateCacheClusterCommand,
  DeleteCacheClusterCommand,
  DescribeCacheClustersCommand,
  ListTagsForResourceCommand,
} from "@aws-sdk/client-elasticache";
import {
  ConnectorAdapter,
  ConnectorCategory,
  ConnectorSpec,
  AuthenticationMethod,
  RequiredPolicies,
  ProvisionResult,
  ConnectionTestResult,
  MetricsResult,
} from "../../adapters/base";
import {
  ProvisioningError,
  ConnectionError,
  PermissionError,
  ResourceNotFoundError,
} from "./errors";
import { SdkError } from "./sdk-types";
import { requireScopedCredentials } from "./credential-guard";
import {
  PreflightContext,
  ELASTICACHE_CLUSTER_ID,
  preflightOwnedResource,
  validIdentifier,
  requirePlatformScope,
  toOwnershipTags,
} from "./resource-preflight";

export class ElastiCacheAdapter implements ConnectorAdapter {
  readonly category: ConnectorCategory = "datastore";
  readonly spec: ConnectorSpec = {
    type: "ELASTICACHE_REDIS",
    provider: "Amazon Web Services",
    category: "datastore",
    authentication: {
      method: AuthenticationMethod.IAM_ROLE,
      fields: [],
      secretStructure: {},
    },
    configuration: {
      required: ["replicationGroupId"],
      optional: [],
      ssmParameters: [],
    },
  };
  private makeClient(
    creds: Record<string, unknown> | undefined,
    op: string,
  ): ElastiCacheClient {
    const credentials = requireScopedCredentials(creds, {
      adapter: "ElastiCacheAdapter",
      op,
    });
    return new ElastiCacheClient({ credentials });
  }

  /**
   * Platform-role client for the ownership preflight (CIT-456). Runs BEFORE
   * any scoped role exists, using the resolver Lambda's own read-only tag
   * grant (backend-stack.ts); never the tenant-assumable citadel-ds-<id> role.
   */
  private platformTagClient(): ElastiCacheClient {
    return new ElastiCacheClient({});
  }

  /**
   * Ownership preflight: the cache cluster must be named, exist in this
   * account and region, and carry this organisation's `citadel:orgId` tag.
   */
  async preflight(
    config: Record<string, unknown>,
    ctx: PreflightContext,
  ): Promise<void> {
    const { accountId, region } = requirePlatformScope("ElastiCache", ctx);
    await preflightOwnedResource({
      label: "ElastiCache",
      identifier: config.cacheClusterId,
      isValid: ELASTICACHE_CLUSTER_ID,
      ctx,
      readTags: async (id) => {
        const out = await this.platformTagClient().send(
          new ListTagsForResourceCommand({
            ResourceName: `arn:aws:elasticache:${region}:${accountId}:cluster:${id}`,
          }),
        );
        return toOwnershipTags(out.TagList);
      },
    });
  }

  requiredPolicies(
    config: Record<string, unknown>,
    accountId: string,
    region: string,
  ): RequiredPolicies {
    const identifier = validIdentifier(
      config,
      "cacheClusterId",
      ELASTICACHE_CLUSTER_ID,
    );
    const clusterArn = identifier
      ? `arn:aws:elasticache:${region}:${accountId}:cluster:${identifier}`
      : undefined;

    return {
      provision: [
        {
          actions: [
            "elasticache:CreateCacheCluster",
            "elasticache:DeleteCacheCluster",
            "elasticache:DescribeCacheClusters",
          ],
          resources: ["*"],
        },
        {
          actions: ["iam:CreateServiceLinkedRole"],
          resources: ["*"],
        },
      ],
      connect: clusterArn
        ? [
            {
              actions: ["elasticache:DescribeCacheClusters"],
              resources: [clusterArn],
            },
          ]
        : [],
    };
  }

  async provision(
    config: Record<string, unknown>,
    credentials?: Record<string, unknown>,
  ): Promise<ProvisionResult> {
    const client = this.makeClient(credentials, "provision");
    const identifier =
      (config.cacheClusterId as string | undefined) ??
      `citadel-redis-${Date.now()}`;
    // Persist the identifier actually used (it may have been generated) so the
    // connect grant names this resource rather than needing a wildcard.
    config.cacheClusterId = identifier;

    // Retry up to 3 times for transient IAM propagation errors
    const maxRetries = 3;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const result = await client.send(
          new CreateCacheClusterCommand({
            CacheClusterId: identifier,
            Engine: "redis",
            CacheNodeType: "cache.t3.micro",
            NumCacheNodes: (config.numCacheNodes as number | undefined) ?? 1,
          }),
        );

        const arn =
          result.CacheCluster?.ARN ??
          `arn:aws:elasticache:${config.region ?? "us-east-1"}:${config.accountId ?? "000000000000"}:cluster:${identifier}`;

        return { resourceArn: arn };
      } catch (error) {
        const err = error as SdkError;
        if (err.name === "CacheClusterAlreadyExistsFault") {
          return {
            resourceArn: `arn:aws:elasticache:${config.region ?? "us-east-1"}:${config.accountId ?? "000000000000"}:cluster:${identifier}`,
          };
        }
        // Retry on transient IAM/credentials propagation errors
        if (
          (err.name === "InvalidCredentialsException" ||
            err.name === "ServiceLinkedRoleNotFoundFault") &&
          attempt < maxRetries
        ) {
          await new Promise((resolve) =>
            setTimeout(resolve, 5000 * (attempt + 1)),
          );
          continue;
        }
        if (
          err.name === "AccessDenied" ||
          err.name === "AccessDeniedException"
        ) {
          throw new PermissionError(
            `Permission denied creating ElastiCache cluster ${identifier}`,
            err,
          );
        }
        throw new ProvisioningError(
          `Failed to create ElastiCache cluster ${identifier}: ${err.message}`,
          err,
        );
      }
    }
    throw new ProvisioningError(
      `Failed to create ElastiCache cluster ${identifier} after ${maxRetries} retries`,
    );
  }

  async connect(
    config: Record<string, unknown>,
    credentials?: Record<string, unknown>,
  ): Promise<void> {
    const client = this.makeClient(credentials, "connect");
    const identifier = config.cacheClusterId as string | undefined;

    try {
      const response = await client.send(
        new DescribeCacheClustersCommand({
          CacheClusterId: identifier,
        }),
      );
      const status = response.CacheClusters?.[0]?.CacheClusterStatus;
      if (status !== "available") {
        throw new ConnectionError(
          `ElastiCache cluster ${identifier} is not available (status: ${status})`,
          true,
        );
      }
    } catch (error) {
      const err = error as SdkError;
      if (err instanceof ConnectionError) {
        throw err;
      }
      if (err.name === "CacheClusterNotFoundFault") {
        throw new ResourceNotFoundError(
          `ElastiCache cluster ${identifier} does not exist`,
          err,
        );
      }
      if (err.name === "AccessDenied" || err.name === "AccessDeniedException") {
        throw new PermissionError(
          `Permission denied accessing ElastiCache cluster ${identifier}`,
          err,
        );
      }
      throw new ConnectionError(
        `Failed to connect to ElastiCache cluster ${identifier}: ${err.message}`,
        true,
        err,
      );
    }
  }

  async disconnect(
    _config: Record<string, unknown>,
    _credentials?: Record<string, unknown>,
  ): Promise<void> {
    // No-op: disconnecting from ElastiCache doesn't require cleanup
  }

  async deprovision(
    config: Record<string, unknown>,
    credentials?: Record<string, unknown>,
  ): Promise<void> {
    const client = this.makeClient(credentials, "deprovision");
    const identifier = config.cacheClusterId as string | undefined;

    try {
      await client.send(
        new DeleteCacheClusterCommand({ CacheClusterId: identifier }),
      );
    } catch (error) {
      const err = error as SdkError;
      if (err.name === "CacheClusterNotFoundFault") {
        return; // Already gone
      }
      throw err;
    }
  }

  async testConnection(
    config: Record<string, unknown>,
    credentials?: Record<string, unknown>,
  ): Promise<ConnectionTestResult> {
    const client = this.makeClient(credentials, "testConnection");
    const identifier = config.cacheClusterId as string | undefined;

    try {
      const response = await client.send(
        new DescribeCacheClustersCommand({
          CacheClusterId: identifier,
        }),
      );
      const cluster = response.CacheClusters?.[0];
      return {
        success: true,
        message: `Successfully connected to ElastiCache cluster ${identifier}`,
        details: {
          status: cluster?.CacheClusterStatus,
          endpoint: cluster?.ConfigurationEndpoint?.Address,
          port: cluster?.ConfigurationEndpoint?.Port,
          engineVersion: cluster?.EngineVersion,
        },
      };
    } catch (error) {
      const err = error as SdkError;
      return {
        success: false,
        message: `Failed to connect to ElastiCache cluster ${identifier}: ${err.message}`,
        details: { errorName: err.name },
      };
    }
  }

  async getMetrics(
    config: Record<string, unknown>,
    _resourceArn?: string,
    credentials?: Record<string, unknown>,
  ): Promise<MetricsResult> {
    const client = this.makeClient(credentials, "getMetrics");
    const identifier = config.cacheClusterId as string | undefined;

    try {
      const response = await client.send(
        new DescribeCacheClustersCommand({
          CacheClusterId: identifier,
        }),
      );
      const cluster = response.CacheClusters?.[0];
      const numCacheNodes = cluster?.NumCacheNodes ?? 0;

      return {
        size: `${numCacheNodes} node(s)`,
        records: numCacheNodes,
      };
    } catch (error) {
      const err = error as SdkError;
      if (err.name === "AccessDenied" || err.name === "AccessDeniedException") {
        throw new PermissionError(
          `Permission denied describing ElastiCache cluster ${identifier}`,
          err,
        );
      }
      throw new ConnectionError(
        `Failed to get metrics for ElastiCache cluster ${identifier}: ${err.message}`,
        true,
        err,
      );
    }
  }
}
