/**
 * Validation of the approval policy admin input (CIT-031).
 *
 * The worker's evaluator (arbiter/governance/approval_policy.py,
 * `parse_policy`) silently DROPS a row it cannot parse, so a row the admin API
 * accepted but the worker rejects would be a policy that looks configured and
 * does nothing. Every rule here is at least as strict as the Python parser;
 * the "worker parity" block pins the shared limits.
 */
import {
  APPROVAL_POLICY_LIMITS,
  isStoredPolicyValid,
  validateApprovalPolicyInput,
  validatePolicyId,
} from "../approval-policy-validation";

const base = () => ({
  selector: { agentId: "*", toolName: "shell", riskClass: "*" },
  action: "require_approval",
});

const argMatch = (op: string, value: unknown, path = "a") => ({
  selector: {
    agentId: "*",
    toolName: "shell",
    riskClass: "*",
    argMatch: [{ path, op, value: JSON.stringify(value) }],
  },
  action: "deny",
});

describe("validateApprovalPolicyInput — defaults", () => {
  test("fills the documented defaults for optional fields", () => {
    const out = validateApprovalPolicyInput(base());
    expect(out).toEqual({
      enabled: true,
      priority: 500,
      description: "",
      selector: {
        agentId: "*",
        toolName: "shell",
        riskClass: "*",
        argMatch: [],
      },
      action: "require_approval",
      cache: "call",
      approverRole: "architect",
    });
  });

  test("a missing selector field defaults to the wildcard", () => {
    const out = validateApprovalPolicyInput({
      selector: {},
      action: "deny",
    });
    expect(out.selector).toEqual({
      agentId: "*",
      toolName: "*",
      riskClass: "*",
      argMatch: [],
    });
  });

  test("keeps explicit values", () => {
    const out = validateApprovalPolicyInput({
      ...base(),
      policyId: "pol-1",
      enabled: false,
      priority: 0,
      description: "why",
      cache: "execution",
      timeoutSeconds: 3600,
      approverRole: "admin",
    });
    expect(out).toMatchObject({
      policyId: "pol-1",
      enabled: false,
      priority: 0,
      description: "why",
      cache: "execution",
      timeoutSeconds: 3600,
      approverRole: "admin",
    });
  });

  test("a null timeoutSeconds means no timeout", () => {
    const out = validateApprovalPolicyInput({
      ...base(),
      timeoutSeconds: null,
    });
    expect(out.timeoutSeconds).toBeUndefined();
  });
});

describe("validateApprovalPolicyInput — action (known actions only)", () => {
  test.each(["require_approval", "auto_approve", "deny"])("accepts %s", (a) => {
    expect(validateApprovalPolicyInput({ ...base(), action: a }).action).toBe(
      a,
    );
  });

  test.each([undefined, null, "", "allow", "DENY", "none", "auto-approve", 1])(
    "rejects action %p (there is no default action)",
    (a) => {
      expect(() =>
        validateApprovalPolicyInput({ ...base(), action: a }),
      ).toThrow(/ValidationError: action/);
    },
  );
});

describe("validateApprovalPolicyInput — tool glob syntax", () => {
  test.each(["*", "shell", "aws_s3_*", "use-aws", "a.b:c", "delete_*"])(
    "accepts %s",
    (tool) => {
      const out = validateApprovalPolicyInput({
        ...base(),
        selector: { ...base().selector, toolName: tool },
      });
      expect(out.selector.toolName).toBe(tool);
    },
  );

  test.each([
    ["a leading glob", "*_s3"],
    ["a middle glob", "aws_*_put"],
    ["a double glob", "aws**"],
    ["a regex", "^shell$"],
    ["a character class", "[a-z]*"],
    ["a question mark", "she?l"],
    ["whitespace", "my tool"],
    ["a trailing newline", "shell\n"],
    ["an empty string", ""],
    ["a path separator", "a/b"],
    ["over 256 characters", "a".repeat(257)],
  ])("rejects %s", (_label, tool) => {
    expect(() =>
      validateApprovalPolicyInput({
        ...base(),
        selector: { ...base().selector, toolName: tool },
      }),
    ).toThrow(/ValidationError: selector.toolName/);
  });
});

