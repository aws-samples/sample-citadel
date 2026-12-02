/**
 * Shape of the tenant-assumable `.connect` grant for every AWS adapter that
 * names an existing resource (CIT-456): exactly the connector's own actions,
 * on exactly the named resource's ARN, never `*`, and no grant at all (not a
 * widening) when the identifier is missing or malformed.
 */
import type { ConnectorAdapter, PolicyStatement } from "../../../adapters/base";
import { AuroraAdapter } from "../aurora-adapter";
import { DocumentDBAdapter } from "../documentdb-adapter";
import { NeptuneAdapter } from "../neptune-adapter";
import { RedshiftAdapter } from "../redshift-adapter";
import { ElastiCacheAdapter } from "../elasticache-adapter";
import { TimestreamAdapter } from "../timestream-adapter";
import { KeyspacesAdapter } from "../keyspaces-adapter";
import { OpenSearchAdapter } from "../opensearch-adapter";
import { S3TablesAdapter } from "../s3-tables-adapter";
import { SageMakerFeatureStoreAdapter } from "../sagemaker-feature-store-adapter";
import { SageMakerLakehouseAdapter } from "../sagemaker-lakehouse-adapter";
import { LakeFormationAdapter } from "../lake-formation-adapter";

const A = "123456789012";
const R = "us-east-1";

interface Case {
  name: string;
  adapter: ConnectorAdapter;
  config: Record<string, unknown>;
  /** Config key that names the resource (undefined when none is named). */
  key?: string;
  expected: PolicyStatement[];
}

const rds = (id: string) => `arn:aws:rds:${R}:${A}:cluster:${id}`;

const CASES: Case[] = [
  {
    name: "Aurora (postgres)",
    adapter: new AuroraAdapter("postgres"),
    key: "dbClusterIdentifier",
    config: { dbClusterIdentifier: "tenant-aurora" },
    expected: [
      {
        actions: ["rds:DescribeDBClusters"],
        resources: [rds("tenant-aurora")],
      },
    ],
  },
  {
    name: "Aurora (mysql)",
    adapter: new AuroraAdapter("mysql"),
    key: "dbClusterIdentifier",
    config: { dbClusterIdentifier: "tenant-aurora" },
    expected: [
      {
        actions: ["rds:DescribeDBClusters"],
        resources: [rds("tenant-aurora")],
      },
    ],
  },
  {
    name: "DocumentDB",
    adapter: new DocumentDBAdapter(),
    key: "dbClusterIdentifier",
    config: { dbClusterIdentifier: "tenant-docdb" },
    expected: [
      {
        actions: ["rds:DescribeDBClusters"],
        resources: [rds("tenant-docdb")],
      },
    ],
  },
  {
    name: "Neptune (no neptune-db:* data-plane grant)",
    adapter: new NeptuneAdapter(),
    key: "dbClusterIdentifier",
    config: { dbClusterIdentifier: "tenant-neptune" },
    expected: [
      {
        actions: ["rds:DescribeDBClusters"],
        resources: [rds("tenant-neptune")],
      },
    ],
  },
  {
    name: "Redshift",
    adapter: new RedshiftAdapter(),
    key: "clusterIdentifier",
    config: { clusterIdentifier: "tenant-rs" },
    expected: [
      {
        actions: ["redshift:DescribeClusters"],
        resources: [`arn:aws:redshift:${R}:${A}:cluster:tenant-rs`],
      },
    ],
  },
  {
    name: "ElastiCache",
    adapter: new ElastiCacheAdapter(),
    key: "cacheClusterId",
    config: { cacheClusterId: "tenant-cache" },
    expected: [
      {
        actions: ["elasticache:DescribeCacheClusters"],
        resources: [`arn:aws:elasticache:${R}:${A}:cluster:tenant-cache`],
      },
    ],
  },
  {
    name: "Timestream",
    adapter: new TimestreamAdapter(),
    key: "databaseName",
    config: { databaseName: "tenant-db" },
    expected: [
      {
        actions: ["timestream:DescribeDatabase"],
        resources: [`arn:aws:timestream:${R}:${A}:database/tenant-db`],
      },
    ],
  },
  {
    name: "Keyspaces",
    adapter: new KeyspacesAdapter(),
    key: "keyspaceName",
    config: { keyspaceName: "tenant_ks" },
    expected: [
      {
        actions: ["cassandra:Select"],
        resources: [
          `arn:aws:cassandra:${R}:${A}:/keyspace/tenant_ks`,
          `arn:aws:cassandra:${R}:${A}:/keyspace/tenant_ks/`,
        ],
      },
    ],
  },
  {
    name: "OpenSearch (no aoss:APIAccessAll)",
    adapter: new OpenSearchAdapter(),
    key: "collectionId",
    config: { collectionId: "abc123def456" },
    expected: [
      {
        actions: ["aoss:BatchGetCollection"],
        resources: [`arn:aws:aoss:${R}:${A}:collection/abc123def456`],
      },
    ],
  },
  {
    name: "S3 Tables",
    adapter: new S3TablesAdapter(),
    key: "tableBucketARN",
    config: {
      tableBucketARN: `arn:aws:s3tables:${R}:${A}:bucket/tenant-tables`,
    },
    expected: [
      {
        actions: ["s3tables:GetTableBucket", "s3tables:ListTables"],
        resources: [`arn:aws:s3tables:${R}:${A}:bucket/tenant-tables`],
      },
    ],
  },
  {
    name: "SageMaker feature store",
    adapter: new SageMakerFeatureStoreAdapter(),
    key: "featureGroupName",
    config: { featureGroupName: "tenant-fg" },
    expected: [
      {
        actions: ["sagemaker:DescribeFeatureGroup"],
        resources: [`arn:aws:sagemaker:${R}:${A}:feature-group/tenant-fg`],
      },
    ],
  },
  {
    name: "SageMaker lakehouse",
    adapter: new SageMakerLakehouseAdapter(),
    key: "featureGroupName",
    config: { featureGroupName: "tenant-fg" },
    expected: [
      {
        actions: ["sagemaker:DescribeFeatureGroup"],
        resources: [`arn:aws:sagemaker:${R}:${A}:feature-group/tenant-fg`],
      },
    ],
  },
  {
    // Lake Formation actions have no resource-level scoping; the grant must
    // not depend on any tenant value and must stay read-only.
    name: "Lake Formation",
    adapter: new LakeFormationAdapter(),
    config: { resourceArn: "arn:aws:s3:::tenant-lake" },
    expected: [
      {
        actions: ["lakeformation:GetDataLakeSettings"],
        resources: [`arn:aws:lakeformation:${R}:${A}:*`],
      },
    ],
  },
];

