/**
 * Ownership preflight for every AWS adapter that names an existing resource
 * (CIT-456). Each adapter must, before any tenant-assumable role is minted:
 *   - refuse a missing or malformed identifier (never widen to `*`),
 *   - read the named resource's tags with the platform role, using an ARN built
 *     from the platform's own account and region,
 *   - refuse a resource that is missing, unreadable, untagged or tagged for
 *     another organisation,
 *   - refuse the platform namespace `citadel-*` unless the tags name this very
 *     datastore.
 */
import { mockClient } from "aws-sdk-client-mock";
import {
  RDSClient,
  ListTagsForResourceCommand as RdsListTags,
} from "@aws-sdk/client-rds";
import {
  DocDBClient,
  ListTagsForResourceCommand as DocDbListTags,
} from "@aws-sdk/client-docdb";
import {
  NeptuneClient,
  ListTagsForResourceCommand as NeptuneListTags,
} from "@aws-sdk/client-neptune";
import {
  RedshiftClient,
  DescribeClustersCommand,
} from "@aws-sdk/client-redshift";
import {
  ElastiCacheClient,
  ListTagsForResourceCommand as CacheListTags,
} from "@aws-sdk/client-elasticache";
import {
  TimestreamWriteClient,
  ListTagsForResourceCommand as TimestreamListTags,
} from "@aws-sdk/client-timestream-write";
import {
  KeyspacesClient,
  ListTagsForResourceCommand as KeyspacesListTags,
} from "@aws-sdk/client-keyspaces";
import { SageMakerClient, ListTagsCommand } from "@aws-sdk/client-sagemaker";
import type { ConnectorAdapter } from "../../../adapters/base";
import { AuroraAdapter } from "../aurora-adapter";
import { DocumentDBAdapter } from "../documentdb-adapter";
import { NeptuneAdapter } from "../neptune-adapter";
import { RedshiftAdapter } from "../redshift-adapter";
import { ElastiCacheAdapter } from "../elasticache-adapter";
import { TimestreamAdapter } from "../timestream-adapter";
import { KeyspacesAdapter } from "../keyspaces-adapter";
import { SageMakerFeatureStoreAdapter } from "../sagemaker-feature-store-adapter";
import { SageMakerLakehouseAdapter } from "../sagemaker-lakehouse-adapter";

const ACCOUNT = "123456789012";
const REGION = "us-east-1";

const rdsMock = mockClient(RDSClient);
const docdbMock = mockClient(DocDBClient);
const neptuneMock = mockClient(NeptuneClient);
const redshiftMock = mockClient(RedshiftClient);
const cacheMock = mockClient(ElastiCacheClient);
const timestreamMock = mockClient(TimestreamWriteClient);
const keyspacesMock = mockClient(KeyspacesClient);
const sageMock = mockClient(SageMakerClient);

type AnyMock = { reset(): unknown; calls(): unknown[] };

interface Case {
  name: string;
  adapter: ConnectorAdapter;
  key: string;
  valid: string;
  /** ARN (or id) the tag read must target for `valid`. */
  expectedTarget: string;
  mock: AnyMock;
  /** Make the tag read succeed with these tags. */
  tags(map: Record<string, string>): void;
  /** Make the tag read fail the way a missing/denied resource does. */
  fail(): void;
  /** Identifier the tag read was issued for. */
  target(): string | undefined;
  /** False when the service's naming rules cannot express `citadel-*`. */
  hyphenNames?: boolean;
}

const kv = (map: Record<string, string>) =>
  Object.entries(map).map(([Key, Value]) => ({ Key, Value }));
const lkv = (map: Record<string, string>) =>
  Object.entries(map).map(([key, value]) => ({ key, value }));

const rdsArn = (id: string) => `arn:aws:rds:${REGION}:${ACCOUNT}:cluster:${id}`;

/** The slice of an aws-sdk-client-mock stub the RDS-style cases use. */
interface LooseStub extends AnyMock {
  on(cmd: unknown): {
    resolves(value: unknown): unknown;
    rejects(error: unknown): unknown;
  };
  commandCalls(
    cmd: unknown,
  ): Array<{ args: [{ input: { ResourceName?: string } }] }>;
}

function rdsFamily(
  name: string,
  adapter: ConnectorAdapter,
  mock: LooseStub,
  cmd: unknown,
): Case {
  return {
    name,
    adapter,
    key: "dbClusterIdentifier",
    valid: "tenant-cluster",
    expectedTarget: rdsArn("tenant-cluster"),
    mock,
    tags: (m) => {
      mock.on(cmd).resolves({ TagList: kv(m) });
    },
    fail: () => {
      mock.on(cmd).rejects(new Error("DBClusterNotFoundFault"));
    },
    target: () => mock.commandCalls(cmd)[0]?.args[0].input.ResourceName,
  };
}

