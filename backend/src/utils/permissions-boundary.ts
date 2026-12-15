/**
 * Permissions boundaries for the IAM roles PolicyManager mints (CIT-557).
 *
 * Four role families are minted at runtime: `citadel-agent-*`, `citadel-ds-*`,
 * `citadel-int-*` and `citadel-imp-*` (the per-import invoke roles of CIT-218).
 * Each family has one managed boundary policy that caps
 * the most any role in the family can ever do, whatever inline policy a
 * Lambda attaches to it. The Lambdas that mint roles may only create a role,
 * or write to its policy, when the role carries its family's boundary (see
 * `lib/permissions-boundaries.ts` for the grants and the managed policies).
 *
 * This module is pure data and string building, with no CDK or AWS SDK
 * imports, so the CDK app, the Lambdas and the operator script share one
 * definition of the names, the ARNs and the boundary documents.
 */

import {
  SMOKE_MARKER_TABLE_PREFIX,
  TOOL_LEDGER_BROKER_PREFIX,
} from "./tool-ledger-broker";

export type BoundaryFamily = "agent" | "datastore" | "integration" | "import";

export const BOUNDARY_FAMILIES: readonly BoundaryFamily[] = [
  "agent",
  "datastore",
  "integration",
  "import",
];

/** Role-name prefix of each family, as PolicyManager.getRoleName builds it. */
export const BOUNDARY_ROLE_PREFIX: Record<BoundaryFamily, string> = {
  agent: "citadel-agent-",
  datastore: "citadel-ds-",
  integration: "citadel-int-",
  import: "citadel-imp-",
};

/** Short name of each family inside a boundary policy name. */
const BOUNDARY_POLICY_SHORT: Record<BoundaryFamily, string> = {
  agent: "agent",
  datastore: "ds",
  integration: "int",
  import: "imp",
};

/** Lambda environment variable that carries each family's boundary ARN. */
export const BOUNDARY_ARN_ENV_VAR: Record<BoundaryFamily, string> = {
  agent: "PERMISSIONS_BOUNDARY_ARN_AGENT",
  datastore: "PERMISSIONS_BOUNDARY_ARN_DATASTORE",
  integration: "PERMISSIONS_BOUNDARY_ARN_INTEGRATION",
  import: "PERMISSIONS_BOUNDARY_ARN_IMPORT",
};

/** IAM actions that put a policy on, or create, a role. Each needs the condition. */
export const ROLE_MINTING_ACTIONS: readonly string[] = [
  "iam:CreateRole",
  "iam:AttachRolePolicy",
  "iam:PutRolePolicy",
];

/** IAM actions that would let a caller change or drop a role's boundary. */
export const BOUNDARY_TAMPERING_ACTIONS: readonly string[] = [
  "iam:PutRolePermissionsBoundary",
  "iam:DeleteRolePermissionsBoundary",
];

/** Name of the managed policy that bounds a family in an environment. */
export function boundaryPolicyName(
  family: BoundaryFamily,
  environment: string,
): string {
  return `citadel-boundary-${BOUNDARY_POLICY_SHORT[family]}-${environment}`;
}

/** ARN of the managed policy that bounds a family in an environment. */
export function boundaryPolicyArn(
  family: BoundaryFamily,
  accountId: string,
  environment: string,
): string {
  return `arn:aws:iam::${accountId}:policy/${boundaryPolicyName(family, environment)}`;
}

/**
 * The boundary ARN a Lambda must set on the roles it mints for a family,
 * read from its environment (CDK sets one variable per family the function
 * mints). Fails closed: an unset, blank or malformed value throws, because a
 * role created without its boundary would sit outside the cap the whole
 * control rests on. A value for another family's boundary is malformed too.
 */
export function readBoundaryArn(
  family: BoundaryFamily,
  env: Record<string, string | undefined> = process.env,
): string {
  const variable = BOUNDARY_ARN_ENV_VAR[family];
  const value = env[variable]?.trim();
  if (!value) {
    throw new Error(
      `${variable} is not set: refusing to mint a ${family} role without its permissions boundary`,
    );
  }
  const parsed = /^arn:aws:iam::\d{12}:policy\/([A-Za-z0-9_-]+)$/.exec(value);
  const prefix = `citadel-boundary-${BOUNDARY_POLICY_SHORT[family]}-`;
  if (!parsed || !parsed[1].startsWith(prefix) || parsed[1] === prefix) {
    throw new Error(
      `${variable} must be the ARN of the ${family} boundary policy (${prefix}<environment>), got "${value}"`,
    );
  }
  return value;
}

