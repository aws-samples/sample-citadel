import {
  DynamoDBClient,
  CreateTableCommand,
  DeleteTableCommand,
  DescribeTableCommand,
  ListTagsOfResourceCommand,
  KeyType,
  ScalarAttributeType,
  BillingMode,
} from "@aws-sdk/client-dynamodb";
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
  OwnershipTag,
  ResourceOwnershipError,
  emitOwnershipRefused,
  isPlatformResourceName,
  isSafeResourceName,
  resourceNameFromArn,
  tagsMatchDatastore,
  tagsMatchOrg,
} from "./resource-ownership";

export class DynamoDBAdapter implements ConnectorAdapter {
  readonly category: ConnectorCategory = "datastore";
  readonly spec: ConnectorSpec = {
    type: "DYNAMODB",
    provider: "Amazon Web Services",
    category: "datastore",
    authentication: {
      method: AuthenticationMethod.IAM_ROLE,
      fields: [],
      secretStructure: {},
    },
    configuration: {
      required: ["tableName"],
      optional: ["partitionKey", "sortKey"],
      ssmParameters: [],
    },
  };
  private makeClient(
    creds: Record<string, unknown> | undefined,
    op: string,
  ): DynamoDBClient {
    const credentials = requireScopedCredentials(creds, {
      adapter: "DynamoDBAdapter",
      op,
    });
    return new DynamoDBClient({ credentials });
  }

  /**
   * Continuum C3 (PR-2): control-plane provisioning (CreateTable/
   * DeleteTable/DescribeTable/ListTagsOfResource) runs under the
   * datastore-resolver Lambda's directly-granted, tag/region-constrained
   * permissions — NOT under the scoped citadel-ds-<id> role, which is
   * minted connect-only post-provision. Named so the ambient-client guard
   * test can allowlist it explicitly.
   */
  private platformProvisionClient(): DynamoDBClient {
    return new DynamoDBClient({});
  }

  private refuse(operation: string): never {
    emitOwnershipRefused("DynamoDB", operation);
    throw new ResourceOwnershipError("table");
  }

  /**
   * Read a table's tags with the platform client. DescribeTable resolves the
   * real ARN (the ARN recorded on the datastore uses placeholder account and
   * region values), then ListTagsOfResource is paged to completion. Any
   * failure (AccessDenied on an untagged or foreign table, throttling, ...)
   * propagates so callers fail closed.
   */
  private async readTableTags(
    client: DynamoDBClient,
    tableName: string,
  ): Promise<OwnershipTag[]> {
    const described = await client.send(
      new DescribeTableCommand({ TableName: tableName }),
    );
    const arn = described.Table?.TableArn;
    if (!arn) {
      throw new ResourceOwnershipError("table");
    }
    const tags: OwnershipTag[] = [];
    let nextToken: string | undefined;
    for (let page = 0; page < 20; page++) {
      const response = await client.send(
        new ListTagsOfResourceCommand({
          ResourceArn: arn,
          NextToken: nextToken,
        }),
      );
      tags.push(...(response.Tags ?? []));
      nextToken = response.NextToken;
      if (!nextToken) return tags;
    }
    throw new ResourceOwnershipError("table");
  }

  /**
   * Ownership preflight, run with the platform role BEFORE any IAM role is
   * minted (see datastore-resolver createDataStore / connectDataStore).
   *
   * - Names that are not plain table names (wildcards, ARNs, path segments)
   *   and the platform namespace `citadel-*` are always refused.
   * - CONNECT_EXISTING additionally requires the table to carry the
   *   `citadel:orgId` tag of the caller's organisation. Citadel stamps that
   *   tag on tables it creates; for a table Citadel did not create, an
   *   operator applies it to opt the table in. Untagged, foreign-tagged and
   *   unreadable tables are refused.
   * - CREATE_NEW needs no AWS call here; provision() refuses name conflicts.
   */
  async preflight(
    config: Record<string, unknown>,
    ctx: { dataStoreId: string; orgId: string; provisionMode?: string },
  ): Promise<void> {
    const tableName = config.tableName;
    const isCreate = ctx.provisionMode === "CREATE_NEW";

    if (tableName === undefined && isCreate) return; // provision() rejects
    if (!isSafeResourceName(tableName) || isPlatformResourceName(tableName)) {
      this.refuse("preflight");
    }
    if (isCreate) return;

    let tags: OwnershipTag[];
    try {
      tags = await this.readTableTags(
        this.platformProvisionClient(),
        tableName,
      );
    } catch {
      this.refuse("preflight");
    }
    if (!tagsMatchOrg(tags, ctx.orgId)) {
      this.refuse("preflight");
    }
  }

