/**
 * Role gate on updateAgentConfigRegistry (CIT-640).
 *
 * Before the fix any member of a record's organisation, with any role or none,
 * could deprecate an agent (terminal) or rewrite an approved agent (which the
 * registry demotes to DRAFT), because the update path was org-gated only.
 *
 * Rule under test: after the organisation check and the kind guard, a call
 * that deprecates the agent, or that touches a record whose registry status is
 * not DRAFT (including a write that carries no content), needs admin or the
 * architect role. A DRAFT can still be created, edited and submitted by any
 * organisation member. The check is a direct role check, so the role-gate mode
 * (permissive, shadow, strict) does not change it.
 */
import {
  createAgentConfigRegistry,
  updateAgentConfigRegistry,
  handler,
  _resetRegistryService,
} from "../agent-config-resolver";

const mockGetResource = jest.fn();
const mockCreateResource = jest.fn();
const mockUpdateResource = jest.fn();
const mockUpdateResourceStatus = jest.fn();
const mockSubmitForApproval = jest.fn();

// Mirrors the real mapper: "maintenance" is the deprecate intent, and any
// other state (null, "", "inactive", unknown) throws, as
// RegistryService.toRegistryStatus does.
const mockToRegistryStatus = jest.fn((state: string) => {
  const map: Record<string, string> = {
    active: "APPROVED",
    maintenance: "DEPRECATED",
  };
  const status = map[state];
  if (status === undefined) {
    throw new Error(`Unknown internal state "${state}"`);
  }
  return status;
});

jest.mock("../../services/registry-service", () => {
  const MockRS = jest.fn().mockImplementation(() => ({
    getResource: mockGetResource,
    createResource: mockCreateResource,
    updateResource: mockUpdateResource,
    updateResourceStatus: mockUpdateResourceStatus,
    submitForApproval: mockSubmitForApproval,
    serializeCustomMetadata: (meta: unknown) => JSON.stringify(meta),
    deserializeCustomMetadata: (
      json: string | null,
      defaults: Record<string, unknown>,
    ) => {
      if (!json) return defaults;
      try {
        return { ...defaults, ...JSON.parse(json) };
      } catch {
        return defaults;
      }
    },
    toRegistryStatus: mockToRegistryStatus,
    mapToAgentConfig: (record: { recordId: string }) => ({
      agentId: record.recordId,
      state: "active",
    }),
  }));
  MockRS.isThrottlingError = (): boolean => false;
  return {
    RegistryService: MockRS,
    RegistryRecordStatusValues: {
      DRAFT: "DRAFT",
      PENDING_APPROVAL: "PENDING_APPROVAL",
      APPROVED: "APPROVED",
      REJECTED: "REJECTED",
      DEPRECATED: "DEPRECATED",
      CREATING: "CREATING",
      UPDATING: "UPDATING",
      CREATE_FAILED: "CREATE_FAILED",
      UPDATE_FAILED: "UPDATE_FAILED",
    },
    RegistryThrottledError: class RegistryThrottledError extends Error {
      retryable = true;
      retryAfterMs = 5000;
    },
  };
});

// The role check does not depend on the mode. The platform-admin organisation
// check of assertRowOrg does (CIT-657 PR 4).
const mockGetRoleGateMode = jest.fn();
jest.mock("../../utils/role-gate-mode", () => ({
  ...jest.requireActual("../../utils/role-gate-mode"),
  getRoleGateMode: (...args: unknown[]) => mockGetRoleGateMode(...args),
}));

jest.mock("../../utils/project-org-access", () => ({
  assertProjectOrgAccess: jest.fn(),
  ProjectOrgAccessError: class ProjectOrgAccessError extends Error {},
}));

const ORG = "test-org-a";

// CIT-767: a DRAFT is changed only by its creator or an admin, so every caller
// here is the creator of the stored record (record() below).
const CREATOR = "user-creator";

