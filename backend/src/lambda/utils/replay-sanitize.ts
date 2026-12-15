/**
 * Replay-package sanitisation pipeline (CIT-026 design §1c/§1d).
 *
 * `sanitizeBundle` deep-walks the assembled replay bundle and redacts PII
 * (redact-pii.ts) then secrets (secret-patterns.ts) from every STRING
 * value at every nesting depth — objects, arrays, and JSON-encoded-string
 * fields (parse -> redact -> reserialize, when a field parses as JSON).
 * Object/array KEYS are left intact — they carry schema meaning, not
 * payload.
 *
 * `assertBundleSecretFree` is the FAIL-CLOSED gate: it independently
 * re-serializes and re-scans the WHOLE bundle (never trusting
 * sanitizeBundle's return value alone) and THROWS ReplaySecretLeakError on
 * any hit. Callers (replay-package-handler.ts) MUST catch this and refuse
 * to write to S3 or return a presigned URL — publication is impossible on
 * a hit. This is deliberately a second, independent scan: if a caller
 * calls the gate directly on an unsanitized bundle, it still catches the
 * leak (see replay-gate.test.ts leg (a)); if redaction itself regresses to
 * a no-op, the gate still throws (leg (b), the mutation-kill proof) because
 * it re-scans the actual serialized output rather than assuming
 * sanitizeBundle succeeded.
 */
import { redactPII } from "../../utils/redact-pii";
import { redactSecrets, scanForSecrets } from "../../utils/secret-patterns";
import {
  MAX_REDACT_DEPTH,
  redactJsonEncodedString,
} from "../../utils/redact-json-string";

/** Thrown by assertBundleSecretFree when the serialized bundle still
 * contains a secret-pattern match after sanitisation. Callers must treat
 * this as fail-closed: no S3 write, no presigned URL, ever. */
export class ReplaySecretLeakError extends Error {
  public readonly patternIds: string[];

  constructor(patternIds: string[]) {
    super(
      `Replay package failed the secret-free gate — ${patternIds.length} pattern(s) fired: ${patternIds.join(", ")}`,
    );
    this.name = "ReplaySecretLeakError";
    this.patternIds = patternIds;
  }
}

/** Redacts PII then secrets from a single string. Order mirrors
 * redact-pii.ts's own internal ordering discipline (most-specific /
 * prefix-anchored patterns first) — PII first, then the broader secret
 * pattern set, so a value matching both (unlikely but possible) redacts
 * cleanly either way. */
function redactString(value: string): string {
  return redactSecrets(redactPII(value));
}

/** Marker for a JSON-encoded string that cannot be sanitised safely: wrapped
 * deeper than the unwrap bound, or one the walker failed on. Fail closed. */
const JSON_STRING_MARKER = "[REDACTED:json-string]";

/**
 * Sanitises the object or array found inside a JSON-encoded string field.
 * Its strings are redacted by `sanitizeAt`. The result is then scanned the
 * way `assertBundleSecretFree` scans an object field: the gate sees an
 * encoded string only in its escaped form (`\"password\":\"...`), where the
 * assignment pattern cannot fire, so a secret that only a key-anchored
 * pattern recognises (`{"password":"hunter2abc"}`) would pass through. A hit
 * replaces the whole encoded string with the marker.
 */
function sanitizeEncodedContainer(container: object, depth: number): unknown {
  const sanitised = sanitizeAt(container, depth);
  return scanForSecrets(JSON.stringify(sanitised)).length > 0
    ? JSON_STRING_MARKER
    : sanitised;
}

/**
 * Deep-walks `node`, redacting every string value (including
 * JSON-encoded-string fields, recursively, single- or multi-encoded up to
 * the shared unwrap bound) at every depth. Object/array keys are never
 * modified. Input nested deeper than MAX_REDACT_DEPTH, or a value that
 * raises while being walked, is replaced with a marker (fail closed).
 * Deterministic and idempotent: sanitizeBundle(sanitizeBundle(x)) deep-equals
 * sanitizeBundle(x), because redactString/redactPII/redactSecrets are each
 * individually idempotent by their `[REDACTED:<type>]` sentinel convention.
 */
export function sanitizeBundle(node: unknown): unknown {
  try {
    return sanitizeAt(node, 0);
  } catch {
    return JSON_STRING_MARKER;
  }
}

function sanitizeAt(node: unknown, depth: number): unknown {
  if (typeof node === "string") {
    // JSON-encoded-string field: parse, redact recursively, reserialize —
    // preserves the field's JSON-string shape for downstream consumers
    // that expect to JSON.parse() it again.
    return (
      redactJsonEncodedString(
        node,
        depth,
        sanitizeEncodedContainer,
        JSON_STRING_MARKER,
      ) ?? redactString(node)
    );
  }

  if (node !== null && typeof node === "object") {
    if (depth > MAX_REDACT_DEPTH) return JSON_STRING_MARKER;
    if (Array.isArray(node)) {
      return node.map((item) => sanitizeAt(item, depth + 1));
    }
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(
      node as Record<string, unknown>,
    )) {
      out[key] = sanitizeAt(value, depth + 1);
    }
    return out;
  }

  // number | boolean | null | undefined — pass through unchanged.
  return node;
}

/**
 * FAIL-CLOSED gate. Serializes the whole bundle and re-scans it for any
 * secret pattern. Throws ReplaySecretLeakError on any hit; the caller must
 * treat that as "do not publish" (no S3 write, no presigned URL — see
 * replay-package-handler.ts). Never mutates or redacts — this function's
 * only job is to detect and refuse, not to fix.
 */
export function assertBundleSecretFree(bundle: unknown): void {
  const serialized = JSON.stringify(bundle);
  const hits = scanForSecrets(serialized);
  if (hits.length > 0) {
    throw new ReplaySecretLeakError(hits);
  }
}
