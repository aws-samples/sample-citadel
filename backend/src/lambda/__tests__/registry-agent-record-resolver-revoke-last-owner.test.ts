/**
 * revokeAppAccess must not remove the last owner of an app.
 *
 * Why: callerMeetsAppRole grants the recorded creator an implicit owner while
 * the app has no owner entry and the creator has no entry of their own. So
 * revoking the creator's only owner entry did nothing useful: the creator
 * regained owner through the fallback, and an owner the caller meant to
 * remove stayed in control. Revoking any other last owner left the app with
 * no owner, or handed it to the creator without a grant. The revoke is
 * refused instead; the caller grants another owner first.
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
// Manifest writes take a per-app lock row in the AppsTable (CIT-462 B).
installFakeAppsTable();

import {
  seedMockRegistry,
  resetMockRegistry,
  getUpdateResourceCallCount,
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

import { handler } from "../registry-agent-record-resolver";

type HandlerEvent = Parameters<typeof handler>[0];
const invokeHandler = handler as (event: HandlerEvent) => Promise<unknown>;

const APP_ID = "app-1";
const APP_ORG = "org-1";
const CREATOR = "creator-user";
const OTHER_OWNER = "other-owner";
const EDITOR = "editor-user";

function makeEvent(
  fieldName: string,
  args: Record<string, unknown>,
  opts: { userId: string; orgId?: string; groups?: string[] },
) {
  const claims: Record<string, unknown> = { sub: opts.userId };
  if (opts.orgId !== undefined) claims["custom:organization"] = opts.orgId;
  if (opts.groups !== undefined) claims["cognito:groups"] = opts.groups;
  return {
    info: { fieldName },
    arguments: args,
    identity: { sub: opts.userId, claims },
  } as unknown as HandlerEvent;
}

function entry(role: string) {
  return {
    role,
    grantedAt: "2024-01-01T00:00:00Z",
    grantedBy: "system",
  };
}

function seedApp(access: Record<string, ReturnType<typeof entry>>) {
  seedMockRegistry("agent", APP_ID, {
    name: "Test App",
    description: "Test",
    status: "DRAFT",
    customDescriptorContent: JSON.stringify({
      appId: APP_ID,
      manifest: {
        orgId: APP_ORG,
        createdBy: CREATOR,
        version: 1,
        status: "DRAFT",
        workflowIds: [],
        agentBindings: [],
        permissions: [],
        configSchema: null,
        configValues: null,
        authConfig: null,
        access,
        routingConfig: null,
      },
    }),
  });
}

const revoke = (userId: string, caller: string, groups?: string[]) =>
  invokeHandler(
    makeEvent(
      "revokeAppAccess",
      { appId: APP_ID, userId },
      { userId: caller, orgId: APP_ORG, groups },
    ),
  );

const grant = (userId: string, role: string, caller: string) =>
  invokeHandler(
    makeEvent(
      "grantAppAccess",
      { appId: APP_ID, userId, role },
      { userId: caller, orgId: APP_ORG },
    ),
  );

function emittedTypes(): string[] {
  return ebMock
    .commandCalls(PutEventsCommand)
    .flatMap((c) => c.args[0].input.Entries ?? [])
    .map((e) => e?.DetailType ?? "");
}

describe("revokeAppAccess — the last owner cannot be revoked", () => {
  beforeEach(() => {
    resetMockRegistry();
    ebMock.reset();
    ebMock.on(PutEventsCommand).resolves({});
  });

  test("the creator, sole owner, cannot revoke themselves (they would regain owner through the fallback)", async () => {
    seedApp({ [CREATOR]: entry("owner") });

    await expect(revoke(CREATOR, CREATOR)).rejects.toThrow(
      /ValidationError: .*last owner.*grant owner to another user first/i,
    );

    expect(getUpdateResourceCallCount()).toBe(0);
    expect(emittedTypes()).not.toContain("app.access.revoked");
  });

  test("an admin cannot revoke the sole owner either", async () => {
    seedApp({ [CREATOR]: entry("owner") });

    await expect(revoke(CREATOR, "admin-user", ["admin"])).rejects.toThrow(
      /last owner/i,
    );

    expect(getUpdateResourceCallCount()).toBe(0);
  });

  test("a sole owner who is not the creator cannot be revoked (the creator would be handed the app)", async () => {
    seedApp({ [OTHER_OWNER]: entry("owner"), [EDITOR]: entry("editor") });

    await expect(revoke(OTHER_OWNER, OTHER_OWNER)).rejects.toThrow(
      /last owner/i,
    );

    expect(getUpdateResourceCallCount()).toBe(0);
  });

  test("the regain case: revoking a demoted creator's entry while no owner exists is refused", async () => {
    seedApp({ [CREATOR]: entry("editor") });

    await expect(revoke(CREATOR, "admin-user", ["admin"])).rejects.toThrow(
      /ValidationError: .*implicit owner.*grant owner to another user first/i,
    );

    expect(getUpdateResourceCallCount()).toBe(0);
  });

  test("with a second owner granted first, the creator's owner entry can be revoked", async () => {
    seedApp({ [CREATOR]: entry("owner") });

    await grant(OTHER_OWNER, "owner", CREATOR);
    await revoke(CREATOR, OTHER_OWNER);

    expect(emittedTypes()).toContain("app.access.revoked");
  });

  test("after that revoke the creator does not regain owner", async () => {
    seedApp({ [CREATOR]: entry("owner") });
    await grant(OTHER_OWNER, "owner", CREATOR);
    await revoke(CREATOR, OTHER_OWNER);
    const updatesBefore = getUpdateResourceCallCount();

    await expect(grant("someone", "viewer", CREATOR)).rejects.toThrow(
      /Access denied/,
    );

    expect(getUpdateResourceCallCount()).toBe(updatesBefore);
  });

  test("revoking an editor is allowed while an owner remains", async () => {
    seedApp({ [CREATOR]: entry("owner"), [EDITOR]: entry("editor") });

    await revoke(EDITOR, CREATOR);

    expect(getUpdateResourceCallCount()).toBe(1);
    expect(emittedTypes()).toContain("app.access.revoked");
  });

  test("revoking one of two owners is allowed", async () => {
    seedApp({ [CREATOR]: entry("owner"), [OTHER_OWNER]: entry("owner") });

    await revoke(OTHER_OWNER, CREATOR);

    expect(getUpdateResourceCallCount()).toBe(1);
  });

  test("the refusal leaves the manifest unchanged, so a retry after granting succeeds", async () => {
    seedApp({ [CREATOR]: entry("owner") });

    await expect(revoke(CREATOR, CREATOR)).rejects.toThrow(/last owner/i);
    await grant(OTHER_OWNER, "owner", CREATOR);
    await revoke(CREATOR, CREATOR);

    expect(emittedTypes()).toContain("app.access.revoked");
  });
});
