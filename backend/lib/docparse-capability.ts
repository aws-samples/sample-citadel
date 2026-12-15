/**
 * docparse-capability.ts — the cap-docparse broker and its parser Lambda
 * (CIT-787). Handler side: src/capabilities/docparse, arbiter/docparse.
 *
 * Two functions, and the document never meets a role that could do harm with
 * it:
 *
 *   - `citadel-docparse-parser-<env>` (Python, layer with openpyxl and
 *     pdfplumber) parses bytes it is handed. It has no permission beyond its
 *     own logs, no environment, no function URL and no resource policy. Only
 *     the broker role may invoke it.
 *   - `citadel-cap-docparse-<env>` (Node, the framework of
 *     capability-broker.ts behind an AWS_IAM function URL) decides who may
 *     read which object. Beyond the framework's three DynamoDB grants it holds
 *     exactly: `lambda:InvokeFunction` on the parser, `dynamodb:Query` on the
 *     organisation index of the data stores table,
 *     `textract:DetectDocumentText`, and `sts:AssumeRole` on the read-only twin
 *     roles of the data stores (`role/citadel-ds-ro-*`). It holds no S3
 *     permission: it reads an object with a session of the twin role of one
 *     data store, narrowed by a session policy to that one object, and the twin
 *     role grants `s3:GetObject` on that store's bucket and nothing else (see
 *     src/utils/ds-read-twin.ts, docs/DOCUMENT_BROKER.md). A twin trusts the
 *     broker role by ARN; the broker role's ARN is published in SSM for the
 *     data store resolver, which makes the twins.
 *
 * `textract:DetectDocumentText` does not support resource-level permissions,
 * so its statement is on `*`; the action is the synchronous call on bytes the
 * broker holds and reads no S3 object.
 */
import * as path from "path";
import * as cdk from "aws-cdk-lib";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as logs from "aws-cdk-lib/aws-logs";
import * as ssm from "aws-cdk-lib/aws-ssm";
import { Construct } from "constructs";
import {
  DOCPARSE_CAPABILITY,
  docparseBrokerRoleParamName,
} from "../src/capabilities/docparse/constants";
import { READ_TWIN_ROLE_PREFIX } from "../src/utils/ds-read-twin";
import { CapabilityBroker } from "./capability-broker";
import { NagSuppressions } from "./nag-suppressions-compat";
import { PYTHON_ASSET_EXCLUDES } from "./python-asset-excludes";
import {
  archVerificationSnippet,
  LAMBDA_ARCHITECTURE,
  PYTHON_RUNTIME,
  pythonAssetCode,
} from "./runtime-constants";

export function docparseParserFunctionName(environment: string): string {
  return `citadel-docparse-parser-${environment}`;
}

export interface DocparseCapabilityProps {
  environment: string;
  /** The repo-root `arbiter/` directory. */
  arbiterRoot: string;
  countersTable: dynamodb.ITable;
}

export class DocparseCapability extends Construct {
  readonly parser: lambda.Function;
  readonly broker: CapabilityBroker;

