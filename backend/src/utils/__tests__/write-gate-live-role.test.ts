/**
 * write-gate-live-role.test.ts — CIT-551 (decision 9ebd57b4, option A).
 *
 * assertWriteAllowed resolves the caller's live role once per invocation from
 * the membership row (readLiveMembershipRole) behind the live-membership mode:
 *   - permissive: no read, claim role, unchanged.
 *   - shadow:     claim role decides; a difference from the live role (or an
 *                 unavailable live role) is logged and counted as
 *                 Citadel/Authz LiveRoleDivergence {Kind, Field}.
 *   - strict:     the live role decides; a missing membership, a missing role
 *                 or a failed read is a denial (fails closed).
 * A denial then follows the role-gate mode, as every other denial does.
 */
const emitMetricsMock = jest.fn();
jest.mock("../emf", () => ({
  emitMetrics: (...args: unknown[]) => emitMetricsMock(...args),
}));

const assertProjectAccessMock = jest.fn();
jest.mock("../project-access", () => ({
  assertProjectAccess: (...args: unknown[]) => assertProjectAccessMock(...args),
}));

const extractOrgMock = jest.fn();
jest.mock("../auth-event", () => {
  const actual = jest.requireActual("../auth-event");
  return {
    ...actual,
    extractOrgFromEvent: (...args: unknown[]) => extractOrgMock(...args),
  };
});

const getResourceMock = jest.fn();
jest.mock("../../services/registry-service", () => ({
  RegistryService: jest.fn().mockImplementation(() => ({
    getResource: (...args: unknown[]) => getResourceMock(...args),
  })),
}));

const liveModeMock = jest.fn();
jest.mock("../live-membership-mode", () => ({
  getLiveMembershipMode: () => liveModeMock(),
}));

const readRoleMock = jest.fn();
jest.mock("../live-authz-read", () => ({
  readLiveMembershipRole: (...args: unknown[]) => readRoleMock(...args),
}));

const gateModeMock = jest.fn();
jest.mock("../role-gate-mode", () => ({
  ...jest.requireActual("../role-gate-mode"),
  getRoleGateMode: () => gateModeMock(),
}));

import { assertWriteAllowed, __resetWriteGateForTest } from "../write-gate";
import { readGroups } from "../auth-event";

function ev(groups: string[], fieldName = "someField", sub = "user-1") {
  return {
    info: { fieldName },
    identity: { sub, claims: { "cognito:groups": groups } },
  };
}

const live = (role: string) => ({ ok: true as const, role });
const unavailable = (reason: string) => ({ ok: false as const, reason });

function logs(warn: jest.SpyInstance, name: string) {
  return warn.mock.calls
    .map((c) => c[0])
    .filter((s) => typeof s === "string" && s.includes(`"event":"${name}"`))
    .map((s) => JSON.parse(s as string));
}

function divergenceMetrics() {
  return emitMetricsMock.mock.calls
    .map((c) => c[0])
    .filter((o) =>
      o.metrics.some((m: { name: string }) => m.name === "LiveRoleDivergence"),
    );
}

let warn: jest.SpyInstance;

beforeEach(() => {
  emitMetricsMock.mockReset();
  assertProjectAccessMock.mockReset().mockResolvedValue(undefined);
  extractOrgMock.mockReset().mockResolvedValue("org-1");
  getResourceMock.mockReset();
  liveModeMock.mockReset().mockResolvedValue("permissive");
  readRoleMock.mockReset();
  gateModeMock.mockReset().mockResolvedValue("strict");
  __resetWriteGateForTest();
  process.env.REGISTRY_ID = "reg-1";
  warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
  delete process.env.REGISTRY_ID;
  jest.restoreAllMocks();
});

const toolCreate = (event: unknown) =>
  assertWriteAllowed("tool", event, { action: "create" });

describe("permissive live-membership mode", () => {
  test("never reads the membership row and decides on the claim", async () => {
    await expect(toolCreate(ev(["architect"]))).resolves.toBeUndefined();
    await expect(toolCreate(ev(["developer"]))).rejects.toThrow(
      /registry:create/,
    );
    expect(readRoleMock).not.toHaveBeenCalled();
    expect(divergenceMetrics()).toEqual([]);
  });
});

describe("a denial decided by the claim keeps its log shape", () => {
  test.each(["permissive", "shadow"])(
    "%s: no roleSource field",
    async (mode) => {
      liveModeMock.mockResolvedValue(mode);
      readRoleMock.mockResolvedValue(live("developer"));
      await expect(toolCreate(ev(["developer"]))).rejects.toThrow();
      const [entry] = logs(warn, "role_gate_denied");
      expect(entry).not.toHaveProperty("roleSource");
      expect(entry.roles).toEqual(["developer"]);
    },
  );
});

