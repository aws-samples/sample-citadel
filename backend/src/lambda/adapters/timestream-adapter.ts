import {
  TimestreamWriteClient,
  CreateDatabaseCommand,
  CreateTableCommand,
  DeleteDatabaseCommand,
  DescribeDatabaseCommand,
  ListTagsForResourceCommand,
  type RetentionProperties,
} from "@aws-sdk/client-timestream-write";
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
  TIMESTREAM_DATABASE_NAME,
  preflightOwnedResource,
  validIdentifier,
  requirePlatformScope,
  toOwnershipTags,
} from "./resource-preflight";

export class TimestreamAdapter implements ConnectorAdapter {
  readonly category: ConnectorCategory = "datastore";
  readonly spec: ConnectorSpec = {
    type: "TIMESTREAM",
    provider: "Amazon Web Services",
    category: "datastore",
    authentication: {
      method: AuthenticationMethod.IAM_ROLE,
      fields: [],
      secretStructure: {},
    },
    configuration: {
      required: ["databaseName"],
      optional: [],
      ssmParameters: [],
    },
  };
  private makeClient(
    creds: Record<string, unknown> | undefined,
    op: string,
  ): TimestreamWriteClient {
    const credentials = requireScopedCredentials(creds, {
      adapter: "TimestreamAdapter",
      op,
    });
    return new TimestreamWriteClient({ credentials });
  }

  /**
   * Platform-role client for the ownership preflight (CIT-456). Runs BEFORE
   * any scoped role exists, using the resolver Lambda's own read-only tag
   * grant (backend-stack.ts); never the tenant-assumable citadel-ds-<id> role.
   */
  private platformTagClient(): TimestreamWriteClient {
    return new TimestreamWriteClient({});
  }

  /**
   * Ownership preflight: the database must be named, exist in this account and
   * region, and carry this organisation's `citadel:orgId` tag.
   */
  async preflight(
    config: Record<string, unknown>,
    ctx: PreflightContext,
  ): Promise<void> {
    const { accountId, region } = requirePlatformScope("Timestream", ctx);
    await preflightOwnedResource({
      label: "Timestream",
      identifier: config.databaseName,
      isValid: TIMESTREAM_DATABASE_NAME,
      ctx,
      readTags: async (id) => {
        const out = await this.platformTagClient().send(
          new ListTagsForResourceCommand({
            ResourceARN: `arn:aws:timestream:${region}:${accountId}:database/${id}`,
          }),
        );
        return toOwnershipTags(out.Tags);
      },
    });
  }

