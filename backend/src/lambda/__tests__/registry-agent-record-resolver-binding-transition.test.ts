/**
 * Regression tests for the READY-transition path in `updateAgentBinding`.
 *
 * Context: bindings persisted by legacy / DynamoDB flows can carry a
 * human-readable `agentId` (e.g. `"email_validator_agent"`) rather than the
 * Registry's 12-char recordId. Before this fix, the READY transition called
 * `getResource('agent', input.agentId)` directly, and the Registry SDK
 * rejected the call with:
 *
 *   Value at 'recordId' failed to satisfy constraint: Member must satisfy
 *   regular expression pattern: [a-zA-Z0-9]{12}
 *
 * The fix resolves the agentId through `RegistryService.resolveRecordId`
 * first, which has a fast path for recordIds and a name lookup for legacy
 * values. These tests exercise the transition-validation branch for the
 * three relevant input shapes and verify that non-READY mutations never
 * reach the resolver at all.
 */

process.env.REGISTRY_ID = "test-registry-id";
process.env.APPS_TABLE = "citadel-apps-test";
process.env.WORKFLOWS_TABLE = "citadel-workflows-test";
process.env.AGENT_CONFIG_TABLE = "citadel-agents-test";
process.env.EVENT_BUS_NAME = "citadel-agents-test";
process.env.USER_POOL_ID = "us-east-1_test";
process.env.AUTHORITY_UNITS_TABLE = "test-authority-units";
process.env.APPSYNC_ENDPOINT =
  "https://test-api.appsync-api.us-east-1.amazonaws.com/graphql";
process.env.AWS_REGION = "us-east-1";
process.env.MODEL_CATALOG_TABLE = "citadel-model-catalog-test";

import {
  EventBridgeClient,
  PutEventsCommand,
} from "@aws-sdk/client-eventbridge";
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import { TypeMismatchError } from "../../services/registry-service";

const ebMock = mockClient(EventBridgeClient);
const ddbMock = mockClient(DynamoDBDocumentClient);

/**
 * GetCommand calls other than the #META workflowIds read that builds every
 * mutation response (an app's workflow list is owned by its #META row).
 */
function readsExceptWorkflowIdsOverlay() {
  return ddbMock
    .commandCalls(GetCommand)
    .filter((c) => c.args[0].input.ProjectionExpression !== "workflowIds");
}

// A stable jest.fn() trio so individual tests can override behaviour per-case
// without re-wiring the module mock. `updateResource` is overridden to honour
// the customMetadata → customDescriptorContent translation that the real
// RegistryService performs (the shared fixture leaves the old descriptor
// content in place, which would defeat the projection assertions here).
const resolveRecordIdMock = jest.fn();
const getResourceMock = jest.fn();

/**
 * The app is read twice per updateAgentBinding call: once for the pre-lock
 * access check and once under the manifest lock. Queue both reads.
 */
function mockAppLookup(record: unknown): void {
  getResourceMock.mockResolvedValueOnce(record).mockResolvedValueOnce(record);
}
const updateResourceMock = jest.fn();

jest.mock("../../services/registry-service", () => {
  const actual = jest.requireActual("../../services/registry-service");
  const { getMockRegistryService } = jest.requireActual(
    "./fixtures/registry-service-mock",
  );
  return {
    ...actual,
    RegistryService: jest.fn().mockImplementation(() => {
      const base = getMockRegistryService();
      return {
        ...base,
        resolveRecordId: (...args: unknown[]) => resolveRecordIdMock(...args),
        getResource: (...args: unknown[]) => getResourceMock(...args),
        updateResource: (...args: unknown[]) => updateResourceMock(...args),
      };
    }),
    getRegistryService: jest.fn(() => {
      const base = getMockRegistryService();
      return {
        ...base,
        resolveRecordId: (...args: unknown[]) => resolveRecordIdMock(...args),
        getResource: (...args: unknown[]) => getResourceMock(...args),
        updateResource: (...args: unknown[]) => updateResourceMock(...args),
      };
    }),
    _resetRegistryService: jest.fn(),
    isRegistryEnabled: jest.fn(() => true),
  };
});

jest.mock("../../utils/appsync", () => ({
  getUserId: jest.fn().mockReturnValue("user-123"),
}));

