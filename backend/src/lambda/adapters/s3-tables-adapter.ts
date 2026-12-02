import {
  S3TablesClient,
  CreateTableBucketCommand,
  GetTableBucketCommand,
  ListTablesCommand,
  ListTagsForResourceCommand,
} from "@aws-sdk/client-s3tables";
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
  S3_TABLE_BUCKET_NAME,
  preflightOwnedResource,
  validIdentifier,
  requirePlatformScope,
} from "./resource-preflight";

/**
 * A table bucket ARN is accepted only when it names a bucket in the platform's
 * own account and region. The grant and the tag read are rebuilt from the
 * parsed name, never from the tenant's string.
 */
function tableBucketArnGuard(
  accountId: string,
  region: string,
): (value: unknown) => value is string {
  return (value: unknown): value is string => {
    if (typeof value !== "string") return false;
    const m = /^arn:aws:s3tables:([a-z0-9-]+):(\d{12}):bucket\/([^/]+)$/.exec(
      value,
    );
    return (
      !!m && m[1] === region && m[2] === accountId && S3_TABLE_BUCKET_NAME(m[3])
    );
  };
}

export class S3TablesAdapter implements ConnectorAdapter {
  readonly category: ConnectorCategory = "datastore";
  readonly spec: ConnectorSpec = {
    type: "S3_TABLES",
    provider: "Amazon Web Services",
    category: "datastore",
    authentication: {
      method: AuthenticationMethod.IAM_ROLE,
      fields: [],
      secretStructure: {},
    },
    configuration: {
      required: ["tableBucketArn"],
      optional: [],
      ssmParameters: [],
    },
  };
  private makeClient(
    creds: Record<string, unknown> | undefined,
    op: string,
  ): S3TablesClient {
    const credentials = requireScopedCredentials(creds, {
      adapter: "S3TablesAdapter",
      op,
    });
    return new S3TablesClient({ credentials });
  }

  /**
   * Platform-role client for the ownership preflight (CIT-456). Runs BEFORE
   * any scoped role exists, using the resolver Lambda's own read-only tag
   * grant (backend-stack.ts); never the tenant-assumable citadel-ds-<id> role.
   */
  private platformTagClient(): S3TablesClient {
    return new S3TablesClient({});
  }

  /**
   * Ownership preflight: the table bucket must be named by an ARN in this
   * account and region, exist, and carry this organisation's `citadel:orgId`
   * tag. CREATE_NEW names the new bucket with `tableBucketName` instead.
   */
  async preflight(
    config: Record<string, unknown>,
    ctx: PreflightContext,
  ): Promise<void> {
    const { accountId, region } = requirePlatformScope("S3Tables", ctx);
    if (ctx.provisionMode === "CREATE_NEW") {
      await preflightOwnedResource({
        label: "S3Tables",
        identifier: config.tableBucketName,
        isValid: S3_TABLE_BUCKET_NAME,
        ctx,
        readTags: async () => [],
      });
      return;
    }
    await preflightOwnedResource({
      label: "S3Tables",
      identifier: config.tableBucketARN,
      isValid: tableBucketArnGuard(accountId, region),
      ctx,
      readTags: async (arn) => {
        const out = await this.platformTagClient().send(
          new ListTagsForResourceCommand({ resourceArn: arn }),
        );
        return Object.entries(out.tags ?? {}).map(([Key, Value]) => ({
          Key,
          Value,
        }));
      },
    });
  }