  requiredPolicies(
    config: Record<string, unknown>,
    accountId: string,
    region: string,
  ): RequiredPolicies {
    const tableName = config.tableName as string | undefined;
    const tableArn = `arn:aws:dynamodb:${region}:${accountId}:table/${tableName}`;

    return {
      // Continuum C3 (PR-2): this policy is CDK-mirrored platform-only
      // documentation — it is NEVER minted onto the tenant-assumable
      // citadel-ds-<id> role. The resolver mints only `.connect`.
      // Provisioning itself runs under platformProvisionClient() using the
      // datastore-resolver Lambda's directly-granted, tag/region-constrained
      // IAM statements (see backend-stack.ts).
      provision: [
        {
          actions: [
            "dynamodb:CreateTable",
            "dynamodb:DeleteTable",
            "dynamodb:DescribeTable",
            "dynamodb:ListTagsOfResource",
          ],
          resources: ["*"],
        },
      ],
      connect: [
        {
          actions: [
            "dynamodb:DescribeTable",
            "dynamodb:GetItem",
            "dynamodb:PutItem",
            "dynamodb:Query",
            "dynamodb:Scan",
          ],
          resources: [tableArn, `${tableArn}/index/*`],
        },
      ],
    };
  }

  async provision(
    config: Record<string, unknown>,
    _credentials?: Record<string, unknown>,
  ): Promise<ProvisionResult> {
    const client = this.platformProvisionClient();
    const tableName = config.tableName as string | undefined;
    const partitionKey = (config.partitionKey as string | undefined) || "pk";
    const sortKey = (config.sortKey as string | undefined) || undefined;

    // Continuum C3 (PR-2): dataStoreId + orgId are required so the table
    // can be tagged at create. Tags back the `aws:ResourceTag` condition
    // that bounds the platform role's DeleteTable grant to citadel-managed
    // tables (backend-stack.ts) and the ownership checks in deprovision()
    // and preflight().
    const dataStoreId = config.dataStoreId as string | undefined;
    const orgId = config.orgId as string | undefined;
    if (!dataStoreId || !orgId) {
      throw new ProvisioningError(
        "DynamoDB table provisioning requires dataStoreId and orgId",
      );
    }

    try {
      const keySchema = [
        { AttributeName: partitionKey, KeyType: KeyType.HASH },
        ...(sortKey
          ? [{ AttributeName: sortKey, KeyType: KeyType.RANGE }]
          : []),
      ];
      const attributeDefinitions = [
        { AttributeName: partitionKey, AttributeType: ScalarAttributeType.S },
        ...(sortKey
          ? [{ AttributeName: sortKey, AttributeType: ScalarAttributeType.S }]
          : []),
      ];

      await client.send(
        new CreateTableCommand({
          TableName: tableName,
          KeySchema: keySchema,
          AttributeDefinitions: attributeDefinitions,
          BillingMode: BillingMode.PAY_PER_REQUEST,
          Tags: [
            { Key: "citadel:orgId", Value: orgId },
            { Key: "citadel:dataStoreId", Value: dataStoreId },
            { Key: "ManagedBy", Value: "citadel" },
          ],
        }),
      );
    } catch (error) {
      const err = error as SdkError;
      if (err.name === "ResourceInUseException") {
        // A table with this name already exists. Never write tags to it: that
        // would let a tenant adopt (and later delete) someone else's table.
        // Accept only a table that ALREADY carries this datastore's tags
        // (an idempotent retry of our own create).
        let ownedByThisDatastore = false;
        try {
          ownedByThisDatastore = tagsMatchDatastore(
            await this.readTableTags(client, tableName as string),
            dataStoreId,
            orgId,
          );
        } catch (readError) {
          console.warn(
            "DynamoDBAdapter.provision: could not read tags of existing table",
            (readError as SdkError).name,
          );
        }
        if (!ownedByThisDatastore) {
          emitOwnershipRefused("DynamoDB", "provision-conflict");
          throw new ProvisioningError(
            `Failed to create table ${tableName}: the table name is not available`,
            err,
          );
        }
      } else if (
        err.name === "AccessDenied" ||
        err.name === "AccessDeniedException"
      ) {
        throw new PermissionError(
          `Permission denied creating table ${tableName}`,
          err,
        );
      } else {
        throw new ProvisioningError(
          `Failed to create table ${tableName}: ${err.message}`,
          err,
        );
      }
    }

    return {
      resourceArn: `arn:aws:dynamodb:${config.region ?? "us-east-1"}:${config.accountId ?? "000000000000"}:table/${tableName}`,
    };
  }

