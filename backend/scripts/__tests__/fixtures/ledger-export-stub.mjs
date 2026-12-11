/**
 * Preloaded (node --import) by verify-ledger-export-script.test.ts. Replaces
 * `send` on the SDK clients the script uses, so the real script runs with no
 * AWS call. The scenario comes from LEDGER_STUB_SCENARIO (JSON):
 *   before, after: {watermarkAgeS, pending: null | {type, toTimeAgeS}}
 *     the state parameter before and after the Lambda invoke; ages count back
 *     from the moment the stub loaded.
 *   exportStatus: DescribeExport status (default COMPLETED).
 * Every call is appended to LEDGER_STUB_CALLS (a file) as one line.
 */
import { appendFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { CloudFormationClient } from "@aws-sdk/client-cloudformation";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { LambdaClient } from "@aws-sdk/client-lambda";
import { S3Client } from "@aws-sdk/client-s3";
import { SSMClient } from "@aws-sdk/client-ssm";

const scenario = JSON.parse(process.env.LEDGER_STUB_SCENARIO ?? "{}");
const callsFile = process.env.LEDGER_STUB_CALLS;
const T0 = Math.floor(Date.now() / 1000);
const KEY_ARN =
  "arn:aws:kms:us-west-2:111111111111:key/1234abcd-12ab-34cd-56ef-1234567890ab";
const EXPORT_ARN =
  "arn:aws:dynamodb:us-west-2:111111111111:table/citadel-governance-ledger-dev/export/01764000000000-abcd1234";
const DATA_KEY = "incremental/AWSDynamoDB/data/part-1.json.gz";
const text = (s) => ({ Body: { transformToString: async () => s } });

let invoked = false;
const stateJson = (s) =>
  JSON.stringify({
    watermark: T0 - s.watermarkAgeS,
    pending: s.pending
      ? {
          arn: EXPORT_ARN,
          type: s.pending.type,
          toTime: T0 - s.pending.toTimeAgeS,
        }
      : null,
  });

function respond(command) {
  const name = command.constructor.name;
  const input = command.input ?? {};
  switch (name) {
    case "DescribeStacksCommand":
      return {
        Stacks: [
          {
            Outputs: [
              ["LedgerExportBucketName", "stub-bucket"],
              ["LedgerExportKeyArn", KEY_ARN],
              ["LedgerExportStateParameterName", "/stub/state"],
              ["LedgerExportFunctionName", "stub-function"],
              ["LedgerTableName", "stub-table"],
            ].map(([OutputKey, OutputValue]) => ({ OutputKey, OutputValue })),
          },
        ],
      };
    case "GetParameterCommand": {
      const s = invoked ? scenario.after : scenario.before;
      return { Parameter: { Value: stateJson(s) } };
    }
    case "InvokeCommand":
      invoked = true;
      return { StatusCode: 200, Payload: Buffer.from("{}") };
    case "DescribeExportCommand":
      return {
        ExportDescription: {
          ExportStatus: scenario.exportStatus ?? "COMPLETED",
          ExportType: "INCREMENTAL_EXPORT",
          ItemCount: 1,
          S3Prefix: "incremental/",
        },
      };
    case "ListObjectsV2Command":
      return {
        Contents: [
          { Key: `${input.Prefix}manifest-summary.json` },
          { Key: `${input.Prefix}manifest-files.json` },
        ],
        IsTruncated: false,
      };
    case "GetObjectCommand":
      if (input.Key.endsWith("manifest-summary.json")) {
        return text(
          JSON.stringify({ itemCount: 1, exportStatus: "COMPLETED" }),
        );
      }
      if (input.Key.endsWith("manifest-files.json")) {
        return text(JSON.stringify({ dataFileS3Key: DATA_KEY, itemCount: 1 }));
      }
      return {
        Body: {
          transformToByteArray: async () =>
            gzipSync(Buffer.from('{"Item":{}}\n')),
        },
      };
    case "HeadObjectCommand":
      return {
        ServerSideEncryption: "aws:kms",
        SSEKMSKeyId: KEY_ARN,
        LastModified: new Date(),
      };
    case "DescribeTableCommand":
      return { Table: { ItemCount: 1 } };
    case "GetObjectLockConfigurationCommand":
      return {
        ObjectLockConfiguration: {
          ObjectLockEnabled: "Enabled",
          Rule: { DefaultRetention: { Mode: "GOVERNANCE", Days: 2555 } },
        },
      };
    case "GetObjectRetentionCommand":
      return {
        Retention: {
          Mode: "GOVERNANCE",
          RetainUntilDate: new Date(Date.now() + 2555 * 86_400_000),
        },
      };
    default:
      throw new Error(`ledger-export-stub: no stub for ${name}`);
  }
}

for (const Client of [
  CloudFormationClient,
  DynamoDBClient,
  LambdaClient,
  S3Client,
  SSMClient,
]) {
  Client.prototype.send = async function send(command) {
    if (callsFile) {
      appendFileSync(callsFile, `${command.constructor.name}\n`);
    }
    return respond(command);
  };
}