/** Boundary family of a PolicyManager scope. `eval` has none: it mints no roles. */
export function boundaryFamilyForScope(
  scope: string,
): BoundaryFamily | undefined {
  switch (scope) {
    case "agent":
      return "agent";
    case "datastore":
      return "datastore";
    case "integration":
      return "integration";
    case "import":
      return "import";
    default:
      return undefined;
  }
}

/** Boundary family a role name belongs to, or undefined for any other role. */
export function boundaryFamilyForRoleName(
  roleName: string,
): BoundaryFamily | undefined {
  return BOUNDARY_FAMILIES.find((family) =>
    roleName.startsWith(BOUNDARY_ROLE_PREFIX[family]),
  );
}

export interface BoundaryDocumentContext {
  readonly accountId: string;
  readonly region: string;
}

export interface BoundaryStatement {
  readonly Sid: string;
  readonly Effect: "Allow" | "Deny";
  readonly Action: string[];
  readonly Resource?: string[];
  readonly NotResource?: string[];
  readonly Condition?: Record<string, Record<string, string>>;
}

export interface BoundaryDocument {
  readonly Version: "2012-10-17";
  readonly Statement: BoundaryStatement[];
}

/** Actions no minted role may ever use, whatever its inline policy says. */
const DENIED_CONTROL_PLANE_ACTIONS = ["iam:*", "organizations:*", "account:*"];

/**
 * Datastore actions with the resource shape each one is allowed on. The union
 * covers every adapter's `connect` policy, the S3 adapter's `provision`
 * policy (the only one minted onto a role) and the Bedrock knowledge-base
 * service role. A coverage test walks the adapter registry and fails when an
 * adapter asks for an action or resource outside this list.
 */
function datastoreAllowStatements(
  ctx: BoundaryDocumentContext,
): BoundaryStatement[] {
  const { accountId: acct, region } = ctx;
  return [
    {
      // The S3 adapter writes one statement that lists bucket and object
      // actions against both the bucket ARN and the object ARN, so the
      // boundary lists them together; IAM ignores an action on a resource
      // type it does not apply to.
      Sid: "AllowS3Buckets",
      Effect: "Allow",
      Action: [
        "s3:HeadBucket",
        "s3:ListBucket",
        "s3:GetBucketTagging",
        "s3:PutBucketTagging",
        "s3:PutBucketVersioning",
        "s3:CreateBucket",
        "s3:DeleteBucket",
        "s3:GetObject",
        "s3:PutObject",
        "s3:DeleteObject",
      ],
      Resource: ["arn:aws:s3:::*", "arn:aws:s3:::*/*"],
    },
    {
      Sid: "AllowDynamoDb",
      Effect: "Allow",
      Action: [
        "dynamodb:DescribeTable",
        "dynamodb:GetItem",
        "dynamodb:PutItem",
        "dynamodb:Query",
        "dynamodb:Scan",
      ],
      Resource: [
        `arn:aws:dynamodb:${region}:${acct}:table/*`,
        `arn:aws:dynamodb:${region}:${acct}:table/*/index/*`,
      ],
    },
    {
      Sid: "AllowRdsDescribe",
      Effect: "Allow",
      Action: ["rds:DescribeDBInstances", "rds:DescribeDBClusters"],
      Resource: [
        `arn:aws:rds:${region}:${acct}:db:*`,
        `arn:aws:rds:${region}:${acct}:cluster:*`,
      ],
    },
    {
      Sid: "AllowRedshiftDescribe",
      Effect: "Allow",
      Action: ["redshift:DescribeClusters"],
      Resource: [`arn:aws:redshift:${region}:${acct}:cluster:*`],
    },
    {
      Sid: "AllowElastiCacheDescribe",
      Effect: "Allow",
      Action: ["elasticache:DescribeCacheClusters"],
      Resource: [`arn:aws:elasticache:${region}:${acct}:cluster:*`],
    },
    {
      Sid: "AllowTimestreamDescribe",
      Effect: "Allow",
      Action: ["timestream:DescribeDatabase"],
      Resource: [`arn:aws:timestream:${region}:${acct}:database/*`],
    },
    {
      Sid: "AllowKeyspacesSelect",
      Effect: "Allow",
      Action: ["cassandra:Select"],
      Resource: [
        `arn:aws:cassandra:${region}:${acct}:/keyspace/*`,
        `arn:aws:cassandra:${region}:${acct}:/keyspace/*/`,
      ],
    },
    {
      Sid: "AllowLakeFormationSettings",
      Effect: "Allow",
      Action: ["lakeformation:GetDataLakeSettings"],
      Resource: [`arn:aws:lakeformation:${region}:${acct}:*`],
    },
    {
      Sid: "AllowSageMakerFeatureGroups",
      Effect: "Allow",
      Action: ["sagemaker:DescribeFeatureGroup"],
      Resource: [`arn:aws:sagemaker:${region}:${acct}:feature-group/*`],
    },
    {
      Sid: "AllowS3TablesRead",
      Effect: "Allow",
      Action: ["s3tables:GetTableBucket", "s3tables:ListTables"],
      Resource: [
        `arn:aws:s3tables:${region}:${acct}:bucket/*`,
        `arn:aws:s3tables:${region}:${acct}:bucket/*/table/*`,
      ],
    },
    {
      Sid: "AllowOpenSearchServerlessCollections",
      Effect: "Allow",
      Action: ["aoss:BatchGetCollection", "aoss:APIAccessAll"],
      Resource: [`arn:aws:aoss:${region}:${acct}:collection/*`],
    },
    {
      Sid: "AllowKnowledgeBaseRead",
      Effect: "Allow",
      Action: ["bedrock:GetKnowledgeBase", "bedrock:Retrieve"],
      Resource: [`arn:aws:bedrock:${region}:${acct}:knowledge-base/*`],
    },
    {
      Sid: "AllowKnowledgeBaseEmbeddingModels",
      Effect: "Allow",
      Action: ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"],
      Resource: [
        `arn:aws:bedrock:${region}::foundation-model/*`,
        `arn:aws:bedrock:${region}:${acct}:inference-profile/*`,
      ],
    },
  ];
}

