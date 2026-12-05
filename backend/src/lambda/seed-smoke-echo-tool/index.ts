/**
 * Seed Smoke Echo Tool — CloudFormation Custom Resource Lambda.
 *
 * When SMOKE_FIXTURES_ENABLED is set (every environment, prod included):
 * creates a registry record for the smoke echo tool with a `lambda` integration
 * binding pointed at `SmokeEchoLambdaFunction` (see
 * `smoke-echo-lambda.ts`), and submits it for approval. With autoApproval
 * configured, the record lands APPROVED immediately. Without autoApproval,
 * it lands on PENDING_APPROVAL and the seeder logs one line saying an admin
 * must approve it once per environment (it never self-approves).
 *
 * Ownership: the record carries the marker `citadelFixture=smoke-echo-tool`.
 * The seeder adopts or updates only a record that has it; a same-named record
 * without the marker is logged and left untouched.
 *
 * Replaces the retired vm-sandbox fixture (board task 10c3bf48 Slice 2):
 * `deployed-smoke.mjs`'s `test-tool` check runs `testTool` against this
 * tool, so a runnable fixture is still required — it is now a real
 * Lambda invoked through the worker's governed `invoke_binding("lambda")`
 * path instead of JS uploaded to an S3 bucket and run in-process.
 *
 * Idempotent: re-runs are detected by a content hash of the binding
 * descriptor (toolId + function ARN) compared against the existing
 * registry record's stored hash — if unchanged, the registry write is
 * skipped.
 */

import type {
  CloudFormationCustomResourceEvent,
  CloudFormationCustomResourceHandler,
  Context,
} from "aws-lambda";
import { createHash } from "crypto";
import * as https from "https";
import * as url from "url";
import { RegistryService } from "../../services/registry-service";

const TOOL_ID = "smoke-echo-tool";
const ORG_ID = "Default";

// Ownership marker stamped into the record's custom metadata. The seeder
// adopts or updates a record named TOOL_ID only when it carries this marker,
// so it can never overwrite a same-named record someone else created.
const FIXTURE_MARKER_KEY = "citadelFixture";
const FIXTURE_MARKER_VALUE = "smoke-echo-tool";
const SKIPPED_FOREIGN = "SKIPPED_FOREIGN";
const SEED_DESCRIPTION =
  "Smoke echo tool — returns inputs with a timestamp for post-deploy smoke testing.";

const INPUT_SCHEMA = JSON.stringify({
  type: "object",
  properties: {
    message: { type: "string", description: "Echo payload" },
  },
  required: ["message"],
});

function buildMetadata(functionArn: string, contentHash: string): string {
  // Create the record with a `lambda` integration binding pointed at the
  // echo function — this is what the worker's `invoke_binding("lambda")`
  // dispatches on (`resolve_binding_type` reads `integrationType`,
  // `_invoke_lambda_binding` reads `functionArn`).
  return JSON.stringify({
    citadelKind: "tool" as const,
    [FIXTURE_MARKER_KEY]: FIXTURE_MARKER_VALUE,
    toolId: TOOL_ID,
    orgId: ORG_ID,
    inputSchema: INPUT_SCHEMA,
    contentHash,
    createdBy: "SYSTEM_SEED",
    // No-cloud-credential sentinel (resolve_tool_credential_mode in
    // tool_run_handler.py): without this, an undeclared mode fails closed
    // to 'scoped' and the worker tries to vend STS credentials for a
    // nonexistent integration record, which always fails. This fixture's
    // lambda binding is invoked directly under the worker's own execution
    // role (see the SmokeEchoLambdaFunction grantInvoke in
    // arbiter-stack.ts) — it never needs vended credentials of its own.
    credentialMode: "none",
    integrationBindings: [
      {
        integrationId: "smoke-echo-lambda",
        integrationType: "lambda",
        functionArn,
      },
    ],
  });
}

function contentHashFor(functionArn: string): string {
  return createHash("sha256").update(`${TOOL_ID}:${functionArn}`).digest("hex");
}

