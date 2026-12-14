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
 *     organisation index of the data stores table, and
 *     `textract:DetectDocumentText`. It holds no S3 permission and no
 *     `sts:AssumeRole`: reading an object through a data store role is not
 *     wired yet (see docs/AGENT_PERMISSIONS.md).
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
import { Construct } from "constructs";
import { DOCPARSE_CAPABILITY } from "../src/capabilities/docparse/constants";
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
    NagSuppressions.addResourceSuppressions(
      this.broker.function.role!,
      [
        {
          id: "AwsSolutions-IAM5",
          reason:
            "textract:DetectDocumentText has no resource-level permissions. It is the synchronous call on bytes the broker holds and reads no S3 object.",
          appliesTo: ["Resource::*"],
        },
      ],
      true,
    );

    new cdk.CfnOutput(this, "CapDocparseBrokerUrl", {
      value: this.broker.functionUrl.url,
      description:
        "Function URL of the cap-docparse broker (AWS_IAM; reach it by assuming the citadel-int-<id> role of an AWS_LAMBDA integration that names this function).",
    });
  }
}
