/**
 * Tests for the hardened agent delete (CIT-537 follow-up to CIT-541).
 *
 * deleteAgentConfigRegistry, after the org, kind and role gates:
 *   - refuses an imported agent that is still published to the gateway;
 *   - refuses, with the referrer list, when an app binding or workflow node
 *     references the agent (no auto-unbind), and when the references cannot
 *     be checked in full;
 *   - writes the agent-delete audit row BEFORE the Registry delete and
 *     aborts (nothing deleted) when the row cannot be written;
 *   - deletes the agents-table projection row after the Registry delete.
 *
 * The legacy deleteAgentConfig path (REGISTRY_ENABLED off) carries the same
 * organisation, role and kind checks.
 */
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { DeleteCommand, GetCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import {
  deleteAgentConfigRegistry,
  handler,
  _resetRegistryService,
} from "../agent-config-resolver";

const dynamoMock = mockClient(DynamoDBDocumentClient);

const mockGetResource = jest.fn();
const mockDeleteResource = jest.fn();
const mockMapToAgentConfig = jest.fn(
  (record: { recordId: string; customDescriptorContent?: string }) => {
    const meta = record.customDescriptorContent
      ? JSON.parse(record.customDescriptorContent)
      : {};
    return {
      agentId: record.recordId,
      orgId: typeof meta.orgId === "string" ? meta.orgId : undefined,
      config: "",
      state: "active",
    };
  },
);

// CIT-218: no IAM or STS call from a suite that is not about the invoke role.
jest.mock("../../utils/import-invoke-role", () =>
  jest
    .requireActual("./fixtures/import-invoke-role-mock")
    .importInvokeRoleMockFactory(),
);
jest.mock("../../services/registry-service", () => ({
  RegistryService: jest.fn().mockImplementation(() => ({
    getResource: mockGetResource,
    deleteResource: mockDeleteResource,
    mapToAgentConfig: mockMapToAgentConfig,
    deserializeCustomMetadata: (
      json: string | null | undefined,
      defaults: Record<string, unknown>,
    ) => (json ? { ...defaults, ...JSON.parse(json) } : defaults),
  })),
  RegistryRecordStatusValues: {
    DRAFT: "DRAFT",
    APPROVED: "APPROVED",
    DEPRECATED: "DEPRECATED",
  },
  RegistryThrottledError: class RegistryThrottledError extends Error {},
}));

// assertRowOrg stages the platform-admin write confinement by the role-gate
// mode (CIT-657 PR 4); the mode is stubbed so each test names it.
const mockRoleGateMode = jest.fn();
jest.mock("../../utils/role-gate-mode", () => ({
  ...jest.requireActual("../../utils/role-gate-mode"),
  getRoleGateMode: () => mockRoleGateMode(),
}));

const mockRecordDeleteAudit = jest.fn();
jest.mock("../../utils/governance-ledger-writer", () => ({
  ...jest.requireActual("../../utils/governance-ledger-writer"),
  recordDeleteAudit: (...a: unknown[]) => mockRecordDeleteAudit(...a),
}));

const mockFindAgentReferrers = jest.fn();
jest.mock("../../utils/agent-referrers", () => ({
  ...jest.requireActual("../../utils/agent-referrers"),
  findAgentReferrers: (...a: unknown[]) => mockFindAgentReferrers(...a),
}));

import { LedgerWriteError } from "../../utils/governance-ledger-writer";
import { removeImportInvokeRole } from "../../utils/import-invoke-role";
import { AgentReferrerLookupError } from "../../utils/agent-referrers";

const architectEvent = {
  identity: {
    sub: "user-architect",
    claims: {
      "custom:organization": "org-a",
      "cognito:groups": ["architect"],
    },
  },
};
const adminEvent = {
  identity: {
    sub: "user-admin",
    claims: {
      "custom:organization": "admin-home",
      "cognito:groups": ["admin"],
    },
  },
};
const memberEvent = {
  identity: { sub: "user-member", claims: { "custom:organization": "org-a" } },
};

function agentRecord(extra: Record<string, unknown> = {}, orgId = "org-a") {
  return {
    recordId: "agent-1",
    name: "Triage",
    status: "APPROVED",
    customDescriptorContent: JSON.stringify({
      citadelKind: "agent",
      orgId,
      ...extra,
    }),
  };
}

describe("deleteAgentConfigRegistry hardening", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = {
      ...originalEnv,
      REGISTRY_ENABLED: "true",
      REGISTRY_ID: "test-registry",
      AGENT_CONFIG_TABLE: "agents-table",
    };
    _resetRegistryService();
    jest.clearAllMocks();
    mockRoleGateMode.mockResolvedValue("shadow");
    dynamoMock.reset();
    dynamoMock.on(DeleteCommand).resolves({});
    mockGetResource.mockResolvedValue(agentRecord());
    mockDeleteResource.mockResolvedValue(undefined);
    mockRecordDeleteAudit.mockResolvedValue("finding-1");
    mockFindAgentReferrers.mockResolvedValue([]);
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  describe("invoke role of an imported agent (CIT-218)", () => {
    const mockRemoveRole = jest.mocked(removeImportInvokeRole);

    test("deletes the citadel-imp role of an imported platform-target record before the Registry delete", async () => {
      mockGetResource.mockResolvedValue(
        agentRecord({
          invocation: { protocol: "AGENTCORE_RUNTIME", target: "arn:x" },
        }),
      );

      const result = await deleteAgentConfigRegistry("agent-1", architectEvent);

      expect(result.success).toBe(true);
      expect(mockRemoveRole).toHaveBeenCalledTimes(1);
      expect(mockRemoveRole).toHaveBeenCalledWith(expect.anything(), "agent-1");
      expect(mockRemoveRole.mock.invocationCallOrder[0]).toBeLessThan(
        mockDeleteResource.mock.invocationCallOrder[0],
      );
    });

    test.each(["LAMBDA_INVOKE", "BEDROCK_AGENT"])(
      "also deletes the role of a %s import",
      async (protocol) => {
        mockGetResource.mockResolvedValue(
          agentRecord({ invocation: { protocol, target: "t" } }),
        );

        await deleteAgentConfigRegistry("agent-1", architectEvent);

        expect(mockRemoveRole).toHaveBeenCalledWith(
          expect.anything(),
          "agent-1",
        );
      },
    );

    test("a failed role delete keeps the record and says to retry", async () => {
      mockGetResource.mockResolvedValue(
        agentRecord({
          invocation: { protocol: "AGENTCORE_RUNTIME", target: "arn:x" },
        }),
      );
      mockRemoveRole.mockRejectedValueOnce(new Error("iam down"));

      const result = await deleteAgentConfigRegistry("agent-1", architectEvent);

      expect(result.success).toBe(false);
      expect(result.message).toContain("invoke role could not be removed");
      expect(mockDeleteResource).not.toHaveBeenCalled();
    });

    test.each([
      ["a record without an invocation block", {}],
      [
        "an HTTP_ENDPOINT import (no AWS invoke role exists)",
        { invocation: { protocol: "HTTP_ENDPOINT", target: "https://x" } },
      ],
    ])("makes no IAM call for %s", async (_name, extra) => {
      mockGetResource.mockResolvedValue(agentRecord(extra));

      const result = await deleteAgentConfigRegistry("agent-1", architectEvent);

      expect(result.success).toBe(true);
      expect(mockRemoveRole).not.toHaveBeenCalled();
    });
  });

  describe("audit row", () => {
    test("is written once with the agent-delete input before the Registry delete", async () => {
      const result = await deleteAgentConfigRegistry("agent-1", architectEvent);

      expect(result.success).toBe(true);
      expect(mockRecordDeleteAudit).toHaveBeenCalledTimes(1);
      expect(mockRecordDeleteAudit).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "agent",
          recordId: "agent-1",
          orgId: "org-a",
          actor: { sub: "user-architect", role: "architect" },
        }),
      );
      expect(mockRecordDeleteAudit.mock.invocationCallOrder[0]).toBeLessThan(
        mockDeleteResource.mock.invocationCallOrder[0],
      );
    });

    test("records the record's org and an admin role when an admin deletes another org's agent", async () => {
      mockGetResource.mockResolvedValue(agentRecord({}, "org-b"));

      await deleteAgentConfigRegistry("agent-1", adminEvent);

      expect(mockRecordDeleteAudit).toHaveBeenCalledWith(
        expect.objectContaining({
          orgId: "org-b",
          actor: { sub: "user-admin", role: "admin" },
        }),
      );
    });

    test("strict refuses an admin deleting another org's agent: no audit row, no delete (CIT-657 PR 4)", async () => {
      mockRoleGateMode.mockResolvedValue("strict");
      mockGetResource.mockResolvedValue(agentRecord({}, "org-b"));

      const result = await deleteAgentConfigRegistry("agent-1", adminEvent);

      expect(result.success).toBe(false);
      expect(mockRecordDeleteAudit).not.toHaveBeenCalled();
      expect(mockDeleteResource).not.toHaveBeenCalled();
    });

    test("falls back to the caller's org when the record has none", async () => {
      mockGetResource.mockResolvedValue({
        recordId: "agent-1",
        name: "Triage",
        status: "APPROVED",
        customDescriptorContent: JSON.stringify({ citadelKind: "agent" }),
      });

      await deleteAgentConfigRegistry("agent-1", adminEvent);

      expect(mockRecordDeleteAudit).toHaveBeenCalledWith(
        expect.objectContaining({ orgId: "admin-home" }),
      );
    });

    test("a ledger failure aborts the delete: nothing is deleted", async () => {
      mockRecordDeleteAudit.mockRejectedValue(new LedgerWriteError("no table"));

      const result = await deleteAgentConfigRegistry("agent-1", architectEvent);

      expect(result.success).toBe(false);
      expect(result.message).toMatch(/audit/i);
      expect(mockDeleteResource).not.toHaveBeenCalled();
      expect(dynamoMock.commandCalls(DeleteCommand)).toHaveLength(0);
    });

    test("is not written when the caller lacks the role", async () => {
      const result = await deleteAgentConfigRegistry("agent-1", memberEvent);

      expect(result.success).toBe(false);
      expect(mockRecordDeleteAudit).not.toHaveBeenCalled();
      expect(mockFindAgentReferrers).not.toHaveBeenCalled();
    });

    test("is not written when the delete is refused for a reference", async () => {
      mockFindAgentReferrers.mockResolvedValue([
        { kind: "app", id: "app-1", name: "Claims" },
      ]);

      await deleteAgentConfigRegistry("agent-1", architectEvent);

      expect(mockRecordDeleteAudit).not.toHaveBeenCalled();
    });
  });

  describe("references", () => {
    test("asks for referrers of this agent in its organisation", async () => {
      await deleteAgentConfigRegistry("agent-1", architectEvent);

      expect(mockFindAgentReferrers).toHaveBeenCalledWith(
        expect.objectContaining({
          agentId: "agent-1",
          agentName: "Triage",
          orgId: "org-a",
        }),
      );
    });

    test("refuses with the app and workflow names when referenced", async () => {
      mockFindAgentReferrers.mockResolvedValue([
        { kind: "app", id: "app-1", name: "Claims" },
        { kind: "workflow", id: "wf-1", name: "Intake" },
      ]);

      const result = await deleteAgentConfigRegistry("agent-1", architectEvent);

      expect(result.success).toBe(false);
      expect(result.message).toContain('app "Claims" (app-1)');
      expect(result.message).toContain('workflow "Intake" (wf-1)');
      expect(mockDeleteResource).not.toHaveBeenCalled();
      expect(dynamoMock.commandCalls(DeleteCommand)).toHaveLength(0);
    });

    test("never unbinds: no registry or table write happens on a refusal", async () => {
      mockFindAgentReferrers.mockResolvedValue([{ kind: "app", id: "app-1" }]);

      await deleteAgentConfigRegistry("agent-1", architectEvent);

      expect(mockDeleteResource).not.toHaveBeenCalled();
      expect(dynamoMock.calls()).toHaveLength(0);
    });

    test("refuses when the references cannot be checked in full", async () => {
      mockFindAgentReferrers.mockRejectedValue(
        new AgentReferrerLookupError("WORKFLOWS_TABLE is not configured"),
      );

      const result = await deleteAgentConfigRegistry("agent-1", architectEvent);

      expect(result.success).toBe(false);
      expect(result.message).toContain("could not be checked");
      expect(mockRecordDeleteAudit).not.toHaveBeenCalled();
      expect(mockDeleteResource).not.toHaveBeenCalled();
    });

    test("an unexpected lookup error still ends as a failed delete", async () => {
      mockFindAgentReferrers.mockRejectedValue(new Error("boom"));

      const result = await deleteAgentConfigRegistry("agent-1", architectEvent);

      expect(result.success).toBe(false);
      expect(mockDeleteResource).not.toHaveBeenCalled();
    });
  });

  describe("gateway publication", () => {
    test("refuses an agent published to the gateway", async () => {
      mockGetResource.mockResolvedValue(
        agentRecord({
          gatewayPublication: { status: "published", gatewayTargetId: "t-1" },
        }),
      );

      const result = await deleteAgentConfigRegistry("agent-1", architectEvent);

      expect(result.success).toBe(false);
      expect(result.message).toMatch(/gateway/i);
      expect(mockRecordDeleteAudit).not.toHaveBeenCalled();
      expect(mockDeleteResource).not.toHaveBeenCalled();
    });

    test("allows an agent whose gateway publication was unpublished", async () => {
      mockGetResource.mockResolvedValue(
        agentRecord({
          gatewayPublication: { status: "unpublished", gatewayTargetId: "t-1" },
        }),
      );

      const result = await deleteAgentConfigRegistry("agent-1", architectEvent);

      expect(result.success).toBe(true);
      expect(mockDeleteResource).toHaveBeenCalledWith("agent", "agent-1");
    });
  });

  describe("projection row", () => {
    test("is deleted from the agents table after the Registry delete", async () => {
      const result = await deleteAgentConfigRegistry("agent-1", architectEvent);

      expect(result.success).toBe(true);
      const calls = dynamoMock.commandCalls(DeleteCommand);
      expect(calls).toHaveLength(1);
      expect(calls[0].args[0].input.Key).toEqual({ agentId: "agent-1" });
    });

    test("is not deleted when the Registry delete fails", async () => {
      mockDeleteResource.mockRejectedValue(new Error("registry down"));

      const result = await deleteAgentConfigRegistry("agent-1", architectEvent);

      expect(result.success).toBe(false);
      expect(dynamoMock.commandCalls(DeleteCommand)).toHaveLength(0);
    });

    test("a projection delete failure is reported but the delete still succeeds", async () => {
      dynamoMock.on(DeleteCommand).rejects(new Error("throttled"));

      const result = await deleteAgentConfigRegistry("agent-1", architectEvent);

      expect(result.success).toBe(true);
      expect(result.message).toContain("agents-table row could not be removed");
    });
  });

  describe("existing gates still hold", () => {
    test("an app record is not deletable through the agent mutator", async () => {
      mockGetResource.mockResolvedValue({
        recordId: "agent-1",
        name: "App",
        status: "APPROVED",
        customDescriptorContent: JSON.stringify({
          citadelKind: "app",
          orgId: "org-a",
          manifest: { agentBindings: [] },
        }),
      });

      const result = await deleteAgentConfigRegistry("agent-1", architectEvent);

      expect(result.success).toBe(false);
      expect(mockFindAgentReferrers).not.toHaveBeenCalled();
      expect(mockDeleteResource).not.toHaveBeenCalled();
    });

    test("a cross-org caller is refused before any lookup", async () => {
      mockGetResource.mockResolvedValue(agentRecord({}, "org-b"));

      const result = await deleteAgentConfigRegistry("agent-1", architectEvent);

      expect(result.success).toBe(false);
      expect(mockFindAgentReferrers).not.toHaveBeenCalled();
    });
  });
});