  requiredPolicies(
    config: Record<string, unknown>,
    accountId: string,
    region: string,
  ): RequiredPolicies {
    // Provision statements are platform-only create verbs (the bucket does not
    // exist yet). The connect grant names the one bucket the tenant connected.
    const bucketArn = `arn:aws:s3tables:${region}:${accountId}:bucket/*`;
    const tableBucketArn = validIdentifier(
      config,
      "tableBucketARN",
      tableBucketArnGuard(accountId, region),
    );

    return {
      provision: [
        {
          actions: [
            "s3tables:CreateTableBucket",
            "s3tables:CreateTable",
            "s3tables:GetTableBucket",
          ],
          resources: [bucketArn],
        },
      ],
      // The connector reads the bucket and lists its tables; GetTable is not
      // called and the grant covers only the named bucket.
      connect: tableBucketArn
        ? [
            {
              actions: ["s3tables:GetTableBucket", "s3tables:ListTables"],
              resources: [tableBucketArn],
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
    const bucketName =
      (config.tableBucketName as string | undefined) ??
      `citadel-s3tables-${Date.now()}`;

    try {
      const result = await client.send(
        new CreateTableBucketCommand({ name: bucketName }),
      );

      const resourceArn =
        result.arn ??
        `arn:aws:s3tables:${config.region ?? "us-east-1"}:${config.accountId ?? "000000000000"}:bucket/${bucketName}`;

      // Record the bucket ARN so the connect grant can name this bucket.
      config.tableBucketARN = resourceArn;
      return { resourceArn };
    } catch (error) {
      const err = error as SdkError;
      if (err.name === "ConflictException") {
        return {
          resourceArn: `arn:aws:s3tables:${config.region ?? "us-east-1"}:${config.accountId ?? "000000000000"}:bucket/${bucketName}`,
        };
      }
      if (err.name === "AccessDenied" || err.name === "AccessDeniedException") {
        throw new PermissionError(
          `Permission denied creating S3 Tables bucket ${bucketName}`,
          err,
        );
      }
      throw new ProvisioningError(
        `Failed to create S3 Tables bucket ${bucketName}: ${err.message}`,
        err,
      );
    }
  }

  async connect(
    config: Record<string, unknown>,
    credentials?: Record<string, unknown>,
  ): Promise<void> {
    const client = this.makeClient(credentials, "connect");
    const tableBucketARN = config.tableBucketARN as string | undefined;

    try {
      const response = await client.send(
        new GetTableBucketCommand({ tableBucketARN }),
      );
      if (!response.arn) {
        throw new ResourceNotFoundError(
          `S3 Tables bucket ${tableBucketARN} does not exist`,
        );
      }
    } catch (error) {
      const err = error as SdkError;
      if (err instanceof ResourceNotFoundError) {
        throw err;
      }
      if (err.name === "NotFoundException") {
        throw new ResourceNotFoundError(
          `S3 Tables bucket ${tableBucketARN} does not exist`,
          err,
        );
      }
      if (err.name === "AccessDenied" || err.name === "AccessDeniedException") {
        throw new PermissionError(
          `Permission denied accessing S3 Tables bucket ${tableBucketARN}`,
          err,
        );
      }
      throw new ConnectionError(
        `Failed to connect to S3 Tables bucket ${tableBucketARN}: ${err.message}`,
        true,
        err,
      );
    }
  }

  async disconnect(
    _config: Record<string, unknown>,
    _credentials?: Record<string, unknown>,
  ): Promise<void> {
    // No-op: disconnecting from S3 Tables doesn't require cleanup
  }

  async testConnection(
    config: Record<string, unknown>,
    credentials?: Record<string, unknown>,
  ): Promise<ConnectionTestResult> {
    const client = this.makeClient(credentials, "testConnection");
    const tableBucketARN = config.tableBucketARN as string | undefined;

    try {
      const response = await client.send(
        new GetTableBucketCommand({ tableBucketARN }),
      );
      return {
        success: true,
        message: `Successfully connected to S3 Tables bucket`,
        details: {
          arn: response.arn,
          name: response.name,
        },
      };
    } catch (error) {
      const err = error as SdkError;
      return {
        success: false,
        message: `Failed to connect to S3 Tables bucket ${tableBucketARN}: ${err.message}`,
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
    const tableBucketARN = config.tableBucketARN as string | undefined;

    try {
      const response = await client.send(
        new ListTablesCommand({ tableBucketARN }),
      );

      const tableCount = response.tables?.length ?? 0;

      return {
        size: "0 MB",
        records: tableCount,
      };
    } catch (error) {
      const err = error as SdkError;
      if (err.name === "AccessDenied" || err.name === "AccessDeniedException") {
        throw new PermissionError(
          `Permission denied listing S3 Tables in bucket ${tableBucketARN}`,
          err,
        );
      }
      throw new ConnectionError(
        `Failed to get metrics for S3 Tables bucket ${tableBucketARN}: ${err.message}`,
        true,
        err,
      );
    }
  }
}
