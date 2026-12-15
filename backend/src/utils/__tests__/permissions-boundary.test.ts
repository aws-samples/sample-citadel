/**
 * CIT-557: the permissions-boundary definitions shared by the CDK app, the
 * Lambdas and the operator script.
 *
 * The coverage block at the end walks the real adapter registry: a datastore
 * adapter that starts asking for an action or resource outside the datastore
 * boundary fails here, instead of failing for a customer with AccessDenied.
 */
import {
  BOUNDARY_ARN_ENV_VAR,
  BOUNDARY_FAMILIES,
  BOUNDARY_ROLE_PREFIX,
  ROLE_MINTING_ACTIONS,
  boundaryFamilyForRoleName,
  boundaryFamilyForScope,
  boundaryPolicyArn,
  boundaryPolicyName,
  boundaryPermits,
  buildBoundaryDocument,
  pairsOutsideBoundary,
  readBoundaryArn,
  type BoundaryDocument,
  type BoundaryFamily,
  type BoundaryStatement,
} from "../permissions-boundary";
import { getAdapter } from "../../lambda/adapters/registry";
import type { PolicyStatement } from "../../adapters/base";

const ACCOUNT = "123456789012";
const REGION = "us-west-2";
const ctx = { accountId: ACCOUNT, region: REGION };
const VIA_URL = { Bool: { "lambda:InvokedViaFunctionUrl": "true" } };

function docOf(family: BoundaryFamily): BoundaryDocument {
  return buildBoundaryDocument(family, ctx);
}

function allows(doc: BoundaryDocument): BoundaryStatement[] {
  return doc.Statement.filter((s) => s.Effect === "Allow");
}

function denies(doc: BoundaryDocument): BoundaryStatement[] {
  return doc.Statement.filter((s) => s.Effect === "Deny");
}

describe("boundary names and ARNs", () => {
  test("policy names are per family and per environment", () => {
    expect(boundaryPolicyName("agent", "dev")).toBe(
      "citadel-boundary-agent-dev",
    );
    expect(boundaryPolicyName("datastore", "prod")).toBe(
      "citadel-boundary-ds-prod",
    );
    expect(boundaryPolicyName("integration", "test")).toBe(
      "citadel-boundary-int-test",
    );
  });

  test("the ARN is account-scoped and has no path", () => {
    expect(boundaryPolicyArn("datastore", ACCOUNT, "dev")).toBe(
      "arn:aws:iam::123456789012:policy/citadel-boundary-ds-dev",
    );
  });

  test("a boundary name never collides with a role prefix of any family", () => {
    for (const family of BOUNDARY_FAMILIES) {
      const name = boundaryPolicyName(family, "dev");
      expect(boundaryFamilyForRoleName(name)).toBeUndefined();
    }
  });

  test("every family has its own environment variable", () => {
    const names = BOUNDARY_FAMILIES.map((f) => BOUNDARY_ARN_ENV_VAR[f]);
    expect(new Set(names).size).toBe(BOUNDARY_FAMILIES.length);
  });

  test("scope maps to a family; eval mints no roles and has none", () => {
    expect(boundaryFamilyForScope("agent")).toBe("agent");
    expect(boundaryFamilyForScope("datastore")).toBe("datastore");
    expect(boundaryFamilyForScope("integration")).toBe("integration");
    expect(boundaryFamilyForScope("eval")).toBeUndefined();
    expect(boundaryFamilyForScope("anything-else")).toBeUndefined();
  });

  test("a role name maps to its family by prefix", () => {
    expect(boundaryFamilyForRoleName("citadel-agent-a1")).toBe("agent");
    expect(boundaryFamilyForRoleName("citadel-ds-kb-svc-x")).toBe("datastore");
    expect(boundaryFamilyForRoleName("citadel-int-i1")).toBe("integration");
    expect(boundaryFamilyForRoleName("citadel-eval-e1")).toBeUndefined();
    expect(boundaryFamilyForRoleName("citadel-agentx")).toBeUndefined();
  });

  test("the minting actions are exactly create, attach and put", () => {
    expect([...ROLE_MINTING_ACTIONS].sort()).toEqual([
      "iam:AttachRolePolicy",
      "iam:CreateRole",
      "iam:PutRolePolicy",
    ]);
  });
});

