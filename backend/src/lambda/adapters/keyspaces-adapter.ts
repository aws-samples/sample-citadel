import {
  KeyspacesClient,
  CreateKeyspaceCommand,
  DeleteKeyspaceCommand,
  GetKeyspaceCommand,
  ListTagsForResourceCommand,
} from "@aws-sdk/client-keyspaces";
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
  KEYSPACE_NAME,
  preflightOwnedResource,
  validIdentifier,
  requirePlatformScope,
  toOwnershipTags,
} from "./resource-preflight";

export class KeyspacesAdapter implements ConnectorAdapter {
  readonly category: ConnectorCategory = "datastore";
  readonly spec: ConnectorSpec = {
    type: "KEYSPACES",
    provider: "Amazon Web Services",
    category: "datastore",
    authentication: {
      method: AuthenticationMethod.IAM_ROLE,
      fields: [],
      secretStructure: {},
    },
    configuration: {
      required: ["keyspaceName"],
      optional: [],
      ssmParameters: [],
    },
  };
  private makeClient(
    creds: Record<string, unknown> | undefined,
    op: string,
  ): KeyspacesClient {
    const credentials = requireScopedCredentials(creds, {
      adapter: "KeyspacesAdapter",
      op,
    });
    return new KeyspacesClient({ credentials });
  }

  /**
   * Platform-role client for the ownership preflight (CIT-456). Runs BEFORE
   * any scoped role exists, using the resolver Lambda's own read-only tag
   * grant (backend-stack.ts); never the tenant-assumable citadel-ds-<id> role.
   */
  private platformTagClient(): KeyspacesClient {
    return new KeyspacesClient({});
  }

  /**
   * Ownership preflight: the keyspace must be named, exist in this account and
   * region, and carry this organisation's `citadel:orgId` tag.
   */
  async preflight(
    config: Record<string, unknown>,
    ctx: PreflightContext,
  ): Promise<void> {
    const { accountId, region } = requirePlatformScope("Keyspaces", ctx);
    await preflightOwnedResource({
      label: "Keyspaces",
      identifier: config.keyspaceName,
      isValid: KEYSPACE_NAME,
      ctx,
      readTags: async (id) => {
        const tags: Array<{ key?: string; value?: string }> = [];
        let nextToken: string | undefined;
        for (let page = 0; page < 20; page++) {
          const out = await this.platformTagClient().send(
            new ListTagsForResourceCommand({
              resourceArn: `arn:aws:cassandra:${region}:${accountId}:/keyspace/${id}/`,
              nextToken,
            }),
          );
          tags.push(...(out.tags ?? []));
          nextToken = out.nextToken;
          if (!nextToken) return toOwnershipTags(tags);
        }
        throw new Error("too many tag pages");
      },
    });
  }