  requiredPolicies(
    config: Record<string, unknown>,
    accountId: string,
    region: string,
  ): RequiredPolicies {
    const databaseName = validIdentifier(
      config,
      "databaseName",
      TIMESTREAM_DATABASE_NAME,
    );
    const databaseArn = databaseName
      ? `arn:aws:timestream:${region}:${accountId}:database/${databaseName}`
      : undefined;

    return {
      provision: [
        {
          actions: [
            "timestream:CreateDatabase",
            "timestream:DeleteDatabase",
            "timestream:CreateTable",
            "timestream:DescribeDatabase",
            "timestream:DescribeEndpoints",
          ],
          resources: ["*"],
        },
      ],
      // The connector only describes the database. Table-level
      // DescribeTable/WriteRecords/Select were never reachable through a
      // database ARN and nothing in the connector calls them.
      connect: databaseArn
        ? [
            {
              actions: ["timestream:DescribeDatabase"],
              resources: [databaseArn],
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
    const databaseName =
      (config.databaseName as string | undefined) ??
      `citadel-timestream-${Date.now()}`;
    // Persist the identifier actually used (it may have been generated) so the
    // connect grant names this resource rather than needing a wildcard.
    config.databaseName = databaseName;

    try {
      const dbResult = await client.send(
        new CreateDatabaseCommand({ DatabaseName: databaseName }),
      );

      const resourceArn =
        dbResult.Database?.Arn ??
        `arn:aws:timestream:${config.region ?? "us-east-1"}:${config.accountId ?? "000000000000"}:database/${databaseName}`;

      if (config.tableName) {
        try {
          await client.send(
            new CreateTableCommand({
              DatabaseName: databaseName,
              TableName: config.tableName as string,
              RetentionProperties: config.retentionProperties as
                RetentionProperties | undefined,
            }),
          );
        } catch (tableError) {
          const err = tableError as SdkError;
          if (err.name !== "ConflictException") {
            throw err;
          }
        }
      }

      return { resourceArn };
    } catch (error) {
      const err = error as SdkError;
      if (err.name === "ConflictException") {
        return {
          resourceArn: `arn:aws:timestream:${config.region ?? "us-east-1"}:${config.accountId ?? "000000000000"}:database/${databaseName}`,
        };
      }
      if (err.message?.includes("discover endpoint")) {
        throw new ProvisioningError(
          `Timestream is not available in this account/region. The endpoint discovery failed. Please check that Timestream for LiveAnalytics is enabled for your account.`,
          err,
        );
      }
      if (err.name === "AccessDenied" || err.name === "AccessDeniedException") {
        throw new PermissionError(
          `Permission denied creating Timestream database ${databaseName}`,
          err,
        );
      }
      throw new ProvisioningError(
        `Failed to create Timestream database ${databaseName}: ${err.message}`,
        err,
      );
    }
  }

  async connect(
    config: Record<string, unknown>,
    credentials?: Record<string, unknown>,
  ): Promise<void> {
    const client = this.makeClient(credentials, "connect");
    const databaseName = config.databaseName as string | undefined;

    try {
      const response = await client.send(
        new DescribeDatabaseCommand({ DatabaseName: databaseName }),
      );
      if (!response.Database) {
        throw new ResourceNotFoundError(
          `Timestream database ${databaseName} does not exist`,
        );
      }
    } catch (error) {
      const err = error as SdkError;
      if (err instanceof ResourceNotFoundError) {
        throw err;
      }
      if (err.name === "ResourceNotFoundException") {
        throw new ResourceNotFoundError(
          `Timestream database ${databaseName} does not exist`,
          err,
        );
      }
      if (err.name === "AccessDenied" || err.name === "AccessDeniedException") {
        throw new PermissionError(
          `Permission denied accessing Timestream database ${databaseName}`,
          err,
        );
      }
      throw new ConnectionError(
        `Failed to connect to Timestream database ${databaseName}: ${err.message}`,
        true,
        err,
      );
    }
  }

  async disconnect(
    _config: Record<string, unknown>,
    _credentials?: Record<string, unknown>,
  ): Promise<void> {
    // No-op: disconnecting from Timestream doesn't require cleanup
  }

  async deprovision(
    config: Record<string, unknown>,
    credentials?: Record<string, unknown>,
  ): Promise<void> {
    const client = this.makeClient(credentials, "deprovision");
    const databaseName = config.databaseName as string | undefined;

    try {
      await client.send(
        new DeleteDatabaseCommand({ DatabaseName: databaseName }),
      );
    } catch (error) {
      const err = error as SdkError;
      if (err.name === "ResourceNotFoundException") {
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
    const databaseName = config.databaseName as string | undefined;

    try {
      const response = await client.send(
        new DescribeDatabaseCommand({ DatabaseName: databaseName }),
      );
      const database = response.Database;
      return {
        success: true,
        message: `Successfully connected to Timestream database ${databaseName}`,
        details: {
          arn: database?.Arn,
          tableCount: database?.TableCount,
        },
      };
    } catch (error) {
      const err = error as SdkError;
      return {
        success: false,
        message: `Failed to connect to Timestream database ${databaseName}: ${err.message}`,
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
    const databaseName = config.databaseName as string | undefined;

    try {
      const response = await client.send(
        new DescribeDatabaseCommand({ DatabaseName: databaseName }),
      );
      const tableCount = response.Database?.TableCount ?? 0;

      return {
        size: "0 MB",
        records: tableCount,
      };
    } catch (error) {
      const err = error as SdkError;
      if (err.name === "AccessDenied" || err.name === "AccessDeniedException") {
        throw new PermissionError(
          `Permission denied describing Timestream database ${databaseName}`,
          err,
        );
      }
      throw new ConnectionError(
        `Failed to get metrics for Timestream database ${databaseName}: ${err.message}`,
        true,
        err,
      );
    }
  }
}