describe.each(BOUNDARY_FAMILIES)("%s boundary document", (family) => {
  const doc = docOf(family);

  test("is a 2012-10-17 policy with unique statement ids", () => {
    expect(doc.Version).toBe("2012-10-17");
    const sids = doc.Statement.map((s) => s.Sid);
    expect(new Set(sids).size).toBe(sids.length);
  });

  test("no Allow statement names `*` or a `service:*` action", () => {
    for (const s of allows(doc)) {
      for (const a of s.Action) {
        expect(a).not.toBe("*");
        expect(a).not.toMatch(/:\*$/);
      }
    }
  });

  test("no Allow statement is open on Resource `*`", () => {
    for (const s of allows(doc)) {
      expect(s.Resource).toBeDefined();
      expect(s.Resource).not.toContain("*");
    }
  });

  test("no Allow resource is organisation-wide: every ARN names this account, an S3 bucket or a foundation model", () => {
    for (const s of allows(doc)) {
      for (const r of s.Resource ?? []) {
        const inAccount = r.split(":")[4] === ACCOUNT;
        const isS3 = r.startsWith("arn:aws:s3:::");
        const isFoundationModel =
          /^arn:aws:bedrock:[^:]+::foundation-model\//.test(r);
        expect(inAccount || isS3 || isFoundationModel).toBe(true);
      }
    }
  });

  test("denies the IAM, Organizations and Account control planes", () => {
    const control = denies(doc).find((s) => s.Sid === "DenyControlPlane");
    expect(control?.Action).toEqual(
      expect.arrayContaining(["iam:*", "organizations:*", "account:*"]),
    );
    expect(control?.Resource).toEqual(["*"]);
  });

  test("allows no IAM, Organizations or Account action", () => {
    for (const s of allows(doc)) {
      for (const a of s.Action) {
        expect(a).not.toMatch(/^(iam|organizations|account):/);
      }
    }
  });
});