const CASES: Case[] = [
  rdsFamily(
    "Aurora (postgres)",
    new AuroraAdapter("postgres"),
    rdsMock as unknown as LooseStub,
    RdsListTags,
  ),
  rdsFamily(
    "Aurora (mysql)",
    new AuroraAdapter("mysql"),
    rdsMock as unknown as LooseStub,
    RdsListTags,
  ),
  rdsFamily(
    "DocumentDB",
    new DocumentDBAdapter(),
    docdbMock as unknown as LooseStub,
    DocDbListTags,
  ),
  rdsFamily(
    "Neptune",
    new NeptuneAdapter(),
    neptuneMock as unknown as LooseStub,
    NeptuneListTags,
  ),
  {
    name: "Redshift",
    adapter: new RedshiftAdapter(),
    key: "clusterIdentifier",
    valid: "tenant-cluster",
    expectedTarget: "tenant-cluster",
    mock: redshiftMock,
    tags: (m) => {
      redshiftMock.on(DescribeClustersCommand).callsFake((input) => ({
        Clusters: [{ ClusterIdentifier: input.ClusterIdentifier, Tags: kv(m) }],
      }));
    },
    fail: () => {
      redshiftMock
        .on(DescribeClustersCommand)
        .rejects(new Error("ClusterNotFound"));
    },
    target: () =>
      redshiftMock.commandCalls(DescribeClustersCommand)[0]?.args[0].input
        .ClusterIdentifier,
  },
  {
    name: "ElastiCache",
    adapter: new ElastiCacheAdapter(),
    key: "cacheClusterId",
    valid: "tenant-cache",
    expectedTarget: `arn:aws:elasticache:${REGION}:${ACCOUNT}:cluster:tenant-cache`,
    mock: cacheMock,
    tags: (m) => {
      cacheMock.on(CacheListTags).resolves({ TagList: kv(m) });
    },
    fail: () => {
      cacheMock.on(CacheListTags).rejects(new Error("CacheClusterNotFound"));
    },
    target: () =>
      cacheMock.commandCalls(CacheListTags)[0]?.args[0].input.ResourceName,
  },
  {
    name: "Timestream",
    adapter: new TimestreamAdapter(),
    key: "databaseName",
    valid: "tenant-db",
    expectedTarget: `arn:aws:timestream:${REGION}:${ACCOUNT}:database/tenant-db`,
    mock: timestreamMock,
    tags: (m) => {
      timestreamMock.on(TimestreamListTags).resolves({ Tags: kv(m) });
    },
    fail: () => {
      timestreamMock
        .on(TimestreamListTags)
        .rejects(new Error("ResourceNotFoundException"));
    },
    target: () =>
      timestreamMock.commandCalls(TimestreamListTags)[0]?.args[0].input
        .ResourceARN,
  },
  {
    name: "Keyspaces",
    hyphenNames: false,
    adapter: new KeyspacesAdapter(),
    key: "keyspaceName",
    valid: "tenant_ks",
    expectedTarget: `arn:aws:cassandra:${REGION}:${ACCOUNT}:/keyspace/tenant_ks/`,
    mock: keyspacesMock,
    tags: (m) => {
      keyspacesMock.on(KeyspacesListTags).resolves({ tags: lkv(m) });
    },
    fail: () => {
      keyspacesMock
        .on(KeyspacesListTags)
        .rejects(new Error("ResourceNotFoundException"));
    },
    target: () =>
      keyspacesMock.commandCalls(KeyspacesListTags)[0]?.args[0].input
        .resourceArn,
  },
  ...(
    [
      ["SageMaker feature store", new SageMakerFeatureStoreAdapter()],
      ["SageMaker lakehouse", new SageMakerLakehouseAdapter()],
    ] as const
  ).map(([name, adapter]): Case => ({
    name,
    adapter,
    key: "featureGroupName",
    valid: "tenant-fg",
    expectedTarget: `arn:aws:sagemaker:${REGION}:${ACCOUNT}:feature-group/tenant-fg`,
    mock: sageMock,
    tags: (m) => {
      sageMock.on(ListTagsCommand).resolves({ Tags: kv(m) });
    },
    fail: () => {
      sageMock.on(ListTagsCommand).rejects(new Error("ValidationException"));
    },
    target: () =>
      sageMock.commandCalls(ListTagsCommand)[0]?.args[0].input.ResourceArn,
  })),
];