const eventFor = (groups?: string[], org: string = ORG) => ({
  identity: {
    sub: CREATOR,
    claims: {
      "custom:organization": org,
      ...(groups ? { "cognito:groups": groups } : {}),
    },
  },
});

const developerEvent = eventFor(["developer"]);
const roleLessEvent = eventFor();
const projectManagerEvent = eventFor(["project_manager"]);
const architectEvent = eventFor(["architect"]);
const adminOtherOrgEvent = eventFor(["admin"], "admin-home-org");

const record = (
  status: string,
  extra: Record<string, unknown> = {},
  orgId: string = ORG,
) => ({
  recordId: "agent-1",
  name: "TestAgent",
  description: '{"name":"TestAgent"}',
  status,
  customDescriptorContent: JSON.stringify({
    citadelKind: "agent",
    categories: [],
    icon: "",
    state: "active",
    orgId,
    createdBy: CREATOR,
    ...extra,
  }),
});

const deniedMessage = /requires architect role to (deprecate|edit) agent/;

describe("updateAgentConfigRegistry — role gate (CIT-640)", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = {
      ...originalEnv,
      REGISTRY_ENABLED: "true",
      REGISTRY_ID: "test-registry",
      AGENT_CONFIG_TABLE: "test-agents",
    };
    _resetRegistryService();
    jest.clearAllMocks();
    mockCreateResource.mockImplementation(async () => record("DRAFT"));
    mockUpdateResource.mockImplementation(async () => record("DRAFT"));
    mockUpdateResourceStatus.mockResolvedValue(undefined);
    mockSubmitForApproval.mockResolvedValue(undefined);
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  const callers: Array<[string, ReturnType<typeof eventFor>]> = [
    ["developer", developerEvent],
    ["member with no role", roleLessEvent],
    ["project_manager", projectManagerEvent],
  ];

  // Each scenario is a write the finding names. `input` is what the caller
  // sends; `existing` is the stored record.
  const refusedScenarios: Array<{
    name: string;
    existing: ReturnType<typeof record>;
    input: Record<string, unknown>;
  }> = [
    {
      name: "deprecating an APPROVED agent",
      existing: record("APPROVED"),
      input: { agentId: "agent-1", state: "maintenance" },
    },
    {
      name: "deprecating a DRAFT agent",
      existing: record("DRAFT"),
      input: { agentId: "agent-1", state: "maintenance" },
    },
    {
      name: "rewriting the config of an APPROVED agent",
      existing: record("APPROVED"),
      input: { agentId: "agent-1", config: '{"name":"Rewritten"}' },
    },
    {
      name: "editing categories of an APPROVED agent",
      existing: record("APPROVED"),
      input: { agentId: "agent-1", categories: ["x"] },
    },
    {
      name: "editing a PENDING_APPROVAL agent",
      existing: record("PENDING_APPROVAL"),
      input: { agentId: "agent-1", categories: ["x"] },
    },
    {
      name: "editing a gateway-published (PUBLISHED) agent",
      existing: record("APPROVED", {
        gatewayPublication: { status: "published" },
      }),
      input: { agentId: "agent-1", config: '{"name":"Rewritten"}' },
    },
    {
      name: "editing a REJECTED agent",
      existing: record("REJECTED"),
      input: { agentId: "agent-1", categories: ["x"] },
    },
    {
      name: "a write with no content (id only) on an APPROVED agent",
      existing: record("APPROVED"),
      input: { agentId: "agent-1" },
    },
    {
      name: "a no-op state write (state active) on an APPROVED agent",
      existing: record("APPROVED"),
      input: { agentId: "agent-1", state: "active" },
    },
  ];

  const modes = ["permissive", "shadow", "strict"] as const;

  describe.each(modes)("role-gate mode %s", (mode) => {
    beforeEach(() => {
      mockGetRoleGateMode.mockResolvedValue(mode);
    });

    describe.each(callers)("%s", (_label, event) => {
      test.each(refusedScenarios)(
        "is refused: $name",
        async ({ existing, input }) => {
          mockGetResource.mockResolvedValue(existing);

          await expect(
            updateAgentConfigRegistry(input as never, event),
          ).rejects.toThrow(deniedMessage);

          expect(mockUpdateResource).not.toHaveBeenCalled();
          expect(mockUpdateResourceStatus).not.toHaveBeenCalled();
          expect(mockSubmitForApproval).not.toHaveBeenCalled();
        },
      );
    });

    test("architect may deprecate an APPROVED agent", async () => {
      mockGetResource.mockResolvedValue(record("APPROVED"));

      await updateAgentConfigRegistry(
        { agentId: "agent-1", state: "maintenance" },
        architectEvent,
      );

      expect(mockUpdateResourceStatus).toHaveBeenCalledWith(
        "agent",
        "agent-1",
        "DEPRECATED",
        undefined,
        "APPROVED",
      );
    });

    test("architect may edit an APPROVED agent", async () => {
      mockGetResource.mockResolvedValue(record("APPROVED"));

      await updateAgentConfigRegistry(
        { agentId: "agent-1", categories: ["x"] },
        architectEvent,
      );

      expect(mockUpdateResource).toHaveBeenCalled();
    });

    // CIT-657 PR 4: assertRowOrg confines a platform admin's write to the
    // admin's own organisation, staged by this mode. The role check above is
    // not staged; this organisation check is.
    if (mode === "strict") {
      test("admin from another organisation is refused: deprecate", async () => {
        mockGetResource.mockResolvedValue(record("APPROVED"));

        await expect(
          updateAgentConfigRegistry(
            { agentId: "agent-1", state: "maintenance" },
            adminOtherOrgEvent,
          ),
        ).rejects.toThrow("Access denied");

        expect(mockUpdateResourceStatus).not.toHaveBeenCalled();
      });

      test("admin from another organisation is refused: edit an APPROVED agent", async () => {
        mockGetResource.mockResolvedValue(record("APPROVED"));

        await expect(
          updateAgentConfigRegistry(
            { agentId: "agent-1", categories: ["x"] },
            adminOtherOrgEvent,
          ),
        ).rejects.toThrow("Access denied");

        expect(mockUpdateResource).not.toHaveBeenCalled();
      });
    } else {
      test("admin from another organisation may deprecate", async () => {
        mockGetResource.mockResolvedValue(record("APPROVED"));

        await updateAgentConfigRegistry(
          { agentId: "agent-1", state: "maintenance" },
          adminOtherOrgEvent,
        );

        expect(mockUpdateResourceStatus).toHaveBeenCalledTimes(1);
      });

      test("admin from another organisation may edit an APPROVED agent", async () => {
        mockGetResource.mockResolvedValue(record("APPROVED"));

        await updateAgentConfigRegistry(
          { agentId: "agent-1", categories: ["x"] },
          adminOtherOrgEvent,
        );

        expect(mockUpdateResource).toHaveBeenCalledTimes(1);
      });
    }

    test("the role-gate mode is never consulted for this check", async () => {
      mockGetResource.mockResolvedValue(record("APPROVED"));

      await expect(
        updateAgentConfigRegistry(
          { agentId: "agent-1", state: "maintenance" },
          developerEvent,
        ),
      ).rejects.toThrow(deniedMessage);

      expect(mockGetRoleGateMode).not.toHaveBeenCalled();
    });
  });

  describe("DRAFT authoring stays open to organisation members", () => {
    test.each(callers)("%s can edit a DRAFT", async (_label, event) => {
      mockGetResource.mockResolvedValue(record("DRAFT"));

      await updateAgentConfigRegistry(
        { agentId: "agent-1", config: '{"name":"Edited"}', categories: ["x"] },
        event,
      );

      expect(mockUpdateResource).toHaveBeenCalled();
    });

    test("a developer can create a DRAFT", async () => {
      await createAgentConfigRegistry(
        { agentId: "agent-1", config: '{"name":"Fresh"}' } as never,
        developerEvent,
      );

      expect(mockCreateResource).toHaveBeenCalledTimes(1);
    });

    test("a developer can edit a DRAFT with an explicit null state", async () => {
      mockGetResource.mockResolvedValue(record("DRAFT"));

      await updateAgentConfigRegistry(
        {
          agentId: "agent-1",
          config: '{"name":"Edited"}',
          state: null,
        } as never,
        developerEvent,
      );

      expect(mockUpdateResource).toHaveBeenCalledTimes(1);
    });

    test("an explicit null state on an APPROVED agent gets the role message, not a mapper error", async () => {
      mockGetResource.mockResolvedValue(record("APPROVED"));

      await expect(
        updateAgentConfigRegistry(
          { agentId: "agent-1", categories: ["x"], state: null } as never,
          developerEvent,
        ),
      ).rejects.toThrow(deniedMessage);

      expect(mockUpdateResource).not.toHaveBeenCalled();
    });

    test("a developer can submit a DRAFT for approval", async () => {
      mockGetResource.mockResolvedValue(record("DRAFT"));

      await updateAgentConfigRegistry(
        { agentId: "agent-1", state: "active" },
        developerEvent,
      );

      expect(mockSubmitForApproval).toHaveBeenCalledWith("agent-1");
    });
  });

  describe("ordering", () => {
    test("a cross-org developer gets the organisation error, not the role message", async () => {
      mockGetResource.mockResolvedValue(record("APPROVED"));

      const crossOrgDeveloper = eventFor(["developer"], "other-org");
      const attempt = updateAgentConfigRegistry(
        { agentId: "agent-1", state: "maintenance" },
        crossOrgDeveloper,
      );

      await expect(attempt).rejects.toMatchObject({
        name: "CrossOrgAccessError",
      });
      await expect(attempt).rejects.not.toThrow(deniedMessage);
    });

    test("a developer addressing an app record is told not-found, not the role message", async () => {
      mockGetResource.mockResolvedValue({
        ...record("APPROVED"),
        customDescriptorContent: JSON.stringify({
          citadelKind: "app",
          appId: "app-1",
          manifest: { agentBindings: [] },
          orgId: ORG,
        }),
      });

      await expect(
        updateAgentConfigRegistry(
          { agentId: "agent-1", state: "maintenance" },
          developerEvent,
        ),
      ).rejects.toThrow("Agent config not found: agent-1");
    });

    test("the role check runs before any trust-path or tag work", async () => {
      mockGetResource.mockResolvedValue(record("APPROVED"));

      await expect(
        updateAgentConfigRegistry(
          { agentId: "agent-1", tags: { team: "x" }, categories: ["x"] },
          developerEvent,
        ),
      ).rejects.toThrow(deniedMessage);
      expect(mockUpdateResource).not.toHaveBeenCalled();
    });
  });

  describe("through the handler", () => {
    const run = (identity: unknown, input: Record<string, unknown>) =>
      handler({
        info: { fieldName: "updateAgentConfig" },
        arguments: { input },
        identity,
      } as never);

    test("a developer deprecating an APPROVED agent is refused", async () => {
      mockGetResource.mockResolvedValue(record("APPROVED"));

      await expect(
        run(developerEvent.identity, {
          agentId: "agent-1",
          state: "maintenance",
        }),
      ).rejects.toThrow(deniedMessage);
      expect(mockUpdateResourceStatus).not.toHaveBeenCalled();
    });

    test("an architect deprecating an APPROVED agent succeeds", async () => {
      mockGetResource.mockResolvedValue(record("APPROVED"));

      await run(architectEvent.identity, {
        agentId: "agent-1",
        state: "maintenance",
      });

      expect(mockUpdateResourceStatus).toHaveBeenCalledWith(
        "agent",
        "agent-1",
        "DEPRECATED",
        undefined,
        "APPROVED",
      );
    });
  });
});
