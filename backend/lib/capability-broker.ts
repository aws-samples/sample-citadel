/**
 * capability-broker.ts — the CDK side of the capability broker framework
 * (CIT-783). Handler side: src/capabilities/broker.ts.
 *
 * `CapabilityCountersTable` is the one table that holds the per-integration
 * rate and daily counters of every broker (key `pk`, `ttl` prunes it).
 *
 * `CapabilityBroker` is one broker Lambda, named `citadel-cap-<capability>-
 * <environment>` (the family the integration roles may invoke, CIT-782) behind
 * a function URL whose auth type is AWS_IAM: AWS rejects an unsigned request
 * before the function runs, and the function reads the verified caller from
 * the request context. Nothing here makes the URL public; same-account callers
 * need an identity policy (the integration role) and no resource policy.
 *
 * The function's role holds only what the framework itself needs, by exact
 * resource:
 *   - dynamodb:Query on the integrations table's IntegrationIdIndex (not the
 *     table);
 *   - dynamodb:GetItem on the agent config table (CIT-826): the broker reads
 *     the record of an agent that calls with its own session, by one key that
 *     it takes from the signed principal. IAM cannot name that key at deploy
 *     time, so the one-key read is code (src/capabilities/agent-store.ts);
 *     a `dynamodb:Attributes` condition limits it to `orgId` and `config`
 *     (CIT-830); RR-18 records the reach;
 *   - dynamodb:UpdateItem on the counters table;
 *   - dynamodb:PutItem on the governance ledger table (the ledger is
 *     append-only, so no other write action).
 * A capability adds its own grants with `addToRolePolicy`.
 *
 * Tables of other stacks are named, not referenced, as the other stacks do
 * (the ledger table belongs to the arbiter stack, which is built after the
 * backend stack).
 */
import * as cdk from "aws-cdk-lib";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as logs from "aws-cdk-lib/aws-logs";
import { Construct } from "constructs";
import {
  AGENT_RECORD_KEY_ATTRIBUTE,
  AGENT_RECORD_READ_ATTRIBUTES,
  CAPABILITY_FUNCTION_PREFIX,
  COUNTER_KEY_ATTRIBUTE,
  COUNTER_TTL_ATTRIBUTE,
  INTEGRATION_ID_INDEX,
} from "../src/capabilities/constants";
import { ledgerRetentionEnv } from "./ledger-retention-config";
import { LAMBDA_ARCHITECTURE, NODE_RUNTIME } from "./runtime-constants";

export function capabilityFunctionName(
  capability: string,
  environment: string,
): string {
  return `${CAPABILITY_FUNCTION_PREFIX}${capability}-${environment}`;
}

export interface CapabilityCountersTableProps {
  environment: string;
}

export class CapabilityCountersTable extends Construct {
  readonly table: dynamodb.Table;

  constructor(
    scope: Construct,
    id: string,
    props: CapabilityCountersTableProps,
  ) {
    super(scope, id);
    this.table = new dynamodb.Table(this, "Table", {
      tableName: `citadel-capability-counters-${props.environment}`,
      partitionKey: {
        name: COUNTER_KEY_ATTRIBUTE,
        type: dynamodb.AttributeType.STRING,
      },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: COUNTER_TTL_ATTRIBUTE,
      // Counters are rebuilt by the next call; nothing here is a record.
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
    });
  }
}

export interface CapabilityBrokerProps {
  environment: string;
  /** Lower-case capability name; the same as `capability` in the handler. */
  capability: string;
  /** Code of the broker, built from a handler that calls createCapabilityBroker. */
  code: lambda.Code;
  /** Handler entry, e.g. `index.handler`. */
  handler: string;
  countersTable: dynamodb.ITable;
  /** Deterministic names of tables that belong to other stacks. */
  integrationsTableName: string;
  governanceLedgerTableName: string;
  memorySize?: number;
  timeout?: cdk.Duration;
}

export class CapabilityBroker extends Construct {
  readonly function: lambda.Function;
  readonly functionUrl: lambda.FunctionUrl;

  constructor(scope: Construct, id: string, props: CapabilityBrokerProps) {
    super(scope, id);
    const stack = cdk.Stack.of(this);
    // Named, not referenced, like the other tables of other stacks: the agent
    // config table is `citadel-agents-<environment>` (backend stack).
    const agentConfigTableName = `citadel-agents-${props.environment}`;

    this.function = new lambda.Function(this, "Function", {
      functionName: capabilityFunctionName(props.capability, props.environment),
      runtime: NODE_RUNTIME,
      architecture: LAMBDA_ARCHITECTURE,
      handler: props.handler,
      code: props.code,
      memorySize: props.memorySize ?? 256,
      timeout: props.timeout ?? cdk.Duration.seconds(30),
      environment: {
        ENVIRONMENT: props.environment,
        INTEGRATIONS_TABLE: props.integrationsTableName,
        AGENT_CONFIG_TABLE: agentConfigTableName,
        CAPABILITY_COUNTERS_TABLE: props.countersTable.tableName,
        GOVERNANCE_LEDGER_TABLE: props.governanceLedgerTableName,
        ...ledgerRetentionEnv(),
      },
      logGroup: new logs.LogGroup(this, "Logs", {
        retention: logs.RetentionDays.ONE_MONTH,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      }),
    });

    // The only way in is a SigV4-signed request.
    this.functionUrl = this.function.addFunctionUrl({
      authType: lambda.FunctionUrlAuthType.AWS_IAM,
    });

    const tableArn = (name: string) =>
      `arn:${stack.partition}:dynamodb:${stack.region}:${stack.account}:table/${name}`;
    this.function.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["dynamodb:Query"],
        resources: [
          `${tableArn(props.integrationsTableName)}/index/${INTEGRATION_ID_INDEX}`,
        ],
      }),
    );
    this.function.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["dynamodb:GetItem"],
        resources: [tableArn(agentConfigTableName)],
        // CIT-830: only the attributes the broker projects, plus the key it
        // names itself. ForAllValues is true for a request that names no
        // attributes, so the Null test makes a ProjectionExpression mandatory.
        conditions: {
          "ForAllValues:StringEquals": {
            "dynamodb:Attributes": [
              AGENT_RECORD_KEY_ATTRIBUTE,
              ...AGENT_RECORD_READ_ATTRIBUTES,
            ],
          },
          Null: { "dynamodb:Attributes": "false" },
          StringEqualsIfExists: { "dynamodb:Select": "SPECIFIC_ATTRIBUTES" },
        },
      }),
    );
    this.function.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["dynamodb:UpdateItem"],
        resources: [props.countersTable.tableArn],
      }),
    );
    this.function.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["dynamodb:PutItem"],
        resources: [tableArn(props.governanceLedgerTableName)],
      }),
    );
  }

  /** Grants a capability what it needs beyond the framework's three actions. */
  addToRolePolicy(statement: iam.PolicyStatement): void {
    this.function.addToRolePolicy(statement);
  }
}