describe("agent boundary", () => {
  const doc = docOf("agent");

  test("allows model invocation, assuming only this account's ds roles and calling a capability broker URL (CIT-826)", () => {
    const actions = allows(doc).flatMap((s) => s.Action);
    expect(actions.sort()).toEqual(
      [
        "bedrock:InvokeModel",
        "bedrock:InvokeModelWithResponseStream",
        "dynamodb:PutItem",
        "lambda:InvokeFunction",
        "lambda:InvokeFunctionUrl",
        "lambda:InvokeFunctionUrl",
        "sts:AssumeRole",
      ].sort(),
    );
    const assume = allows(doc).find((s) => s.Action.includes("sts:AssumeRole"));
    expect(assume?.Resource).toEqual([
      `arn:aws:iam::${ACCOUNT}:role/${BOUNDARY_ROLE_PREFIX.datastore}*`,
    ]);
  });

  test("CIT-826: an agent role may call the URL of a citadel-cap function of this account and no other function", () => {
    const url = (arn: string) =>
      boundaryPermits(doc, "lambda:InvokeFunctionUrl", arn);
    expect(
      url(
        `arn:aws:lambda:${REGION}:${ACCOUNT}:function:citadel-cap-docparse-dev`,
      ),
    ).toBe(true);
    for (const arn of [
      `arn:aws:lambda:${REGION}:${ACCOUNT}:function:citadel-worker-wrapper-dev`,
      `arn:aws:lambda:${REGION}:${ACCOUNT}:function:other-citadel-cap-x`,
      `arn:aws:lambda:${REGION}:999999999999:function:citadel-cap-docparse-dev`,
      `arn:aws:lambda:us-east-1:${ACCOUNT}:function:citadel-cap-docparse-dev`,
    ]) {
      expect(url(arn)).toBe(false);
    }
  });

  test("CIT-826: the boundary grants no lambda:InvokeFunction to an agent role, on a capability broker or anything else, even through a URL", () => {
    for (const arn of [
      `arn:aws:lambda:${REGION}:${ACCOUNT}:function:citadel-cap-docparse-dev`,
      `arn:aws:lambda:${REGION}:${ACCOUNT}:function:anything`,
    ]) {
      expect(boundaryPermits(doc, "lambda:InvokeFunction", arn)).toBe(false);
      expect(
        boundaryPermits(doc, "lambda:InvokeFunction", arn, VIA_URL),
      ).toBe(false);
    }
  });

  test("CIT-834: lambda:InvokeFunction on the ledger broker is in the boundary only with lambda:InvokedViaFunctionUrl true", () => {
    const broker = `arn:aws:lambda:${REGION}:${ACCOUNT}:function:citadel-tool-ledger-dev`;
    expect(boundaryPermits(doc, "lambda:InvokeFunction", broker)).toBe(false);
    expect(
      boundaryPermits(doc, "lambda:InvokeFunction", broker, {
        Bool: { "lambda:InvokedViaFunctionUrl": "false" },
      }),
    ).toBe(false);
    expect(
      boundaryPermits(doc, "lambda:InvokeFunction", broker, VIA_URL),
    ).toBe(true);
    const statement = allows(doc).find(
      (s) => s.Sid === "AllowToolLedgerBrokerInvokeViaUrl",
    );
    expect(statement?.Action).toEqual(["lambda:InvokeFunction"]);
    expect(statement?.Condition).toEqual(VIA_URL);
    for (const arn of [
      `arn:aws:lambda:${REGION}:${ACCOUNT}:function:citadel-tool-run-dev`,
      `arn:aws:lambda:${REGION}:999999999999:function:citadel-tool-ledger-dev`,
      `arn:aws:lambda:us-east-1:${ACCOUNT}:function:citadel-tool-ledger-dev`,
    ]) {
      expect(
        boundaryPermits(doc, "lambda:InvokeFunction", arn, VIA_URL),
      ).toBe(false);
    }
  });

  test("CIT-834: an agent role may call the URL of the ledger broker of this account and region and no other function outside the citadel-cap family", () => {
    const url = (arn: string) =>
      boundaryPermits(doc, "lambda:InvokeFunctionUrl", arn);
    expect(
      url(
        `arn:aws:lambda:${REGION}:${ACCOUNT}:function:citadel-tool-ledger-dev`,
      ),
    ).toBe(true);
    for (const arn of [
      `arn:aws:lambda:${REGION}:${ACCOUNT}:function:citadel-tool-ledger`,
      `arn:aws:lambda:${REGION}:${ACCOUNT}:function:citadel-tool-run-dev`,
      `arn:aws:lambda:${REGION}:${ACCOUNT}:function:citadel-worker-wrapper-dev`,
      `arn:aws:lambda:${REGION}:999999999999:function:citadel-tool-ledger-dev`,
      `arn:aws:lambda:us-east-1:${ACCOUNT}:function:citadel-tool-ledger-dev`,
    ]) {
      expect(url(arn)).toBe(false);
    }
  });

  test("CIT-834: the boundary never lets an agent role reach the ledger or executions table", () => {
    for (const action of [
      "dynamodb:PutItem",
      "dynamodb:GetItem",
      "dynamodb:UpdateItem",
      "dynamodb:Query",
      "dynamodb:Scan",
      "dynamodb:DeleteItem",
      "dynamodb:ConditionCheckItem",
    ]) {
      for (const table of [
        "citadel-tool-execution-ledger-dev",
        "citadel-executions-dev",
        "citadel-agents-dev",
      ]) {
        expect(
          boundaryPermits(
            doc,
            action,
            `arn:aws:dynamodb:${REGION}:${ACCOUNT}:table/${table}`,
          ),
        ).toBe(false);
      }
    }
  });

  test("CIT-834: the only table an agent role may put to is the non-production smoke marker table", () => {
    const table = (name: string) =>
      `arn:aws:dynamodb:${REGION}:${ACCOUNT}:table/${name}`;
    expect(
      boundaryPermits(
        doc,
        "dynamodb:PutItem",
        table("citadel-smoke-idempotency-dev"),
      ),
    ).toBe(true);
    expect(
      boundaryPermits(
        doc,
        "dynamodb:GetItem",
        table("citadel-smoke-idempotency-dev"),
      ),
    ).toBe(false);
    expect(
      boundaryPermits(
        doc,
        "dynamodb:PutItem",
        table("citadel-smoke-other-dev"),
      ),
    ).toBe(false);
  });

  test("CIT-834: an integration role cannot call the ledger broker's URL", () => {
    expect(
      boundaryPermits(
        docOf("integration"),
        "lambda:InvokeFunctionUrl",
        `arn:aws:lambda:${REGION}:${ACCOUNT}:function:citadel-tool-ledger-dev`,
      ),
    ).toBe(false);
  });

  test("denies sts for every resource except the datastore role family", () => {
    const deny = denies(doc).find((s) => s.Sid.startsWith("DenyAssume"));
    expect(deny?.Action).toEqual(["sts:*"]);
    expect(deny?.NotResource).toEqual([
      `arn:aws:iam::${ACCOUNT}:role/citadel-ds-*`,
    ]);
  });

  test("an agent role cannot assume a citadel-int role (CIT-678)", () => {
    expect(
      boundaryPermits(
        doc,
        "sts:AssumeRole",
        `arn:aws:iam::${ACCOUNT}:role/citadel-int-i1`,
      ),
    ).toBe(false);
  });

  test("an agent role cannot assume an agent role or another account's role", () => {
    const assumeAllowed = (arn: string) =>
      boundaryPermits(doc, "sts:AssumeRole", arn);
    expect(assumeAllowed(`arn:aws:iam::${ACCOUNT}:role/citadel-ds-d1`)).toBe(
      true,
    );
    expect(assumeAllowed(`arn:aws:iam::${ACCOUNT}:role/citadel-agent-a1`)).toBe(
      false,
    );
    expect(assumeAllowed("arn:aws:iam::999999999999:role/citadel-ds-d1")).toBe(
      false,
    );
  });
});

