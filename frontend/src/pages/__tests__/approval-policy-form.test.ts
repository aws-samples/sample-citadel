/**
 * Approval policy form model: defaults, client-side validation (same limits
 * as the server), request building and error text.
 */
import {
  argValueError,
  describeSelector,
  emptyForm,
  formFromPolicy,
  formToInput,
  friendlyPolicyError,
  toggledInput,
  validateForm,
} from "../governance/approvalPolicyForm";
import type { ApprovalPolicy } from "../../services/approvalPolicyService";

const policy = (over: Partial<ApprovalPolicy> = {}): ApprovalPolicy => ({
  orgId: "org-a",
  policyId: "pol-1",
  version: 3,
  enabled: true,
  priority: 100,
  description: "why",
  selector: {
    agentId: "agent-1",
    toolName: "aws_s3_*",
    riskClass: "high",
    argMatch: [{ path: "bucket", op: "eq", value: '"prod"' }],
  },
  action: "require_approval",
  cache: "execution",
  timeoutSeconds: 3600,
  approverRole: "admin",
  createdBy: "u",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedBy: "u",
  updatedAt: "2026-01-01T00:00:00.000Z",
  valid: true,
  ...over,
});

describe("emptyForm", () => {
  test("starts as a wildcard require_approval policy with the documented defaults", () => {
    expect(emptyForm()).toEqual({
      policyId: "",
      expectedVersion: null,
      description: "",
      agentId: "*",
      toolName: "*",
      riskClass: "*",
      action: "require_approval",
      cache: "call",
      timeoutSeconds: "",
      approverRole: "architect",
      priority: "500",
      enabled: true,
      argMatch: [],
    });
  });

  test("is valid as it stands", () => {
    expect(validateForm(emptyForm())).toEqual({});
  });
});

describe("formFromPolicy / formToInput", () => {
  test("an edit carries the policy id and the version it read", () => {
    const form = formFromPolicy(policy());
    expect(form.policyId).toBe("pol-1");
    expect(form.expectedVersion).toBe(3);
    expect(form.timeoutSeconds).toBe("3600");
    expect(form.argMatch).toEqual([
      { path: "bucket", op: "eq", valueText: '"prod"' },
    ]);
  });

  test("builds the mutation input, keeping argMatch values as JSON text", () => {
    expect(formToInput("org-a", formFromPolicy(policy()))).toEqual({
      orgId: "org-a",
      policyId: "pol-1",
      expectedVersion: 3,
      selector: {
        agentId: "agent-1",
        toolName: "aws_s3_*",
        riskClass: "high",
        argMatch: [{ path: "bucket", op: "eq", value: '"prod"' }],
      },
      action: "require_approval",
      enabled: true,
      priority: 100,
      description: "why",
      cache: "execution",
      timeoutSeconds: 3600,
      approverRole: "admin",
    });
  });

  test("a create sends no policy id, no expected version and a null timeout when empty", () => {
    const input = formToInput("org-a", emptyForm());
    expect(input.policyId).toBeNull();
    expect(input.expectedVersion).toBeNull();
    expect(input.timeoutSeconds).toBeNull();
    expect(input.priority).toBe(500);
  });

  test("a timeout of null in a stored policy round-trips to empty text", () => {
    expect(
      formFromPolicy(policy({ timeoutSeconds: null })).timeoutSeconds,
    ).toBe("");
  });
});

describe("toggledInput", () => {
  test("flips only enabled and keeps the version for the lock", () => {
    const input = toggledInput("org-a", policy(), false);
    expect(input.enabled).toBe(false);
    expect(input.expectedVersion).toBe(3);
    expect(input.policyId).toBe("pol-1");
    expect(input.action).toBe("require_approval");
    expect(input.selector.toolName).toBe("aws_s3_*");
  });
});