describe("validateApprovalPolicyInput — agent and risk class", () => {
  test.each(["*", "agent-1", "arn:aws:x/y", "a.b_c"])(
    "accepts agent id %s",
    (id) => {
      expect(
        validateApprovalPolicyInput({
          ...base(),
          selector: { ...base().selector, agentId: id },
        }).selector.agentId,
      ).toBe(id);
    },
  );

  test.each(["", "has space", "ab*", "tab\there", "x".repeat(257), "é"])(
    "rejects agent id %p",
    (id) => {
      expect(() =>
        validateApprovalPolicyInput({
          ...base(),
          selector: { ...base().selector, agentId: id },
        }),
      ).toThrow(/ValidationError: selector.agentId/);
    },
  );

  test.each(["low", "medium", "high", "critical", "*"])(
    "accepts risk class %s",
    (r) => {
      expect(
        validateApprovalPolicyInput({
          ...base(),
          selector: { ...base().selector, riskClass: r },
        }).selector.riskClass,
      ).toBe(r);
    },
  );

  test.each(["", "LOW", "severe", "none"])("rejects risk class %p", (r) => {
    expect(() =>
      validateApprovalPolicyInput({
        ...base(),
        selector: { ...base().selector, riskClass: r },
      }),
    ).toThrow(/ValidationError: selector.riskClass/);
  });
});

describe("validateApprovalPolicyInput — scalar fields", () => {
  test.each([-1, 1001, 1.5, "5", NaN, true])("rejects priority %p", (p) => {
    expect(() =>
      validateApprovalPolicyInput({ ...base(), priority: p }),
    ).toThrow(/ValidationError: priority/);
  });

  test.each([59, 604801, 60.5, "60", true])(
    "rejects timeoutSeconds %p",
    (t) => {
      expect(() =>
        validateApprovalPolicyInput({ ...base(), timeoutSeconds: t }),
      ).toThrow(/ValidationError: timeoutSeconds/);
    },
  );

  test.each([60, 604800])("accepts timeoutSeconds bound %p", (t) => {
    expect(
      validateApprovalPolicyInput({ ...base(), timeoutSeconds: t })
        .timeoutSeconds,
    ).toBe(t);
  });

  test.each(["", "ADMIN", "developer", "viewer"])(
    "rejects approverRole %p",
    (r) => {
      expect(() =>
        validateApprovalPolicyInput({ ...base(), approverRole: r }),
      ).toThrow(/ValidationError: approverRole/);
    },
  );

  test.each(["", "forever", "CALL"])("rejects cache %p", (c) => {
    expect(() => validateApprovalPolicyInput({ ...base(), cache: c })).toThrow(
      /ValidationError: cache/,
    );
  });

  test("rejects a description over 500 characters", () => {
    expect(() =>
      validateApprovalPolicyInput({ ...base(), description: "d".repeat(501) }),
    ).toThrow(/ValidationError: description/);
  });

  test("rejects a non-boolean enabled", () => {
    expect(() =>
      validateApprovalPolicyInput({ ...base(), enabled: "false" }),
    ).toThrow(/ValidationError: enabled/);
  });

  test.each([null, undefined, "x", 4, []])("rejects input %p", (input) => {
    expect(() => validateApprovalPolicyInput(input)).toThrow(/ValidationError/);
  });
});

