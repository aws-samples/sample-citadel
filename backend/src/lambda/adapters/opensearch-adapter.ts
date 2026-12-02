import {
  OpenSearchServerlessClient,
  CreateCollectionCommand,
  CreateSecurityPolicyCommand,
  DeleteCollectionCommand,
  BatchGetCollectionCommand,
  ListTagsForResourceCommand,
} from "@aws-sdk/client-opensearchserverless";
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
  AOSS_COLLECTION_ID,
  AOSS_COLLECTION_NAME,
  PreflightContext,
  preflightOwnedResource,
  validIdentifier,
  requirePlatformScope,
  toOwnershipTags,
} from "./resource-preflight";
import {
  ResourceOwnershipError,
  emitOwnershipRefused,
} from "./resource-ownership";

export class OpenSearchAdapter implements ConnectorAdapter {
  readonly category: ConnectorCategory = "datastore";
  readonly spec: ConnectorSpec = {
    type: "OPENSEARCH",
    provider: "Amazon Web Services",
    category: "datastore",
    authentication: {
      method: AuthenticationMethod.IAM_ROLE,
      fields: [],
      secretStructure: {},
    },
    configuration: {
      required: ["collectionName"],
      optional: [],
      ssmParameters: [],
    },
  };
  private makeClient(
    creds: Record<string, unknown> | undefined,
    op: string,
  ): OpenSearchServerlessClient {
    const credentials = requireScopedCredentials(creds, {
      adapter: "OpenSearchAdapter",
      op,
    });
    return new OpenSearchServerlessClient({ credentials });
  }

  /**
   * Platform-role client for the ownership preflight (CIT-456). Runs BEFORE
   * any scoped role exists, using the resolver Lambda's own aoss read grants
   * (backend-stack.ts); never the tenant-assumable citadel-ds-<id> role.
   */
  private platformTagClient(): OpenSearchServerlessClient {
    return new OpenSearchServerlessClient({});
  }

  /**
   * Ownership preflight. A collection is addressed by name or by id; IAM
   * authorises on the id, so the platform resolves the named collection to its
   * id, proves it exists in this account and region and carries this
   * organisation's `citadel:orgId` tag, and records the resolved id in config.
   * The connect grant is then built from that id, never from the name.
   *
   * CREATE_NEW: an id is assigned by AWS at create, so a caller-supplied id is
   * refused; a supplied name must be well formed and outside `citadel-*`.
   */
  async preflight(
    config: Record<string, unknown>,
    ctx: PreflightContext,
  ): Promise<void> {
    const refuse = (): never => {
      emitOwnershipRefused("OpenSearch", "preflight");
      throw new ResourceOwnershipError("resource");
    };
    const { accountId, region } = requirePlatformScope("OpenSearch", ctx);
    const name = config.collectionName;
    const id = config.collectionId;

    if (ctx.provisionMode === "CREATE_NEW") {
      if (id !== undefined) refuse();
      await preflightOwnedResource({
        label: "OpenSearch",
        identifier: name,
        isValid: AOSS_COLLECTION_NAME,
        ctx,
        readTags: async () => [],
      });
      return;
    }

    if (name !== undefined && !AOSS_COLLECTION_NAME(name)) refuse();
    if (id !== undefined && !AOSS_COLLECTION_ID(id)) refuse();
    if (name === undefined && id === undefined) refuse();

    let resolvedId: string | undefined;
    await preflightOwnedResource({
      label: "OpenSearch",
      identifier: id ?? name,
      isValid: (v): v is string => typeof v === "string",
      ctx,
      readTags: async () => {
        const client = this.platformTagClient();
        const found = await client.send(
          new BatchGetCollectionCommand(
            id !== undefined
              ? { ids: [id as string] }
              : { names: [name as string] },
          ),
        );
        const detail = found.collectionDetails?.[0];
        if (
          !detail?.id ||
          detail.arn !==
            `arn:aws:aoss:${region}:${accountId}:collection/${detail.id}` ||
          (id !== undefined && detail.id !== id) ||
          (name !== undefined && detail.name !== name)
        ) {
          throw new Error("collection not found");
        }
        const tagged = await client.send(
          new ListTagsForResourceCommand({ resourceArn: detail.arn }),
        );
        resolvedId = detail.id;
        return toOwnershipTags(tagged.tags);
      },
    });
    // Every later policy build and API call uses the verified id.
    config.collectionId = resolvedId;
  }

