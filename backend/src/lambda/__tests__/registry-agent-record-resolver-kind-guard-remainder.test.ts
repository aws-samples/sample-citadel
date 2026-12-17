/**
 * Unit tests for CIT-856 (remainder of CIT-854, Continuum round 15 decision
 * aa827c4e Q3 A): the app handlers that CIT-854's kind guard did not reach in
 * registry-agent-record-resolver.ts, and the two API key handlers that had a
 * guard but no test of their own.
 *
 * Agents, apps and tools share the registry's `agent` record type and
 * recordId space, and the manifest of an agent record is caller-written
 * (publishAgentManifest, importAgent). The forged record below carries a
 * `manifest.access` owner entry for the caller, so the manifest ACL alone
 * would admit them; only the kind check refuses.
 *
 *   1. revokeAppApiKey and rotateAppApiKey refuse an agent record. Each has
 *      its own guard (it does not go through commitManifestMutation), and a
 *      mutation that removes only those two guards must fail a test.
 *   2. updateApp refuses an agent record before its preflight reads the
 *      forged manifest: a stale `version` or a different `orgId` must not
 *      surface a conflict or validation error that describes the record.
 *   3. ensureAppAgentBindings (no access gate at all, called by the intake
 *      orchestration) refuses an agent record instead of reading its
 *      manifest's agentBindings and itemising a per-agent failure.
 */

process.env.REGISTRY_ID = "test-registry-id";
process.env.APPS_TABLE = "citadel-apps-test";
process.env.WORKFLOWS_TABLE = "citadel-workflows-test";
process.env.AGENT_CONFIG_TABLE = "citadel-agents-test";
process.env.EVENT_BUS_NAME = "citadel-agents-test";
process.env.USER_POOL_ID = "us-east-1_test";
process.env.AUTHORITY_UNITS_TABLE = "test-authority-units";
process.env.AWS_REGION = "us-east-1";

import {
  EventBridgeClient,
  PutEventsCommand,
} from "@aws-sdk/client-eventbridge";
import { mockClient } from "aws-sdk-client-mock";
import { installFakeAppsTable } from "./fixtures/fake-apps-table";

const ebMock = mockClient(EventBridgeClient);
installFakeAppsTable();

import {
  seedMockRegistry,
  resetMockRegistry,
} from "./fixtures/registry-service-mock";

jest.mock("../../services/registry-service", () => {
  const { getMockRegistryService } = jest.requireActual(
    "./fixtures/registry-service-mock",
  );
  const actual = jest.requireActual("../../services/registry-service");
  return {
    RegistryService: jest
      .fn()
      .mockImplementation(() => getMockRegistryService()),
    getRegistryService: jest.fn(() => getMockRegistryService()),
    _resetRegistryService: jest.fn(),
    isRegistryEnabled: jest.fn(() => true),
    TypeMismatchError: actual.TypeMismatchError,
    RegistryLifecycleError: actual.RegistryLifecycleError,
    decideRecord: actual.decideRecord,
    DECISION_STATUSES: actual.DECISION_STATUSES,
  };
});

jest.mock("@aws-sdk/client-cognito-identity-provider", () => ({
  CognitoIdentityProviderClient: jest.fn().mockImplementation(() => ({
    send: jest
      .fn()
      .mockRejectedValue(new Error("Cognito not reachable in test")),
  })),
  AdminGetUserCommand: jest.fn(),
}));

const mockWriteAuditRow = jest.fn().mockResolvedValue("finding-1");
jest.mock("../../utils/governance-ledger-writer", () => ({
  ...jest.requireActual("../../utils/governance-ledger-writer"),
  writeAuditRow: (...args: unknown[]) => mockWriteAuditRow(...args),
}));

const mockSyncNameKeyedRow = jest.fn().mockResolvedValue(undefined);
jest.mock("../registry-sync", () => ({
  ...jest.requireActual("../registry-sync"),
  syncNameKeyedRow: (...args: unknown[]) => mockSyncNameKeyedRow(...args),
}));

import {
  handler,
  ensureAppAgentBindings,
} from "../registry-agent-record-resolver";

type HandlerEvent = Parameters<typeof handler>[0];
const invokeHandler = handler as (event: HandlerEvent) => Promise<unknown>;

function makeEvent(
  fieldName: string,
  args: Record<string, unknown>,
  opts: { userId?: string; orgId?: string } = {},
) {
  const userId = opts.userId ?? "developer-1";
  const orgId = opts.orgId ?? "org-1";
  return {
    info: { fieldName },
    arguments: args,
    identity: {
      sub: userId,
      claims: { sub: userId, "custom:organization": orgId },
    },
  } as unknown as HandlerEvent;
}

/**
 * An AGENT-kind record (stamped `citadelKind: "agent"`) whose caller-written
 * manifest names `developer-1` as an owner of org-1: what publishAgentManifest
 * or importAgent stored before the writers stripped reserved keys.
 */
function seedForgedAgent(): void {
  seedMockRegistry("agent", "agent-1", {
    name: "Imported Agent",
    description: "An agent record, not an app",
    status: "DRAFT",
    customDescriptorContent: JSON.stringify({
      orgId: "org-1",
      createdBy: "architect-1",
      citadelKind: "agent",
      manifest: {
        orgId: "org-1",
        createdBy: "developer-1",
        access: { "developer-1": { role: "owner" } },
        version: 1,
        status: "DRAFT",
        tools: ["some-tool"],
      },
    }),
  });
}

describe("registry-agent-record-resolver — CIT-856 kind guard remainder", () => {
  beforeEach(() => {
    resetMockRegistry();
    ebMock.reset();
    ebMock.on(PutEventsCommand).resolves({});
    mockWriteAuditRow.mockClear();
    mockSyncNameKeyedRow.mockClear();
  });

  test("revokeAppApiKey refuses an agent record whose manifest.access names the caller an owner", async () => {
    seedForgedAgent();

    await expect(
      invokeHandler(
        makeEvent("revokeAppApiKey", { appId: "agent-1", keyId: "key-1" }),
      ),
    ).rejects.toThrow("App not found");
  });

  test("rotateAppApiKey refuses an agent record whose manifest.access names the caller an owner", async () => {
    seedForgedAgent();

    await expect(
      invokeHandler(
        makeEvent("rotateAppApiKey", { appId: "agent-1", keyId: "key-1" }),
      ),
    ).rejects.toThrow("App not found");
  });

  test("updateApp on an agent record answers 'App not found' even for a stale version", async () => {
    seedForgedAgent();

    await expect(
      invokeHandler(
        makeEvent("updateApp", {
          appId: "agent-1",
          input: { appId: "agent-1", name: "Renamed", version: 99 },
        }),
      ),
    ).rejects.toThrow("App not found");
  });

  test("updateApp on an agent record answers 'App not found' for an orgId that differs from the manifest's", async () => {
    seedForgedAgent();

    await expect(
      invokeHandler(
        makeEvent("updateApp", {
          appId: "agent-1",
          input: { appId: "agent-1", name: "Renamed", orgId: "org-2" },
        }),
      ),
    ).rejects.toThrow("App not found");
  });

  test("ensureAppAgentBindings refuses an agent record instead of itemising per-agent failures", async () => {
    seedForgedAgent();

    await expect(
      ensureAppAgentBindings("agent-1", ["agent-2"], "developer-1"),
    ).rejects.toThrow("App not found");
  });
});