  constructor(scope: Construct, id: string, props: DocparseCapabilityProps) {
    super(scope, id);
    const stack = cdk.Stack.of(this);
    const parserName = docparseParserFunctionName(props.environment);

    const layer = new lambda.LayerVersion(this, "ParserLayer", {
      layerVersionName: `citadel-docparse-${props.environment}`,
      code: pythonAssetCode(
        props.arbiterRoot,
        {
          command: [
            "bash",
            "-c",
            [
              "mkdir -p /asset-output/python",
              "pip install -r /asset-input/layers/docparse/requirements.txt -t /asset-output/python",
              archVerificationSnippet("/asset-output/python"),
            ].join(" && "),
          ],
        },
        { exclude: [...PYTHON_ASSET_EXCLUDES] },
      ).code,
      compatibleRuntimes: [PYTHON_RUNTIME],
      compatibleArchitectures: [LAMBDA_ARCHITECTURE],
      description:
        "openpyxl and pdfplumber for the cap-docparse parser Lambda.",
    });

    // The parser: bytes in, text out. No environment, no grant, no URL.
    this.parser = new lambda.Function(this, "Parser", {
      functionName: parserName,
      runtime: PYTHON_RUNTIME,
      architecture: LAMBDA_ARCHITECTURE,
      handler: "docparse_index.handler",
      code: lambda.Code.fromAsset(path.join(props.arbiterRoot, "docparse"), {
        exclude: [...PYTHON_ASSET_EXCLUDES],
      }),
      layers: [layer],
      memorySize: 1024,
      timeout: cdk.Duration.seconds(25),
      logGroup: new logs.LogGroup(this, "ParserLogs", {
        retention: logs.RetentionDays.ONE_MONTH,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      }),
    });

    this.broker = new CapabilityBroker(this, "Broker", {
      environment: props.environment,
      capability: DOCPARSE_CAPABILITY,
      code: lambda.Code.fromAsset("dist/lambda"),
      handler: "cap-docparse-broker.handler",
      countersTable: props.countersTable,
      integrationsTableName: `citadel-integrations-${props.environment}`,
      governanceLedgerTableName: `citadel-governance-ledger-${props.environment}`,
      memorySize: 512,
      timeout: cdk.Duration.seconds(60),
    });
    this.broker.function.addEnvironment("DOCPARSE_PARSER_FUNCTION", parserName);
    this.broker.function.addEnvironment(
      "DATASTORES_TABLE",
      `citadel-datastores-${props.environment}`,
    );
    // The account that holds the twin roles: the reader builds their ARNs.
    this.broker.function.addEnvironment("DOCPARSE_ACCOUNT_ID", stack.account);

    // 1. the parser, by its exact ARN
    this.broker.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["lambda:InvokeFunction"],
        resources: [this.parser.functionArn],
      }),
    );
    // 2. the organisation index of the data stores table, and not the table
    this.broker.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["dynamodb:Query"],
        resources: [
          `arn:${stack.partition}:dynamodb:${stack.region}:${stack.account}:table/citadel-datastores-${props.environment}/index/OrgIndex`,
        ],
      }),
    );
    // 3. Textract on bytes: the action has no resource-level permission.
    this.broker.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["textract:DetectDocumentText"],
        resources: ["*"],
      }),
    );
    // 4. the read-only twin roles of the data stores, and no other role. A
    // twin must trust this role by ARN for the assume to work, and holds
    // s3:GetObject on one bucket; the reader adds a one-object session policy.
    const twinRoles = `arn:${stack.partition}:iam::${stack.account}:role/${READ_TWIN_ROLE_PREFIX}*`;
    this.broker.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["sts:AssumeRole"],
        resources: [twinRoles],
      }),
    );
    NagSuppressions.addResourceSuppressions(
      this.broker.function.role!,
      [
        {
          id: "AwsSolutions-IAM5",
          reason:
            "textract:DetectDocumentText has no resource-level permissions. It is the synchronous call on bytes the broker holds and reads no S3 object.",
          appliesTo: ["Resource::*"],
        },
        {
          id: "AwsSolutions-IAM5",
          reason:
            "The data store ids are not known at deploy time, so the assume is granted on the name family of the read-only twin roles (citadel-ds-ro-*). Each twin grants s3:GetObject on one bucket only, trusts this role by ARN, and carries the datastore permissions boundary; the reader narrows every session to one object.",
          // The stack's account is a token when it is environment-agnostic and a
          // literal 12-digit id when the env is pinned (the CI synth), so the
          // finding names either form.
          appliesTo: [
            {
              regex: `/^Resource::arn:(<AWS::Partition>|aws):iam::(<AWS::AccountId>|[0-9]{12}):role\\/${READ_TWIN_ROLE_PREFIX}\\*$/g`,
            },
          ],
        },
      ],
      true,
    );

    // The data store resolver reads this to name the broker on a twin's trust.
    new ssm.StringParameter(this, "BrokerRoleParam", {
      parameterName: docparseBrokerRoleParamName(props.environment),
      stringValue: this.broker.function.role!.roleArn,
      description:
        "cap-docparse broker role ARN, trusted by the read-only twin roles (citadel-ds-ro-*) of the data stores",
    });

    new cdk.CfnOutput(this, "CapDocparseBrokerUrl", {
      value: this.broker.functionUrl.url,
      description:
        "Function URL of the cap-docparse broker (AWS_IAM; reach it by assuming the citadel-int-<id> role of an AWS_LAMBDA integration that names this function).",
    });
  }
}