describe("datastore and integration boundaries", () => {
  test.each(["datastore", "integration"] as const)(
    "%s boundary denies every sts action",
    (family) => {
      const deny = denies(docOf(family)).find(
        (s) => s.Sid === "DenyAllRoleAssumption",
      );
      expect(deny?.Action).toEqual(["sts:*"]);
      expect(deny?.Resource).toEqual(["*"]);
    },
  );

  test("integration boundary covers every action computeIntegrationPolicies can emit", () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { computeIntegrationPolicies } = require("../policy-helpers") as {
      computeIntegrationPolicies: (
        id: string,
        type: string,
        context: Record<string, unknown>,
        account: string,
        region: string,
      ) => PolicyStatement[];
    };
    const doc = docOf("integration");
    const policies = computeIntegrationPolicies(
      "i1",
      "AWS_LAMBDA",
      {
        secretArn: `arn:aws:secretsmanager:${REGION}:${ACCOUNT}:secret:/citadel/integrations/i1-AbCdEf`,
        ssmParameterPrefix: "/citadel/integrations/i1",
        gatewayTargetId: "t1",
        config: {
          lambdaArn: `arn:aws:lambda:${REGION}:${ACCOUNT}:function:f1`,
        },
      },
      ACCOUNT,
      REGION,
    );
    expect(policies.length).toBeGreaterThanOrEqual(4);
    for (const p of policies) {
      for (const action of p.actions) {
        for (const resource of p.resources) {
          expect({
            action,
            resource,
            ok: boundaryPermits(doc, action, resource),
          }).toEqual({ action, resource, ok: true });
        }
      }
    }
  });
});