describe("shadow live-membership mode", () => {
  beforeEach(() => liveModeMock.mockResolvedValue("shadow"));

  test("a live role equal to the claim role records nothing", async () => {
    readRoleMock.mockResolvedValue(live("architect"));
    await expect(toolCreate(ev(["architect"]))).resolves.toBeUndefined();
    expect(logs(warn, "live_role_divergence")).toEqual([]);
    expect(divergenceMetrics()).toEqual([]);
  });

  test("a claim that lists the live role among several groups is not a divergence when admin leads", async () => {
    readRoleMock.mockResolvedValue(live("admin"));
    await toolCreate(ev(["architect", "admin"]));
    expect(divergenceMetrics()).toEqual([]);
  });

  test("a demoted caller is still decided by the claim, and the divergence is logged and counted", async () => {
    readRoleMock.mockResolvedValue(live("developer"));
    await expect(
      toolCreate(ev(["admin"], "createToolConfig")),
    ).resolves.toBeUndefined();
    expect(logs(warn, "live_role_divergence")).toEqual([
      expect.objectContaining({
        kind: "tool",
        field: "createToolConfig",
        userId: "user-1",
        claimRoles: ["admin"],
        liveRole: "developer",
        reason: "role_differs",
        mode: "shadow",
      }),
    ]);
    expect(divergenceMetrics()).toEqual([
      {
        namespace: "Citadel/Authz",
        metrics: [{ name: "LiveRoleDivergence", value: 1, unit: "Count" }],
        dimensions: { Kind: "tool", Field: "createToolConfig" },
      },
    ]);
  });

  test("a promoted caller is still refused by the claim, and the divergence is recorded", async () => {
    readRoleMock.mockResolvedValue(live("admin"));
    await expect(toolCreate(ev(["developer"]))).rejects.toThrow(
      /registry:create/,
    );
    expect(divergenceMetrics()).toHaveLength(1);
  });

  test.each([
    ["sub_missing", "sub_missing"],
    ["membership_missing", "membership_missing"],
    ["role_missing", "role_missing"],
    ["lookup_failed", "lookup_failed"],
  ])(
    "an unavailable live role (%s) is recorded and the claim still decides",
    async (reason, logged) => {
      readRoleMock.mockResolvedValue(unavailable(reason));
      await expect(toolCreate(ev(["architect"]))).resolves.toBeUndefined();
      expect(logs(warn, "live_role_divergence")).toEqual([
        expect.objectContaining({ reason: logged, claimRoles: ["architect"] }),
      ]);
      expect(divergenceMetrics()).toHaveLength(1);
    },
  );

  test("a read that throws is treated as lookup_failed and never reaches the caller", async () => {
    readRoleMock.mockRejectedValue(new Error("boom"));
    await expect(toolCreate(ev(["architect"]))).resolves.toBeUndefined();
    expect(logs(warn, "live_role_divergence")[0]).toMatchObject({
      reason: "lookup_failed",
    });
  });
});