describe("legacy deleteAgentConfig gate (REGISTRY_ENABLED off)", () => {
  const originalEnv = process.env;
  const makeEvent = (identity: Record<string, unknown>) => ({
    info: { fieldName: "deleteAgentConfig" },
    arguments: { agentId: "legacy-1" },
    identity,
  });

  beforeEach(() => {
    process.env = {
      ...originalEnv,
      REGISTRY_ENABLED: "false",
      REGISTRY_ID: "test-registry",
      AGENT_CONFIG_TABLE: "agents-table",
    };
    _resetRegistryService();
    jest.clearAllMocks();
    mockRoleGateMode.mockResolvedValue("shadow");
    dynamoMock.reset();
    dynamoMock.on(QueryCommand).resolves({ Items: [] });
    dynamoMock.on(DeleteCommand).resolves({});
    dynamoMock.on(GetCommand).resolves({
      Item: { agentId: "legacy-1", orgId: "org-a", config: { name: "L" } },
    });
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  test("an architect in the row's org deletes it", async () => {
    const result = await handler(makeEvent(architectEvent.identity));

    expect(result.success).toBe(true);
    expect(dynamoMock.commandCalls(DeleteCommand)).toHaveLength(1);
  });

  test("an admin in another org deletes it while the role gate is shadow", async () => {
    const result = await handler(makeEvent(adminEvent.identity));

    expect(result.success).toBe(true);
  });

  test("strict refuses an admin in another org and nothing is deleted (CIT-657 PR 4)", async () => {
    mockRoleGateMode.mockResolvedValue("strict");

    const result = await handler(makeEvent(adminEvent.identity));

    expect(result.success).toBe(false);
    expect(dynamoMock.commandCalls(DeleteCommand)).toHaveLength(0);
  });

  test("a caller from another org is refused and nothing is deleted", async () => {
    const result = await handler(
      makeEvent({
        sub: "x",
        claims: {
          "custom:organization": "org-z",
          "cognito:groups": ["architect"],
        },
      }),
    );

    expect(result.success).toBe(false);
    expect(dynamoMock.commandCalls(DeleteCommand)).toHaveLength(0);
  });

  test("a same-org caller without the architect role is refused", async () => {
    const result = await handler(makeEvent(memberEvent.identity));

    expect(result.success).toBe(false);
    expect(result.message).toMatch(/architect/);
    expect(dynamoMock.commandCalls(DeleteCommand)).toHaveLength(0);
  });

  test("a caller with no identity is refused", async () => {
    const result = await handler(makeEvent({}));

    expect(result.success).toBe(false);
    expect(dynamoMock.commandCalls(DeleteCommand)).toHaveLength(0);
  });

  test("a row stamped as an app is not deletable through the agent mutator", async () => {
    dynamoMock.on(GetCommand).resolves({
      Item: { agentId: "legacy-1", orgId: "org-a", citadelKind: "app" },
    });

    const result = await handler(makeEvent(architectEvent.identity));

    expect(result.success).toBe(false);
    expect(dynamoMock.commandCalls(DeleteCommand)).toHaveLength(0);
  });

  test("a row with no kind stamp is treated as an agent", async () => {
    dynamoMock.on(GetCommand).resolves({
      Item: { agentId: "legacy-1", orgId: "org-a", config: "{}" },
    });

    const result = await handler(makeEvent(architectEvent.identity));

    expect(result.success).toBe(true);
  });

  test("a missing row is reported as not found", async () => {
    dynamoMock.on(GetCommand).resolves({});

    const result = await handler(makeEvent(architectEvent.identity));

    expect(result.success).toBe(false);
    expect(result.message).toContain("not found");
    expect(dynamoMock.commandCalls(DeleteCommand)).toHaveLength(0);
  });

  test("the legacy path writes no audit row and runs no reference lookup", async () => {
    await handler(makeEvent(architectEvent.identity));

    expect(mockRecordDeleteAudit).not.toHaveBeenCalled();
    expect(mockFindAgentReferrers).not.toHaveBeenCalled();
  });
});