describe("integration boundary and capability brokers (CIT-782)", () => {
  const broker = `arn:aws:lambda:${REGION}:${ACCOUNT}:function:citadel-cap-http-dev`;

  test("the integration boundary allows lambda:InvokeFunctionUrl on a citadel-cap function", () => {
    expect(
      boundaryPermits(docOf("integration"), "lambda:InvokeFunctionUrl", broker),
    ).toBe(true);
  });

  test.each([
    [
      "a customer function",
      `arn:aws:lambda:${REGION}:${ACCOUNT}:function:orders`,
    ],
    [
      "a function of another account",
      `arn:aws:lambda:${REGION}:999999999999:function:citadel-cap-http-dev`,
    ],
    [
      "a function of another region",
      `arn:aws:lambda:eu-west-1:${ACCOUNT}:function:citadel-cap-http-dev`,
    ],
    [
      "a name that only contains the prefix",
      `arn:aws:lambda:${REGION}:${ACCOUNT}:function:x-citadel-cap-http-dev`,
    ],
  ])(
    "the integration boundary refuses lambda:InvokeFunctionUrl on %s",
    (_l, arn) => {
      expect(
        boundaryPermits(docOf("integration"), "lambda:InvokeFunctionUrl", arn),
      ).toBe(false);
    },
  );

  test("lambda:InvokeFunctionUrl is allowed by exactly one statement, and only on citadel-cap-*", () => {
    const urlStatements = allows(docOf("integration")).filter((s) =>
      s.Action.some((a) => /InvokeFunctionUrl|^lambda:\*$|^\*$/.test(a)),
    );
    expect(urlStatements).toHaveLength(1);
    expect(urlStatements[0].Action).toEqual(["lambda:InvokeFunctionUrl"]);
    expect(urlStatements[0].Resource).toEqual([
      `arn:aws:lambda:${REGION}:${ACCOUNT}:function:citadel-cap-*`,
    ]);
  });

  test("the datastore boundary allows no lambda action", () => {
    expect(
      boundaryPermits(docOf("datastore"), "lambda:InvokeFunctionUrl", broker),
    ).toBe(false);
    expect(
      boundaryPermits(docOf("datastore"), "lambda:InvokeFunction", broker),
    ).toBe(false);
  });

  // CIT-826 reverses the URL half of the former agent rule: an agent session
  // may call a broker's URL (see "agent boundary"). It still may not invoke the
  // function directly, which would hand the broker a forged request context.
  test("the agent boundary allows the broker URL and not a direct invoke", () => {
    expect(
      boundaryPermits(docOf("agent"), "lambda:InvokeFunctionUrl", broker),
    ).toBe(true);
    expect(
      boundaryPermits(docOf("agent"), "lambda:InvokeFunction", broker),
    ).toBe(false);
  });

  test("the integration boundary still denies every sts action and the control plane", () => {
    const sids = denies(docOf("integration")).map((s) => s.Sid);
    expect(sids).toEqual(["DenyControlPlane", "DenyAllRoleAssumption"]);
  });
});