const connectCtx = {
  dataStoreId: "ds-1",
  orgId: "org-1",
  provisionMode: "CONNECT_EXISTING",
  accountId: ACCOUNT,
  region: REGION,
};
const createCtx = { ...connectCtx, provisionMode: "CREATE_NEW" };

const MALFORMED: unknown[] = [
  "*",
  "tenant-*",
  "arn:aws:rds:us-east-1:123456789012:cluster:other",
  "a/b",
  "../x",
  "has space",
  "",
  null,
  42,
  { id: "x" },
];

describe.each(CASES)("$name preflight", (c) => {
  beforeEach(() => {
    [
      rdsMock,
      docdbMock,
      neptuneMock,
      redshiftMock,
      cacheMock,
      timestreamMock,
      keyspacesMock,
      sageMock,
    ].forEach((m) => m.reset());
  });

  const run = (config: Record<string, unknown>, ctx = connectCtx) =>
    c.adapter.preflight!(config, ctx);

  it("defines a preflight", () => {
    expect(typeof c.adapter.preflight).toBe("function");
  });

  it("allows a resource carrying this organisation's tag and reads tags of the platform-built ARN", async () => {
    c.tags({ "citadel:orgId": "org-1" });
    await expect(run({ [c.key]: c.valid })).resolves.toBeUndefined();
    expect(c.target()).toBe(c.expectedTarget);
  });

  it("refuses a resource tagged for another organisation", async () => {
    c.tags({ "citadel:orgId": "org-2" });
    await expect(run({ [c.key]: c.valid })).rejects.toThrow(/ownership/i);
  });

  it("refuses an untagged resource", async () => {
    c.tags({});
    await expect(run({ [c.key]: c.valid })).rejects.toThrow(/ownership/i);
  });

  it("refuses a resource whose tags cannot be read (missing or denied)", async () => {
    c.fail();
    await expect(run({ [c.key]: c.valid })).rejects.toThrow(/ownership/i);
  });

  it("refuses a missing identifier without calling AWS", async () => {
    await expect(run({})).rejects.toThrow(/ownership/i);
    expect(c.mock.calls()).toHaveLength(0);
  });

  it.each(MALFORMED.map((v) => [JSON.stringify(v) ?? "undefined", v]))(
    "refuses malformed identifier %s without calling AWS",
    async (_label, value) => {
      await expect(run({ [c.key]: value })).rejects.toThrow(/ownership/i);
      expect(c.mock.calls()).toHaveLength(0);
    },
  );

  it("refuses when the platform account or region is unknown (fails closed)", async () => {
    c.tags({ "citadel:orgId": "org-1" });
    const noScope = { ...connectCtx, accountId: undefined, region: undefined };
    if (c.name === "Redshift") {
      // Redshift reads tags by identifier; no ARN is built.
      await expect(
        run({ [c.key]: c.valid }, noScope as never),
      ).resolves.toBeUndefined();
    } else {
      await expect(run({ [c.key]: c.valid }, noScope as never)).rejects.toThrow(
        /ownership/i,
      );
      expect(c.mock.calls()).toHaveLength(0);
    }
  });

  const platformIt = c.hyphenNames === false ? it.skip : it;

  platformIt(
    "refuses a platform-namespace name that is not tagged for this datastore",
    async () => {
      c.tags({ "citadel:orgId": "org-1" });
      await expect(run({ [c.key]: "citadel-core" })).rejects.toThrow(
        /ownership/i,
      );
    },
  );

  platformIt(
    "allows a platform-namespace name tagged for this exact datastore",
    async () => {
      c.tags({ "citadel:orgId": "org-1", "citadel:dataStoreId": "ds-1" });
      await expect(run({ [c.key]: "citadel-owned" })).resolves.toBeUndefined();
    },
  );

  it("CREATE_NEW may omit the identifier (provision generates one) without calling AWS", async () => {
    await expect(run({}, createCtx)).resolves.toBeUndefined();
    expect(c.mock.calls()).toHaveLength(0);
  });

  it("CREATE_NEW refuses a malformed identifier", async () => {
    await expect(run({ [c.key]: "x*" }, createCtx)).rejects.toThrow(
      /ownership/i,
    );
    expect(c.mock.calls()).toHaveLength(0);
  });

  platformIt("CREATE_NEW refuses a platform-namespace identifier", async () => {
    await expect(run({ [c.key]: "citadel-x" }, createCtx)).rejects.toThrow(
      /ownership/i,
    );
    expect(c.mock.calls()).toHaveLength(0);
  });

  it("the refusal does not echo the identifier", async () => {
    c.tags({});
    await expect(run({ [c.key]: c.valid })).rejects.not.toThrow(c.valid);
  });
});
