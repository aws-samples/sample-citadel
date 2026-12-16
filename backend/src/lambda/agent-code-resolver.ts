import { summarizeAppSyncEvent } from "../utils/redact-auth";
import {
  S3Client,
  GetObjectCommand,
  PutObjectCommand,
} from "@aws-sdk/client-s3";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import { AppSyncResolverEvent } from "aws-lambda";
import { isAdminFromEvent, hasRoleFromEvent } from "../utils/auth-event";
import { assertRowOrg } from "../utils/row-org-access";
import {
  RegistryService,
  RegistryRecord,
  AgentCustomMetadata,
} from "../services/registry-service";
import { resolveKind } from "../utils/citadel-kind";
import {
  buildStoredCodeValidation,
  sameCodeValidation,
  type CodeValidatorResult,
  type StoredCodeValidation,
} from "../utils/code-validation-findings";
import { validateAgentCode } from "../utils/code-validator-client";
import {
  assertMayWriteRecordById,
  callerMayReadRecordById,
} from "../utils/record-visibility";
import {
  resolveRecordScopedAgentCodeKey,
  AgentCodeKeyError,
  emitAgentCodeKeyRefused,
  agentCodeBindingFromFields,
  readAgentCodeBinding,
  sha256Hex,
} from "../utils/agent-code-key";

const s3Client = new S3Client({});
const dynamoClient = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(dynamoClient);

const AGENT_BUCKET_NAME = process.env.AGENT_BUCKET_NAME!;
const AGENT_CONFIG_TABLE = process.env.AGENT_CONFIG_TABLE!;
const REGION = process.env.AWS_REGION || "us-east-1";

let _registryService: RegistryService | undefined;

/**
 * Lazy RegistryService singleton, mirroring the pattern in
 * app-publish-handler.ts / registry-agent-record-resolver.ts. getResource
 * feeds the org/role gate (finding 1a9181a4); updateResource is used only by
 * updateAgentCode to invalidate an approval when the agent's code changes
 * (see invalidateApprovalForCodeChange).
 */
function getRegistryService(): RegistryService {
  if (!_registryService) {
    const registryId = process.env.REGISTRY_ID;
    if (!registryId) {
      throw new Error(
        "REGISTRY_ID environment variable is required by agent-code-resolver",
      );
    }
    _registryService = new RegistryService({ registryId, region: REGION });
  }
  return _registryService;
}

/**
 * The registry calls the two code-binding writers below make. The Lambda uses
 * its own singleton; the owner-run script backend/scripts/bind-flat-agent-code.ts
 * passes its own client, so it runs the same code as the editor's save.
 */
export type CodeBindingRegistry = Pick<
  RegistryService,
  "getResource" | "updateResource" | "serializeCustomMetadata"
>;

interface GetAgentCodeArgs {
  agentId: string;
}

interface UpdateAgentCodeArgs {
  input: {
    agentId: string;
    code: string;
  };
}

/**
 * Role required to overwrite an agent's executable source. Reusable
 * platform-role check (backend/src/utils/auth-event.ts hasRoleFromEvent) —
 * NOT the app-manifest `access` role map (viewer/editor/owner) used by
 * assertManifestAccess in registry-agent-record-resolver.ts, which does not
 * apply here: agent Registry records (RegistryService.getResource("agent",
 * id) as used by agent-config-resolver.ts) carry a flat `orgId` in their
 * customDescriptorContent, with NO per-record access/ACL map to check a
 * manifest role against. The available role signal is the caller's own
 * platform role (the `cognito:groups` claim — never `custom:role`, CIT-213),
 * whose vocabulary is admin / project manager / architect / developer
 * (README.md "Access Control"). 'architect' is chosen — not 'developer' — because overwriting
 * an agent's Python source is equivalent to deploying code that will run
 * with that agent's scoped credentials and tool bindings (per the finding),
 * the same trust tier already required for comparable agent-lifecycle
 * mutations in this codebase (agent-import-resolver.ts gates import/attest/
 * activate/gateway-publish operations on isAdminFromEvent(event) ||
 * hasRoleFromEvent(event, "architect")). This mirrors the task's owner/
 * editor framing one level down: publish (app-level, provisions billable
 * infra + mints a plaintext key) is owner-reserved; overwriting agent code
 * (agent-level, no infra provisioning) is architect-reserved, the next tier
 * down used elsewhere in this codebase for agent-lifecycle authority.
 */
