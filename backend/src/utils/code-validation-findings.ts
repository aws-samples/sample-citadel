/**
 * The code validator's findings on an agent record (CIT-833, decision B).
 *
 * A Code-tab save runs the validator and writes its result into the record's
 * custom metadata as `codeValidation`, together with the SHA-256 of the code
 * it checked. The approval page reads it back. The result is advice: nothing
 * here refuses a save or an approval.
 *
 * Binding: a result counts only while `codeValidation.codeSha256` equals the
 * record's own `codeSha256`. Any other writer of the code (a later save, the
 * fabricator, an owner script) changes the record's digest, which turns an old
 * result into STALE without touching it. A later save writes a new result in
 * the same metadata write that stamps the new digest.
 *
 * Text: a finding comes from the validator's message about code that its
 * author wrote, so it can carry any character. It is stored and returned as
 * plain text, stripped of control, line-break and bidirectional-override
 * characters and capped in length and number. The approval page renders it
 * as a text node.
 */

export const CODE_VALIDATION_MAX_FINDINGS = 10;
export const CODE_VALIDATION_MAX_FINDING_LENGTH = 300;

/** What the validator Lambda (or the lack of one) answered. */
export type CodeValidatorStatus = "passed" | "findings" | "unchecked";

export interface CodeValidatorResult {
  status: CodeValidatorStatus;
  findings: string[];
}

/** The shape written into the record's custom metadata. */
export interface StoredCodeValidation {
  codeSha256: string;
  status: CodeValidatorStatus;
  findings: string[];
  checkedAt: string;
}

export type CodeValidationState =
  "PASSED" | "FINDINGS" | "NOT_CHECKED" | "STALE";

/** What the approval queue returns for an agent record. */
export interface CodeValidationView {
  state: CodeValidationState;
  findings: string[];
  checkedAt: string | null;
}

export const UNREADABLE_FINDING =
  "The validator refused this code, but its message could not be shown.";

// C0 and C1 controls, line and paragraph separators, zero-width characters,
// the bidirectional embedding / override / isolate marks and the BOM.
const UNSAFE_CHARS =
  // eslint-disable-next-line no-control-regex -- the control characters are the point
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;

function cleanOne(raw: string): string {
  // eslint-disable-next-line no-control-regex -- line breaks and tabs become one space
  const spaced = raw.replace(/[\n\r\t\u2028\u2029\u000b\u000c]+/g, " ");
  const stripped = spaced.replace(UNSAFE_CHARS, "");
  const collapsed = stripped.replace(/ {2,}/g, " ").trim();
  if (collapsed.length <= CODE_VALIDATION_MAX_FINDING_LENGTH) return collapsed;
  return (
    collapsed.slice(0, CODE_VALIDATION_MAX_FINDING_LENGTH - 1).trimEnd() + "…"
  );
}

/** Plain-text, bounded copy of a list of findings. Never throws. */
export function sanitiseFindings(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const cleaned = cleanOne(item);
    if (cleaned) out.push(cleaned);
    if (out.length >= CODE_VALIDATION_MAX_FINDINGS) break;
  }
  return out;
}

/** The value to store for code with digest `codeSha256`. */
export function buildStoredCodeValidation(
  codeSha256: string,
  result: CodeValidatorResult,
  now: Date = new Date(),
): StoredCodeValidation {
  let findings: string[] = [];
  if (result.status === "findings") {
    findings = sanitiseFindings(result.findings);
    if (findings.length === 0) findings = [UNREADABLE_FINDING];
  }
  return {
    codeSha256,
    status: result.status,
    findings,
    checkedAt: now.toISOString(),
  };
}

/** True when two stored results say the same thing (time of check ignored). */
export function sameCodeValidation(
  a: unknown,
  b: StoredCodeValidation,
): boolean {
  if (typeof a !== "object" || a === null) return false;
  const x = a as Record<string, unknown>;
  return (
    x.codeSha256 === b.codeSha256 &&
    x.status === b.status &&
    JSON.stringify(x.findings) === JSON.stringify(b.findings)
  );
}

const NOT_CHECKED: CodeValidationView = {
  state: "NOT_CHECKED",
  findings: [],
  checkedAt: null,
};

/**
 * Reads a record's custom metadata (already parsed) and says what the
 * approval page shows about its code.
 */
export function describeCodeValidation(meta: unknown): CodeValidationView {
  if (typeof meta !== "object" || meta === null || Array.isArray(meta)) {
    return { ...NOT_CHECKED };
  }
  const m = meta as Record<string, unknown>;
  const recordDigest = typeof m.codeSha256 === "string" ? m.codeSha256 : "";
  const stored = m.codeValidation;
  if (!recordDigest || typeof stored !== "object" || stored === null) {
    return { ...NOT_CHECKED };
  }
  const s = stored as Record<string, unknown>;
  const checkedAt = typeof s.checkedAt === "string" ? s.checkedAt : null;

  if (s.status !== "passed" && s.status !== "findings") {
    return { ...NOT_CHECKED };
  }
  if (s.codeSha256 !== recordDigest) {
    return { state: "STALE", findings: [], checkedAt };
  }
  if (s.status === "passed") {
    return { state: "PASSED", findings: [], checkedAt };
  }
  const findings = sanitiseFindings(s.findings);
  if (findings.length === 0) return { ...NOT_CHECKED };
  return { state: "FINDINGS", findings, checkedAt };
}
