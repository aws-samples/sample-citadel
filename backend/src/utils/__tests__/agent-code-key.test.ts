/**
 * Tests for agent-code-key.ts — CIT-254 SH-4, CIT-750.
 *
 * Table-driven vectors for resolveRecordScopedAgentCodeKey: valid filenames,
 * path traversal, control chars, percent-encoding tricks, leading/trailing
 * slashes, empty inputs. The code binding helpers follow.
 */

import {
  resolveRecordScopedAgentCodeKey,
  AgentCodeKeyError,
  agentCodeBindingFromFields,
  readAgentCodeBinding,
  sha256Hex,
} from "../agent-code-key";
import * as agentCodeKey from "../agent-code-key";

// ---------------------------------------------------------------------------
// resolveRecordScopedAgentCodeKey
// ---------------------------------------------------------------------------

describe("resolveRecordScopedAgentCodeKey", () => {
  const RECORD_ID = "rec-abc-123";

  // ---------------------------------------------------------------------------
  // Accepts
  // ---------------------------------------------------------------------------

  const accepts: Array<{
    label: string;
    recordId: string;
    filename?: string;
    expectedScoped: string;
    expectedBasename: string;
  }> = [
    {
      label: "simple Python file",
      recordId: RECORD_ID,
      filename: "my_agent.py",
      expectedScoped: `agents/${RECORD_ID}/my_agent.py`,
      expectedBasename: "my_agent.py",
    },
    {
      label: "subdirectory/file extracts basename only",
      recordId: RECORD_ID,
      filename: "arbiter-agent/arbiter_agent.py",
      expectedScoped: `agents/${RECORD_ID}/arbiter_agent.py`,
      expectedBasename: "arbiter_agent.py",
    },
    {
      label: "versioned file",
      recordId: RECORD_ID,
      filename: "my_agent_v1.py",
      expectedScoped: `agents/${RECORD_ID}/my_agent_v1.py`,
      expectedBasename: "my_agent_v1.py",
    },
    {
      label: "undefined filename defaults to recordId.py",
      recordId: RECORD_ID,
      filename: undefined,
      expectedScoped: `agents/${RECORD_ID}/${RECORD_ID}.py`,
      expectedBasename: `${RECORD_ID}.py`,
    },
    {
      label: "empty string filename defaults to recordId.py",
      recordId: RECORD_ID,
      filename: "",
      expectedScoped: `agents/${RECORD_ID}/${RECORD_ID}.py`,
      expectedBasename: `${RECORD_ID}.py`,
    },
  ];

  it.each(accepts)(
    "accepts: $label",
    ({ recordId, filename, expectedScoped, expectedBasename }) => {
      const result = resolveRecordScopedAgentCodeKey(recordId, filename);
      expect(result.scopedKey).toBe(expectedScoped);
      expect(result.basename).toBe(expectedBasename);
    },
  );

  // ---------------------------------------------------------------------------
  // Rejects — traversal and control chars
  // ---------------------------------------------------------------------------

  const rejections: Array<{
    label: string;
    recordId: string;
    filename: string;
  }> = [
    {
      label: "path traversal ../../etc/passwd",
      recordId: RECORD_ID,
      filename: "../../etc/passwd",
    },
    {
      label: "path traversal ../tools/secret.py",
      recordId: RECORD_ID,
      filename: "../tools/secret.py",
    },
    {
      label: "leading slash",
      recordId: RECORD_ID,
      filename: "/etc/passwd",
    },
    {
      label: "double slash",
      recordId: RECORD_ID,
      filename: "foo//bar.py",
    },
    {
      label: "trailing slash",
      recordId: RECORD_ID,
      filename: "my_agent/",
    },
    {
      label: "control character (null byte)",
      recordId: RECORD_ID,
      filename: "my_agent\x00.py",
    },
    {
      label: "percent-encoded traversal",
      recordId: RECORD_ID,
      filename: "%2e%2e/tools/secret.py",
    },
    {
      label: "percent-encoded null",
      recordId: RECORD_ID,
      filename: "agent%00.py",
    },
  ];

  it.each(rejections)("rejects: $label", ({ recordId, filename }) => {
    expect(() => resolveRecordScopedAgentCodeKey(recordId, filename)).toThrow(
      AgentCodeKeyError,
    );
  });

  // ---------------------------------------------------------------------------
  // Rejects — recordId validation
  // ---------------------------------------------------------------------------

  it("rejects empty recordId", () => {
    expect(() => resolveRecordScopedAgentCodeKey("", "file.py")).toThrow(
      AgentCodeKeyError,
    );
  });

  it("rejects recordId with path traversal", () => {
    expect(() =>
      resolveRecordScopedAgentCodeKey("../other", "file.py"),
    ).toThrow(AgentCodeKeyError);
  });

  it("rejects recordId with slash", () => {
    expect(() =>
      resolveRecordScopedAgentCodeKey("other/sub", "file.py"),
    ).toThrow(AgentCodeKeyError);
  });

  it("rejects recordId with control characters", () => {
    expect(() =>
      resolveRecordScopedAgentCodeKey("rec\x00id", "file.py"),
    ).toThrow(AgentCodeKeyError);
  });

  // ---------------------------------------------------------------------------
  // Sibling-record isolation
  // ---------------------------------------------------------------------------

  it("sibling-record filename is stripped to basename and scoped to caller's record", () => {
    // If config.filename is "other-record/agent.py", the basename "agent.py"
    // is extracted and scoped under the calling record's prefix.
    const result = resolveRecordScopedAgentCodeKey(
      "my-record",
      "other-record/agent.py",
    );
    expect(result.scopedKey).toBe("agents/my-record/agent.py");
    expect(result.basename).toBe("agent.py");
  });

  // ---------------------------------------------------------------------------
  // Key structure invariants
  // ---------------------------------------------------------------------------

  it("scoped key always starts with agents/{recordId}/", () => {
    const result = resolveRecordScopedAgentCodeKey(RECORD_ID, "file.py");
    expect(result.scopedKey.startsWith(`agents/${RECORD_ID}/`)).toBe(true);
  });

  it("no flat key is derived: the module exposes no legacy-key resolver", () => {
    const result = resolveRecordScopedAgentCodeKey(RECORD_ID, "file.py");
    expect(Object.keys(result).sort()).toEqual(["basename", "scopedKey"]);
    expect(Object.keys(agentCodeKey)).not.toContain("resolveAgentCodeKey");
    expect(Object.keys(agentCodeKey)).not.toContain(
      "emitLegacyAgentKeyFallback",
    );
  });
});