const REQUIRED_WRITE_ROLE = "architect";

/**
 * Org (and, for the write, role) reconciliation gate shared by both
 * operations below. Loads the agent's Registry record via
 * RegistryService.getResource("agent", agentId) — the SAME lookup
 * agent-config-resolver.ts's getAgentConfigRegistry uses for this resource
 * type — then reuses the shared `assertRowOrg` gate (row-org-access.ts) for org
 * reconciliation, since RegistryService.mapToAgentConfig(record) already
 * projects the record into a `{orgId}`-shaped object assertRowOrg expects.
 * This is NOT the registry-agent-record-resolver.ts assertManifestAccess
 * gate: that helper reads `manifest.access` (a per-app role map) which
 * agent Registry records never populate — using it here would silently
 * treat every non-admin caller as unauthorized (or, if orgId were merged in
 * unsafely, risk misreading the wrong manifest shape). Fails closed on any
 * missing identity, unresolvable caller org, missing/mismatched record,
 * or record with no orgId (assertRowOrg's own fail-closed contract) BEFORE
 * any S3 or DynamoDB call is made. `requiredWriteRole`, when supplied,
 * additionally requires the caller be admin or hold that platform role —
 * checked only after the org gate passes, so a cross-org caller never
 * learns whether they merely lack the right role.
 */
async function assertAgentCodeAccess(
  agentId: string,
  event: unknown,
  requiredWriteRole?: string,
): Promise<RegistryRecord> {
  const record = await getRegistryService().getResource("agent", agentId);
  if (!record) {
    throw new Error(`Access denied: agent ${agentId} not found`);
  }

  const mapped = getRegistryService().mapToAgentConfig(record);
  await assertRowOrg(mapped, event, requiredWriteRole ? "write" : "read");

  if (requiredWriteRole) {
    if (
      !isAdminFromEvent(event) &&
      !hasRoleFromEvent(event, requiredWriteRole)
    ) {
      throw new Error(
        `Access denied: requires ${requiredWriteRole} role to update agent ${agentId}`,
      );
    }
  }

  return record;
}

/**
 * Registry statuses whose approval a code change must invalidate: APPROVED
 * (the code that was reviewed is being replaced) and PENDING_APPROVAL (the
 * approver must not approve code they did not review). DRAFT has no approval
 * to lose; REJECTED and DEPRECATED are not executable-by-approval states.
 */
const APPROVAL_INVALIDATED_BY_CODE_CHANGE = new Set([
  "APPROVED",
  "PENDING_APPROVAL",
]);

/**
 * Convention for content changes to approved registry records (decisions
 * b9910580 / df5c0472; same as agent-config-resolver.ts updateAgentConfigRegistry
 * and tool-config-resolver.ts): the registry treats an UpdateRegistryRecord on
 * a non-DRAFT record as a content edit and returns it to DRAFT, and the
 * resolver does NOT auto-resubmit — the owner must resubmit for approval.
 * Agent code lives in S3, outside the registry record, so a code change is
 * made visible to the registry by writing the record's own custom metadata
 * back with a `codeUpdatedAt` stamp (the stamp guarantees a real content edit).
 *
 * Runs BEFORE the S3 write: if the demotion fails, or the registry still
 * reports the approval as live, the write is refused so approved agents can
 * never run unreviewed code (fail-closed). The converse failure (demoted,
 * then S3 write fails) leaves the old code under a DRAFT record, which is safe.
 */