describe("datastore boundary covers every adapter policy that is minted onto a role", () => {
  const doc = docOf("datastore");

  // One config that names every identifier an adapter reads, in the shape its
  // validators accept. An adapter that reads a key not listed here returns an
  // empty connect list, which the non-vacuity test below catches.
  const config: Record<string, unknown> = {
    dataStoreId: "ds1",
    bucketName: "citadel-bucket-1",
    tableName: "table-1",
    dbInstanceIdentifier: "instance-1",
    dbClusterIdentifier: "cluster-1",
    clusterIdentifier: "redshift-1",
    cacheClusterId: "cache-1",
    collectionId: "abcd1234efgh5678",
    databaseName: "tsdb1",
    keyspaceName: "keyspace1",
    featureGroupName: "feature-group-1",
    tableBucketARN: `arn:aws:s3tables:${REGION}:${ACCOUNT}:bucket/tb1`,
    knowledgeBaseId: "KB12345678",
  };

  const types = [
    "S3",
    "DYNAMODB",
    "RDS_POSTGRESQL",
    "RDS_MYSQL",
    "AURORA_POSTGRESQL",
    "AURORA_MYSQL",
    "REDSHIFT",
    "OPENSEARCH",
    "NEPTUNE",
    "TIMESTREAM",
    "ELASTICACHE_REDIS",
    "KEYSPACES",
    "DOCUMENTDB",
    "LAKE_FORMATION",
    "S3_TABLES",
    "SAGEMAKER_LAKEHOUSE",
    "SAGEMAKER_FEATURE_STORE",
    "KNOWLEDGE_BASE",
    "SNOWFLAKE",
    "DATABRICKS",
    "EXTERNAL_POSTGRESQL",
    "EXTERNAL_MYSQL",
    "EXTERNAL_MONGODB",
    "EXTERNAL_ELASTICSEARCH",
    "EXTERNAL_REDIS",
    "EXTERNAL_API",
  ];

  /** The policies the resolver mints onto the role: connect, plus S3's scoped provision. */
  function mintedPolicies(type: string): PolicyStatement[] {
    const adapter = getAdapter(type);
    const required = adapter.requiredPolicies(config, ACCOUNT, REGION);
    return [
      ...required.connect,
      ...(adapter.provisionRequiresScopedCredentials === true
        ? required.provision
        : []),
    ];
  }

  test("the type list is the whole registry of mintable datastore types", () => {
    for (const type of types) expect(() => getAdapter(type)).not.toThrow();
  });

  test("the fixture is not vacuous: most AWS adapters produce a policy", () => {
    const withPolicy = types.filter((t) => mintedPolicies(t).length > 0);
    expect(withPolicy).toEqual(
      expect.arrayContaining([
        "S3",
        "DYNAMODB",
        "RDS_POSTGRESQL",
        "AURORA_POSTGRESQL",
        "REDSHIFT",
        "OPENSEARCH",
        "NEPTUNE",
        "TIMESTREAM",
        "ELASTICACHE_REDIS",
        "KEYSPACES",
        "DOCUMENTDB",
        "LAKE_FORMATION",
        "S3_TABLES",
        "SAGEMAKER_FEATURE_STORE",
        "KNOWLEDGE_BASE",
      ]),
    );
  });

  test.each(types)(
    "%s: every action and resource is inside the boundary",
    (type) => {
      for (const p of mintedPolicies(type)) {
        for (const action of p.actions) {
          for (const resource of p.resources) {
            expect({
              type,
              action,
              resource,
              ok: boundaryPermits(doc, action, resource),
            }).toEqual({ type, action, resource, ok: true });
          }
        }
      }
    },
  );

  test("the Bedrock knowledge-base service role's own actions are inside the boundary", () => {
    const serviceRolePolicies: PolicyStatement[] = [
      {
        actions: [
          "bedrock:InvokeModel",
          "bedrock:InvokeModelWithResponseStream",
        ],
        resources: [
          `arn:aws:bedrock:${REGION}::foundation-model/amazon.titan-embed-text-v2:0`,
        ],
      },
      {
        actions: ["aoss:APIAccessAll"],
        resources: [
          `arn:aws:aoss:${REGION}:${ACCOUNT}:collection/abcd1234efgh5678`,
        ],
      },
    ];
    for (const p of serviceRolePolicies) {
      for (const action of p.actions) {
        for (const resource of p.resources) {
          expect(boundaryPermits(doc, action, resource)).toBe(true);
        }
      }
    }
  });

  test("the boundary does not permit what no adapter mints: object write in another account's table", () => {
    expect(
      boundaryPermits(
        doc,
        "dynamodb:PutItem",
        "arn:aws:dynamodb:us-west-2:999999999999:table/t1",
      ),
    ).toBe(false);
    expect(
      boundaryPermits(
        doc,
        "dynamodb:DeleteTable",
        `arn:aws:dynamodb:${REGION}:${ACCOUNT}:table/t1`,
      ),
    ).toBe(false);
    expect(
      boundaryPermits(
        doc,
        "rds:CreateDBCluster",
        `arn:aws:rds:${REGION}:${ACCOUNT}:cluster:c1`,
      ),
    ).toBe(false);
  });
});

