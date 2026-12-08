import {
  DocDBClient,
  CreateDBClusterCommand,
  DeleteDBClusterCommand,
  DescribeDBClustersCommand,
  ListTagsForResourceCommand,
} from "@aws-sdk/client-docdb";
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
  RDS_CLUSTER_ID,
  preflightOwnedResource,
  validIdentifier,
  requirePlatformScope,
  toOwnershipTags,
} from "./resource-preflight";

export class DocumentDBAdapter implements ConnectorAdapter {
  readonly category: ConnectorCategory = "datastore";
  readonly spec: ConnectorSpec = {
    type: "DOCUMENTDB",
    provider: "Amazon Web Services",
    category: "datastore",
    authentication: {
      method: AuthenticationMethod.IAM_ROLE,
      fields: [],
      secretStructure: {},
    },
    configuration: {
      required: ["clusterIdentifier"],
      optional: [],
      ssmParameters: [],
    },
  };
  private makeClient(
    creds: Record<string, unknown> | undefined,
    op: string,
  ): DocDBClient {
    const credentials = requireScopedCredentials(creds, {
      adapter: "DocumentDBAdapter",
      op,
    });
    return new DocDBClient({ credentials });
  }

  /**
   * Platform-role client for the ownership preflight (CIT-456). Runs BEFORE
   * any scoped role exists, using the resolver Lambda's own read-only tag
   * grant (backend-stack.ts); never the tenant-assumable citadel-ds-<id> role.
   */
  private platformTagClient(): DocDBClient {
    return new DocDBClient({});
  }