export async function invalidateApprovalForCodeChange(
  agentId: string,
  record: RegistryRecord,
  registryService: CodeBindingRegistry = getRegistryService(),
): Promise<void> {
  if (!APPROVAL_INVALIDATED_BY_CODE_CHANGE.has(record.status)) {
    return;
  }

  let existingMeta: unknown;
  try {
    existingMeta = JSON.parse(record.customDescriptorContent ?? "");
  } catch {
    existingMeta = undefined;
  }
  if (
    typeof existingMeta !== "object" ||
    existingMeta === null ||
    Array.isArray(existingMeta)
  ) {
    throw new Error(
      `cannot invalidate approval for agent ${agentId}: record metadata is not a JSON object`,
    );
  }

  const updated = await registryService.updateResource("agent", agentId, {
    customMetadata: registryService.serializeCustomMetadata({
      ...(existingMeta as AgentCustomMetadata),
      codeUpdatedAt: new Date().toISOString(),
    }),
  });

  // A settle failure leaves a transitional snapshot (see
  // RegistryRecord.settleFailed); the write itself landed, so only refuse
  // when the registry positively reports the approval is still live.
  if (
    !updated.settleFailed &&
    APPROVAL_INVALIDATED_BY_CODE_CHANGE.has(updated.status)
  ) {
    throw new Error(
      `approval was not invalidated for agent ${agentId} (registry status ${updated.status}); refusing to replace its code`,
    );
  }

  console.info(
    "approval invalidated by content edit",
    JSON.stringify({
      agentId,
      from: record.status,
      to: updated.status,
    }),
  );
}

/**
 * Write `codeKey` and `codeSha256` into the agent record's custom metadata
 * (CIT-625). Re-reads the record so the write merges onto the latest metadata
 * (including the `codeUpdatedAt` stamp invalidateApprovalForCodeChange just
 * wrote). A no-op when the record already carries these exact values.
 *
 * `validation` (CIT-833, decision B) is the code validator's answer for the
 * code whose digest is `codeSha256`. It is written in the SAME metadata
 * write as the digest, as `codeValidation` with that digest, so a result
 * never sits beside a digest it was not computed for. It replaces any earlier
 * result. When the validator could not be reached (`unchecked`) a result that
 * the record already holds for the same digest is kept, since the bytes are
 * the same. Callers that pass no `validation` (the owner script) leave
 * `codeValidation` as it is: a digest change then makes it stale on read.
 */
export async function stampCodeBinding(
  agentId: string,
  codeKey: string,
  codeSha256: string,
  registryService: CodeBindingRegistry = getRegistryService(),
  validation?: CodeValidatorResult,
): Promise<void> {
  const current = await registryService.getResource("agent", agentId);
  if (!current) {
    throw new Error(`cannot stamp code digest: agent ${agentId} not found`);
  }

  let existingMeta: unknown;
  try {
    existingMeta = JSON.parse(current.customDescriptorContent ?? "");
  } catch {
    existingMeta = undefined;
  }
  if (
    typeof existingMeta !== "object" ||
    existingMeta === null ||
    Array.isArray(existingMeta)
  ) {
    throw new Error(
      `cannot stamp code digest for agent ${agentId}: record metadata is not a JSON object`,
    );
  }
  const meta = existingMeta as AgentCustomMetadata & {
    codeValidation?: unknown;
  };
  const bindingUnchanged =
    meta.codeKey === codeKey && meta.codeSha256 === codeSha256;

  let nextValidation: StoredCodeValidation | undefined;
  let validationChanged = false;
  if (validation) {
    const built = buildStoredCodeValidation(codeSha256, validation);
    const held = meta.codeValidation as
      { codeSha256?: unknown; status?: unknown } | undefined;
    if (built.status === "unchecked") {
      const heldForSameCode =
        typeof held === "object" &&
        held !== null &&
        held.codeSha256 === codeSha256 &&
        (held.status === "passed" || held.status === "findings");
      if (heldForSameCode) {
        nextValidation = undefined;
      } else if (held === undefined) {
        nextValidation = built;
      } else {
        nextValidation = built;
        validationChanged = true;
      }
    } else {
      nextValidation = built;
      validationChanged = !sameCodeValidation(held, built);
    }
  }

  if (bindingUnchanged && !validationChanged) {
    return;
  }

  await registryService.updateResource("agent", agentId, {
    customMetadata: registryService.serializeCustomMetadata({
      ...meta,
      codeKey,
      codeSha256,
      ...(nextValidation ? { codeValidation: nextValidation } : {}),
    } as AgentCustomMetadata),
  });
}