  requiredPolicies(
    config: Record<string, unknown>,
    accountId: string,
    region: string,
  ): RequiredPolicies {
    const keyspaceName = validIdentifier(config, "keyspaceName", KEYSPACE_NAME);
    // The documented keyspace ARN ends in a slash; list both spellings so the
    // grant matches whichever form IAM evaluates. Both name this one keyspace.
    const keyspaceArn = keyspaceName
      ? `arn:aws:cassandra:${region}:${accountId}:/keyspace/${keyspaceName}`
      : undefined;

    return {
      provision: [
        {
          actions: ["cassandra:Create", "cassandra:Drop", "cassandra:Select"],
          resources: ["*"],
        },
      ],
      connect: keyspaceArn
        ? [
            {
              // GetKeyspace needs only Select; the connector never writes.
              actions: ["cassandra:Select"],
              resources: [keyspaceArn, `${keyspaceArn}/`],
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
    const keyspaceName =
      (config.keyspaceName as string | undefined) ??
      `citadel-keyspaces-${Date.now()}`;
    // Persist the identifier actually used (it may have been generated) so the
    // connect grant names this resource rather than needing a wildcard.
    config.keyspaceName = keyspaceName;

    try {
      const result = await client.send(
        new CreateKeyspaceCommand({ keyspaceName }),
      );

      const resourceArn =
        result.resourceArn ??
        `arn:aws:cassandra:${config.region ?? "us-east-1"}:${config.accountId ?? "000000000000"}:/keyspace/${keyspaceName}`;

      return { resourceArn };
    } catch (error) {
      const err = error as SdkError;
      if (err.name === "ConflictException") {
        return {
          resourceArn: `arn:aws:cassandra:${config.region ?? "us-east-1"}:${config.accountId ?? "000000000000"}:/keyspace/${keyspaceName}`,
        };
      }
      if (err.name === "AccessDenied" || err.name === "AccessDeniedException") {
        throw new PermissionError(
          `Permission denied creating Keyspaces keyspace ${keyspaceName}`,
          err,
        );
      }
      throw new ProvisioningError(
        `Failed to create Keyspaces keyspace ${keyspaceName}: ${err.message}`,
        err,
      );
    }
  }

  async connect(
    config: Record<string, unknown>,
    credentials?: Record<string, unknown>,
  ): Promise<void> {
    const client = this.makeClient(credentials, "connect");
    const keyspaceName = config.keyspaceName as string | undefined;

    try {
      const response = await client.send(
        new GetKeyspaceCommand({ keyspaceName }),
      );
      if (!response.keyspaceName) {
        throw new ResourceNotFoundError(
          `Keyspaces keyspace ${keyspaceName} does not exist`,
        );
      }
    } catch (error) {
      const err = error as SdkError;
      if (err instanceof ResourceNotFoundError) {
        throw err;
      }
      if (err.name === "ResourceNotFoundException") {
        throw new ResourceNotFoundError(
          `Keyspaces keyspace ${keyspaceName} does not exist`,
          err,
        );
      }
      if (err.name === "AccessDenied" || err.name === "AccessDeniedException") {
        throw new PermissionError(
          `Permission denied accessing Keyspaces keyspace ${keyspaceName}`,
          err,
        );
      }
      throw new ConnectionError(
        `Failed to connect to Keyspaces keyspace ${keyspaceName}: ${err.message}`,
        true,
        err,
      );
    }
  }

  async disconnect(
    _config: Record<string, unknown>,
    _credentials?: Record<string, unknown>,
  ): Promise<void> {
    // No-op: disconnecting from Keyspaces doesn't require cleanup
  }

  async deprovision(
    config: Record<string, unknown>,
    credentials?: Record<string, unknown>,
  ): Promise<void> {
    const client = this.makeClient(credentials, "deprovision");
    const keyspaceName = config.keyspaceName as string | undefined;

    try {
      await client.send(new DeleteKeyspaceCommand({ keyspaceName }));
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
    const keyspaceName = config.keyspaceName as string | undefined;

    try {
      const response = await client.send(
        new GetKeyspaceCommand({ keyspaceName }),
      );
      return {
        success: true,
        message: `Successfully connected to Keyspaces keyspace ${keyspaceName}`,
        details: {
          arn: response.resourceArn,
          status: "ACTIVE",
        },
      };
    } catch (error) {
      const err = error as SdkError;
      return {
        success: false,
        message: `Failed to connect to Keyspaces keyspace ${keyspaceName}: ${err.message}`,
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
    const keyspaceName = config.keyspaceName as string | undefined;

    try {
      await client.send(new GetKeyspaceCommand({ keyspaceName }));

      return {
        size: "0 MB",
        records: 0,
      };
    } catch (error) {
      const err = error as SdkError;
      if (err.name === "AccessDenied" || err.name === "AccessDeniedException") {
        throw new PermissionError(
          `Permission denied describing Keyspaces keyspace ${keyspaceName}`,
          err,
        );
      }
      throw new ConnectionError(
        `Failed to get metrics for Keyspaces keyspace ${keyspaceName}: ${err.message}`,
        true,
        err,
      );
    }
  }
}