  /**
   * Ownership preflight: the cluster must be named, exist in this account and
   * region, and carry this organisation's `citadel:orgId` tag.
   */
  async preflight(
    config: Record<string, unknown>,
    ctx: PreflightContext,
  ): Promise<void> {
    const { accountId, region } = requirePlatformScope("DocumentDB", ctx);
    await preflightOwnedResource({
      label: "DocumentDB",
      identifier: config.dbClusterIdentifier,
      isValid: RDS_CLUSTER_ID,
      ctx,
      readTags: async (id) => {
        const out = await this.platformTagClient().send(
          new ListTagsForResourceCommand({
            ResourceName: `arn:aws:rds:${region}:${accountId}:cluster:${id}`,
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
      "dbClusterIdentifier",
      RDS_CLUSTER_ID,
    );
    const clusterArn = identifier
      ? `arn:aws:rds:${region}:${accountId}:cluster:${identifier}`
      : undefined;

    return {
      provision: [
        {
          actions: [
            "rds:CreateDBCluster",
            "rds:DeleteDBCluster",
            "rds:DescribeDBClusters",
            "rds:AddTagsToResource",
          ],
          resources: ["*"],
        },
      ],
      connect: clusterArn
        ? [
            {
              actions: ["rds:DescribeDBClusters"],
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
      (config.dbClusterIdentifier as string | undefined) ??
      `citadel-docdb-${Date.now()}`;
    // Persist the identifier actually used (it may have been generated) so the
    // connect grant names this cluster rather than needing a wildcard.
    config.dbClusterIdentifier = identifier;

    const masterUsername = credentials?.masterUsername as string | undefined;
    const masterPassword = credentials?.masterPassword as string | undefined;

    if (!masterUsername || !masterPassword) {
      throw new ProvisioningError(
        "masterUsername and masterPassword are required to provision a DocumentDB cluster",
      );
    }

    try {
      const result = await client.send(
        new CreateDBClusterCommand({
          DBClusterIdentifier: identifier,
          Engine: "docdb",
          // Encrypt storage, backups and snapshots. KmsKeyId stays unset so
          // the service uses the account's managed key.
          StorageEncrypted: true,
          MasterUsername: masterUsername,
          MasterUserPassword: masterPassword,
        }),
      );

      const arn =
        result.DBCluster?.DBClusterArn ??
        `arn:aws:rds:${config.region ?? "us-east-1"}:${config.accountId ?? "000000000000"}:cluster:${identifier}`;

      return { resourceArn: arn };
    } catch (error) {
      const err = error as SdkError;
      if (err.name === "DBClusterAlreadyExistsFault") {
        return {
          resourceArn: `arn:aws:rds:${config.region ?? "us-east-1"}:${config.accountId ?? "000000000000"}:cluster:${identifier}`,
        };
      }
      if (err.name === "AccessDenied" || err.name === "AccessDeniedException") {
        throw new PermissionError(
          `Permission denied creating DocumentDB cluster ${identifier}`,
          err,
        );
      }
      throw new ProvisioningError(
        `Failed to create DocumentDB cluster ${identifier}: ${err.message}`,
        err,
      );
    }
  }

  async connect(
    config: Record<string, unknown>,
    credentials?: Record<string, unknown>,
  ): Promise<void> {
    const client = this.makeClient(credentials, "connect");
    const identifier = config.dbClusterIdentifier as string | undefined;

    try {
      const response = await client.send(
        new DescribeDBClustersCommand({
          DBClusterIdentifier: identifier,
        }),
      );
      const status = response.DBClusters?.[0]?.Status;
      if (status !== "available") {
        throw new ConnectionError(
          `DocumentDB cluster ${identifier} is not available (status: ${status})`,
          true,
        );
      }
    } catch (error) {
      const err = error as SdkError;
      if (err instanceof ConnectionError) {
        throw err;
      }
      if (err.name === "DBClusterNotFoundFault") {
        throw new ResourceNotFoundError(
          `DocumentDB cluster ${identifier} does not exist`,
          err,
        );
      }
      if (err.name === "AccessDenied" || err.name === "AccessDeniedException") {
        throw new PermissionError(
          `Permission denied accessing DocumentDB cluster ${identifier}`,
          err,
        );
      }
      throw new ConnectionError(
        `Failed to connect to DocumentDB cluster ${identifier}: ${err.message}`,
        true,
        err,
      );
    }
  }

  async disconnect(
    _config: Record<string, unknown>,
    _credentials?: Record<string, unknown>,
  ): Promise<void> {
    // No-op: disconnecting from DocumentDB doesn't require cleanup
  }

  async deprovision(
    config: Record<string, unknown>,
    credentials?: Record<string, unknown>,
  ): Promise<void> {
    const client = this.makeClient(credentials, "deprovision");
    const identifier = config.dbClusterIdentifier as string | undefined;

    try {
      await client.send(
        new DeleteDBClusterCommand({
          DBClusterIdentifier: identifier,
          SkipFinalSnapshot: true,
        }),
      );
    } catch (error) {
      const err = error as SdkError;
      if (err.name === "DBClusterNotFoundFault") {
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
    const identifier = config.dbClusterIdentifier as string | undefined;

    try {
      const response = await client.send(
        new DescribeDBClustersCommand({
          DBClusterIdentifier: identifier,
        }),
      );
      const cluster = response.DBClusters?.[0];
      return {
        success: true,
        message: `Successfully connected to DocumentDB cluster ${identifier}`,
        details: {
          status: cluster?.Status,
          endpoint: cluster?.Endpoint,
          port: cluster?.Port,
        },
      };
    } catch (error) {
      const err = error as SdkError;
      return {
        success: false,
        message: `Failed to connect to DocumentDB cluster ${identifier}: ${err.message}`,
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
    const identifier = config.dbClusterIdentifier as string | undefined;

    try {
      const response = await client.send(
        new DescribeDBClustersCommand({
          DBClusterIdentifier: identifier,
        }),
      );
      const cluster = response.DBClusters?.[0] as
        Record<string, unknown> | undefined;
      const allocatedGB = cluster?.AllocatedStorage ?? 0;

      return {
        size: `${allocatedGB} GB`,
        records: 0, // DocumentDB doesn't expose document count via API
      };
    } catch (error) {
      const err = error as SdkError;
      if (err.name === "AccessDenied" || err.name === "AccessDeniedException") {
        throw new PermissionError(
          `Permission denied describing DocumentDB cluster ${identifier}`,
          err,
        );
      }
      throw new ConnectionError(
        `Failed to get metrics for DocumentDB cluster ${identifier}: ${err.message}`,
        true,
        err,
      );
    }
  }
}