jest.mock("../../utils/appsync-publish", () => ({
  publishAppStatusEvent: jest.fn().mockResolvedValue({}),
}));

// Deterministic governance mode for all tests in this file — avoids a real
// SSM call (governance-flag.ts falls back to 'shadow' on any read failure,
// but a live network attempt in CI is undesirable). Individual tests for
// the record-approval gate itself live in
// registry-agent-record-resolver-approval-gate.test.ts, which overrides
// this mock's resolved value per case.
jest.mock("../../utils/governance-flag", () => ({
  __esModule: true,
  getGovernanceEnforce: jest.fn().mockResolvedValue("shadow"),
}));

jest.mock("uuid", () => ({
  v4: jest.fn().mockReturnValue("test-correlation-id"),
}));

import {
  seedMockRegistry,
  resetMockRegistry,
} from "./fixtures/registry-service-mock";
import { handler } from "../registry-agent-record-resolver";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const APP_RECORD_ID = "app000000001";
const AGENT_RECORD_ID = "agt000000001"; // valid 12-char recordId
const AGENT_NAME = "email_validator_agent"; // legacy human-readable id

function seedAppWithBinding(agentId: string) {
  seedMockRegistry("agent", APP_RECORD_ID, {
    name: "Test App",
    description: "Test",
    status: "DRAFT",
    customDescriptorContent: JSON.stringify({
      appId: APP_RECORD_ID,
      manifest: {
        orgId: "org-1",
        createdBy: "user-123",
        version: 1,
        status: "DRAFT",
        workflowIds: [],
        agentBindings: [
          {
            agentId,
            status: "DESIGN",
            addedAt: "2026-01-01T00:00:00Z",
          },
        ],
        permissions: [],
        configSchema: null,
        configValues: null,
        authConfig: null,
        access: {},
        routingConfig: null,
      },
    }),
  });
}

function activeAgentRecord(recordId: string) {
  return {
    recordId,
    name: "email_validator_agent",
    // APPROVED is the authoritative active signal: the READY gate derives
    // the agent's state from record.status via toInternalState, not from
    // the descriptor mirror (which drifts — see the fabricated-agent tests).
    status: "APPROVED",
    customDescriptorContent: JSON.stringify({
      state: "active",
      citadelKind: "agent",
      orgId: "org-1",
    }),
  };
}

function inactiveAgentRecord(recordId: string) {
  return {
    recordId,
    name: "email_validator_agent",
    status: "DRAFT",
    customDescriptorContent: JSON.stringify({
      state: "draft",
      citadelKind: "agent",
      orgId: "org-1",
    }),
  };
}

type HandlerEvent = Parameters<typeof handler>[0];

// aws-lambda's Handler type declares legacy required context and callback
// parameters, but the implementation is a one-parameter async (event)
// function that never uses them — invoke through the real signature
// (single cast here) so calls don't pass superfluous arguments.
const invokeHandler = handler as (event: HandlerEvent) => Promise<unknown>;