describe("import boundary (CIT-218)", () => {
  const doc = docOf("import");

  test("is the fourth family: its own prefix, policy name, variable and scope", () => {
    expect(BOUNDARY_FAMILIES).toContain("import");
    expect(BOUNDARY_ROLE_PREFIX.import).toBe("citadel-imp-");
    expect(boundaryPolicyName("import", "dev")).toBe(
      "citadel-boundary-imp-dev",
    );
    expect(BOUNDARY_ARN_ENV_VAR.import).toBe("PERMISSIONS_BOUNDARY_ARN_IMPORT");
    expect(boundaryFamilyForScope("import")).toBe("import");
    expect(boundaryFamilyForRoleName("citadel-imp-rec-1")).toBe("import");
  });

  test("a citadel-imp role never falls in another family, and the others never in this one", () => {
    expect(boundaryFamilyForRoleName("citadel-int-x")).toBe("integration");
    expect(boundaryFamilyForRoleName("citadel-agent-imp-x")).toBe("agent");
    expect(boundaryFamilyForRoleName("citadel-impx")).toBeUndefined();
  });

  test.each([
    [
      "lambda:InvokeFunction",
      `arn:aws:lambda:eu-west-1:${ACCOUNT}:function:orders`,
    ],
    [
      "bedrock-agentcore:InvokeAgentRuntime",
      `arn:aws:bedrock-agentcore:eu-west-1:${ACCOUNT}:runtime/r1/runtime-endpoint/DEFAULT`,
    ],
    [
      "bedrock:InvokeAgent",
      `arn:aws:bedrock:eu-west-1:${ACCOUNT}:agent-alias/A1/B1`,
    ],
  ])(
    "allows %s on a resource of this account in any region",
    (action, resource) => {
      expect(boundaryPermits(doc, action, resource)).toBe(true);
    },
  );

  test.each([
    [
      "lambda:InvokeFunction",
      "arn:aws:lambda:eu-west-1:999999999999:function:orders",
    ],
    [
      "bedrock-agentcore:InvokeAgentRuntime",
      "arn:aws:bedrock-agentcore:eu-west-1:999999999999:runtime/r1",
    ],
    [
      "bedrock:InvokeAgent",
      "arn:aws:bedrock:eu-west-1:999999999999:agent-alias/A1/B1",
    ],
    [
      "lambda:InvokeFunctionUrl",
      `arn:aws:lambda:eu-west-1:${ACCOUNT}:function:orders`,
    ],
    [
      "execute-api:Invoke",
      `arn:aws:execute-api:eu-west-1:${ACCOUNT}:api/stage/GET/x`,
    ],
    ["bedrock:InvokeModel", `arn:aws:bedrock:eu-west-1::foundation-model/m`],
    [
      "secretsmanager:GetSecretValue",
      `arn:aws:secretsmanager:eu-west-1:${ACCOUNT}:secret:s`,
    ],
    ["sts:AssumeRole", `arn:aws:iam::${ACCOUNT}:role/citadel-ds-x`],
  ])("does not allow %s on %s", (action, resource) => {
    expect(boundaryPermits(doc, action, resource)).toBe(false);
  });

  test("denies the invoke of every Project=Citadel-tagged function, runtime and agent alias", () => {
    const deny = denies(doc).find(
      (s) => s.Sid === "DenyInvokeOfPlatformResources",
    );
    expect(deny).toBeDefined();
    expect(deny!.Condition).toEqual({
      StringEquals: { "aws:ResourceTag/Project": "Citadel" },
    });
    expect([...deny!.Action].sort()).toEqual([
      "bedrock-agentcore:InvokeAgentRuntime",
      "bedrock:InvokeAgent",
      "lambda:InvokeFunction",
    ]);
    // Same actions as the allows: nothing the role may do is outside the deny.
    const allowed = allows(doc)
      .flatMap((s) => s.Action)
      .sort();
    expect(allowed).toEqual([...deny!.Action].sort());
  });

  test("denies every sts action and the control planes", () => {
    const ids = denies(doc).map((s) => s.Sid);
    expect(ids).toEqual(
      expect.arrayContaining(["DenyControlPlane", "DenyAllRoleAssumption"]),
    );
  });

  test("no other family document carries the import statements", () => {
    for (const family of ["agent", "datastore", "integration"] as const) {
      const text = JSON.stringify(docOf(family));
      expect(text).not.toContain("AllowImportedLambdaInvoke");
      expect(text).not.toContain("DenyInvokeOfPlatformResources");
    }
  });
});

