/**
 * CIT-833: the validator's findings, as stored on an agent record and as the
 * approval page reads them. A finding belongs to one SHA-256; a different
 * digest on the record makes it stale, and a finding is plain text.
 */
import {
  CODE_VALIDATION_MAX_FINDINGS,
  CODE_VALIDATION_MAX_FINDING_LENGTH,
  buildStoredCodeValidation,
  describeCodeValidation,
  sanitiseFindings,
} from "../code-validation-findings";

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);
const NOW = new Date("2026-12-16T12:00:00.000Z");

describe("sanitiseFindings", () => {
  it("keeps ordinary text unchanged", () => {
    expect(sanitiseFindings(["import of 'subprocess' is not allowed"])).toEqual(
      ["import of 'subprocess' is not allowed"],
    );
  });

  it("drops anything that is not a string and empty strings", () => {
    expect(sanitiseFindings(["ok", 5, null, { a: 1 }, "   ", ""])).toEqual([
      "ok",
    ]);
  });

  it("returns an empty list for a value that is not an array", () => {
    expect(sanitiseFindings("text")).toEqual([]);
    expect(sanitiseFindings(undefined)).toEqual([]);
  });

  it("removes control, bidi-override and zero-width characters", () => {
    const hostile = "a\u0000b\u001bc\u202ed\u2066e\u200bf\ufeffg\u2028h";
    expect(sanitiseFindings([hostile])).toEqual(["abcdefg h"]);
  });

  it("collapses line breaks and runs of spaces into single spaces", () => {
    expect(sanitiseFindings(["line one\n\n  line   two\r\nthree"])).toEqual([
      "line one line two three",
    ]);
  });

  it("truncates a long finding to the cap, ending with an ellipsis", () => {
    const out = sanitiseFindings(["x".repeat(5000)]);
    expect(out[0]).toHaveLength(CODE_VALIDATION_MAX_FINDING_LENGTH);
    expect(out[0].endsWith("…")).toBe(true);
  });

  it("keeps at most the cap of findings", () => {
    const many = Array.from({ length: 50 }, (_, i) => `finding ${i}`);
    expect(sanitiseFindings(many)).toHaveLength(CODE_VALIDATION_MAX_FINDINGS);
  });

  it("leaves markup characters as text (the page renders text only)", () => {
    expect(sanitiseFindings(["<img src=x onerror=alert(1)>"])).toEqual([
      "<img src=x onerror=alert(1)>",
    ]);
  });
});

describe("buildStoredCodeValidation", () => {
  it("binds a pass to the digest of the code that was checked", () => {
    expect(
      buildStoredCodeValidation(SHA_A, { status: "passed", findings: [] }, NOW),
    ).toEqual({
      codeSha256: SHA_A,
      status: "passed",
      findings: [],
      checkedAt: "2026-12-16T12:00:00.000Z",
    });
  });

  it("binds findings to the digest and sanitises them", () => {
    const stored = buildStoredCodeValidation(
      SHA_A,
      { status: "findings", findings: ["bad\u202e import"] },
      NOW,
    );
    expect(stored).toMatchObject({
      codeSha256: SHA_A,
      status: "findings",
      findings: ["bad import"],
    });
  });

  it("keeps a placeholder finding when the validator's text is unreadable", () => {
    const stored = buildStoredCodeValidation(
      SHA_A,
      { status: "findings", findings: ["\u0000\u202e"] },
      NOW,
    );
    expect(stored.status).toBe("findings");
    expect(stored.findings).toHaveLength(1);
  });

  it("records unchecked with no findings", () => {
    expect(
      buildStoredCodeValidation(
        SHA_A,
        { status: "unchecked", findings: ["x"] },
        NOW,
      ),
    ).toMatchObject({ status: "unchecked", findings: [] });
  });
});

describe("describeCodeValidation", () => {
  const stored = (status: string, sha = SHA_A, findings: string[] = []) => ({
    codeSha256: SHA_A,
    codeValidation: {
      codeSha256: sha,
      status,
      findings,
      checkedAt: NOW.toISOString(),
    },
  });

  it("is NOT_CHECKED for a record that never recorded a result", () => {
    expect(describeCodeValidation({ codeSha256: SHA_A })).toEqual({
      state: "NOT_CHECKED",
      findings: [],
      checkedAt: null,
    });
  });

  it("is NOT_CHECKED for metadata that is not an object", () => {
    expect(describeCodeValidation(undefined).state).toBe("NOT_CHECKED");
    expect(describeCodeValidation("x").state).toBe("NOT_CHECKED");
    expect(describeCodeValidation(null).state).toBe("NOT_CHECKED");
  });

  it("is NOT_CHECKED for a record with no code digest", () => {
    expect(
      describeCodeValidation({
        codeValidation: {
          codeSha256: SHA_A,
          status: "passed",
          findings: [],
          checkedAt: "t",
        },
      }).state,
    ).toBe("NOT_CHECKED");
  });

  it("is PASSED when the stored digest equals the record's digest", () => {
    expect(describeCodeValidation(stored("passed"))).toEqual({
      state: "PASSED",
      findings: [],
      checkedAt: NOW.toISOString(),
    });
  });

  it("is FINDINGS with the stored text when the digest matches", () => {
    expect(
      describeCodeValidation(stored("findings", SHA_A, ["bad import"])),
    ).toEqual({
      state: "FINDINGS",
      findings: ["bad import"],
      checkedAt: NOW.toISOString(),
    });
  });

  it("is STALE, with no findings shown, when the digest differs", () => {
    expect(
      describeCodeValidation(stored("findings", SHA_B, ["bad import"])),
    ).toEqual({
      state: "STALE",
      findings: [],
      checkedAt: NOW.toISOString(),
    });
  });

  it("is NOT_CHECKED when the stored result is unchecked", () => {
    expect(describeCodeValidation(stored("unchecked")).state).toBe(
      "NOT_CHECKED",
    );
  });

  it("is NOT_CHECKED for a status it does not know", () => {
    expect(describeCodeValidation(stored("approved")).state).toBe(
      "NOT_CHECKED",
    );
  });

  it("sanitises stored findings again on read", () => {
    const out = describeCodeValidation(stored("findings", SHA_A, ["a\u202eb"]));
    expect(out.findings).toEqual(["ab"]);
  });

  it("is NOT_CHECKED when findings is claimed but the list is empty", () => {
    expect(describeCodeValidation(stored("findings", SHA_A, [])).state).toBe(
      "NOT_CHECKED",
    );
  });
});
