/**
 * Agent-code S3 key safety helper.
 *
 * Design: CIT-254 SH-4. Ensures every key is bound within the `agents/`
 * prefix — same traversal / control-char guards as
 * {@link resolveProjectDocumentKey} but scoped to the agent-code bucket.
 *
 * ## Key Shapes
 *
 * Agent code lives at `agents/{recordId}/{basename}` (the scoped key): the
 * fabricator, `updateAgentCode` and the seeder all write it there. The
 * resolver ALWAYS serves the record-scoped key for reads and writes.
 *
 * ## Code binding (CIT-625, CIT-750)
 *
 * A record names its code with two fields in its custom metadata (and on its
 * cache row): `codeKey` (the scoped key) and `codeSha256` (the digest of the
 * object). A read serves a record's code only when it carries BOTH, `codeKey`
 * equals the record's own scoped key, and the object's SHA-256 equals
 * `codeSha256`. A record without both has no code to serve: it fails closed
 * and nothing is read from S3.
 *
 * There is no flat `agents/{basename}` key any more. The basename comes from
 * `config.filename`, which the creator of a record chooses, so reading the
 * flat key would let one tenant read another tenant's pre-scoped object by
 * guessing its file name.
 */

import { createHash } from "crypto";
import { basename as pathBasename } from "path";

// ---------------------------------------------------------------------------
// Error
// ---------------------------------------------------------------------------

export class AgentCodeKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentCodeKeyError";
  }
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const PREFIX = "agents/";

/** Characters that must never appear in a filename (C0/C1 control block). */
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f-\x9f]/;

// ---------------------------------------------------------------------------
// Metric
// ---------------------------------------------------------------------------

/**
 * Emit a `Citadel/AgentCodeKey Refused` CloudWatch EMF metric.
 * Never throws — metrics must never break the caller.
 */
export function emitAgentCodeKeyRefused(site: string): void {
  try {
    console.log(
      JSON.stringify({
        _aws: {
          Timestamp: Date.now(),
          CloudWatchMetrics: [
            {
              Namespace: "Citadel/AgentCodeKey",
              Dimensions: [["Site"]],
              Metrics: [{ Name: "Refused", Unit: "Count" }],
            },
          ],
        },
        Site: site,
        Refused: 1,
      }),
    );
  } catch {
    // metrics must never break the caller
  }
}

// ---------------------------------------------------------------------------
// Code binding (CIT-625, CIT-750)
// ---------------------------------------------------------------------------

/** The code binding of a record: the key of its code and the digest of it. */
export interface AgentCodeBinding {
  /** Value of `codeKey`; must equal the record's own scoped key. */
  codeKey: string;
  /** Value of `codeSha256`, lower-cased. */
  codeSha256: string;
}

/**
 * The binding a pair of raw values forms, or `undefined` when either is
 * missing, empty or not a string: a record that does not name both its code
 * key and its digest has no binding. `fields` is a record's custom metadata or
 * its cache row.
 */
export function agentCodeBindingFromFields(
  fields: unknown,
): AgentCodeBinding | undefined {
  if (typeof fields !== "object" || fields === null || Array.isArray(fields)) {
    return undefined;
  }
  const { codeKey, codeSha256 } = fields as Record<string, unknown>;
  if (typeof codeKey !== "string" || codeKey === "") return undefined;
  if (typeof codeSha256 !== "string" || codeSha256 === "") return undefined;
  return { codeKey, codeSha256: codeSha256.toLowerCase() };
}

/**
 * Read the code binding from a record's `customDescriptorContent` JSON, or
 * `undefined` when the content is absent, not a JSON object, or does not name
 * both `codeKey` and `codeSha256`.
 */
export function readAgentCodeBinding(
  customDescriptorContent: string | undefined | null,
): AgentCodeBinding | undefined {
  if (!customDescriptorContent) return undefined;
  let meta: unknown;
  try {
    meta = JSON.parse(customDescriptorContent);
  } catch {
    return undefined;
  }
  return agentCodeBindingFromFields(meta);
}

/** SHA-256 (hex) of the given bytes or UTF-8 string. */
export function sha256Hex(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Validate and extract the safe basename from a raw filename.
 *
 * @throws {AgentCodeKeyError} on any safety violation.
 */
function safeBasename(raw: string): string {
  // Decode percent-encoded characters.
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    throw new AgentCodeKeyError("filename contains invalid percent-encoding");
  }

  // Control characters
  if (CONTROL_CHAR_RE.test(decoded)) {
    throw new AgentCodeKeyError("filename contains control characters");
  }

  // Path traversal
  if (decoded.includes("..")) {
    throw new AgentCodeKeyError('filename must not contain ".."');
  }

  // Leading slash (absolute path)
  if (decoded.startsWith("/")) {
    throw new AgentCodeKeyError('filename must not start with "/"');
  }

  // Double slashes (ambiguous)
  if (decoded.includes("//")) {
    throw new AgentCodeKeyError('filename must not contain "//"');
  }

  // Trailing slash (directory, not a file)
  if (decoded.endsWith("/")) {
    throw new AgentCodeKeyError('filename must not end with "/"');
  }

  // Ensure the filename is non-empty after decoding
  if (!decoded) {
    throw new AgentCodeKeyError("filename resolves to empty");
  }

  // Extract the terminal basename (last path component).
  // This strips any subdirectory from config.filename so only the bare
  // file lands under the record's prefix. A config.filename like
  // `arbiter-agent/arbiter_agent.py` yields basename `arbiter_agent.py`.
  const bn = pathBasename(decoded);
  if (!bn) {
    throw new AgentCodeKeyError("filename has no basename");
  }

  return bn;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** The record-scoped key of an agent's code object. */
export interface RecordScopedKeys {
  /** `agents/{recordId}/{basename}` — the key for reads and writes. */
  scopedKey: string;
  /** The bare filename component (no directories). */
  basename: string;
}

/**
 * Resolve the record-scoped S3 key of an agent code object:
 * `agents/{recordId}/{basename}`. It is the only key an agent's code is read
 * from or written to.
 *
 * @param recordId - the owning Registry record's id (agentId).
 * @param filename - the filename from the DynamoDB config (may be undefined).
 * @returns the scoped key and the basename.
 * @throws {AgentCodeKeyError} on any safety violation.
 */
export function resolveRecordScopedAgentCodeKey(
  recordId: string,
  filename?: string,
): RecordScopedKeys {
  if (!recordId) throw new AgentCodeKeyError("recordId must be non-empty");

  // Validate recordId — must not contain traversal or dangerous chars.
  if (CONTROL_CHAR_RE.test(recordId)) {
    throw new AgentCodeKeyError("recordId contains control characters");
  }
  if (recordId.includes("..") || recordId.includes("/")) {
    throw new AgentCodeKeyError("recordId must not contain path separators");
  }

  const raw = filename || `${recordId}.py`;
  const bn = safeBasename(raw);

  const scopedKey = `${PREFIX}${recordId}/${bn}`;

  // Belt-and-suspenders
  if (!scopedKey.startsWith(PREFIX)) {
    throw new AgentCodeKeyError(
      "filename normalises outside the agents/ prefix",
    );
  }

  return { scopedKey, basename: bn };
}