describe("strict live-membership mode", () => {
  beforeEach(() => liveModeMock.mockResolvedValue("strict"));

  test("the live role decides: a promoted caller is allowed", async () => {
    readRoleMock.mockResolvedValue(live("architect"));
    await expect(toolCreate(ev(["developer"]))).resolves.toBeUndefined();
  });

  test("the live role decides: a demoted caller is refused, and the denial log names the live role", async () => {
    readRoleMock.mockResolvedValue(live("developer"));
    await expect(toolCreate(ev(["admin"], "createToolConfig"))).rejects.toThrow(
      "UnauthorizedError: registry:create permission required to create a tool config",
    );
    expect(logs(warn, "role_gate_denied")).toEqual([
      expect.objectContaining({
        kind: "tool",
        field: "createToolConfig",
        roles: ["developer"],
        roleSource: "live",
        reason: "missing_permission:registry:create",
        mode: "strict",
      }),
    ]);
  });

  test("a live admin passes whatever the claim says", async () => {
    readRoleMock.mockResolvedValue(live("admin"));
    await expect(toolCreate(ev([]))).resolves.toBeUndefined();
  });

  test.each([
    ["sub_missing", "live_membership_missing"],
    ["membership_missing", "live_membership_missing"],
    ["role_missing", "live_role_missing"],
    ["lookup_failed", "live_role_lookup_failed"],
  ])(
    "refuses when the live role is unavailable (%s), even for an admin claim",
    async (reason, denialReason) => {
      readRoleMock.mockResolvedValue(unavailable(reason));
      await expect(toolCreate(ev(["admin"]))).rejects.toThrow(
        /UnauthorizedError/,
      );
      expect(logs(warn, "role_gate_denied")).toEqual([
        expect.objectContaining({
          reason: denialReason,
          roleSource: "live",
          mode: "strict",
        }),
      ]);
    },
  );

  test("a read that throws fails closed", async () => {
    readRoleMock.mockRejectedValue(new Error("boom"));
    await expect(toolCreate(ev(["admin"]))).rejects.toThrow(
      /UnauthorizedError/,
    );
    expect(logs(warn, "role_gate_denied")[0]).toMatchObject({
      reason: "live_role_lookup_failed",
    });
  });

  test("the refusal does not disclose which row state it was", async () => {
    readRoleMock.mockResolvedValue(unavailable("membership_missing"));
    await expect(toolCreate(ev(["admin"]))).rejects.not.toThrow(
      /membership_missing|row|table/i,
    );
  });

  test("a refusal follows the role-gate mode like every other denial", async () => {
    gateModeMock.mockResolvedValue("shadow");
    readRoleMock.mockResolvedValue(unavailable("lookup_failed"));
    await expect(toolCreate(ev(["admin"]))).resolves.toBeUndefined();
    expect(logs(warn, "role_gate_denied")[0]).toMatchObject({
      reason: "live_role_lookup_failed",
      mode: "shadow",
    });
  });

  test("does not emit a divergence metric (shadow only)", async () => {
    readRoleMock.mockResolvedValue(live("developer"));
    await expect(toolCreate(ev(["admin"]))).rejects.toThrow();
    expect(divergenceMetrics()).toEqual([]);
  });

  test("the caller's event is left as it was", async () => {
    readRoleMock.mockResolvedValue(live("architect"));
    const event = ev(["developer"]);
    const snapshot = JSON.stringify(event);
    await toolCreate(event);
    expect(JSON.stringify(event)).toBe(snapshot);
  });

  describe("every kind judges the live role", () => {
    test("datastore", async () => {
      readRoleMock.mockResolvedValue(live("developer"));
      await expect(
        assertWriteAllowed("datastore", ev(["admin"]), { action: "create" }),
      ).rejects.toThrow(/registry:create/);
      readRoleMock.mockResolvedValue(live("architect"));
      await expect(
        assertWriteAllowed("datastore", ev(["developer"]), {
          action: "create",
        }),
      ).resolves.toBeUndefined();
    });

    test("project create and the tenant check, which sees the live role", async () => {
      readRoleMock.mockResolvedValue(live("project_manager"));
      await expect(
        assertWriteAllowed("project", ev(["developer"]), { action: "create" }),
      ).resolves.toBeUndefined();

      readRoleMock.mockResolvedValue(live("architect"));
      await assertWriteAllowed("project", ev(["developer"]), {
        action: "update",
        projectId: "p1",
      });
      const passed = assertProjectAccessMock.mock.calls[0][2];
      expect(readGroups(passed)).toEqual(["architect"]);
    });

    test("conversation: a live platform role writes, a live non-platform role does not", async () => {
      readRoleMock.mockResolvedValue(live("developer"));
      await expect(
        assertWriteAllowed("conversation", ev([]), { action: "write" }),
      ).resolves.toBeUndefined();
      readRoleMock.mockResolvedValue(live("viewer"));
      await expect(
        assertWriteAllowed("conversation", ev(["admin"]), { action: "write" }),
      ).rejects.toThrow(/platform role is required/);
    });

    test("org-level workflow", async () => {
      readRoleMock.mockResolvedValue(live("developer"));
      await expect(
        assertWriteAllowed("workflow", ev(["admin"]), { action: "create" }),
      ).rejects.toThrow(/registry:create/);
    });

    test("app workflow: a live admin bypasses the app ACL, a live non-admin goes through it", async () => {
      readRoleMock.mockResolvedValue(live("admin"));
      await expect(
        assertWriteAllowed("workflow", ev(["developer"]), {
          action: "update",
          appId: "app-1",
        }),
      ).resolves.toBeUndefined();
      // The record is read for the platform-admin audit only; it decides nothing.
      expect(getResourceMock).toHaveBeenCalledTimes(1);

      getResourceMock.mockClear();
      getResourceMock.mockResolvedValue(null);
      readRoleMock.mockResolvedValue(live("developer"));
      await expect(
        assertWriteAllowed("workflow", ev(["admin"]), {
          action: "update",
          appId: "app-1",
        }),
      ).rejects.toThrow(/requires editor role for app app-1/);
      expect(getResourceMock).toHaveBeenCalledTimes(1);
    });
  });
});

describe("one read per invocation", () => {
  test.each(["shadow", "strict"])(
    "%s: two gate calls on the same event read the row once",
    async (mode) => {
      liveModeMock.mockResolvedValue(mode);
      readRoleMock.mockResolvedValue(live("architect"));
      const event = ev(["architect"]);
      await toolCreate(event);
      await assertWriteAllowed("datastore", event, { action: "update" });
      expect(readRoleMock).toHaveBeenCalledTimes(1);
    },
  );

  test("a different event reads again", async () => {
    liveModeMock.mockResolvedValue("strict");
    readRoleMock.mockResolvedValue(live("architect"));
    await toolCreate(ev(["architect"]));
    await toolCreate(ev(["architect"]));
    expect(readRoleMock).toHaveBeenCalledTimes(2);
  });
});
