/**
 * By-id visibility on updateAgentConfigRegistry (CIT-767, Continuum
 * 01a2620c7a87, option A).
 *
 * getAgentConfig hides another user's DRAFT since CIT-738, but the update path
 * checked only the organisation, the kind and (for a non-DRAFT record) the
 * architect role. A same-organisation member who knew a DRAFT's record id got
 * the full config back from an empty update, or replaced it and submitted it
 * for approval under the author's name.
 *
 * Rule under test: after the organisation check and the kind guard, a DRAFT
 * record may be changed only by a caller who may read it by id
 * (callerMayReadRecordById): its creator or an admin. Anyone else gets the
 * text of a missing record and nothing is written. The CIT-640 rules for a
 * record that is not DRAFT are unchanged.
 */
import {
  updateAgentConfigRegistry,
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
const CREATOR = "user-creator";
const OTHER = "user-other";

const eventFor = (
  groups: string[] | undefined,
  sub: string,
  org: string = ORG,
) => ({
  identity: {
    sub,
    claims: {
      "custom:organization": org,
      ...(groups ? { "cognito:groups": groups } : {}),
    },
  },
});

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
    ...extra,
  }),
});

const notFound = "Agent config not found: agent-1";

describe("updateAgentConfigRegistry — by-id visibility (CIT-767)", () => {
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
    mockGetRoleGateMode.mockResolvedValue("strict");
    mockUpdateResource.mockImplementation(async () => record("DRAFT"));
    mockUpdateResourceStatus.mockResolvedValue(undefined);
    mockSubmitForApproval.mockResolvedValue(undefined);
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  const expectNoWrite = (): void => {
    expect(mockUpdateResource).not.toHaveBeenCalled();
    expect(mockUpdateResourceStatus).not.toHaveBeenCalled();
    expect(mockSubmitForApproval).not.toHaveBeenCalled();
  };

  const nonCreators: Array<[string, ReturnType<typeof eventFor>]> = [
    ["developer", eventFor(["developer"], OTHER)],
    ["member with no role", eventFor(undefined, OTHER)],
    ["project_manager", eventFor(["project_manager"], OTHER)],
    ["architect", eventFor(["architect"], OTHER)],
  ];

  describe.each(nonCreators)(
    "%s who did not create the DRAFT",
    (_label, event) => {
      const existing = () => record("DRAFT", { createdBy: CREATOR });

      test("an empty update gets the not-found text and writes nothing", async () => {
        mockGetResource.mockResolvedValue(existing());

        await expect(
          updateAgentConfigRegistry({ agentId: "agent-1" }, event),
        ).rejects.toThrow(notFound);

        expectNoWrite();
      });

      test("a config rewrite with state active writes and submits nothing", async () => {
        mockGetResource.mockResolvedValue(existing());

        await expect(
          updateAgentConfigRegistry(
            {
              agentId: "agent-1",
              config: '{"name":"Hijacked"}',
              state: "active",
            },
            event,
          ),
        ).rejects.toThrow(notFound);

        expectNoWrite();
      });

      test("the refusal is the text of a missing record", async () => {
        mockGetResource.mockResolvedValueOnce(existing());
        const refused = await updateAgentConfigRegistry(
          { agentId: "agent-1" },
          event,
        ).catch((e: Error) => e.message);

        mockGetResource.mockResolvedValueOnce(null);
        const missing = await updateAgentConfigRegistry(
          { agentId: "agent-1" },
          event,
        ).catch((e: Error) => e.message);

        expect(refused).toBe(missing);
      });
    },
  );

  describe("callers who may still change the DRAFT", () => {
    test("the creator, with no content and no state", async () => {
      mockGetResource.mockResolvedValue(
        record("DRAFT", { createdBy: CREATOR }),
      );

      await updateAgentConfigRegistry(
        { agentId: "agent-1" },
        eventFor(["developer"], CREATOR),
      );

      expect(mockUpdateResource).toHaveBeenCalledTimes(1);
    });

    test("the creator, with a config rewrite and state active", async () => {
      mockGetResource.mockResolvedValue(
        record("DRAFT", { createdBy: CREATOR }),
      );

      await updateAgentConfigRegistry(
        { agentId: "agent-1", config: '{"name":"Mine"}', state: "active" },
        eventFor(["developer"], CREATOR),
      );

      expect(mockUpdateResource).toHaveBeenCalled();
      expect(mockSubmitForApproval).toHaveBeenCalledTimes(1);
    });

    test("an admin of the organisation, on a DRAFT of another user", async () => {
      mockGetResource.mockResolvedValue(
        record("DRAFT", { createdBy: CREATOR }),
      );

      await updateAgentConfigRegistry(
        { agentId: "agent-1" },
        eventFor(["admin"], OTHER),
      );

      expect(mockUpdateResource).toHaveBeenCalledTimes(1);
    });

    test("an admin, on a DRAFT that has no createdBy", async () => {
      mockGetResource.mockResolvedValue(record("DRAFT"));

      await updateAgentConfigRegistry(
        { agentId: "agent-1" },
        eventFor(["admin"], OTHER),
      );

      expect(mockUpdateResource).toHaveBeenCalledTimes(1);
    });
  });

  test("a developer is refused a DRAFT that has no createdBy", async () => {
    mockGetResource.mockResolvedValue(record("DRAFT"));

    await expect(
      updateAgentConfigRegistry(
        { agentId: "agent-1" },
        eventFor(["developer"], OTHER),
      ),
    ).rejects.toThrow(notFound);

    expectNoWrite();
  });

  test("an architect may change a DRAFT that has no createdBy", async () => {
    mockGetResource.mockResolvedValue(record("DRAFT"));

    await updateAgentConfigRegistry(
      { agentId: "agent-1" },
      eventFor(["architect"], OTHER),
    );

    expect(mockUpdateResource).toHaveBeenCalledTimes(1);
  });

  test("the caller identity anonymous never counts as the creator", async () => {
    mockGetResource.mockResolvedValue(
      record("DRAFT", { createdBy: "anonymous" }),
    );

    await expect(
      updateAgentConfigRegistry(
        { agentId: "agent-1" },
        { identity: { claims: { "custom:organization": ORG } } },
      ),
    ).rejects.toThrow(notFound);

    expectNoWrite();
  });

  test("a caller of another organisation is still refused by the organisation gate", async () => {
    mockGetResource.mockResolvedValue(record("DRAFT", { createdBy: CREATOR }));

    await expect(
      updateAgentConfigRegistry(
        { agentId: "agent-1" },
        eventFor(["developer"], CREATOR, "other-org"),
      ),
    ).rejects.toThrow("Access denied");

    expectNoWrite();
  });

  describe("records that are not DRAFT keep the CIT-640 rules", () => {
    test("an architect who is not the creator may still edit an APPROVED agent", async () => {
      mockGetResource.mockResolvedValue(
        record("APPROVED", { createdBy: CREATOR }),
      );

      await updateAgentConfigRegistry(
        { agentId: "agent-1", categories: ["x"] },
        eventFor(["architect"], OTHER),
      );

      expect(mockUpdateResource).toHaveBeenCalledTimes(1);
    });

    test("a developer who is not the creator still needs the architect role on an APPROVED agent", async () => {
      mockGetResource.mockResolvedValue(
        record("APPROVED", { createdBy: CREATOR }),
      );

      await expect(
        updateAgentConfigRegistry(
          { agentId: "agent-1", categories: ["x"] },
          eventFor(["developer"], OTHER),
        ),
      ).rejects.toThrow("requires architect role to edit agent");

      expectNoWrite();
    });

    test("a developer who is not the creator still needs the architect role on a PENDING_APPROVAL agent", async () => {
      mockGetResource.mockResolvedValue(
        record("PENDING_APPROVAL", { createdBy: CREATOR }),
      );

      await expect(
        updateAgentConfigRegistry(
          { agentId: "agent-1", categories: ["x"] },
          eventFor(["developer"], OTHER),
        ),
      ).rejects.toThrow("requires architect role to edit agent");

      expectNoWrite();
    });
  });
});