describe("readBoundaryArn", () => {
  const env = (value: string | undefined, family: BoundaryFamily) =>
    value === undefined ? {} : { [BOUNDARY_ARN_ENV_VAR[family]]: value };

  test("returns the ARN the family variable holds", () => {
    const arn = boundaryPolicyArn("agent", ACCOUNT, "dev");
    expect(readBoundaryArn("agent", env(arn, "agent"))).toBe(arn);
  });

  test("trims surrounding whitespace", () => {
    const arn = boundaryPolicyArn("datastore", ACCOUNT, "dev");
    expect(readBoundaryArn("datastore", env(`  ${arn}\n`, "datastore"))).toBe(
      arn,
    );
  });

  test("throws, naming the variable, when it is unset or blank", () => {
    expect(() => readBoundaryArn("agent", {})).toThrow(
      /PERMISSIONS_BOUNDARY_ARN_AGENT/,
    );
    expect(() => readBoundaryArn("agent", env("  ", "agent"))).toThrow(
      /PERMISSIONS_BOUNDARY_ARN_AGENT/,
    );
  });

  test.each([
    ["a role ARN", `arn:aws:iam::${ACCOUNT}:role/citadel-boundary-ds-dev`],
    ["another family's policy", boundaryPolicyArn("agent", ACCOUNT, "dev")],
    [
      "a policy with a path",
      `arn:aws:iam::${ACCOUNT}:policy/x/citadel-boundary-ds-dev`,
    ],
    ["a bare name", "citadel-boundary-ds-dev"],
    ["a short account id", "arn:aws:iam::1234:policy/citadel-boundary-ds-dev"],
  ])("rejects %s", (_label, value) => {
    expect(() => readBoundaryArn("datastore", env(value, "datastore"))).toThrow(
      /PERMISSIONS_BOUNDARY_ARN_DATASTORE/,
    );
  });

  test("an ARN built by boundaryPolicyArn is always accepted for its own family", () => {
    for (const family of BOUNDARY_FAMILIES) {
      const arn = boundaryPolicyArn(family, ACCOUNT, "prod-eu_1");
      expect(readBoundaryArn(family, env(arn, family))).toBe(arn);
    }
  });
});

describe("pairsOutsideBoundary", () => {
  const doc = docOf("datastore");

  test("lists nothing for a policy the boundary covers", () => {
    expect(
      pairsOutsideBoundary(doc, [
        {
          Effect: "Allow",
          Action: ["dynamodb:GetItem", "dynamodb:Query"],
          Resource: [`arn:aws:dynamodb:${REGION}:${ACCOUNT}:table/t1`],
        },
      ]),
    ).toEqual([]);
  });

  test("lists a pre-C3 wildcard grant and a delete the boundary does not allow", () => {
    expect(
      pairsOutsideBoundary(doc, [
        { Effect: "Allow", Action: "dynamodb:DeleteTable", Resource: "*" },
        {
          Effect: "Allow",
          Action: ["dynamodb:Scan"],
          Resource: ["arn:aws:dynamodb:us-west-2:999999999999:table/other"],
        },
      ]),
    ).toEqual([
      "dynamodb:DeleteTable on *",
      "dynamodb:Scan on arn:aws:dynamodb:us-west-2:999999999999:table/other",
    ]);
  });

  test("ignores Deny statements", () => {
    expect(
      pairsOutsideBoundary(doc, [
        { Effect: "Deny", Action: "iam:*", Resource: "*" },
      ]),
    ).toEqual([]);
  });

  test("action names are case-insensitive, resource ARNs are not", () => {
    expect(
      boundaryPermits(
        doc,
        "DynamoDB:getitem",
        `arn:aws:dynamodb:${REGION}:${ACCOUNT}:table/t1`,
      ),
    ).toBe(true);
    expect(
      boundaryPermits(
        doc,
        "dynamodb:GetItem",
        `ARN:AWS:DYNAMODB:${REGION}:${ACCOUNT}:TABLE/t1`,
      ),
    ).toBe(false);
  });
});

describe("pairsOutsideBoundary with a conditional boundary statement (CIT-834)", () => {
  const doc = docOf("agent");
  const broker = `arn:aws:lambda:${REGION}:${ACCOUNT}:function:citadel-tool-ledger-dev`;

  test("an inline InvokeFunction with the via-URL condition is inside the boundary", () => {
    expect(
      pairsOutsideBoundary(doc, [
        {
          Effect: "Allow",
          Action: "lambda:InvokeFunction",
          Resource: broker,
          Condition: VIA_URL,
        },
      ]),
    ).toEqual([]);
  });

  test("an inline InvokeFunction on the broker without the condition is listed as cut", () => {
    expect(
      pairsOutsideBoundary(doc, [
        {
          Effect: "Allow",
          Action: "lambda:InvokeFunction",
          Resource: broker,
        },
      ]),
    ).toEqual([`lambda:InvokeFunction on ${broker}`]);
  });
});