  async connect(
    config: Record<string, unknown>,
    credentials?: Record<string, unknown>,
  ): Promise<void> {
    const client = this.makeClient(credentials, "connect");
    const tableName = config.tableName as string | undefined;

    try {
      const response = await client.send(
        new DescribeTableCommand({ TableName: tableName }),
      );
      const status = response.Table?.TableStatus;
      if (status !== "ACTIVE") {
        throw new ConnectionError(
          `Table ${tableName} is not active (status: ${status})`,
          true,
        );
      }
    } catch (error) {
      const err = error as SdkError;
      if (err instanceof ConnectionError) {
        throw err;
      }
      if (err.name === "ResourceNotFoundException") {
        throw new ResourceNotFoundError(
          `Table ${tableName} does not exist`,
          err,
        );
      }
      if (err.name === "AccessDenied" || err.name === "AccessDeniedException") {
        throw new PermissionError(
          `Permission denied accessing table ${tableName}`,
          err,
        );
      }
      throw new ConnectionError(
        `Failed to connect to table ${tableName}: ${err.message}`,
        true,
        err,
      );
    }
  }

  async disconnect(
    _config: Record<string, unknown>,
    _credentials?: Record<string, unknown>,
  ): Promise<void> {
    // No-op: disconnecting from DynamoDB doesn't require cleanup
  }

  /**
   * Deletes the table backing a CREATE_NEW datastore.
   *
   * `config` is tenant-editable JSON, so it is NOT trusted to name the
   * victim. The resolver overwrites `dataStoreId` and `orgId` from the
   * datastore record and passes the ARN recorded when the table was created
   * as `recordedResourceArn`. Before deleting, this requires:
   *   1. config.tableName equals the table name recorded at creation, and
   *   2. the table's tags name this datastore (citadel:dataStoreId) and this
   *      organisation (citadel:orgId).
   * Anything else (including unreadable tags) is refused and nothing is
   * deleted. IAM only requires that a citadel:dataStoreId tag exists, so this
   * comparison is the control that stops cross-tenant deletes.
   */
  async deprovision(
    config: Record<string, unknown>,
    _credentials?: Record<string, unknown>,
  ): Promise<void> {
    const tableName = config.tableName;
    const dataStoreId = config.dataStoreId;
    const orgId = config.orgId;
    const recordedName = resourceNameFromArn(
      config.recordedResourceArn,
      "table/",
    );

    if (
      !isSafeResourceName(tableName) ||
      typeof dataStoreId !== "string" ||
      typeof orgId !== "string" ||
      !dataStoreId ||
      !orgId ||
      recordedName === undefined ||
      recordedName !== tableName
    ) {
      this.refuse("deprovision");
    }

    const client = this.platformProvisionClient();

    let tags: OwnershipTag[];
    try {
      tags = await this.readTableTags(client, tableName);
    } catch (error) {
      if ((error as SdkError).name === "ResourceNotFoundException") {
        return; // Already gone
      }
      this.refuse("deprovision");
    }
    if (!tagsMatchDatastore(tags, dataStoreId, orgId)) {
      this.refuse("deprovision");
    }

    try {
      await client.send(new DeleteTableCommand({ TableName: tableName }));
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
    const tableName = config.tableName as string | undefined;

    try {
      const response = await client.send(
        new DescribeTableCommand({ TableName: tableName }),
      );
      const table = response.Table;
      return {
        success: true,
        message: `Successfully connected to table ${tableName}`,
        details: {
          tableStatus: table?.TableStatus,
          itemCount: table?.ItemCount ?? 0,
          tableSizeBytes: table?.TableSizeBytes ?? 0,
        },
      };
    } catch (error) {
      const err = error as SdkError;
      return {
        success: false,
        message: `Failed to connect to table ${tableName}: ${err.message}`,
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
    const tableName = config.tableName as string | undefined;

    try {
      const response = await client.send(
        new DescribeTableCommand({ TableName: tableName }),
      );
      const table = response.Table;
      const sizeBytes = table?.TableSizeBytes ?? 0;
      const sizeMB = (sizeBytes / (1024 * 1024)).toFixed(2);

      return {
        size: `${sizeMB} MB`,
        records: table?.ItemCount ?? 0,
      };
    } catch (error) {
      const err = error as SdkError;
      if (err.name === "AccessDenied" || err.name === "AccessDeniedException") {
        throw new PermissionError(
          `Permission denied describing table ${tableName}`,
          err,
        );
      }
      throw new ConnectionError(
        `Failed to get metrics for table ${tableName}: ${err.message}`,
        true,
        err,
      );
    }
  }
}