const BAD_IDENTIFIERS: unknown[] = [
  undefined,
  "",
  "*",
  "tenant-*",
  "arn:aws:rds:us-east-1:123456789012:cluster:victim",
  "a/b",
  "../x",
  " ",
  42,
  null,
];

describe.each(CASES)("$name connect grant", (c) => {
  const connect = () => c.adapter.requiredPolicies(c.config, A, R).connect;

  it("is exactly the connector's actions on the named resource", () => {
    expect(connect()).toEqual(c.expected);
  });

  it("never emits `*` as a resource, a wildcard action, or an account-wide ARN for a named resource", () => {
    for (const stmt of connect()) {
      for (const resource of stmt.resources) {
        expect(resource).not.toBe("*");
        if (c.key) expect(resource).not.toMatch(/\*/);
      }
      for (const action of stmt.actions) {
        expect(action).not.toMatch(/\*/);
        expect(action).not.toMatch(/:(Delete|Create|APIAccessAll)/);
      }
    }
  });

  if (c.key) {
    const key = c.key;
    it.each(BAD_IDENTIFIERS.map((v) => [JSON.stringify(v) ?? "undefined", v]))(
      "grants nothing (never `*`) for identifier %s",
      (_label, value) => {
        const config = { ...c.config };
        if (value === undefined) delete config[key];
        else config[key] = value;
        const { connect, provision } = c.adapter.requiredPolicies(config, A, R);
        // No tenant-assumable role can be minted from an unusable identifier.
        expect(connect).toEqual([]);
        // The platform-only provision statements are unaffected.
        expect(Array.isArray(provision)).toBe(true);
      },
    );

    it("grants nothing when the S3 Tables / account-scoped ARN names another account or region", () => {
      if (key !== "tableBucketARN") return;
      expect(
        c.adapter.requiredPolicies(
          {
            tableBucketARN: "arn:aws:s3tables:eu-west-1:999999999999:bucket/x",
          },
          A,
          R,
        ).connect,
      ).toEqual([]);
    });
  }
});