describe("validateApprovalPolicyInput — argMatch", () => {
  test("decodes the JSON value of each entry", () => {
    const out = validateApprovalPolicyInput(argMatch("eq", "prod", "a.b"));
    expect(out.selector.argMatch).toEqual([
      { path: "a.b", op: "eq", value: "prod" },
    ]);
  });

  test.each([
    ["eq", "x"],
    ["eq", 3],
    ["eq", true],
    ["in", ["a", 1, false]],
    ["prefix", "s3://prod/"],
    ["exists", true],
    ["exists", false],
  ])("accepts op %s with value %p", (op, value) => {
    expect(
      validateApprovalPolicyInput(argMatch(op, value)).selector.argMatch,
    ).toHaveLength(1);
  });

  test.each([
    ["eq", { a: 1 }],
    ["eq", [1]],
    ["eq", null],
    ["in", []],
    ["in", "a"],
    ["in", [{ a: 1 }]],
    ["in", new Array(51).fill("a")],
    ["prefix", ""],
    ["prefix", 3],
    ["exists", "yes"],
    ["regex", "a.*"],
    ["eq", "x".repeat(1025)],
  ])("rejects op %s with value %p", (op, value) => {
    expect(() => validateApprovalPolicyInput(argMatch(op, value))).toThrow(
      /ValidationError: selector.argMatch/,
    );
  });

  test.each(["", "a..b", "a.b.c.d", "a b", "a/b", ".a", "a.", "é", "a*"])(
    "rejects path %p",
    (path) => {
      expect(() =>
        validateApprovalPolicyInput(argMatch("eq", "x", path)),
      ).toThrow(/ValidationError: selector.argMatch/);
    },
  );

  test("rejects a value that is not valid JSON", () => {
    expect(() =>
      validateApprovalPolicyInput({
        selector: {
          toolName: "shell",
          argMatch: [{ path: "a", op: "eq", value: "{not json" }],
        },
        action: "deny",
      }),
    ).toThrow(/ValidationError: selector.argMatch\[0\].value/);
  });

  test("rejects more than 5 entries", () => {
    const entry = { path: "a", op: "exists", value: "true" };
    expect(() =>
      validateApprovalPolicyInput({
        selector: { toolName: "shell", argMatch: new Array(6).fill(entry) },
        action: "deny",
      }),
    ).toThrow(/ValidationError: selector.argMatch/);
  });
});

describe("validatePolicyId", () => {
  test.each(["pol-1", "a.b:c_d", "x".repeat(128)])("accepts %s", (id) => {
    expect(validatePolicyId(id)).toBe(id);
  });

  test.each(["", "a b", "a/b", "x".repeat(129), "id\n", undefined, 3, null])(
    "rejects %p",
    (id) => {
      expect(() => validatePolicyId(id)).toThrow(/ValidationError: policyId/);
    },
  );
});

describe("worker parity", () => {
  test("shares the Python evaluator's limits", () => {
    // arbiter/governance/approval_policy.py module constants.
    expect(APPROVAL_POLICY_LIMITS).toMatchObject({
      minTimeoutSeconds: 60,
      maxTimeoutSeconds: 604800,
      maxPriority: 1000,
      maxArgMatches: 5,
      maxArgPathDepth: 3,
      maxInValues: 50,
      maxString: 1024,
      maxDescription: 500,
    });
  });
});

describe("isStoredPolicyValid", () => {
  const stored = () => ({
    orgId: "org-a",
    policyId: "pol-1",
    version: 1,
    enabled: true,
    priority: 500,
    description: "",
    selector: { agentId: "*", toolName: "shell", riskClass: "*" },
    action: "deny",
    cache: "call",
    approverRole: "architect",
  });

  test("accepts a row the API wrote", () => {
    expect(isStoredPolicyValid(stored())).toBe(true);
  });

  test("accepts a stored argMatch with a raw (non-JSON-string) value", () => {
    expect(
      isStoredPolicyValid({
        ...stored(),
        selector: {
          ...stored().selector,
          argMatch: [{ path: "a", op: "in", value: ["x", "y"] }],
        },
      }),
    ).toBe(true);
  });

  test.each([
    ["no action", { action: undefined }],
    ["an unknown action", { action: "allow" }],
    ["a zero version", { version: 0 }],
    ["a missing policy id", { policyId: undefined }],
    ["a bad tool glob", { selector: { toolName: "*x*" } }],
    ["a non-object selector", { selector: "x" }],
  ])("rejects a row with %s", (_label, patch) => {
    expect(isStoredPolicyValid({ ...stored(), ...patch })).toBe(false);
  });

  test("rejects null and non-objects", () => {
    expect(isStoredPolicyValid(null)).toBe(false);
    expect(isStoredPolicyValid("x")).toBe(false);
  });
});