  requiredPolicies(
    config: Record<string, unknown>,
    accountId: string,
    region: string,
  ): RequiredPolicies {
    // Connect grants name the one collection, by id. Provision statements
    // describe platform-only create verbs for a collection that does not exist
    // yet and are never minted onto the tenant-assumable role.
    const collectionArn = `arn:aws:aoss:${region}:${accountId}:collection/*`;
    const collectionId = validIdentifier(
      config,
      "collectionId",
      AOSS_COLLECTION_ID,
    );

    return {
      provision: [
        {
          actions: [
            "aoss:CreateCollection",
            "aoss:DeleteCollection",
            "aoss:BatchGetCollection",
          ],
          resources: [collectionArn],
        },
        {
          actions: [
            "aoss:CreateSecurityPolicy",
            "aoss:GetSecurityPolicy",
            "aoss:CreateAccessPolicy",
            "aoss:GetAccessPolicy",
          ],
          resources: ["*"],
        },
      ],
      // The connector only reads the collection's details. No
      // `aoss:APIAccessAll`: it is the collection's whole data plane and the
      // connector never calls it.
      connect: collectionId
        ? [
            {
              actions: ["aoss:BatchGetCollection"],
              resources: [
                `arn:aws:aoss:${region}:${accountId}:collection/${collectionId}`,
              ],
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
    const name =
      (config.collectionName as string | undefined) ??
      `citadel-os-${Date.now()}`;
    const type =
      config.collectionType === "VECTORSEARCH" ? "VECTORSEARCH" : "SEARCH";
    const policyName = `aifos-${name.substring(0, 30)}`;

    // Create encryption policy (required before collection creation)
    try {
      await client.send(
        new CreateSecurityPolicyCommand({
          name: policyName,
          type: "encryption",
          description: `Encryption policy for collection ${name}`,
          policy: JSON.stringify({
            Rules: [
              { ResourceType: "collection", Resource: [`collection/${name}`] },
            ],
            AWSOwnedKey: true,
          }),
        }),
      );
    } catch (error) {
      const err = error as SdkError;
      if (err.name !== "ConflictException") {
        throw new ProvisioningError(
          `Failed to create encryption policy for ${name}: ${err.message}`,
          err,
        );
      }
    }

    // Create network policy (public access)
    try {
      await client.send(
        new CreateSecurityPolicyCommand({
          name: policyName,
          type: "network",
          description: `Network policy for collection ${name}`,
          policy: JSON.stringify([
            {
              Description: `Public access for ${name}`,
              Rules: [
                { ResourceType: "dashboard", Resource: [`collection/${name}`] },
                {
                  ResourceType: "collection",
                  Resource: [`collection/${name}`],
                },
              ],
              AllowFromPublic: true,
            },
          ]),
        }),
      );
    } catch (error) {
      const err = error as SdkError;
      if (err.name !== "ConflictException") {
        throw new ProvisioningError(
          `Failed to create network policy for ${name}: ${err.message}`,
          err,
        );
      }
    }

    try {
      const result = await client.send(
        new CreateCollectionCommand({ name, type }),
      );

      // Record what AWS assigned so the connect grant can name this collection.
      config.collectionName = name;
      if (result.createCollectionDetail?.id) {
        config.collectionId = result.createCollectionDetail.id;
      }

      const arn =
        result.createCollectionDetail?.arn ??
        `arn:aws:aoss:${config.region ?? "us-east-1"}:${config.accountId ?? "000000000000"}:collection/${name}`;

      return { resourceArn: arn };
    } catch (error) {
      const err = error as SdkError;
      if (err.name === "ConflictException") {
        return {
          resourceArn: `arn:aws:aoss:${config.region ?? "us-east-1"}:${config.accountId ?? "000000000000"}:collection/${name}`,
        };
      }
      if (err.name === "AccessDenied" || err.name === "AccessDeniedException") {
        throw new PermissionError(
          `Permission denied creating OpenSearch collection ${name}`,
          err,
        );
      }
      throw new ProvisioningError(
        `Failed to create OpenSearch collection ${name}: ${err.message}`,
        err,
      );
    }
  }

  async connect(
    config: Record<string, unknown>,
    credentials?: Record<string, unknown>,
  ): Promise<void> {
    const client = this.makeClient(credentials, "connect");
    // BatchGetCollection takes names OR ids, never both. The verified id wins.
    const ids = config.collectionId
      ? [config.collectionId as string]
      : undefined;
    const names =
      !ids && config.collectionName
        ? [config.collectionName as string]
        : undefined;

    try {
      const response = await client.send(
        new BatchGetCollectionCommand({ names, ids }),
      );
      const collection = response.collectionDetails?.[0];
      if (!collection) {
        throw new ResourceNotFoundError(
          `OpenSearch collection not found: ${config.collectionName ?? config.collectionId}`,
        );
      }
      if (collection.status !== "ACTIVE") {
        throw new ConnectionError(
          `OpenSearch collection ${collection.name} is not active (status: ${collection.status})`,
          true,
        );
      }
    } catch (error) {
      const err = error as SdkError;
      if (
        err instanceof ConnectionError ||
        err instanceof ResourceNotFoundError
      ) {
        throw err;
      }
      if (err.name === "AccessDenied" || err.name === "AccessDeniedException") {
        throw new PermissionError(
          `Permission denied accessing OpenSearch collection`,
          err,
        );
      }
      throw new ConnectionError(
        `Failed to connect to OpenSearch collection: ${err.message}`,
        true,
        err,
      );
    }
  }

  async disconnect(
    _config: Record<string, unknown>,
    _credentials?: Record<string, unknown>,
  ): Promise<void> {
    // No-op: disconnecting from OpenSearch doesn't require cleanup
  }

  async deprovision(
    config: Record<string, unknown>,
    credentials?: Record<string, unknown>,
  ): Promise<void> {
    const client = this.makeClient(credentials, "deprovision");
    const collectionId = config.collectionId as string | undefined;

    try {
      await client.send(new DeleteCollectionCommand({ id: collectionId }));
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
    // BatchGetCollection takes names OR ids, never both. The verified id wins.
    const ids = config.collectionId
      ? [config.collectionId as string]
      : undefined;
    const names =
      !ids && config.collectionName
        ? [config.collectionName as string]
        : undefined;

    try {
      const response = await client.send(
        new BatchGetCollectionCommand({ names, ids }),
      );
      const collection = response.collectionDetails?.[0];
      if (!collection) {
        return {
          success: false,
          message: `OpenSearch collection not found: ${config.collectionName ?? config.collectionId}`,
        };
      }
      return {
        success: true,
        message: `Successfully connected to OpenSearch collection ${collection.name}`,
        details: {
          status: collection.status,
          arn: collection.arn,
          endpoint: collection.collectionEndpoint,
        },
      };
    } catch (error) {
      const err = error as SdkError;
      return {
        success: false,
        message: `Failed to connect to OpenSearch collection: ${err.message}`,
        details: { errorName: err.name },
      };
    }
  }

  async getMetrics(
    _config: Record<string, unknown>,
    _resourceArn?: string,
  ): Promise<MetricsResult> {
    // OpenSearch Serverless doesn't expose size via API
    return {
      size: "N/A",
      records: 0,
    };
  }
}