// ---------------------------------------------------------------------------
// Lazy singletons
// ---------------------------------------------------------------------------
let registryService: RegistryService | null = null;
function getRegistryService(): RegistryService {
  if (!registryService) {
    const registryId = process.env.REGISTRY_ID;
    if (!registryId) throw new Error("REGISTRY_ID is required");
    registryService = new RegistryService({
      registryId,
      region: process.env.AWS_REGION || "us-east-1",
    });
  }
  return registryService;
}

// ---------------------------------------------------------------------------
// Poll budget helper — derive the maximum time we can spend polling from the
// Lambda's remaining execution time so a CFN response is ALWAYS sent before
// the function dies.  Subtracts a 10 s safety margin and caps at 60 s.
// ---------------------------------------------------------------------------
const SAFETY_MARGIN_MS = 10_000;
const MAX_POLL_BUDGET_MS = 60_000;

export function pollBudgetMs(
  context: Pick<Context, "getRemainingTimeInMillis">,
): number {
  const remaining = context.getRemainingTimeInMillis() - SAFETY_MARGIN_MS;
  return Math.max(0, Math.min(remaining, MAX_POLL_BUDGET_MS));
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------
export const handler: CloudFormationCustomResourceHandler = async (
  event: CloudFormationCustomResourceEvent,
  context: Context,
) => {
  console.log("Event:", JSON.stringify(event));
  try {
    if (event.RequestType === "Delete") {
      // Nothing to clean up — smoke fixtures are left in place.
      await sendCfnResponse(event, context, "SUCCESS", {
        message: "Delete: no-op",
      });
      return;
    }

    const smokeEnabled = process.env.SMOKE_FIXTURES_ENABLED === "true";
    const echoFunctionArn = process.env.SMOKE_ECHO_FUNCTION_ARN;

    if (!smokeEnabled) {
      console.log("SMOKE_FIXTURES_ENABLED is not true — skipping.");
      await sendCfnResponse(event, context, "SUCCESS", {
        message: "Skipped: smoke fixtures disabled",
      });
      return;
    }

    if (!echoFunctionArn) {
      throw new Error(
        "SMOKE_ECHO_FUNCTION_ARN environment variable is required",
      );
    }

    const contentHash = contentHashFor(echoFunctionArn);
    const registryResult = await upsertRegistryRecord(
      context,
      echoFunctionArn,
      contentHash,
    );

    await sendCfnResponse(event, context, "SUCCESS", {
      toolId: TOOL_ID,
      contentHash,
      registryStatus: registryResult.status,
      registryRecordId: registryResult.recordId,
    });
  } catch (err) {
    console.error("Seed smoke echo tool failed:", err);
    await sendCfnResponse(event, context, "FAILED", {
      error: String(err),
    });
  }
};

// ---------------------------------------------------------------------------
// Registry record upsert + submit for approval
// ---------------------------------------------------------------------------
interface RegistryResult {
  recordId: string;
  status: string;
}

async function upsertRegistryRecord(
  context: Context,
  functionArn: string,
  contentHash: string,
): Promise<RegistryResult> {
  const svc = getRegistryService();

  // Idempotent: find existing record by name so re-runs don't create
  // duplicates. listResourceSummaries returns all CUSTOM records with
  // recordId/name/status — sufficient for the name filter.
  let existing: ExistingRecord | undefined;
  try {
    const summaries = await svc.listResourceSummaries();
    const match = summaries.find((s: { name?: string }) => s.name === TOOL_ID);
    if (match?.recordId) {
      existing = { recordId: match.recordId, status: match.status ?? "" };
    }
  } catch (err) {
    console.warn(
      "Registry list lookup failed (will try getResource fallback):",
      err,
    );
  }

  // Fallback: try direct getResource (works when the recordId IS the name).
  if (!existing) {
    try {
      const record = await svc.getResource("tool", TOOL_ID);
      if (record) {
        existing = {
          recordId: record.recordId,
          status: record.status,
          customDescriptorContent: record.customDescriptorContent,
          loaded: true,
        };
      }
    } catch (err) {
      console.warn(
        "Registry getResource fallback failed (will try create):",
        err,
      );
    }
  }

  if (existing) {
    return adoptExistingRecord(svc, existing, functionArn, contentHash);
  }

  const created = await svc.createResource("tool", TOOL_ID, {
    name: TOOL_ID,
    description: SEED_DESCRIPTION,
    customMetadata: buildMetadata(functionArn, contentHash),
  });

  console.log(
    `Registry record created: recordId=${created.recordId}, status=${created.status}`,
  );

  // Poll until the record leaves CREATING — submitForApproval on a
  // CREATING record throws ConflictException.
  const stableStatus = await waitForRecordReady(
    svc,
    created.recordId,
    pollBudgetMs(context),
  );
  if (stableStatus === "CREATING") {
    console.warn(
      `Registry record ${created.recordId} still CREATING after timeout — leaving as DRAFT.`,
    );
    return { recordId: created.recordId, status: "CREATING" };
  }

  try {
    const approved = await svc.submitForApproval(created.recordId);
    console.log(
      `Registry record submitted for approval: status=${approved.status}`,
    );
    const status = approved.status ?? "PENDING_APPROVAL";
    logApprovalNeeded(status);
    return { recordId: approved.recordId, status };
  } catch (err) {
    console.warn("submitForApproval failed (non-fatal):", err);
    return {
      recordId: created.recordId,
      status: stableStatus ?? created.status ?? "DRAFT",
    };
  }
}

interface ExistingRecord {
  recordId: string;
  status: string;
  /** Present when the full record (not just a list summary) was loaded. */
  customDescriptorContent?: string;
  loaded?: boolean;
}

/**
 * One line telling the operator what to do when the record is waiting for
 * approval. The seeder never approves its own record (an environment
 * without registry autoApproval needs an admin decision, once).
 */
function logApprovalNeeded(status: string): void {
  if (status === "PENDING_APPROVAL") {
    console.log(
      `ACTION REQUIRED: registry record ${TOOL_ID} is PENDING_APPROVAL. An admin must approve ${TOOL_ID} once per environment (this seeder does not self-approve); the deployed smoke test-tool check fails until then.`,
    );
  }
}

/** True only when the record carries this seeder's fixture marker. */
function isOwnedFixture(customDescriptorContent: string | undefined): boolean {
  if (!customDescriptorContent) return false;
  try {
    const meta = JSON.parse(customDescriptorContent) as Record<string, unknown>;
    return meta[FIXTURE_MARKER_KEY] === FIXTURE_MARKER_VALUE;
  } catch {
    // Unparseable metadata cannot carry the marker: not ours.
    return false;
  }
}

function storedContentHash(
  customDescriptorContent: string | undefined,
): string | undefined {
  if (!customDescriptorContent) return undefined;
  try {
    const meta = JSON.parse(customDescriptorContent) as Record<string, unknown>;
    return typeof meta.contentHash === "string" ? meta.contentHash : undefined;
  } catch {
    // Unparseable metadata has no stored hash.
    return undefined;
  }
}

/**
 * Adopt or update an existing record named TOOL_ID — but only one this
 * seeder created. A record with the same name that lacks the fixture marker
 * belongs to someone else; log and skip rather than touch it.
 */
async function adoptExistingRecord(
  svc: RegistryService,
  existing: ExistingRecord,
  functionArn: string,
  contentHash: string,
): Promise<RegistryResult> {
  console.log(
    `Registry record for ${TOOL_ID} already exists (recordId=${existing.recordId}, status=${existing.status}).`,
  );

  // List summaries carry no descriptor content: load the record to read
  // the marker. A record that cannot be loaded cannot be proven ours.
  let content = existing.customDescriptorContent;
  let status = existing.status;
  if (!existing.loaded) {
    try {
      const record = await svc.getResource("tool", existing.recordId);
      content = record?.customDescriptorContent;
      status = record?.status ?? status;
    } catch (err) {
      console.warn(
        `Cannot load existing record ${existing.recordId} to verify the fixture marker; skipping:`,
        err,
      );
      return { recordId: existing.recordId, status: SKIPPED_FOREIGN };
    }
  }

  if (!isOwnedFixture(content)) {
    console.warn(
      `Registry record ${existing.recordId} is named ${TOOL_ID} but lacks the ${FIXTURE_MARKER_KEY}=${FIXTURE_MARKER_VALUE} marker; it was not created by this seeder. Leaving it untouched. Rename or delete it to let the seeder manage ${TOOL_ID}.`,
    );
    return { recordId: existing.recordId, status: SKIPPED_FOREIGN };
  }

  // Own record whose binding changed (e.g. the echo function ARN moved):
  // rewrite the metadata. An edit demotes an APPROVED record to DRAFT, so
  // fall through to the resubmit below.
  if (storedContentHash(content) !== contentHash) {
    console.log("Own record is out of date; updating its metadata...");
    const updated = await svc.updateResource("tool", existing.recordId, {
      description: SEED_DESCRIPTION,
      customMetadata: buildMetadata(functionArn, contentHash),
    });
    status = updated.status ?? status;
  }

  if (status === "APPROVED") {
    return { recordId: existing.recordId, status };
  }
  if (status === "DRAFT") {
    console.log("Submitting existing DRAFT record for approval...");
    try {
      const approved = await svc.submitForApproval(existing.recordId);
      const next = approved.status ?? "PENDING_APPROVAL";
      logApprovalNeeded(next);
      return { recordId: approved.recordId, status: next };
    } catch (err) {
      console.warn("submitForApproval on existing DRAFT failed:", err);
      return { recordId: existing.recordId, status };
    }
  }
  // PENDING_APPROVAL, CREATING, or other — leave as-is.
  logApprovalNeeded(status);
  return { recordId: existing.recordId, status: status || "unknown" };
}

/**
 * Poll the registry record until it leaves CREATING state (bounded with
 * exponential backoff). Returns the settled status or "CREATING" on timeout.
 */
async function waitForRecordReady(
  svc: RegistryService,
  recordId: string,
  maxWaitMs: number,
): Promise<string> {
  const start = Date.now();
  let delayMs = 1000;
  while (Date.now() - start < maxWaitMs) {
    try {
      const record = await svc.getResource("tool", recordId);
      if (record && record.status !== "CREATING") {
        return record.status;
      }
    } catch (err) {
      console.warn("waitForRecordReady: poll error (retrying):", err);
    }
    await new Promise((r) => setTimeout(r, delayMs));
    delayMs = Math.min(delayMs * 2, 8000);
  }
  return "CREATING";
}

// ---------------------------------------------------------------------------
// CloudFormation Custom Resource response helper
// ---------------------------------------------------------------------------
async function sendCfnResponse(
  event: CloudFormationCustomResourceEvent,
  context: Context,
  status: "SUCCESS" | "FAILED",
  data: Record<string, string>,
): Promise<void> {
  const body = JSON.stringify({
    Status: status,
    Reason: data.error ?? `See CloudWatch Log Stream: ${context.logStreamName}`,
    PhysicalResourceId:
      event.RequestType === "Create" ? TOOL_ID : event.PhysicalResourceId,
    StackId: event.StackId,
    RequestId: event.RequestId,
    LogicalResourceId: event.LogicalResourceId,
    Data: data,
  });

  const parsedUrl = url.parse(event.ResponseURL);
  const options: https.RequestOptions = {
    hostname: parsedUrl.hostname,
    port: 443,
    path: parsedUrl.path,
    method: "PUT",
    headers: {
      "Content-Type": "",
      "Content-Length": Buffer.byteLength(body),
    },
  };

  return new Promise((resolve, reject) => {
    const req = https.request(options, () => resolve());
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

// ---------------------------------------------------------------------------
// Test-only reset
// ---------------------------------------------------------------------------
export function _resetSeedSmokeEchoTool(): void {
  registryService = null;
}

export {
  TOOL_ID,
  ORG_ID,
  FIXTURE_MARKER_KEY,
  FIXTURE_MARKER_VALUE,
  SKIPPED_FOREIGN,
  INPUT_SCHEMA,
  SAFETY_MARGIN_MS,
  MAX_POLL_BUDGET_MS,
};