// ---------------------------------------------------------------------------
// CIT-625, CIT-750: a record names its code with a key and a digest
// ---------------------------------------------------------------------------

describe("readAgentCodeBinding", () => {
  const SHA = "a".repeat(64);
  const read = (meta: unknown) =>
    readAgentCodeBinding(
      typeof meta === "string" ? meta : JSON.stringify(meta),
    );

  test("a record with codeKey and codeSha256 has a binding", () => {
    expect(read({ codeSha256: SHA, codeKey: "agents/r/a.py" })).toEqual({
      codeSha256: SHA,
      codeKey: "agents/r/a.py",
    });
  });

  test("the digest is lower-cased for comparison", () => {
    expect(
      read({ codeSha256: SHA.toUpperCase(), codeKey: "agents/r/a.py" })
        ?.codeSha256,
    ).toBe(SHA);
  });

  test.each([
    ["digest alone", { codeSha256: SHA }],
    ["key alone", { codeKey: "agents/r/a.py" }],
    ["neither", { orgId: "org-a", config: {} }],
    ["null fields", { codeSha256: null, codeKey: null }],
    ["empty digest", { codeSha256: "", codeKey: "agents/r/a.py" }],
    ["empty key", { codeSha256: SHA, codeKey: "" }],
    ["non-string digest", { codeSha256: 12345, codeKey: "agents/r/a.py" }],
    ["non-string key", { codeSha256: SHA, codeKey: { k: 1 } }],
  ])("%s is no binding", (_label, meta) => {
    expect(read(meta)).toBeUndefined();
  });

  test.each([undefined, null, "", "not json", "[]", "7", '"x"'])(
    "unusable metadata %j is no binding",
    (raw) => {
      expect(
        readAgentCodeBinding(raw as string | undefined | null),
      ).toBeUndefined();
    },
  );
});

describe("agentCodeBindingFromFields", () => {
  const SHA = "b".repeat(64);

  test("reads the pair from a cache row", () => {
    expect(
      agentCodeBindingFromFields({
        agentId: "r",
        codeKey: "agents/r/a.py",
        codeSha256: SHA,
      }),
    ).toEqual({ codeKey: "agents/r/a.py", codeSha256: SHA });
  });

  test.each([undefined, null, "x", 7, [], {}, { codeKey: "k" }])(
    "%j is no binding",
    (fields) => {
      expect(agentCodeBindingFromFields(fields)).toBeUndefined();
    },
  );
});

describe("sha256Hex", () => {
  test("matches the known digest of the empty string", () => {
    expect(sha256Hex("")).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
  });

  test("hashes a string and its UTF-8 bytes identically", () => {
    const text = "café ☕";
    expect(sha256Hex(text)).toBe(sha256Hex(Buffer.from(text, "utf-8")));
  });
});
