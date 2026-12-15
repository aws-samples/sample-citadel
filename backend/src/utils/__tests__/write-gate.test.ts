import { mockClient } from "aws-sdk-client-mock";
import { SSMClient, GetParameterCommand } from "@aws-sdk/client-ssm";

const emitMetricsMock = jest.fn();
jest.mock("../emf", () => ({
  emitMetrics: (...args: unknown[]) => emitMetricsMock(...args),
}));

// The live role (CIT-551) is covered by write-gate-live-role.test.ts. Here the
// live-membership mode is permissive, so the claim role decides and the gate
// never reads the membership row.
jest.mock("../live-membership-mode", () => ({
  getLiveMembershipMode: jest.fn().mockResolvedValue("permissive"),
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

import {
  assertAppOwner,
  assertWriteAllowed,
  __resetWriteGateForTest,
  type WriteAction,
} from "../write-gate";
import { __resetRoleGateModeForTest } from "../role-gate-mode";
import { hasPermission } from "../auth";

const ssmMock = mockClient(SSMClient);
const PARAM = "/citadel/authz/role-gate/test";

function ev(groups: string[], fieldName = "someField", sub = "user-1") {
  return {
    info: { fieldName },
    identity: { sub, claims: { "cognito:groups": groups } },
  };
}

function setMode(value: string) {
  ssmMock.on(GetParameterCommand).resolves({ Parameter: { Value: value } });
}

function manifestRecord(manifest: Record<string, unknown>) {
  return {
    recordId: "app-1",
    customDescriptorContent: JSON.stringify({ manifest }),
  };
}

function deniedLogs(warn: jest.SpyInstance): Array<Record<string, unknown>> {
  return warn.mock.calls
    .map((c) => c[0])
    .filter((s) => typeof s === "string" && s.includes("role_gate_denied"))
    .map((s) => JSON.parse(s as string));
}

function deniedMetrics() {
  return emitMetricsMock.mock.calls
    .map((c) => c[0])
    .filter((o) =>
      o.metrics.some((m: { name: string }) => m.name === "RoleGateDenied"),
    );
}

describe("assertWriteAllowed", () => {
  let warn: jest.SpyInstance;

  beforeEach(() => {
    ssmMock.reset();
    emitMetricsMock.mockReset();
    assertProjectAccessMock.mockReset().mockResolvedValue(undefined);
    extractOrgMock.mockReset().mockResolvedValue("org-1");
    getResourceMock.mockReset();
    __resetRoleGateModeForTest();
    __resetWriteGateForTest();
    process.env.ROLE_GATE_PARAMETER = PARAM;
    process.env.REGISTRY_ID = "reg-1";
    warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    setMode("strict");
  });

  afterEach(() => {
    delete process.env.ROLE_GATE_PARAMETER;
    delete process.env.REGISTRY_ID;
    jest.restoreAllMocks();
  });

  describe("project", () => {
    test("project_manager may create", async () => {
      await expect(
        assertWriteAllowed("project", ev(["project_manager"]), {
          action: "create",
        }),
      ).resolves.toBeUndefined();
      expect(deniedLogs(warn)).toEqual([]);
    });

    test("developer is denied create in strict", async () => {
      await expect(
        assertWriteAllowed("project", ev(["developer"], "createProject"), {
          action: "create",
        }),
      ).rejects.toThrow(
        "UnauthorizedError: project:create permission required to create a project",
      );
    });

    test("architect may update when tenant access holds", async () => {
      await expect(
        assertWriteAllowed("project", ev(["architect"]), {
          action: "update",
          projectId: "p1",
        }),
      ).resolves.toBeUndefined();
      expect(assertProjectAccessMock).toHaveBeenCalledWith(
        "p1",
        "user-1",
        expect.anything(),
        "write",
      );
    });

    test("role AND tenant: a permitted role is still denied without tenant access", async () => {
      assertProjectAccessMock.mockRejectedValue(new Error("Access denied"));
      await expect(
        assertWriteAllowed("project", ev(["architect"], "updateProject"), {
          action: "update",
          projectId: "p-foreign",
        }),
      ).rejects.toThrow("Access denied");
    });

    test("a caller with no groups is denied update", async () => {
      await expect(
        assertWriteAllowed("project", ev([], "uploadDocument"), {
          action: "upload",
          projectId: "p1",
        }),
      ).rejects.toThrow("project:update permission required");
    });

    test("admin passes", async () => {
      await expect(
        assertWriteAllowed("project", ev(["admin"]), {
          action: "update",
          projectId: "p1",
        }),
      ).resolves.toBeUndefined();
    });
  });

  describe("workflow", () => {
    test("app-bound: app editor is allowed", async () => {
      getResourceMock.mockResolvedValue(
        manifestRecord({
          orgId: "org-1",
          access: { "user-1": { role: "editor" } },
        }),
      );
      await expect(
        assertWriteAllowed("workflow", ev(["developer"]), {
          action: "update",
          appId: "app-1",
        }),
      ).resolves.toBeUndefined();
      expect(getResourceMock).toHaveBeenCalledWith("agent", "app-1");
    });

    test("app-bound: a viewer is denied in strict", async () => {
      getResourceMock.mockResolvedValue(
        manifestRecord({
          orgId: "org-1",
          access: { "user-1": { role: "viewer" } },
        }),
      );
      await expect(
        assertWriteAllowed("workflow", ev(["architect"], "updateWorkflow"), {
          action: "update",
          appId: "app-1",
        }),
      ).rejects.toThrow("requires editor role for app app-1");
    });

    test("app-bound: admin bypasses the app ACL of an app of its own organisation; a failed read is refused under strict (CIT-657 PR 6)", async () => {
      jest.spyOn(console, "error").mockImplementation(() => undefined);
      const orgAdmin = {
        info: { fieldName: "someField" },
        identity: {
          sub: "user-1",
          claims: {
            "cognito:groups": ["admin"],
            "custom:organization": "org-1",
          },
        },
      };
      getResourceMock.mockResolvedValue(
        manifestRecord({ orgId: "org-1", access: {} }),
      );
      await expect(
        assertWriteAllowed("workflow", orgAdmin, {
          action: "update",
          appId: "app-1",
        }),
      ).resolves.toBeUndefined();
      getResourceMock.mockRejectedValue(new Error("registry down"));
      await expect(
        assertWriteAllowed("workflow", orgAdmin, {
          action: "update",
          appId: "app-1",
        }),
      ).rejects.toThrow("Access denied");
      expect(getResourceMock).toHaveBeenCalledTimes(2);
    });

    test("app-bound: a registry lookup failure is a denial", async () => {
      jest.spyOn(console, "error").mockImplementation(() => undefined);
      getResourceMock.mockRejectedValue(new Error("registry down"));
      await expect(
        assertWriteAllowed("workflow", ev(["architect"]), {
          action: "update",
          appId: "app-1",
        }),
      ).rejects.toThrow("Access denied");
      setMode("shadow");
      __resetRoleGateModeForTest();
      await expect(
        assertWriteAllowed("workflow", ev(["architect"]), {
          action: "update",
          appId: "app-1",
        }),
      ).resolves.toBeUndefined();
      expect(deniedLogs(warn)[0].reason).toBe("app_acl_lookup_failed");
    });

    test("no app: architect may create (registry:create)", async () => {
      await expect(
        assertWriteAllowed("workflow", ev(["architect"]), {
          action: "create",
          appId: null,
        }),
      ).resolves.toBeUndefined();
    });

    test("no app: developer is denied update (registry:update)", async () => {
      await expect(
        assertWriteAllowed("workflow", ev(["developer"]), {
          action: "publish",
          appId: null,
        }),
      ).rejects.toThrow("registry:update permission required");
    });
  });

  describe("tool", () => {
    test("architect may create and update", async () => {
      await expect(
        assertWriteAllowed("tool", ev(["architect"]), { action: "create" }),
      ).resolves.toBeUndefined();
      await expect(
        assertWriteAllowed("tool", ev(["architect"]), { action: "update" }),
      ).resolves.toBeUndefined();
    });

    test("developer is denied create (registry:create)", async () => {
      await expect(
        assertWriteAllowed("tool", ev(["developer"]), { action: "create" }),
      ).rejects.toThrow(
        "UnauthorizedError: registry:create permission required to create a tool config",
      );
    });

    test("delete needs registry:update", async () => {
      await expect(
        assertWriteAllowed("tool", ev(["developer"]), { action: "delete" }),
      ).rejects.toThrow("registry:update permission required");
    });
  });

  // Data store writes use the permissions integration-resolver's
  // requireRegistryWritePermission applies to integrations: registry:create to
  // create, registry:update to update, delete and connect (there is no
  // registry:delete grant). Only architect and admin hold them.
  describe("datastore (same roles as integration writes)", () => {
    const ACTIONS: WriteAction[] = [
      "create",
      "update",
      "delete",
      "connect",
      "disconnect",
      "test",
    ];

    test.each(ACTIONS)("architect may %s", async (action) => {
      await expect(
        assertWriteAllowed("datastore", ev(["architect"]), { action }),
      ).resolves.toBeUndefined();
      expect(deniedLogs(warn)).toEqual([]);
    });

    test.each(ACTIONS)("admin may %s", async (action) => {
      await expect(
        assertWriteAllowed("datastore", ev(["admin"]), { action }),
      ).resolves.toBeUndefined();
    });

    test.each(
      ACTIONS.flatMap((action) =>
        [["developer"], ["project_manager"], ["viewer"], []].map((groups) => [
          action,
          groups,
        ]),
      ),
    )("strict: %s by %j is refused", async (action, groups) => {
      await expect(
        assertWriteAllowed("datastore", ev(groups as string[]), {
          action: action as WriteAction,
        }),
      ).rejects.toThrow("UnauthorizedError");
    });

    test("create needs registry:create and names a data store in the message", async () => {
      await expect(
        assertWriteAllowed("datastore", ev(["developer"]), {
          action: "create",
        }),
      ).rejects.toThrow(
        "UnauthorizedError: registry:create permission required to create a data store",
      );
    });

    test.each([
      "update",
      "delete",
      "connect",
      "disconnect",
      "test",
    ] as WriteAction[])("%s needs registry:update", async (action) => {
      await expect(
        assertWriteAllowed("datastore", ev(["developer"]), { action }),
      ).rejects.toThrow(
        `UnauthorizedError: registry:update permission required to ${action} a data store`,
      );
    });

    test("the allowed roles are exactly the ones the integration gate allows", () => {
      // integration-resolver.requireRegistryWritePermission checks
      // hasPermission(registry:create | registry:update). Compare per role.
      const roles = ["admin", "architect", "project_manager", "developer"];
      const allowed = (permission: string) =>
        roles.filter((r) =>
          hasPermission({ userId: "u", groups: [r], roles: [r] }, permission),
        );
      expect(allowed("registry:create")).toEqual(["admin", "architect"]);
      expect(allowed("registry:update")).toEqual(["admin", "architect"]);
    });

    test("shadow: a developer's create is logged with kind datastore and proceeds", async () => {
      setMode("shadow");
      await expect(
        assertWriteAllowed("datastore", ev(["developer"], "createDataStore"), {
          action: "create",
        }),
      ).resolves.toBeUndefined();
      expect(deniedLogs(warn)).toEqual([
        expect.objectContaining({
          kind: "datastore",
          field: "createDataStore",
          reason: "missing_permission:registry:create",
          mode: "shadow",
        }),
      ]);
      expect(emitMetricsMock).toHaveBeenCalledWith(
        expect.objectContaining({
          dimensions: { Kind: "datastore", Field: "createDataStore" },
        }),
      );
    });
  });

  describe("conversation (every platform role may send intake messages and record consent)", () => {
    const PLATFORM_ROLES = [
      "admin",
      "project_manager",
      "architect",
      "developer",
    ];

    test.each(PLATFORM_ROLES)("strict: %s is allowed", async (role) => {
      await expect(
        assertWriteAllowed("conversation", ev([role]), { action: "write" }),
      ).resolves.toBeUndefined();
      expect(deniedLogs(warn)).toEqual([]);
      expect(deniedMetrics()).toEqual([]);
    });

    test("strict: a caller holding one platform role among others is allowed", async () => {
      await expect(
        assertWriteAllowed("conversation", ev(["viewer", "developer"]), {
          action: "write",
        }),
      ).resolves.toBeUndefined();
    });

    test.each([
      ["a group the matrix does not know (viewer)", ["viewer"]],
      ["no groups", []],
    ])("strict: %s is refused", async (_label, groups) => {
      await expect(
        assertWriteAllowed("conversation", ev(groups as string[]), {
          action: "write",
        }),
      ).rejects.toThrow(
        "UnauthorizedError: a platform role is required to write to an intake conversation",
      );
      expect(deniedLogs(warn)).toEqual([
        expect.objectContaining({
          kind: "conversation",
          reason: "missing_platform_role",
          mode: "strict",
        }),
      ]);
    });

    test("strict: a platform role is still refused when the tenant check fails for the given project", async () => {
      assertProjectAccessMock.mockRejectedValue(new Error("Access denied"));
      await expect(
        assertWriteAllowed("conversation", ev(["developer"]), {
          action: "write",
          projectId: "proj-9",
        }),
      ).rejects.toThrow("Access denied");
      expect(assertProjectAccessMock).toHaveBeenCalledWith(
        "proj-9",
        "user-1",
        expect.anything(),
        "write",
      );
      expect(deniedLogs(warn)[0]).toMatchObject({
        reason: "project_access_denied",
      });
    });

    test("no tenant check runs when no projectId is given", async () => {
      await assertWriteAllowed("conversation", ev(["developer"]), {
        action: "write",
      });
      expect(assertProjectAccessMock).not.toHaveBeenCalled();
    });

    test("strict: an unresolved mode parameter fails closed for a no-role caller", async () => {
      ssmMock.reset();
      ssmMock.on(GetParameterCommand).rejects(new Error("AccessDenied"));
      __resetRoleGateModeForTest();
      await expect(
        assertWriteAllowed("conversation", ev([]), { action: "write" }),
      ).rejects.toThrow("UnauthorizedError");
    });

    test("does not depend on project:update, which a developer lacks", async () => {
      expect(
        hasPermission(
          { userId: "u", groups: ["developer"], roles: ["developer"] },
          "project:update",
        ),
      ).toBe(false);
      await expect(
        assertWriteAllowed("conversation", ev(["developer"]), {
          action: "write",
        }),
      ).resolves.toBeUndefined();
    });

    test("shadow: a no-role caller is logged with kind conversation and proceeds", async () => {
      ssmMock.reset();
      setMode("shadow");
      __resetRoleGateModeForTest();
      await expect(
        assertWriteAllowed("conversation", ev([], "sendMessage"), {
          action: "write",
        }),
      ).resolves.toBeUndefined();
      expect(deniedLogs(warn)).toEqual([
        expect.objectContaining({
          kind: "conversation",
          field: "sendMessage",
          reason: "missing_platform_role",
          mode: "shadow",
        }),
      ]);
      expect(deniedMetrics()).toHaveLength(1);
      expect(deniedMetrics()[0].dimensions).toEqual({
        Kind: "conversation",
        Field: "sendMessage",
      });
    });

    test("shadow: a developer is not logged", async () => {
      ssmMock.reset();
      setMode("shadow");
      __resetRoleGateModeForTest();
      await assertWriteAllowed("conversation", ev(["developer"]), {
        action: "write",
      });
      expect(deniedLogs(warn)).toEqual([]);
      expect(deniedMetrics()).toEqual([]);
    });
  });

  describe("modes", () => {
    test("shadow: logs a structured denial, emits RoleGateDenied, and proceeds", async () => {
      setMode("shadow");
      await expect(
        assertWriteAllowed("tool", ev(["developer"], "createToolConfig"), {
          action: "create",
        }),
      ).resolves.toBeUndefined();
      const logs = deniedLogs(warn);
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatchObject({
        event: "role_gate_denied",
        kind: "tool",
        field: "createToolConfig",
        userId: "user-1",
        roles: ["developer"],
        reason: "missing_permission:registry:create",
      });
      const metrics = deniedMetrics();
      expect(metrics).toHaveLength(1);
      expect(metrics[0].dimensions).toEqual({
        Kind: "tool",
        Field: "createToolConfig",
      });
    });

    test("permissive: logs and proceeds", async () => {
      setMode("permissive");
      await expect(
        assertWriteAllowed("tool", ev(["developer"]), { action: "create" }),
      ).resolves.toBeUndefined();
      expect(deniedLogs(warn)).toHaveLength(1);
    });

    test("strict: throws and still records the denial", async () => {
      await expect(
        assertWriteAllowed("tool", ev(["developer"], "deleteToolConfig"), {
          action: "delete",
        }),
      ).rejects.toThrow("UnauthorizedError");
      expect(deniedMetrics()).toHaveLength(1);
    });

    test("an allowed write emits no denial log or metric", async () => {
      await assertWriteAllowed("tool", ev(["architect"]), {
        action: "create",
      });
      expect(deniedLogs(warn)).toEqual([]);
      expect(deniedMetrics()).toEqual([]);
    });

    test("unresolved mode fails closed to strict and emits RoleGateModeUnresolved", async () => {
      ssmMock.reset();
      ssmMock.on(GetParameterCommand).rejects(new Error("ssm down"));
      await expect(
        assertWriteAllowed("tool", ev(["developer"]), { action: "create" }),
      ).rejects.toThrow("UnauthorizedError");
      const unresolved = emitMetricsMock.mock.calls
        .map((c) => c[0])
        .filter((o) =>
          o.metrics.some(
            (m: { name: string }) => m.name === "RoleGateModeUnresolved",
          ),
        );
      expect(unresolved).toHaveLength(1);
      expect(deniedLogs(warn)).toHaveLength(1);
      expect(deniedLogs(warn)[0].mode).toBe("strict");
    });
  });

  describe("org-level execution under strict", () => {
    const EXECUTION_ACTIONS: WriteAction[] = ["run", "cancel", "resume"];

    test.each(EXECUTION_ACTIONS)(
      "strict: an org-level %s by a developer is refused and logged as enforced",
      async (action) => {
        await expect(
          assertWriteAllowed("workflow", ev(["developer"], "startExecution"), {
            action,
            appId: null,
          }),
        ).rejects.toThrow(
          `UnauthorizedError: registry:update permission required to ${action} a workflow`,
        );
        const logs = deniedLogs(warn);
        expect(logs).toHaveLength(1);
        expect(logs[0]).toEqual({
          event: "role_gate_denied",
          kind: "workflow",
          field: "startExecution",
          userId: "user-1",
          roles: ["developer"],
          reason: "missing_permission:registry:update",
          mode: "strict",
        });
      },
    );

    test.each(EXECUTION_ACTIONS)(
      "strict: an org-level %s by a project_manager is refused",
      async (action) => {
        await expect(
          assertWriteAllowed("workflow", ev(["project_manager"]), {
            action,
            appId: null,
          }),
        ).rejects.toThrow("UnauthorizedError");
      },
    );

    test.each(EXECUTION_ACTIONS)(
      "strict: an org-level %s is allowed for architect and admin with no denial",
      async (action) => {
        for (const role of ["architect", "admin"]) {
          await expect(
            assertWriteAllowed("workflow", ev([role]), { action, appId: null }),
          ).resolves.toBeUndefined();
        }
        expect(deniedLogs(warn)).toEqual([]);
        expect(deniedMetrics()).toEqual([]);
      },
    );

    test("strict: the refused denial metric carries only Kind and Field", async () => {
      await expect(
        assertWriteAllowed(
          "workflow",
          ev(["project_manager"], "cancelExecution"),
          { action: "cancel", appId: null },
        ),
      ).rejects.toThrow("UnauthorizedError");
      const metrics = deniedMetrics();
      expect(metrics).toHaveLength(1);
      expect(metrics[0].dimensions).toEqual({
        Kind: "workflow",
        Field: "cancelExecution",
      });
    });

    test("strict: an app-bound run by a viewer is still refused", async () => {
      getResourceMock.mockResolvedValue(
        manifestRecord({
          orgId: "org-1",
          access: { "user-1": { role: "viewer" } },
        }),
      );
      await expect(
        assertWriteAllowed("workflow", ev(["developer"], "startExecution"), {
          action: "run",
          appId: "app-1",
        }),
      ).rejects.toThrow("requires editor role for app app-1");
    });

    test("shadow: an org-level run by a developer is only logged", async () => {
      setMode("shadow");
      await expect(
        assertWriteAllowed("workflow", ev(["developer"], "startExecution"), {
          action: "run",
          appId: null,
        }),
      ).resolves.toBeUndefined();
      expect(deniedLogs(warn)).toHaveLength(1);
      expect(deniedLogs(warn)[0]).toMatchObject({ mode: "shadow" });
      expect(deniedMetrics()[0].dimensions).toEqual({
        Kind: "workflow",
        Field: "startExecution",
      });
    });

    test("an unresolved parameter reads as strict and refuses an org-level resume", async () => {
      ssmMock.reset();
      ssmMock.on(GetParameterCommand).rejects(new Error("ssm down"));
      await expect(
        assertWriteAllowed("workflow", ev(["developer"], "resumeExecution"), {
          action: "resume",
          appId: null,
        }),
      ).rejects.toThrow("UnauthorizedError");
      expect(deniedLogs(warn)[0]).toMatchObject({ mode: "strict" });
    });
  });

  describe("strict: other org-level and non-workflow writes", () => {
    test.each([
      "create",
      "import",
      "update",
      "delete",
      "publish",
    ] as WriteAction[])(
      "an org-level workflow %s is refused",
      async (action) => {
        await expect(
          assertWriteAllowed("workflow", ev(["developer"], "updateWorkflow"), {
            action,
            appId: null,
          }),
        ).rejects.toThrow("UnauthorizedError");
      },
    );

    test("project and tool writes are refused", async () => {
      await expect(
        assertWriteAllowed("tool", ev(["developer"]), { action: "update" }),
      ).rejects.toThrow("UnauthorizedError");
      await expect(
        assertWriteAllowed("project", ev(["developer"]), { action: "create" }),
      ).rejects.toThrow("UnauthorizedError");
    });
  });
});

// CIT-630: the hard (unstaged) owner check publishWorkflow adds for a workflow
// bound to a PUBLISHED app. Same manifest rule as assertManifestAccess(...,
// "owner"): admin bypass, same org, explicit owner entry or implicit creator.
describe("assertAppOwner", () => {
  beforeEach(() => {
    emitMetricsMock.mockReset();
    extractOrgMock.mockReset().mockResolvedValue("org-1");
    getResourceMock.mockReset();
    __resetWriteGateForTest();
    process.env.REGISTRY_ID = "reg-1";
    // The role-gate mode must not matter: this check is never staged.
    delete process.env.ROLE_GATE_PARAMETER;
  });

  afterEach(() => {
    delete process.env.REGISTRY_ID;
    jest.restoreAllMocks();
  });

  test("allows an explicit owner of the app", async () => {
    getResourceMock.mockResolvedValue(
      manifestRecord({
        orgId: "org-1",
        access: { "user-1": { role: "owner" } },
      }),
    );
    await expect(
      assertAppOwner("app-1", ev(["architect"])),
    ).resolves.toBeUndefined();
    expect(getResourceMock).toHaveBeenCalledWith("agent", "app-1");
  });

  test("allows the implicit creator-owner of a legacy app with no access entries", async () => {
    getResourceMock.mockResolvedValue(
      manifestRecord({ orgId: "org-1", createdBy: "user-1", access: {} }),
    );
    await expect(
      assertAppOwner("app-1", ev(["architect"])),
    ).resolves.toBeUndefined();
  });

  test("refuses an editor", async () => {
    getResourceMock.mockResolvedValue(
      manifestRecord({
        orgId: "org-1",
        access: { "user-1": { role: "editor" } },
      }),
    );
    await expect(assertAppOwner("app-1", ev(["architect"]))).rejects.toThrow(
      "Access denied: requires owner role for app app-1",
    );
  });

  test("refuses an owner of another organisation", async () => {
    extractOrgMock.mockResolvedValue("org-2");
    getResourceMock.mockResolvedValue(
      manifestRecord({
        orgId: "org-1",
        access: { "user-1": { role: "owner" } },
      }),
    );
    await expect(assertAppOwner("app-1", ev(["architect"]))).rejects.toThrow(
      "requires owner role for app app-1",
    );
  });

  test("refuses when the app record is missing", async () => {
    getResourceMock.mockResolvedValue(null);
    await expect(assertAppOwner("app-1", ev(["architect"]))).rejects.toThrow(
      "requires owner role for app app-1",
    );
  });

  test("refuses when the registry lookup fails (fail closed)", async () => {
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    getResourceMock.mockRejectedValue(new Error("registry down"));
    await expect(assertAppOwner("app-1", ev(["architect"]))).rejects.toThrow(
      "requires owner role for app app-1",
    );
  });

  test("refuses an unresolvable organisation", async () => {
    extractOrgMock.mockResolvedValue(null);
    getResourceMock.mockResolvedValue(
      manifestRecord({
        orgId: "org-1",
        access: { "user-1": { role: "owner" } },
      }),
    );
    await expect(assertAppOwner("app-1", ev(["architect"]))).rejects.toThrow(
      "requires owner role for app app-1",
    );
  });

  test("lets an admin of the app's organisation through without an owner entry; an unreadable record is refused (CIT-657 PR 6)", async () => {
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    const orgAdmin = {
      info: { fieldName: "someField" },
      identity: {
        sub: "user-1",
        claims: { "cognito:groups": ["admin"], "custom:organization": "org-1" },
      },
    };
    getResourceMock.mockResolvedValue(
      manifestRecord({ orgId: "org-1", access: {} }),
    );
    await expect(assertAppOwner("app-1", orgAdmin)).resolves.toBeUndefined();
    getResourceMock.mockRejectedValue(new Error("registry down"));
    await expect(assertAppOwner("app-1", orgAdmin)).rejects.toThrow(
      "Access denied",
    );
    expect(getResourceMock).toHaveBeenCalledTimes(2);
  });
});
