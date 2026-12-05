#!/usr/bin/env node
/**
 * verify-ledger-export.mjs — one-shot, operator-run check that the governance
 * ledger export works end to end in a deployed environment (CIT-615).
 *
 * The export Lambda's role cannot list or read the archive bucket, so it cannot
 * verify its own output. This script runs with the operator's credentials:
 *
 *   a. invoke the export function (unless --no-invoke), read pending.arn from
 *      the SSM state parameter
 *   b. poll DynamoDB DescribeExport until COMPLETED, FAILED or the timeout
 *   c. list the export's objects (manifest-summary.json, manifest-files.json,
 *      at least one data object) and parse manifest-summary.json
 *   d. HeadObject one data object: SSE-KMS with the export key; GetObject and
 *      gunzip one line to prove kms:Decrypt works
 *   e. GetObjectLockConfiguration on the bucket, GetObjectRetention on the
 *      data object
 *   f. print a JSON report and exit non-zero unless every check passed
 *
 * Read-only apart from the invocation: it never deletes, puts or modifies an
 * object, parameter or table.
 *
 * Usage:
 *   npm run verify:ledger-export -- --environment <env> [--region r] [--profile p]
 *       [--timeout-minutes 25] [--no-invoke] [--incremental]
 *
 * Operator permissions: lambda:InvokeFunction on the export function,
 * ssm:GetParameter on the state parameter, dynamodb:DescribeExport and
 * DescribeTable, s3:ListBucket, s3:GetObject, s3:GetObjectRetention and
 * s3:GetBucketObjectLockConfiguration on the export bucket, kms:Decrypt on the
 * export key, cloudformation:DescribeStacks.
 *
 * Exit codes: 0 passed, 1 a check failed, 2 bad arguments, 3 skipped.
 */
import { createRequire } from "node:module";
import {
  CloudFormationClient,
  DescribeStacksCommand,
} from "@aws-sdk/client-cloudformation";
import {
  DynamoDBClient,
  DescribeExportCommand,
  DescribeTableCommand,
} from "@aws-sdk/client-dynamodb";
import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import {
  GetObjectCommand,
  GetObjectLockConfigurationCommand,
  GetObjectRetentionCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  S3Client,
} from "@aws-sdk/client-s3";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";

const require = createRequire(import.meta.url);
const helpers = require("./verify-ledger-export-helpers.js");

const POLL_INTERVAL_MS = 15_000;
/** Enough of a data object to hold its first line. */
const DECRYPT_PROBE_RANGE = "bytes=0-65535";
const MAX_LISTED_KEYS = 5000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const errText = (err) => `${err?.name ?? "Error"}: ${err?.message ?? err}`;

