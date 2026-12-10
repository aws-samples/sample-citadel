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
 *   c. list the export's objects (manifest-summary.json, manifest-files.json),
 *      take the data object keys from manifest-files.json (dataFileS3Key; a
 *      FULL export keeps them under <exportId>/data/, an INCREMENTAL export in
 *      the shared AWSDynamoDB/data/ folder), HeadObject every one, and parse
 *      manifest-summary.json. An export of 0 items may list no data file, and
 *      its data files are empty gzip streams.
 *   d. SSE-KMS with the export key on every data object; GetObject one data
 *      object and gunzip its first line to prove kms:Decrypt works
 *   e. GetObjectLockConfiguration on the bucket, GetObjectRetention on that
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

/** S3 access for helpers.inspectExportObjects. */
function s3Io(s3, bucket) {
  return {
    async listKeys(prefix) {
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
      return keys;
    },
    async getText(key) {
      const res = await s3.send(
        new GetObjectCommand({ Bucket: bucket, Key: key }),
      );
      return res.Body.transformToString();
    },
    /** The HeadObject response, or null when the object does not exist. */
    async head(key) {
      try {
        return await s3.send(
          new HeadObjectCommand({ Bucket: bucket, Key: key }),
        );
      } catch (err) {
        if (
          err?.name === "NotFound" ||
          err?.name === "NoSuchKey" ||
          err?.$metadata?.httpStatusCode === 404
        ) {
          return null;
        }
        throw err;
      }
    },
  };
}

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
  let before;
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

  // The state before the invocation tells "the invoke finished the pending
  // export" from "nothing was pending". A read error is left to the state
  // check below, which reads the same parameter.
  if (args.invoke && !before) {
    try {
      before = await readState();
    } catch (err) {
      before = null;
      process.stderr.write(`state before the invocation: ${errText(err)}\n`);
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

  const current = await step("state", () =>
    helpers.checkExportState({
      readState,
      before,
      invoked: args.invoke,
      nowEpoch: Math.floor(Date.now() / 1000),
    }),
  );
  if (!current.ok) return finish();
  // The invocation finished the pending export and the exporter started none:
  // there is no export to verify.
  if (current.value.nothingNew) return finish();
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
  const listing = await step("objects", () =>
    helpers.inspectExportObjects({
      io: s3Io(s3, bucket),
      bucket,
      prefix,
      exportType: description.ExportType ?? pending.type ?? null,
      itemCount: Number.isInteger(description.ItemCount)
        ? description.ItemCount
        : null,
    }),
  );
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

  // d. encryption of every data object, decryptability of one. An export of
  // 0 items may list no data file; then there is nothing to read.
  const probe = helpers.pickProbeFile(found.files);
  await step("sse-kms", async () =>
    helpers.checkSseAll(found.files, out.LedgerExportKeyArn),
  );

  if (probe) {
    await step("kms-decrypt", async () => {
      let bytes;
      try {
        const res = await s3.send(
          new GetObjectCommand({
            Bucket: bucket,
            Key: probe.key,
            Range: DECRYPT_PROBE_RANGE,
          }),
        );
        bytes = Buffer.from(await res.Body.transformToByteArray());
      } catch (err) {
        return { status: "fail", detail: `${probe.key}: ${errText(err)}` };
      }
      return helpers.checkDecryptProbe(probe, bytes);
    });
  } else {
    add(
      "kms-decrypt",
      "pass",
      "the export lists no data file (0 items), so there is no object to decrypt",
    );
  }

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

  if (lock.ok && !probe) {
    add(
      "object-retention",
      "pass",
      "the export lists no data file (0 items), so there is no object to check",
    );
  } else if (lock.ok) {
    await step("object-retention", async () => {
      const res = await s3.send(
        new GetObjectRetentionCommand({ Bucket: bucket, Key: probe.key }),
      );
      const reference = helpers.retentionReference(
        probe.head?.LastModified,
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