function makeEvent(fieldName: string, args: Record<string, unknown>) {
  return {
    info: { fieldName },
    arguments: args,
    identity: {
      sub: "user-123",
      claims: { sub: "user-123", "custom:organization": "org-1" },
    },
  } as unknown as HandlerEvent;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("updateAgentBinding — READY transition agentId resolution", () => {
  beforeEach(() => {
    resetMockRegistry();
    ebMock.reset();
    ebMock.on(PutEventsCommand).resolves({});
    ddbMock.reset();
    resolveRecordIdMock.mockReset();
    getResourceMock.mockReset();
    updateResourceMock.mockReset();
    // Default: translate the `customMetadata` input (the JSON blob that
    // wraps the new manifest) into `customDescriptorContent` on the
    // returned record, mimicking the real RegistryService. This is what
    // projectAgentApp consumes, so assertions can read the post-update
    // manifest via the normal projection path.
    updateResourceMock.mockImplementation(
      async (
        _type: unknown,
        id: unknown,
        input: { customMetadata?: string },
      ) => ({
        recordId: id,
        name: "Test App",
        status: "DRAFT",
        customDescriptorContent: input.customMetadata,
      }),
    );
  });

  afterAll(() => {
    delete process.env.APPS_TABLE;
    delete process.env.WORKFLOWS_TABLE;
    delete process.env.AGENT_CONFIG_TABLE;
    delete process.env.EVENT_BUS_NAME;
    delete process.env.USER_POOL_ID;
    delete process.env.APPSYNC_ENDPOINT;
    delete process.env.AWS_REGION;
    delete process.env.REGISTRY_ID;
    delete process.env.AUTHORITY_UNITS_TABLE;
  });

  test("succeeds when agentId is already a 12-char recordId and the agent is active", async () => {
    seedAppWithBinding(AGENT_RECORD_ID);
    resolveRecordIdMock.mockImplementation(async (_type, id) => id);
    const appRecord = {
      recordId: APP_RECORD_ID,
      name: "Test App",
      status: "DRAFT",
      customDescriptorContent: JSON.stringify({
        appId: APP_RECORD_ID,
        manifest: {
          orgId: "org-1",
          createdBy: "user-123",
          version: 1,
          status: "DRAFT",
          agentBindings: [
            { agentId: AGENT_RECORD_ID, status: "DESIGN", addedAt: "t" },
          ],
        },
      }),
    };
    getResourceMock.mockImplementation(async (_type: string, id: string) => {
      if (id === APP_RECORD_ID) return appRecord;
      if (id === AGENT_RECORD_ID) return activeAgentRecord(AGENT_RECORD_ID);
      return null;
    });

    const result = await invokeHandler(
      makeEvent("updateAgentBinding", {
        input: {
          appId: APP_RECORD_ID,
          agentId: AGENT_RECORD_ID,
          status: "READY",
        },
      }),
    );

    expect(resolveRecordIdMock).toHaveBeenCalledWith("agent", AGENT_RECORD_ID, {
      orgId: "org-1",
      matchOrg: expect.any(Function),
    });
    expect(result).toMatchObject({
      agentBindings: [
        expect.objectContaining({
          agentId: AGENT_RECORD_ID,
          status: "READY",
        }),
      ],
    });
  });

  test("resolves a human-readable agentId to a recordId before calling getResource", async () => {
    seedAppWithBinding(AGENT_NAME);
    resolveRecordIdMock.mockImplementation(async (_type, id) => {
      if (id === AGENT_NAME) return AGENT_RECORD_ID;
      return id;
    });
    getResourceMock.mockImplementation(async (_type: string, id: string) => {
      if (id === APP_RECORD_ID)
        return {
          recordId: APP_RECORD_ID,
          name: "Test App",
          status: "DRAFT",
          customDescriptorContent: JSON.stringify({
            appId: APP_RECORD_ID,
            manifest: {
              orgId: "org-1",
              createdBy: "user-123",
              version: 1,
              status: "DRAFT",
              agentBindings: [
                { agentId: AGENT_NAME, status: "DESIGN", addedAt: "t" },
              ],
            },
          }),
        };
      if (id === AGENT_RECORD_ID) return activeAgentRecord(AGENT_RECORD_ID);
      return null;
    });

    await invokeHandler(
      makeEvent("updateAgentBinding", {
        input: {
          appId: APP_RECORD_ID,
          agentId: AGENT_NAME,
          status: "READY",
        },
      }),
    );

    // resolveRecordId was consulted for the binding's human name…
    expect(resolveRecordIdMock).toHaveBeenCalledWith("agent", AGENT_NAME, {
      orgId: "org-1",
      matchOrg: expect.any(Function),
    });
    // …and the subsequent getResource call used the resolved recordId, never
    // the raw name (this is the branch that previously hit the SDK regex).
    const agentLookup = getResourceMock.mock.calls.find(
      ([type, id]) => type === "agent" && id === AGENT_RECORD_ID,
    );
    expect(agentLookup).toBeDefined();
    const rawNameLookup = getResourceMock.mock.calls.find(
      ([type, id]) => type === "agent" && id === AGENT_NAME,
    );
    expect(rawNameLookup).toBeUndefined();
  });

  test('surfaces "not found in registry or legacy catalog" when neither resolves', async () => {
    // Distinguishes the genuine missing-agent case (checked against BOTH the
    // registry and the legacy DynamoDB agents table, finding 8304fa1b) from
    // the activation-gate failure. Previously both surfaced the same "must
    // be active" message.
    seedAppWithBinding(AGENT_NAME);
    ddbMock.reset();
    ddbMock.on(GetCommand).resolves({}); // no legacy row either
    resolveRecordIdMock
      .mockRejectedValueOnce(
        new Error(`Registry record not found for agent: ${AGENT_NAME}`),
      )
      .mockRejectedValueOnce(
        new Error(`Registry record not found for agent: ${AGENT_NAME}`),
      );
    mockAppLookup({
      recordId: APP_RECORD_ID,
      name: "Test App",
      status: "DRAFT",
      customDescriptorContent: JSON.stringify({
        appId: APP_RECORD_ID,
        manifest: {
          orgId: "org-1",
          createdBy: "user-123",
          version: 1,
          status: "DRAFT",
          agentBindings: [
            { agentId: AGENT_NAME, status: "DESIGN", addedAt: "t" },
          ],
        },
      }),
    });

    await expect(
      invokeHandler(
        makeEvent("updateAgentBinding", {
          input: {
            appId: APP_RECORD_ID,
            agentId: AGENT_NAME,
            status: "READY",
          },
        }),
      ),
    ).rejects.toThrow("Agent not found in registry or legacy catalog");
  });

  test("promotes to READY for a legacy agent found only in the DynamoDB agents table with state=active", async () => {
    seedAppWithBinding(AGENT_NAME);
    ddbMock.reset();
    ddbMock
      .on(GetCommand, {
        TableName: "citadel-agents-test",
        Key: { agentId: AGENT_NAME },
      })
      .resolves({
        Item: { agentId: AGENT_NAME, state: "active", orgId: "org-1" },
      });
    resolveRecordIdMock
      .mockRejectedValueOnce(
        new Error(`Registry record not found for agent: ${AGENT_NAME}`),
      )
      .mockRejectedValueOnce(
        new Error(`Registry record not found for agent: ${AGENT_NAME}`),
      );
    mockAppLookup({
      recordId: APP_RECORD_ID,
      name: "Test App",
      status: "DRAFT",
      customDescriptorContent: JSON.stringify({
        appId: APP_RECORD_ID,
        manifest: {
          orgId: "org-1",
          createdBy: "user-123",
          version: 1,
          status: "DRAFT",
          agentBindings: [
            { agentId: AGENT_NAME, status: "DESIGN", addedAt: "t" },
          ],
        },
      }),
    });

    const result = await invokeHandler(
      makeEvent("updateAgentBinding", {
        input: {
          appId: APP_RECORD_ID,
          agentId: AGENT_NAME,
          status: "READY",
        },
      }),
    );

    expect(result).toMatchObject({
      agentBindings: [
        expect.objectContaining({ agentId: AGENT_NAME, status: "READY" }),
      ],
    });
  });

  test("throws the activation-gate message for a legacy agent found only in the DynamoDB agents table with a non-active state", async () => {
    seedAppWithBinding(AGENT_NAME);
    ddbMock.reset();
    ddbMock
      .on(GetCommand, {
        TableName: "citadel-agents-test",
        Key: { agentId: AGENT_NAME },
      })
      .resolves({
        Item: { agentId: AGENT_NAME, state: "inactive", orgId: "org-1" },
      });
    resolveRecordIdMock
      .mockRejectedValueOnce(
        new Error(`Registry record not found for agent: ${AGENT_NAME}`),
      )
      .mockRejectedValueOnce(
        new Error(`Registry record not found for agent: ${AGENT_NAME}`),
      );
    mockAppLookup({
      recordId: APP_RECORD_ID,
      name: "Test App",
      status: "DRAFT",
      customDescriptorContent: JSON.stringify({
        appId: APP_RECORD_ID,
        manifest: {
          orgId: "org-1",
          createdBy: "user-123",
          version: 1,
          status: "DRAFT",
          agentBindings: [
            { agentId: AGENT_NAME, status: "DESIGN", addedAt: "t" },
          ],
        },
      }),
    });

    await expect(
      invokeHandler(
        makeEvent("updateAgentBinding", {
          input: {
            appId: APP_RECORD_ID,
            agentId: AGENT_NAME,
            status: "READY",
          },
        }),
      ),
    ).rejects.toThrow("Agent must be active before it can be marked as ready");
  });

  test("propagates RecordResolutionTimeoutError unchanged (finding ce7daab8) instead of a misleading activation-gate message", async () => {
    // The bounded enumeration fallback in resolveRecordId throws a
    // structured, distinct error when its time/page budget is exhausted —
    // this must reach the caller as-is, not be remapped to "not found" or
    // "must be active", so the client can tell a timeout apart from either.
    const { RecordResolutionTimeoutError } = jest.requireActual(
      "../../services/registry-service",
    );
    seedAppWithBinding(AGENT_NAME);
    // The org/kind guard resolves the agent normally (same-org agent record).
    // The READY gate then gets the timeout error (propagated as-is).
    resolveRecordIdMock
      .mockResolvedValueOnce(AGENT_RECORD_ID)
      .mockRejectedValueOnce(
        new RecordResolutionTimeoutError("agent", AGENT_NAME),
      );
    const appRecordWithBinding = {
      recordId: APP_RECORD_ID,
      name: "Test App",
      status: "DRAFT",
      customDescriptorContent: JSON.stringify({
        appId: APP_RECORD_ID,
        manifest: {
          orgId: "org-1",
          createdBy: "user-123",
          version: 1,
          status: "DRAFT",
          agentBindings: [
            { agentId: AGENT_NAME, status: "DESIGN", addedAt: "t" },
          ],
        },
      }),
    };

    getResourceMock.mockImplementation(async (_type: string, id: string) => {
      if (id === AGENT_RECORD_ID) return activeAgentRecord(AGENT_RECORD_ID);
      return appRecordWithBinding;
    });

    await expect(
      invokeHandler(
        makeEvent("updateAgentBinding", {
          input: {
            appId: APP_RECORD_ID,
            agentId: AGENT_NAME,
            status: "READY",
          },
        }),
      ),
    ).rejects.toBeInstanceOf(RecordResolutionTimeoutError);
    // Only the org guard's lookup reaches the agent record; the READY gate's
    // lookup is never reached when resolution timed out.
    const agentLookups = getResourceMock.mock.calls.filter(
      ([type, id]) => type === "agent" && id !== APP_RECORD_ID,
    );
    expect(agentLookups).toHaveLength(1);
  });

  test("surfaces the activation-gate error when getResource throws TypeMismatchError on the resolved agent", async () => {
    // Simulates the case where the resolved recordId exists but is not an
    // agent record (or the SDK otherwise rejects the lookup with a type
    // mismatch). The caller must see the normal activation-gate message
    // rather than a raw SDK validation error.
    seedAppWithBinding(AGENT_NAME);
    resolveRecordIdMock.mockResolvedValue(AGENT_RECORD_ID);
    let agentReads = 0;
    getResourceMock.mockImplementation(async (_type: string, id: string) => {
      if (id === APP_RECORD_ID)
        return {
          recordId: APP_RECORD_ID,
          name: "Test App",
          status: "DRAFT",
          customDescriptorContent: JSON.stringify({
            appId: APP_RECORD_ID,
            manifest: {
              orgId: "org-1",
              createdBy: "user-123",
              version: 1,
              status: "DRAFT",
              agentBindings: [
                { agentId: AGENT_NAME, status: "DESIGN", addedAt: "t" },
              ],
            },
          }),
        };
      // Agent lookups: the org guard's read succeeds, then the READY gate's
      // read throws TypeMismatchError.
      agentReads += 1;
      if (agentReads === 1) return activeAgentRecord(AGENT_RECORD_ID);
      throw new TypeMismatchError(
        `Record ${id} exists but is not an agent (no manifest)`,
      );
    });

    await expect(
      invokeHandler(
        makeEvent("updateAgentBinding", {
          input: {
            appId: APP_RECORD_ID,
            agentId: AGENT_NAME,
            status: "READY",
          },
        }),
      ),
    ).rejects.toThrow("Agent must be active before it can be marked as ready");
  });

  test("throws the activation-gate error when the resolved agent is not in active state", async () => {
    seedAppWithBinding(AGENT_RECORD_ID);
    resolveRecordIdMock.mockResolvedValue(AGENT_RECORD_ID);
    getResourceMock.mockImplementation(async (_type: string, id: string) => {
      if (id === APP_RECORD_ID)
        return {
          recordId: APP_RECORD_ID,
          name: "Test App",
          status: "DRAFT",
          customDescriptorContent: JSON.stringify({
            appId: APP_RECORD_ID,
            manifest: {
              orgId: "org-1",
              createdBy: "user-123",
              version: 1,
              status: "DRAFT",
              agentBindings: [
                { agentId: AGENT_RECORD_ID, status: "DESIGN", addedAt: "t" },
              ],
            },
          }),
        };
      return inactiveAgentRecord(AGENT_RECORD_ID);
    });

    await expect(
      invokeHandler(
        makeEvent("updateAgentBinding", {
          input: {
            appId: APP_RECORD_ID,
            agentId: AGENT_RECORD_ID,
            status: "READY",
          },
        }),
      ),
    ).rejects.toThrow("Agent must be active before it can be marked as ready");
  });

  test("promotes to READY for a registry-fabricated agent whose descriptor still says inactive but whose record status is APPROVED", async () => {
    // Dual-store regression: the fabricator writes descriptor
    // `state: 'inactive'` and intakeActivateProjectAgents flips ONLY
    // record.status → APPROVED (SubmitRegistryRecordForApproval never
    // rewrites the descriptor). The authoritative state is
    // toInternalState(record.status); the stale descriptor mirror must not
    // block the READY promotion.
    seedAppWithBinding(AGENT_RECORD_ID);
    resolveRecordIdMock.mockResolvedValue(AGENT_RECORD_ID);
    const fabricatedAgent = {
      recordId: AGENT_RECORD_ID,
      name: "fabricated_agent",
      status: "APPROVED",
      customDescriptorContent: JSON.stringify({
        citadelKind: "agent",
        orgId: "org-1",
        categories: ["worker"],
        state: "inactive", // stale — never updated by activation
        manifest: { name: "fabricated_agent", tools: [] },
        sourceProjectId: "sess-1111",
      }),
    };
    getResourceMock.mockImplementation(async (_type: string, id: string) => {
      if (id === APP_RECORD_ID)
        return {
          recordId: APP_RECORD_ID,
          name: "Test App",
          status: "DRAFT",
          customDescriptorContent: JSON.stringify({
            appId: APP_RECORD_ID,
            manifest: {
              orgId: "org-1",
              createdBy: "user-123",
              version: 1,
              status: "DRAFT",
              agentBindings: [
                { agentId: AGENT_RECORD_ID, status: "DESIGN", addedAt: "t" },
              ],
            },
          }),
        };
      return fabricatedAgent;
    });

    const result = await invokeHandler(
      makeEvent("updateAgentBinding", {
        input: {
          appId: APP_RECORD_ID,
          agentId: AGENT_RECORD_ID,
          status: "READY",
        },
      }),
    );

    expect(result).toMatchObject({
      agentBindings: [
        expect.objectContaining({ agentId: AGENT_RECORD_ID, status: "READY" }),
      ],
    });
  });

  test("rejects READY when the descriptor claims active but the record status is DRAFT (drift false-positive closed)", async () => {
    // The inverse drift: a descriptor whose `state` defaulted/stuck at
    // 'active' must not let a non-activated (DRAFT) agent flip live.
    seedAppWithBinding(AGENT_RECORD_ID);
    resolveRecordIdMock.mockResolvedValue(AGENT_RECORD_ID);
    getResourceMock.mockImplementation(async (_type: string, id: string) => {
      if (id === APP_RECORD_ID)
        return {
          recordId: APP_RECORD_ID,
          name: "Test App",
          status: "DRAFT",
          customDescriptorContent: JSON.stringify({
            appId: APP_RECORD_ID,
            manifest: {
              orgId: "org-1",
              createdBy: "user-123",
              version: 1,
              status: "DRAFT",
              agentBindings: [
                { agentId: AGENT_RECORD_ID, status: "DESIGN", addedAt: "t" },
              ],
            },
          }),
        };
      return {
        recordId: AGENT_RECORD_ID,
        name: "drifted_agent",
        status: "DRAFT",
        customDescriptorContent: JSON.stringify({
          state: "active",
          citadelKind: "agent",
          orgId: "org-1",
        }),
      };
    });

    await expect(
      invokeHandler(
        makeEvent("updateAgentBinding", {
          input: {
            appId: APP_RECORD_ID,
            agentId: AGENT_RECORD_ID,
            status: "READY",
          },
        }),
      ),
    ).rejects.toThrow("Agent must be active before it can be marked as ready");
  });

  test("does not invoke resolveRecordId or agent getResource when the transition is not READY", async () => {
    // Updating a binding back to DESIGN (or editing a non-status field) is
    // a pure manifest mutation and must never touch the activation gate.
    // However, the kind/org guard (CIT-247, CIT-486) DOES call
    // resolveRecordId/getResource to verify the bound entity is an agent of
    // the app's organisation — that is independent of the READY gate.
    seedAppWithBinding(AGENT_NAME);
    resolveRecordIdMock.mockImplementation(async (_type, id) => id);
    getResourceMock.mockImplementation(async (_type: string, id: string) => {
      if (id === APP_RECORD_ID)
        return {
          recordId: APP_RECORD_ID,
          name: "Test App",
          status: "DRAFT",
          customDescriptorContent: JSON.stringify({
            appId: APP_RECORD_ID,
            manifest: {
              orgId: "org-1",
              createdBy: "user-123",
              version: 1,
              status: "DRAFT",
              agentBindings: [
                { agentId: AGENT_NAME, status: "READY", addedAt: "t" },
              ],
            },
          }),
        };
      // Org/kind guard lookup for AGENT_NAME — null (legacy agent, no
      // registry record); the legacy agents-table row below satisfies it.
      return null;
    });
    ddbMock
      .on(GetCommand, {
        TableName: "citadel-agents-test",
        Key: { agentId: AGENT_NAME },
      })
      .resolves({
        Item: { agentId: AGENT_NAME, state: "active", orgId: "org-1" },
      });

    await invokeHandler(
      makeEvent("updateAgentBinding", {
        input: {
          appId: APP_RECORD_ID,
          agentId: AGENT_NAME,
          status: "DESIGN",
        },
      }),
    );

    // The guard calls resolveRecordId, but the READY gate does NOT.
    // Verify resolveRecordId was called exactly once (by the guard).
    expect(resolveRecordIdMock).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// modelOverride catalog validation (feature/configurable-model-selection)
//
// Non-breaking contract:
//   - Validation runs ONLY when a non-empty modelOverride is set/changed to a
//     value that differs from the currently-stored binding value.
//   - Empty string (clear), unchanged values, and legacy values are
//     grandfathered — never validated.
//   - When MODEL_CATALOG_TABLE is not configured the helper is a safe no-op.
// Uses generic placeholder catalog keys — no real model-id literals.
// ---------------------------------------------------------------------------
describe("updateAgentBinding — modelOverride catalog validation", () => {
  const CATALOG_TABLE = "citadel-model-catalog-test";
  const ENABLED_KEY = "catalog-model-enabled";
  const DISABLED_KEY = "catalog-model-disabled";
  const UNKNOWN_KEY = "catalog-model-unknown";
  const LEGACY_KEY = "legacy-model-key";

  beforeEach(() => {
    resetMockRegistry();
    ebMock.reset();
    ebMock.on(PutEventsCommand).resolves({});
    ddbMock.reset();
    resolveRecordIdMock.mockReset();
    getResourceMock.mockReset();
    updateResourceMock.mockReset();
    updateResourceMock.mockImplementation(
      async (
        _type: unknown,
        id: unknown,
        input: { customMetadata?: string },
      ) => ({
        recordId: id,
        name: "Test App",
        status: "DRAFT",
        customDescriptorContent: input.customMetadata,
      }),
    );
    process.env.MODEL_CATALOG_TABLE = CATALOG_TABLE;
  });

  afterAll(() => {
    delete process.env.MODEL_CATALOG_TABLE;
  });

  // Seeds the app lookup (getResource call #1) with a single agent binding
  // that optionally already carries a stored modelOverride.
  function seedApp(existingModelOverride?: string) {
    // The bound agent is read by the org guard, so it must resolve too.
    resolveRecordIdMock.mockImplementation(async (_type, id) => id);
    getResourceMock.mockImplementation(async (_type: string, id: string) => {
      if (id === AGENT_RECORD_ID) return activeAgentRecord(AGENT_RECORD_ID);
      return {
        recordId: APP_RECORD_ID,
        name: "Test App",
        status: "DRAFT",
        customDescriptorContent: JSON.stringify({
          appId: APP_RECORD_ID,
          manifest: {
            orgId: "org-1",
            createdBy: "user-123",
            version: 1,
            status: "DRAFT",
            agentBindings: [
              {
                agentId: AGENT_RECORD_ID,
                status: "DESIGN",
                addedAt: "t",
                ...(existingModelOverride !== undefined && {
                  modelOverride: existingModelOverride,
                }),
              },
            ],
          },
        }),
      };
    });
  }

  function bindingEvent(modelOverride: string) {
    return makeEvent("updateAgentBinding", {
      input: { appId: APP_RECORD_ID, agentId: AGENT_RECORD_ID, modelOverride },
    });
  }

  test("(a) changing modelOverride to an enabled catalog key succeeds", async () => {
    seedApp();
    ddbMock
      .on(GetCommand, {
        TableName: CATALOG_TABLE,
        Key: { modelKey: ENABLED_KEY },
      })
      .resolves({ Item: { modelKey: ENABLED_KEY, status: "enabled" } });

    const result = await invokeHandler(bindingEvent(ENABLED_KEY));

    expect(readsExceptWorkflowIdsOverlay()).toHaveLength(1);
    expect(result).toMatchObject({
      agentBindings: [expect.objectContaining({ modelOverride: ENABLED_KEY })],
    });
  });

  test("(b) changing modelOverride to an unknown catalog key throws", async () => {
    seedApp();
    ddbMock.on(GetCommand).resolves({}); // no Item

    await expect(invokeHandler(bindingEvent(UNKNOWN_KEY))).rejects.toThrow(
      "not found in the model catalog",
    );
    // Nothing persisted when validation fails.
    expect(updateResourceMock).not.toHaveBeenCalled();
  });

  test("(c) changing modelOverride to a disabled catalog key throws", async () => {
    seedApp();
    ddbMock
      .on(GetCommand)
      .resolves({ Item: { modelKey: DISABLED_KEY, status: "disabled" } });

    await expect(invokeHandler(bindingEvent(DISABLED_KEY))).rejects.toThrow(
      "is not enabled",
    );
    expect(updateResourceMock).not.toHaveBeenCalled();
  });

  test("(d) empty string clears the override without catalog validation", async () => {
    seedApp(LEGACY_KEY);

    const result = await invokeHandler(bindingEvent(""));

    expect(readsExceptWorkflowIdsOverlay()).toHaveLength(0);
    expect(result).toMatchObject({
      agentBindings: [expect.objectContaining({ modelOverride: "" })],
    });
  });

  test("(e) unchanged legacy value is grandfathered — no catalog validation", async () => {
    seedApp(LEGACY_KEY);

    const result = await invokeHandler(bindingEvent(LEGACY_KEY));

    expect(readsExceptWorkflowIdsOverlay()).toHaveLength(0);
    expect(result).toMatchObject({
      agentBindings: [expect.objectContaining({ modelOverride: LEGACY_KEY })],
    });
  });

  test("unset MODEL_CATALOG_TABLE is a safe no-op (changed override still persists)", async () => {
    delete process.env.MODEL_CATALOG_TABLE;
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    seedApp();

    const result = await invokeHandler(bindingEvent("catalog-model-some-new"));

    // No catalog read attempted, mutation still persisted (non-breaking).
    expect(readsExceptWorkflowIdsOverlay()).toHaveLength(0);
    expect(warnSpy).toHaveBeenCalled();
    expect(result).toMatchObject({
      agentBindings: [
        expect.objectContaining({ modelOverride: "catalog-model-some-new" }),
      ],
    });
    warnSpy.mockRestore();
  });
});