export const handler = async (
  event: AppSyncResolverEvent<Partial<GetAgentCodeArgs & UpdateAgentCodeArgs>>,
) => {
  console.log(
    "Agent Code Resolver Event:",
    JSON.stringify(summarizeAppSyncEvent(event)),
  );

  const fieldName = event.info.fieldName;

  try {
    switch (fieldName) {
      case "getAgentCode":
        return await getAgentCode(event.arguments as GetAgentCodeArgs, event);
      case "updateAgentCode":
        return await updateAgentCode(
          event.arguments as UpdateAgentCodeArgs,
          event,
        );
      default:
        throw new Error(`Unknown field: ${fieldName}`);
    }
  } catch (error: unknown) {
    console.error(`Error in ${fieldName}:`, error);
    throw error;
  }
};

/** Placeholder returned when an agent has no code object yet. */
function defaultAgentCode(agentId: string) {
  return {
    agentId,
    code: `# Agent: ${agentId}
# Add your agent code here

def handler(event, context):
    """
    Main handler for the agent.
    
    Args:
        event: The event data passed to the agent
        context: Runtime information
    
    Returns:
        dict: Response from the agent
    """
    pass
`,
    version: null,
    lastModified: null,
  };
}

async function getAgentCode(args: GetAgentCodeArgs, event: unknown) {
  const { agentId } = args;

  // Org gate (finding 1a9181a4) — BEFORE any S3 or DynamoDB access. Reads
  // need org membership and no platform role, then the by-id visibility rule
  // below (CIT-757), as getAgentConfigRegistry's read-side gate does since
  // CIT-738.
  const rec = await assertAgentCodeAccess(agentId, event);

  // Kind guard (mirrors updateAgentCode, CIT-483): apps share the Registry and
  // its recordId namespace with agents, and getResource("agent", ...) accepts
  // both, so an app record id must not resolve to an agent code key. Checked
  // after the org gate so a cross-org caller learns nothing about the
  // record's kind.
  if (resolveKind(rec) !== "agent") {
    throw new Error(`Access denied: agent ${agentId} not found`);
  }

  // By-id visibility (CIT-757, the code twin of CIT-738): the source of a
  // DRAFT or PENDING_APPROVAL agent is hidden from members who are not its
  // creator, an admin, or (for PENDING_APPROVAL) an architect, exactly as the
  // config read hides the record. Same message as the kind guard, so the
  // caller cannot tell a hidden agent from a missing one. The write path
  // (updateAgentCode) keeps its architect role gate and applies the DRAFT rule
  // for writes (CIT-774).
  const mapped = getRegistryService().mapToAgentConfig(rec);
  if (
    !(await callerMayReadRecordById(event, {
      status: mapped.registryStatus ?? undefined,
      orgId: mapped.orgId,
      createdBy: mapped.createdBy,
      orgUnknown: mapped.orgUnknown,
    }))
  ) {
    throw new Error(`Access denied: agent ${agentId} not found`);
  }

  try {
    // Get agent config from DynamoDB to retrieve filename
    const getConfigCommand = new GetCommand({
      TableName: AGENT_CONFIG_TABLE,
      Key: { agentId },
    });

    const configResponse = await docClient.send(getConfigCommand);

    let filename: string | undefined;
    if (configResponse.Item) {
      // Parse config to get filename
      let config = configResponse.Item.config;
      if (typeof config === "string") {
        try {
          config = JSON.parse(config);
        } catch {
          config = {};
        }
      }
      filename = config.filename;
    }

    // Derive record-scoped key (finding C10). The key is bound to the
    // record's own id — a sibling record cannot address this agent's code.
    let keys;
    try {
      keys = resolveRecordScopedAgentCodeKey(agentId, filename);
    } catch (err) {
      if (err instanceof AgentCodeKeyError) {
        emitAgentCodeKeyRefused("getAgentCode");
        throw new Error("Access denied");
      }
      throw err;
    }

    // The record names its code (CIT-625, CIT-750): `codeKey` and `codeSha256`
    // in its registry metadata, or on its config row for a seeded record,
    // which the worker reads. A record that names neither pair has no code to
    // serve. Nothing is read from S3 for it, and in particular not the shared
    // flat key `agents/{basename}`: the basename comes from the creator's
    // `config.filename`, so reading it would hand one tenant another tenant's
    // pre-scoped object.
    const binding =
      readAgentCodeBinding(rec.customDescriptorContent) ??
      agentCodeBindingFromFields(configResponse.Item);
    if (!binding) {
      console.warn(
        JSON.stringify({
          level: "WARN",
          action: "agent_code_unbound",
          agentId,
        }),
      );
      return defaultAgentCode(agentId);
    }

    // Read the record's own key only, and only when the binding names it.
    if (binding.codeKey !== keys.scopedKey) {
      emitAgentCodeKeyRefused("getAgentCode");
      throw new Error("Access denied");
    }
    try {
      const s3Response = await s3Client.send(
        new GetObjectCommand({
          Bucket: AGENT_BUCKET_NAME,
          Key: keys.scopedKey,
        }),
      );
      const bytes = await s3Response.Body?.transformToByteArray();
      if (sha256Hex(bytes ?? new Uint8Array()) !== binding.codeSha256) {
        emitAgentCodeKeyRefused("getAgentCode.digest");
        console.error(
          JSON.stringify({
            level: "ERROR",
            action: "agent_code_digest_mismatch",
            agentId,
            key: keys.scopedKey,
          }),
        );
        throw new Error("Agent code failed its integrity check");
      }
      const code = bytes ? Buffer.from(bytes).toString("utf-8") : "";

      return {
        agentId,
        code: code || "# Agent code not found\n",
        version: s3Response.VersionId,
        lastModified: s3Response.LastModified?.toISOString(),
      };
    } catch (error: unknown) {
      if (error instanceof Error && error.name === "NoSuchKey") {
        // The record's own object is absent: report no code.
        return defaultAgentCode(agentId);
      }
      throw error;
    }
  } catch (error: unknown) {
    // Re-throw AgentCodeKeyError-originated "Access denied" as-is.
    if (error instanceof Error && error.message === "Access denied") {
      throw error;
    }
    console.error("Error getting agent code:", error);
    throw error;
  }
}