describe("validateForm", () => {
  const withField = (patch: Partial<ReturnType<typeof emptyForm>>) => ({
    ...emptyForm(),
    ...patch,
  });

  test.each([
    ["toolName", "aws_*_put"],
    ["toolName", "*_s3"],
    ["toolName", "a b"],
    ["toolName", ""],
    ["agentId", ""],
    ["agentId", "ab*"],
    ["agentId", "has space"],
    ["riskClass", "severe"],
    ["action", "allow"],
    ["cache", "forever"],
    ["approverRole", "developer"],
    ["priority", "-1"],
    ["priority", "1001"],
    ["priority", "5.5"],
    ["priority", ""],
    ["timeoutSeconds", "59"],
    ["timeoutSeconds", "604801"],
    ["timeoutSeconds", "soon"],
    ["policyId", "a/b"],
    ["policyId", "x".repeat(129)],
  ])("rejects %s = %p", (field, value) => {
    expect(validateForm(withField({ [field]: value }))[field]).toBeTruthy();
  });

  test.each([
    ["toolName", "aws_s3_*"],
    ["toolName", "shell"],
    ["agentId", "agent-1"],
    ["riskClass", "critical"],
    ["priority", "0"],
    ["priority", "1000"],
    ["timeoutSeconds", "60"],
    ["timeoutSeconds", "604800"],
    ["policyId", "pol-1"],
  ])("accepts %s = %p", (field, value) => {
    expect(validateForm(withField({ [field]: value }))[field]).toBeUndefined();
  });

  test("rejects a description over 500 characters", () => {
    expect(
      validateForm(withField({ description: "d".repeat(501) })).description,
    ).toBeTruthy();
  });

  test("rejects more than 5 argument matches", () => {
    const row = { path: "a", op: "exists", valueText: "true" };
    expect(
      validateForm(withField({ argMatch: new Array(6).fill(row) })).argMatch,
    ).toBeTruthy();
  });

  test("flags a bad path, operator and value on the row that has them", () => {
    const errors = validateForm(
      withField({
        argMatch: [
          { path: "a..b", op: "eq", valueText: '"x"' },
          { path: "a", op: "", valueText: '"x"' },
          { path: "a", op: "eq", valueText: "{oops" },
        ],
      }),
    );
    expect(errors["argMatch.0.path"]).toBeTruthy();
    expect(errors["argMatch.1.op"]).toBeTruthy();
    expect(errors["argMatch.2.value"]).toBeTruthy();
    expect(errors["argMatch.0.value"]).toBeUndefined();
  });

  test("accepts a well-formed argument match", () => {
    expect(
      validateForm(
        withField({
          argMatch: [{ path: "a.b.c", op: "in", valueText: '["x",1]' }],
        }),
      ),
    ).toEqual({});
  });
});

describe("argValueError", () => {
  test.each([
    ["eq", '"x"'],
    ["eq", "3"],
    ["eq", "false"],
    ["in", '["a",1,true]'],
    ["prefix", '"s3://"'],
    ["exists", "true"],
  ])("accepts %s %s", (op, text) => {
    expect(argValueError(op, text)).toBeNull();
  });

  test.each([
    ["eq", '{"a":1}'],
    ["eq", "[1]"],
    ["eq", "null"],
    ["in", "[]"],
    ["in", '"a"'],
    ["in", '[{"a":1}]'],
    ["prefix", '""'],
    ["prefix", "3"],
    ["exists", '"yes"'],
    ["eq", "plain text"],
    ["regex", '"a"'],
  ])("rejects %s %s", (op, text) => {
    expect(argValueError(op, text)).toBeTruthy();
  });

  test("rejects an in list over 50 entries", () => {
    expect(
      argValueError("in", JSON.stringify(new Array(51).fill("a"))),
    ).toBeTruthy();
  });
});

describe("describeSelector", () => {
  test('names the wildcards "any" and counts argument matches', () => {
    expect(
      describeSelector(
        policy({
          selector: {
            agentId: "*",
            toolName: "shell",
            riskClass: "*",
            argMatch: [],
          },
        }),
      ),
    ).toBe("agent any · tool shell · risk any");
    expect(describeSelector(policy())).toBe(
      "agent agent-1 · tool aws_s3_* · risk high · 1 argument match",
    );
  });
});

describe("friendlyPolicyError", () => {
  test.each([
    [
      "ConflictError: approval policy p changed since version 2; reload and retry",
      /changed since you opened/,
    ],
    ["NotFoundError: approval policy p does not exist", /no longer exists/],
    ["Forbidden: admin required", /Only an admin/],
  ])("maps %s", (message, expected) => {
    expect(friendlyPolicyError(new Error(message))).toMatch(expected);
  });

  test("strips the validation prefix and keeps the detail", () => {
    expect(
      friendlyPolicyError(
        new Error(
          "ValidationError: action must be one of require_approval, deny",
        ),
      ),
    ).toBe("action must be one of require_approval, deny");
  });

  test("passes an unknown error through", () => {
    expect(friendlyPolicyError("boom")).toBe("boom");
  });
});