function agentAllowStatements(
  ctx: BoundaryDocumentContext,
): BoundaryStatement[] {
  const { accountId: acct, region } = ctx;
  return [
    {
      Sid: "AllowModelInvocation",
      Effect: "Allow",
      Action: ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"],
      // A cross-region inference profile routes to foundation models in other
      // regions, so the foundation-model region is open; the profile is not.
      Resource: [
        "arn:aws:bedrock:*::foundation-model/*",
        `arn:aws:bedrock:${region}:${acct}:inference-profile/*`,
      ],
    },
    {
      Sid: "AllowAssumeDatastoreRoles",
      Effect: "Allow",
      Action: ["sts:AssumeRole"],
      Resource: agentAssumableRoleArns(acct),
    },
    {
      // CIT-826: an agent session may call the URL of a platform capability
      // broker, signed with its own session. The credential vender adds the
      // URLs an agent declares; this is only the cap. `lambda:InvokeFunction`
      // is not allowed, so the call has to come through the URL and the
      // broker's own identity check.
      Sid: "AllowCapabilityBrokerUrlInvoke",
      Effect: "Allow",
      Action: ["lambda:InvokeFunctionUrl"],
      Resource: [`arn:aws:lambda:${region}:${acct}:function:citadel-cap-*`],
    },
    {
      // CIT-834: the agent child reaches the tool-execution ledger only through
      // the ledger broker's URL, signed with this session. The broker is outside
      // the `citadel-cap-` family, so no integration role can invoke it. The
      // credential vender adds the grant; this is only the cap, and it names
      // the broker family, not the ledger table.
      Sid: "AllowToolLedgerBrokerUrlInvoke",
      Effect: "Allow",
      Action: ["lambda:InvokeFunctionUrl"],
      Resource: [
        `arn:aws:lambda:${region}:${acct}:function:${TOOL_LEDGER_BROKER_PREFIX}*`,
      ],
    },
    {
      // CIT-834: AWS requires `lambda:InvokeFunction` next to the URL action
      // for an AWS_IAM function URL. The condition holds it to calls that come
      // through the URL, so a direct Invoke API call stays refused.
      Sid: "AllowToolLedgerBrokerInvokeViaUrl",
      Effect: "Allow",
      Action: ["lambda:InvokeFunction"],
      Resource: [
        `arn:aws:lambda:${region}:${acct}:function:${TOOL_LEDGER_BROKER_PREFIX}*`,
      ],
      Condition: { Bool: { "lambda:InvokedViaFunctionUrl": "true" } },
    },
    {
      // CIT-834: the seeded smoke agent's tool writes one marker row with its
      // own session (non-production only: the table does not exist in prod, and
      // the vender grants it to that one agent when the table is configured).
      Sid: "AllowSmokeMarkerPut",
      Effect: "Allow",
      Action: ["dynamodb:PutItem"],
      Resource: [
        `arn:aws:dynamodb:${region}:${acct}:table/${SMOKE_MARKER_TABLE_PREFIX}*`,
      ],
    },
  ];
}

