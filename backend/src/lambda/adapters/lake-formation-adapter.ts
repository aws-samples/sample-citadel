import { S3Client, GetBucketTaggingCommand } from "@aws-sdk/client-s3";
import {
  LakeFormationClient,
  RegisterResourceCommand,
  DeregisterResourceCommand,
  GetDataLakeSettingsCommand,
} from "@aws-sdk/client-lakeformation";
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
  identifierGuard,
  preflightOwnedResource,
} from "./resource-preflight";
import {
  ResourceOwnershipError,
  emitOwnershipRefused,
} from "./resource-ownership";

const S3_BUCKET_NAME = identifierGuard(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/);
const S3_LOCATION_ARN = /^arn:aws:s3:::([^/]+)(?:\/[^*?\s]*)?$/;

export class LakeFormationAdapter implements ConnectorAdapter {
  readonly category: ConnectorCategory = "datastore";
  readonly spec: ConnectorSpec = {
    type: "LAKE_FORMATION",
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
  ): LakeFormationClient {
    const credentials = requireScopedCredentials(creds, {
      adapter: "LakeFormationAdapter",
      op,
    });
    return new LakeFormationClient({ credentials });
  }

  /**
   * Platform-role S3 client for the ownership preflight (CIT-456): reads the
   * tags of the S3 location a Lake Formation datastore registers. Uses the
   * resolver Lambda's own GetBucketTagging grant (citadel-* buckets only).
   */
  private platformTagClient(): S3Client {
    return new S3Client({});
  }

  /**
   * Ownership preflight. A Lake Formation datastore registers an existing S3
   * location (`resourceArn`), in every provision mode, so the bucket must exist
   * and carry this organisation's `citadel:orgId` tag. A missing or malformed
   * ARN is refused.
   */
  async preflight(
    config: Record<string, unknown>,
    ctx: PreflightContext,
  ): Promise<void> {
    const arn = config.resourceArn;
    const bucket =
      typeof arn === "string" ? S3_LOCATION_ARN.exec(arn)?.[1] : undefined;
    if (!S3_BUCKET_NAME(bucket)) {
      emitOwnershipRefused("LakeFormation", "preflight");
      throw new ResourceOwnershipError("resource");
    }
    await preflightOwnedResource({
      label: "LakeFormation",
      identifier: bucket,
      isValid: S3_BUCKET_NAME,
      // The location always names an existing bucket, even for CREATE_NEW.
      ctx: { ...ctx, provisionMode: "CONNECT_EXISTING" },
      // Platform S3 reads are limited to citadel-* buckets, which is the
      // tenant bucket namespace (S3Adapter), so the org tag alone decides.
      platformNamesAreTenantNames: true,
      readTags: async (name) => {
        const out = await this.platformTagClient().send(
          new GetBucketTaggingCommand({ Bucket: name }),
        );
        return out.TagSet ?? [];
      },
    });
  }

  requiredPolicies(
    _config: Record<string, unknown>,
    accountId: string,
    region: string,
  ): RequiredPolicies {
    // Lake Formation actions do not support resource-level scoping, so the
    // connect grant cannot name the registered location; it depends on no
    // tenant-supplied value and is limited to the one read the connector makes.
    const resourceArn = `arn:aws:lakeformation:${region}:${accountId}:*`;

    return {
      provision: [
        {
          actions: [
            "lakeformation:RegisterResource",
            "lakeformation:GetDataLakeSettings",
            "lakeformation:GrantPermissions",
          ],
          resources: ["*"],
        },
      ],
      connect: [
        {
          actions: ["lakeformation:GetDataLakeSettings"],
          resources: [resourceArn],
        },
      ],
    };
  }

  async provision(
    config: Record<string, unknown>,
    credentials?: Record<string, unknown>,
  ): Promise<ProvisionResult> {
    const client = this.makeClient(credentials, "provision");
    const resourceArn = config.resourceArn as string;

    try {
      await client.send(
        new RegisterResourceCommand({
          ResourceArn: resourceArn,
          UseServiceLinkedRole: true,
        }),
      );

      return { resourceArn };
    } catch (error) {
      const err = error as SdkError;
      if (err.name === "AlreadyExistsException") {
        return { resourceArn };
      }
      if (err.name === "AccessDenied" || err.name === "AccessDeniedException") {
        throw new PermissionError(
          `Permission denied registering Lake Formation resource ${resourceArn}`,
          err,
        );
      }
      throw new ProvisioningError(
        `Failed to register Lake Formation resource ${resourceArn}: ${err.message}`,
        err,
      );
    }
  }

  async connect(
    config: Record<string, unknown>,
    credentials?: Record<string, unknown>,
  ): Promise<void> {
    const client = this.makeClient(credentials, "connect");

    try {
      const response = await client.send(new GetDataLakeSettingsCommand({}));
      if (!response.DataLakeSettings) {
        throw new ResourceNotFoundError(
          "Lake Formation data lake settings do not exist",
        );
      }
    } catch (error) {
      const err = error as SdkError;
      if (err instanceof ResourceNotFoundError) {
        throw err;
      }
      if (err.name === "EntityNotFoundException") {
        throw new ResourceNotFoundError(
          "Lake Formation data lake settings not found",
          err,
        );
      }
      if (err.name === "AccessDenied" || err.name === "AccessDeniedException") {
        throw new PermissionError(
          "Permission denied accessing Lake Formation settings",
          err,
        );
      }
      throw new ConnectionError(
        `Failed to connect to Lake Formation: ${err.message}`,
        true,
        err,
      );
    }
  }

  async disconnect(
    _config: Record<string, unknown>,
    _credentials?: Record<string, unknown>,
  ): Promise<void> {
    // No-op: disconnecting from Lake Formation doesn't require cleanup
  }

  async deprovision(
    config: Record<string, unknown>,
    credentials?: Record<string, unknown>,
  ): Promise<void> {
    const client = this.makeClient(credentials, "deprovision");
    const resourceArn = config.resourceArn as string;

    try {
      await client.send(
        new DeregisterResourceCommand({ ResourceArn: resourceArn }),
      );
    } catch (error) {
      const err = error as SdkError;
      if (err.name === "EntityNotFoundException") {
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

    try {
      const response = await client.send(new GetDataLakeSettingsCommand({}));
      const settings = response.DataLakeSettings;
      return {
        success: true,
        message: "Successfully connected to Lake Formation",
        details: {
          dataLakeAdmins: settings?.DataLakeAdmins ?? [],
          trustedResourceOwners: settings?.TrustedResourceOwners ?? [],
        },
      };
    } catch (error) {
      const err = error as SdkError;
      return {
        success: false,
        message: `Failed to connect to Lake Formation: ${err.message}`,
        details: { errorName: err.name },
      };
    }
  }

  async getMetrics(
    _config: Record<string, unknown>,
    _resourceArn?: string,
    credentials?: Record<string, unknown>,
  ): Promise<MetricsResult> {
    const client = this.makeClient(credentials, "getMetrics");

    try {
      await client.send(new GetDataLakeSettingsCommand({}));

      return {
        size: "0 MB",
        records: 0,
      };
    } catch (error) {
      const err = error as SdkError;
      if (err.name === "AccessDenied" || err.name === "AccessDeniedException") {
        throw new PermissionError(
          "Permission denied accessing Lake Formation metrics",
          err,
        );
      }
      throw new ConnectionError(
        `Failed to get Lake Formation metrics: ${err.message}`,
        true,
        err,
      );
    }
  }
}