async function main(argv) {
  let args;
  try {
    args = helpers.parseArgs(argv);
  } catch (err) {
    if (!(err instanceof helpers.UsageError)) throw err;
    process.stderr.write(`${err.message}\n\n${helpers.USAGE}`);
    return 2;
  }
  if (args.help) {
    process.stdout.write(helpers.USAGE);
    return 0;
  }
  // Read by the SDK's default credential chain when the clients are created.
  if (args.profile) process.env.AWS_PROFILE = args.profile;
  const clientConfig = args.region ? { region: args.region } : {};

  const checks = [];
  const state = { exportArn: null, kind: null };
  const add = (name, status, detail) => checks.push({ name, status, detail });
  const step = async (name, fn) => {
    try {
      const { status, detail, value } = await fn();
      add(name, status, detail);
      return status === "pass" ? { ok: true, value } : { ok: false, value };
    } catch (err) {
      add(name, "fail", errText(err));
      return { ok: false };
    }
  };
  const finish = () => {
    const report = helpers.buildReport({
      environment: args.environment,
      exportArn: state.exportArn,
      kind: state.kind,
      checks,
    });
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return helpers.exitCodeFor(report);
  };

  const cfn = new CloudFormationClient(clientConfig);
  const ddb = new DynamoDBClient(clientConfig);
  const lambda = new LambdaClient(clientConfig);
  const s3 = new S3Client(clientConfig);
  const ssm = new SSMClient(clientConfig);

  // Resources come from the stack outputs of citadel-arbiter-<env>.
  const stackName = helpers.arbiterStackName(args.environment);
  const resolved = await step("stack-outputs", async () => {
    const { Stacks } = await cfn.send(
      new DescribeStacksCommand({ StackName: stackName }),
    );
    const { outputs, missing } = helpers.resolveOutputs(Stacks?.[0]?.Outputs);
    if (missing.length > 0) {
      return {
        status: "fail",
        detail: `${stackName} lacks outputs ${missing.join(", ")}; deploy the arbiter stack that adds them`,
      };
    }
    return { status: "pass", detail: `resolved from ${stackName}`, value: outputs };
  });
  if (!resolved.ok) return finish();
  const out = resolved.value;

  const readState = async () => {
    try {
      const { Parameter } = await ssm.send(
        new GetParameterCommand({ Name: out.LedgerExportStateParameterName }),
      );
      return helpers.parseState(Parameter?.Value ?? "");
    } catch (err) {
      if (err?.name === "ParameterNotFound") return { watermark: null, pending: null };
      throw err;
    }
  };

  // --incremental: a fresh watermark means the Lambda would start nothing.
  let before = { watermark: null, pending: null };
  if (args.incremental) {
    const read = await step("state-before", async () => {
      const parsed = await readState();
      if (parsed.error) return { status: "fail", detail: parsed.error };
      return {
        status: "pass",
        detail: `watermark=${parsed.watermark ?? "none"}`,
        value: parsed,
      };
    });
    if (!read.ok) return finish();
    before = read.value;
    const nowEpoch = Math.floor(Date.now() / 1000);
    if (helpers.incrementalTooYoung(before.watermark, nowEpoch)) {
      add(
        "incremental-window",
        "skip",
        `watermark ${before.watermark} is ${nowEpoch - before.watermark}s old, under the ${helpers.MIN_INCREMENTAL_WINDOW_SECONDS}s the export function waits before an incremental export; nothing was verified, run again later`,
      );
      return finish();
    }
  }

  if (args.invoke) {
    const invoked = await step("invoke", async () => {
      const res = await lambda.send(
        new InvokeCommand({
          FunctionName: out.LedgerExportFunctionName,
          InvocationType: "RequestResponse",
        }),
      );
      const payload = res.Payload ? Buffer.from(res.Payload).toString("utf8") : "";
      if (res.FunctionError) {
        return {
          status: "fail",
          detail: `${out.LedgerExportFunctionName} returned ${res.FunctionError}: ${payload.slice(0, 500)}`,
        };
      }
      return {
        status: "pass",
        detail: `${out.LedgerExportFunctionName} returned ${payload.slice(0, 500)}`,
      };
    });
    if (!invoked.ok) return finish();
  }

  const current = await step("state", async () => {
    const parsed = await readState();
    if (parsed.error) return { status: "fail", detail: parsed.error };
    if (!parsed.pending) {
      return {
        status: "fail",
        detail: args.invoke
          ? "no pending export in the state parameter after the invocation"
          : "no pending export in the state parameter; run without --no-invoke to start one",
      };
    }
    return {
      status: "pass",
      detail: `pending ${parsed.pending.type ?? "export"} ${parsed.pending.arn}`,
      value: parsed,
    };
  });
  if (!current.ok) return finish();
  const pending = current.value.pending;
  state.exportArn = pending.arn;
  state.kind = helpers.kindFromType(pending.type);

  if (args.incremental && pending.type !== "INCREMENTAL_EXPORT") {
    add(
      "kind",
      "fail",
      `expected an INCREMENTAL_EXPORT, the state holds ${pending.type ?? "an export of unknown type"}`,
    );
    return finish();
  }

  // b. wait for the export.
  const deadline = Date.now() + args.timeoutMinutes * 60_000;
  const waited = await step("export-completed", async () => {
    for (;;) {
      const { ExportDescription: d } = await ddb.send(
        new DescribeExportCommand({ ExportArn: pending.arn }),
      );
      if (d?.ExportStatus === "COMPLETED") {
        return {
          status: "pass",
          detail: `${d.ExportType ?? pending.type} COMPLETED, ${d.ItemCount ?? "?"} items`,
          value: d,
        };
      }
      if (d?.ExportStatus === "FAILED") {
        return {
          status: "fail",
          detail: `export FAILED: ${d.FailureCode ?? "no code"}: ${d.FailureMessage ?? "no message"}`,
        };
      }
      if (Date.now() + POLL_INTERVAL_MS > deadline) {
        return {
          status: "fail",
          detail: `export still ${d?.ExportStatus ?? "unknown"} after ${args.timeoutMinutes} minutes`,
        };
      }
      await sleep(POLL_INTERVAL_MS);
    }
  });
  if (!waited.ok) return finish();
  const description = waited.value;
  state.kind = helpers.kindFromType(description.ExportType) ?? state.kind;

  // c. the objects DynamoDB wrote.
  const bucket = out.LedgerExportBucketName;
  const exportId = helpers.exportIdFromArn(pending.arn);
  const prefix = helpers.exportObjectPrefix(description.S3Prefix, exportId);
  const listing = await step("objects", async () => {
    const keys = [];
    let token;
    do {
      const page = await s3.send(
        new ListObjectsV2Command({
          Bucket: bucket,
          Prefix: prefix,
          ContinuationToken: token,
        }),
      );
      for (const o of page.Contents ?? []) keys.push(o.Key);
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token && keys.length < MAX_LISTED_KEYS);
    const found = helpers.classifyListing(keys, prefix);
    const problems = [];
    if (!found.summaryKey) problems.push("manifest-summary.json");
    if (!found.filesKey) problems.push("manifest-files.json");
    if (found.dataKeys.length === 0) problems.push("a data object under data/");
    if (problems.length > 0) {
      return { status: "fail", detail: `s3://${bucket}/${prefix} lacks ${problems.join(", ")}` };
    }
    return {
      status: "pass",
      detail: `manifest-summary.json, manifest-files.json and ${found.dataKeys.length} data object(s) under s3://${bucket}/${prefix}`,
      value: found,
    };
  });
  if (!listing.ok) return finish();
  const found = listing.value;

  await step("manifest-summary", async () => {
    const res = await s3.send(
      new GetObjectCommand({ Bucket: bucket, Key: found.summaryKey }),
    );
    const parsed = helpers.parseManifestSummary(await res.Body.transformToString());
    if (!parsed.ok) return { status: "fail", detail: parsed.reason };
    const table = await ddb.send(
      new DescribeTableCommand({ TableName: out.LedgerTableName }),
    );
    const counted = helpers.checkItemCount({
      summaryItemCount: parsed.itemCount,
      tableItemCount: Number(table.Table?.ItemCount ?? 0),
      kind: state.kind,
    });
    return {
      status: counted.status,
      detail: `exportStatus ${parsed.exportStatus ?? "(not in the summary; DescribeExport said COMPLETED)"}; ${counted.detail}`,
    };
  });

  // d. encryption and decryptability of one data object.
  const dataKey = found.dataKeys[0];
  const head = await step("sse-kms", async () => {
    const res = await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: dataKey }));
    const checked = helpers.checkSse(res, out.LedgerExportKeyArn);
    return { ...checked, value: res };
  });

  await step("kms-decrypt", async () => {
    const res = await s3.send(
      new GetObjectCommand({ Bucket: bucket, Key: dataKey, Range: DECRYPT_PROBE_RANGE }),
    );
    const bytes = await res.Body.transformToByteArray();
    const line = helpers.firstExportLine(Buffer.from(bytes));
    if (!line.ok) return { status: "fail", detail: `${dataKey}: ${line.reason}` };
    return { status: "pass", detail: `read and gunzipped the first line of ${dataKey}` };
  });

  // e. Object Lock: bucket default, then the object itself.
  const lock = await step("object-lock-configuration", async () => {
    const res = await s3.send(new GetObjectLockConfigurationCommand({ Bucket: bucket }));
    const parsed = helpers.parseLockConfiguration(res);
    if (!parsed.ok) return { status: "fail", detail: parsed.reason };
    return {
      status: "pass",
      detail: `default retention ${parsed.mode}, ${parsed.days} days`,
      value: parsed,
    };
  });

  if (lock.ok) {
    await step("object-retention", async () => {
      const res = await s3.send(
        new GetObjectRetentionCommand({ Bucket: bucket, Key: dataKey }),
      );
      const reference = helpers.retentionReference(
        head.value?.LastModified,
        new Date(),
      );
      return helpers.checkRetention(res.Retention, lock.value.days, reference);
    });
  } else {
    add("object-retention", "skip", "needs the bucket's default retention");
  }

  return finish();
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    process.stderr.write(`${errText(err)}\n`);
    process.exitCode = 1;
  },
);