/**
 * The only roles an agent role may assume: this account's ds roles. The
 * `citadel-int-*` roles that CIT-782 mints are not assumed by an agent role,
 * so none is allowed here (CIT-678).
 */
function agentAssumableRoleArns(accountId: string): string[] {
  return [`arn:aws:iam::${accountId}:role/${BOUNDARY_ROLE_PREFIX.datastore}*`];
}

function integrationAllowStatements(
  ctx: BoundaryDocumentContext,
): BoundaryStatement[] {
  const { accountId: acct, region } = ctx;
  return [
    {
      Sid: "AllowSecretRead",
      Effect: "Allow",
      Action: ["secretsmanager:GetSecretValue"],
      Resource: [`arn:aws:secretsmanager:${region}:${acct}:secret:*`],
    },
    {
      Sid: "AllowParameterRead",
      Effect: "Allow",
      Action: ["ssm:GetParameter"],
      Resource: [`arn:aws:ssm:${region}:${acct}:parameter/*`],
    },
    {
      Sid: "AllowGatewayTargetInvoke",
      Effect: "Allow",
      Action: ["bedrock-agentcore:InvokeGatewayTarget"],
      Resource: [
        `arn:aws:bedrock-agentcore:${region}:${acct}:gateway/*/target/*`,
      ],
    },
    {
      Sid: "AllowLambdaInvoke",
      Effect: "Allow",
      Action: ["lambda:InvokeFunction"],
      Resource: [`arn:aws:lambda:${region}:${acct}:function:*`],
    },
    {
      // The one role an AWS_LAMBDA integration is minted (CIT-782) may call a
      // platform capability broker's function URL, and no other function's.
      Sid: "AllowCapabilityBrokerUrlInvoke",
      Effect: "Allow",
      Action: ["lambda:InvokeFunctionUrl"],
      Resource: [`arn:aws:lambda:${region}:${acct}:function:citadel-cap-*`],
    },
  ];
}

/**
 * What a per-import invoke role (CIT-218) may ever do: invoke one AgentCore
 * runtime, Lambda function or Bedrock agent alias of THIS account. The inline
 * policy of each role names exactly one target; the boundary is the ceiling
 * that holds even if a policy were written wider. The Deny keeps every
 * Citadel-owned function, runtime and agent (all carry Project=Citadel) out
 * of reach, so an import can never be pointed at the platform itself.
 */
function importAllowStatements(
  ctx: BoundaryDocumentContext,
): BoundaryStatement[] {
  const acct = ctx.accountId;
  return [
    {
      Sid: "AllowImportedLambdaInvoke",
      Effect: "Allow",
      Action: ["lambda:InvokeFunction"],
      Resource: [`arn:aws:lambda:*:${acct}:function:*`],
    },
    {
      Sid: "AllowImportedAgentCoreInvoke",
      Effect: "Allow",
      Action: ["bedrock-agentcore:InvokeAgentRuntime"],
      Resource: [`arn:aws:bedrock-agentcore:*:${acct}:runtime/*`],
    },
    {
      Sid: "AllowImportedBedrockAgentInvoke",
      Effect: "Allow",
      Action: ["bedrock:InvokeAgent"],
      Resource: [`arn:aws:bedrock:*:${acct}:agent-alias/*`],
    },
  ];
}

function importDenyStatements(
  ctx: BoundaryDocumentContext,
): BoundaryStatement[] {
  const acct = ctx.accountId;
  return [
    {
      Sid: "DenyInvokeOfPlatformResources",
      Effect: "Deny",
      Action: [
        "lambda:InvokeFunction",
        "bedrock-agentcore:InvokeAgentRuntime",
        "bedrock:InvokeAgent",
      ],
      Resource: [
        `arn:aws:lambda:*:${acct}:function:*`,
        `arn:aws:bedrock-agentcore:*:${acct}:runtime/*`,
        `arn:aws:bedrock:*:${acct}:agent-alias/*`,
      ],
      Condition: { StringEquals: { "aws:ResourceTag/Project": "Citadel" } },
    },
  ];
}