async function updateAgentCode(args: UpdateAgentCodeArgs, event: unknown) {
  const { agentId, code } = args.input;

  // Org + role gate (finding 1a9181a4) — BEFORE any S3 or DynamoDB access.
  // The write additionally requires REQUIRED_WRITE_ROLE (or admin): see
  // that constant's comment for why 'architect' was chosen over mere org
  // membership.
  const rec = await assertAgentCodeAccess(agentId, event, REQUIRED_WRITE_ROLE);

  // Kind guard (CIT-483): apps share the Registry and its recordId namespace
  // with agents, and getResource("agent", ...) accepts both. Without this, an
  // architect who has no editor access to an app could send it back to DRAFT
  // through invalidateApprovalForCodeChange below. Checked after the org/role
  // gate so a cross-org caller learns nothing about the record's kind, and
  // reported as not-found like assertAgentCodeAccess does for a missing record.
  if (resolveKind(rec) !== "agent") {
    throw new Error(`Access denied: agent ${agentId} not found`);
  }

  // CIT-774: a write by id follows the by-id read rule (CIT-757) for a DRAFT.
  // Only its creator or an admin may replace the code of another user's DRAFT;
  // anyone else gets the not-found text of getAgentCode and nothing is
  // written. A record that is not DRAFT keeps the architect role gate above.
  const mapped = getRegistryService().mapToAgentConfig(rec);
  await assertMayWriteRecordById(
    event,
    {
      status: mapped.registryStatus ?? undefined,
      orgId: mapped.orgId,
      createdBy: mapped.createdBy,
      orgUnknown: mapped.orgUnknown,
    },
    `Access denied: agent ${agentId} not found`,
  );

  try {
    // Get agent config from DynamoDB to retrieve filename
    const getConfigCommand = new GetCommand({
      TableName: AGENT_CONFIG_TABLE,
      Key: { agentId },
    });

    const configResponse = await docClient.send(getConfigCommand);

    let filename: string | undefined;
    if (configResponse.Item) {
      // Parse config to get filename
      let config = configResponse.Item.config;
      if (typeof config === "string") {
        try {
          config = JSON.parse(config);
        } catch {
          config = {};
        }
      }
      filename = config.filename;
    }

    // Derive record-scoped key (finding C10). Writes ALWAYS go to the
    // scoped key — never the legacy flat key — so new code lands under
    // the record's own prefix.
    let keys;
    try {
      keys = resolveRecordScopedAgentCodeKey(agentId, filename);
    } catch (err) {
      if (err instanceof AgentCodeKeyError) {
        emitAgentCodeKeyRefused("updateAgentCode");
        throw new Error("Access denied");
      }
      throw err;
    }

    // CIT-833 (decision B): run the code validator on the bytes that are about
    // to be written and hashed, and record what it says. The answer is advice
    // for the approver: nothing here refuses the save, and a validator that
    // cannot be reached or that throws is recorded as "not checked".
    let validation: CodeValidatorResult;
    try {
      validation = await validateAgentCode(code);
    } catch (err) {
      console.warn(
        "code validator call threw; recording not checked",
        err instanceof Error ? err.name : "error",
      );
      validation = { status: "unchecked", findings: [] };
    }

    // Replacing the executable source of an approved agent invalidates its
    // approval (returns it to DRAFT) BEFORE the new code lands.
    await invalidateApprovalForCodeChange(agentId, rec);

    // Update code in S3 — always at the scoped key.
    const s3Command = new PutObjectCommand({
      Bucket: AGENT_BUCKET_NAME,
      Key: keys.scopedKey,
      Body: code,
      ContentType: "text/x-python",
    });

    const s3Response = await s3Client.send(s3Command);

    // CIT-625: re-stamp codeKey/codeSha256 for the code just written, so the
    // worker's digest check runs against it (and a legacy record becomes
    // bound). Runs after the write: a failure here leaves a DRAFT record whose
    // digest does not match, which readers refuse until the update is retried.
    await stampCodeBinding(
      agentId,
      keys.scopedKey,
      sha256Hex(code),
      getRegistryService(),
      validation,
    );

    return {
      agentId,
      code,
      version: s3Response.VersionId,
      lastModified: new Date().toISOString(),
    };
  } catch (error: unknown) {
    // Re-throw AgentCodeKeyError-originated "Access denied" as-is.
    if (error instanceof Error && error.message === "Access denied") {
      throw error;
    }
    console.error("Error updating agent code:", error);
    throw new Error(
      `Failed to update agent code: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