/**
 * The boundary document of a family. A boundary never grants anything: a role
 * can do only what its own policy allows AND this document allows. Beyond the
 * allow list (which names actions, never `*` or `service:*`), every family
 * denies the IAM, Organizations and Account control planes, and no family but
 * the agent family may assume any role at all.
 */
export function buildBoundaryDocument(
  family: BoundaryFamily,
  ctx: BoundaryDocumentContext,
): BoundaryDocument {
  const allow =
    family === "agent"
      ? agentAllowStatements(ctx)
      : family === "datastore"
        ? datastoreAllowStatements(ctx)
        : family === "import"
          ? importAllowStatements(ctx)
          : integrationAllowStatements(ctx);

  const deny: BoundaryStatement[] = [
    {
      Sid: "DenyControlPlane",
      Effect: "Deny",
      Action: DENIED_CONTROL_PLANE_ACTIONS,
      Resource: ["*"],
    },
  ];
  if (family === "agent") {
    deny.push({
      Sid: "DenyAssumeOutsideDatastoreRoles",
      Effect: "Deny",
      Action: ["sts:*"],
      NotResource: agentAssumableRoleArns(ctx.accountId),
    });
  } else {
    deny.push({
      Sid: "DenyAllRoleAssumption",
      Effect: "Deny",
      Action: ["sts:*"],
      Resource: ["*"],
    });
  }

  if (family === "import") deny.push(...importDenyStatements(ctx));

  return { Version: "2012-10-17", Statement: [...allow, ...deny] };
}

/** IAM glob: `*` matches any run of characters, `?` one character; case-insensitive. */
function iamGlob(pattern: string, value: string, caseSensitive: boolean) {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  const source = `^${escaped.replace(/\*/g, ".*").replace(/\?/g, ".")}$`;
  return new RegExp(source, caseSensitive ? "" : "i").test(value);
}

/**
 * True when some Allow statement of the boundary permits `action` on
 * `resource`. A resource that itself holds a `*` (an inline policy that names
 * `table/t1/index/*`) is judged as a literal string: it is inside the boundary
 * when a boundary pattern covers that whole string.
 *
 * A boundary statement with a `Condition` (CIT-834: `lambda:InvokeFunction`
 * only through a function URL) permits the pair only when the caller's own
 * `conditions` block holds every one of its keys with the same values: a
 * statement that carries the condition is cut by the boundary only outside it,
 * a statement without it is cut.
 */
export function boundaryPermits(
  doc: BoundaryDocument,
  action: string,
  resource: string,
  conditions?: Record<string, Record<string, string>>,
): boolean {
  return doc.Statement.some(
    (s) =>
      s.Effect === "Allow" &&
      s.Action.some((a) => iamGlob(a, action, false)) &&
      (s.Resource ?? []).some((r) => iamGlob(r, resource, true)) &&
      conditionsCovered(s.Condition, conditions),
  );
}

function conditionsCovered(
  required: Record<string, Record<string, string>> | undefined,
  given: Record<string, Record<string, string>> | undefined,
): boolean {
  if (!required) return true;
  if (!given) return false;
  return Object.entries(required).every(([operator, keys]) =>
    Object.entries(keys).every(
      ([key, value]) => given[operator]?.[key] === value,
    ),
  );
}

export interface InlinePolicyStatement {
  readonly Effect?: string;
  readonly Action?: string | string[];
  readonly Resource?: string | string[];
  readonly Condition?: Record<string, Record<string, string>>;
}

/**
 * The `action on resource` pairs of a role's inline policy that its boundary
 * will cut. Attaching a boundary to an existing role removes these from what
 * the role can do; the attach script lists them so an operator sees the effect
 * before `--apply`. Deny statements and statements without actions are ignored.
 */
export function pairsOutsideBoundary(
  doc: BoundaryDocument,
  statements: readonly InlinePolicyStatement[],
): string[] {
  const out: string[] = [];
  for (const s of statements) {
    if (s.Effect !== "Allow") continue;
    const actions = ([] as string[]).concat(s.Action ?? []);
    const resources = ([] as string[]).concat(s.Resource ?? []);
    for (const action of actions) {
      for (const resource of resources) {
        if (!boundaryPermits(doc, action, resource, s.Condition)) {
          out.push(`${action} on ${resource}`);
        }
      }
    }
  }
  return out;
}
