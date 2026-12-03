/**
 * grantAppAccess must not demote the last owner, and caller-versus-app
 * organisation checks must treat names that differ only by letter case as one
 * organisation when the organisations table proves it.
 *
 * Last owner: callerMeetsAppRole gives the recorded creator an implicit owner
 * only while the app has no owner entry and the creator has no entry of their
 * own. Granting the sole owner a lower role (or the creator an entry below
 * owner while no owner entry exists) therefore leaves the app without an
 * owner. revokeAppAccess already refuses the equivalent revoke; the grant is
 * refused the same way, under the manifest lock.
 *
 * Organisation case: four apps store "default" while their users' claim is
 * "Default". getApp, the manifest role gate (editor/owner gates) and the
 * updateApp orgId check compared the two by ===. They now go through
 * utils/org-identity.ts. A case-only difference counts only when the live
 * organisation list proves both names are one organisation; every other
 * outcome fails closed. The stored manifests are not rewritten.
 */

process.env.REGISTRY_ID = "test-registry-id";
process.env.APPS_TABLE = "citadel-apps-test";
process.env.WORKFLOWS_TABLE = "citadel-workflows-test";
process.env.AGENT_CONFIG_TABLE = "citadel-agents-test";
process.env.ORGANIZATIONS_TABLE = "citadel-orgs-test";
process.env.EVENT_BUS_NAME = "citadel-agents-test";
process.env.USER_POOL_ID = "us-east-1_test";
process.env.AUTHORITY_UNITS_TABLE = "test-authority-units";
process.env.AWS_REGION = "us-east-1";
delete process.env.MODEL_CATALOG_TABLE;

import {
  EventBridgeClient,
  PutEventsCommand,
} from "@aws-sdk/client-eventbridge";
import { DynamoDBDocumentClient, ScanCommand } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";

const ebMock = mockClient(EventBridgeClient);
const ddbMock = mockClient(DynamoDBDocumentClient);

import {
  seedMockRegistry,
  resetMockRegistry,
  getUpdateResourceCallCount,
} from "./fixtures/registry-service-mock";
import { FakeAppsTable } from "./fixtures/fake-apps-table";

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
    RecordResolutionTimeoutError: actual.RecordResolutionTimeoutError,
    decideRecord: actual.decideRecord,
    DECISION_STATUSES: actual.DECISION_STATUSES,
  };
});

jest.mock("../../utils/appsync-publish", () => ({
  publishAppStatusEvent: jest.fn().mockResolvedValue(undefined),
}));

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
const ORGS_TABLE = "citadel-orgs-test";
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

function seedApp(
  access: Record<string, ReturnType<typeof entry>>,
  orgId = "org-1",
) {
  seedMockRegistry("agent", APP_ID, {
    name: "Test App",
    description: "Test",
    status: "DRAFT",
    customDescriptorContent: JSON.stringify({
      appId: APP_ID,
      citadelKind: "app",
      orgId,
      manifest: {
        orgId,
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

/** What the organisations table scan returns: the live organisation names. */
function liveOrganisations(...names: string[]): void {
  ddbMock
    .on(ScanCommand, { TableName: ORGS_TABLE })
    .resolves({ Items: names.map((name) => ({ name })) });
}

const orgScans = () =>
  ddbMock
    .commandCalls(ScanCommand)
    .filter((c) => c.args[0].input.TableName === ORGS_TABLE);

function emittedTypes(): string[] {
  return ebMock
    .commandCalls(PutEventsCommand)
    .flatMap((c) => c.args[0].input.Entries ?? [])
    .map((e) => e?.DetailType ?? "");
}

const grant = (
  userId: string,
  role: string,
  caller: string,
  orgId = "org-1",
  groups?: string[],
) =>
  invokeHandler(
    makeEvent(
      "grantAppAccess",
      { appId: APP_ID, userId, role },
      { userId: caller, orgId, groups },
    ),
  );

beforeEach(() => {
  resetMockRegistry();
  ebMock.reset();
  ebMock.on(PutEventsCommand).resolves({});
  ddbMock.reset();
  new FakeAppsTable().install(ddbMock);
  liveOrganisations("Default");
  process.env.ORGANIZATIONS_TABLE = ORGS_TABLE;
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("grantAppAccess: the last owner cannot be demoted", () => {
  test("the sole owner cannot be demoted to editor", async () => {
    seedApp({ [CREATOR]: entry("owner") });

    await expect(grant(CREATOR, "editor", CREATOR)).rejects.toThrow(
      /ValidationError: .*last owner.*grant owner to another user first/i,
    );

    expect(getUpdateResourceCallCount()).toBe(0);
    expect(emittedTypes()).not.toContain("app.access.granted");
  });

  test("a sole owner who is not the creator cannot be demoted by another owner-level caller (an admin)", async () => {
    seedApp({ [OTHER_OWNER]: entry("owner"), [EDITOR]: entry("editor") });

    await expect(
      grant(OTHER_OWNER, "viewer", "admin-user", "org-1", ["admin"]),
    ).rejects.toThrow(/last owner/i);

    expect(getUpdateResourceCallCount()).toBe(0);
  });

  test("the creator with no entry, while no owner entry exists, cannot be given a lower role (their implicit owner would end)", async () => {
    seedApp({ [EDITOR]: entry("editor") });

    await expect(grant(CREATOR, "viewer", CREATOR)).rejects.toThrow(
      /ValidationError: .*implicit owner.*grant owner to another user first/i,
    );

    expect(getUpdateResourceCallCount()).toBe(0);
  });

  test("one of two owners can be demoted", async () => {
    seedApp({ [CREATOR]: entry("owner"), [OTHER_OWNER]: entry("owner") });

    await grant(OTHER_OWNER, "editor", CREATOR);

    expect(getUpdateResourceCallCount()).toBe(1);
    expect(emittedTypes()).toContain("app.access.granted");
  });

  test("granting owner to the sole owner again is allowed", async () => {
    seedApp({ [CREATOR]: entry("owner") });

    await grant(CREATOR, "owner", CREATOR);

    expect(getUpdateResourceCallCount()).toBe(1);
  });

  test("granting editor to a new user while an owner remains is allowed", async () => {
    seedApp({ [CREATOR]: entry("owner") });

    await grant(EDITOR, "editor", CREATOR);

    expect(getUpdateResourceCallCount()).toBe(1);
  });

  test("an editor entry can be changed to viewer while an owner remains", async () => {
    seedApp({ [CREATOR]: entry("owner"), [EDITOR]: entry("editor") });

    await grant(EDITOR, "viewer", CREATOR);

    expect(getUpdateResourceCallCount()).toBe(1);
  });

  test("the creator who already holds a non-owner entry can be changed to another non-owner role", async () => {
    seedApp({ [CREATOR]: entry("editor"), [OTHER_OWNER]: entry("owner") });

    await grant(CREATOR, "viewer", OTHER_OWNER);

    expect(getUpdateResourceCallCount()).toBe(1);
  });

  test("the refusal leaves the manifest unchanged, so granting another owner first lets the demote succeed", async () => {
    seedApp({ [CREATOR]: entry("owner") });

    await expect(grant(CREATOR, "editor", CREATOR)).rejects.toThrow(
      /last owner/i,
    );
    await grant(OTHER_OWNER, "owner", CREATOR);
    await grant(CREATOR, "editor", OTHER_OWNER);

    expect(getUpdateResourceCallCount()).toBe(2);
  });
});

describe("caller organisation vs app organisation: letter case", () => {
  const getApp = (orgId: string | undefined, userId = EDITOR) =>
    invokeHandler(makeEvent("getApp", { appId: APP_ID }, { userId, orgId }));

  const updateName = (orgId: string, input: Record<string, unknown> = {}) =>
    invokeHandler(
      makeEvent(
        "updateApp",
        { input: { appId: APP_ID, version: 1, name: "Renamed", ...input } },
        { userId: EDITOR, orgId },
      ),
    );

  const ACCESS = { [CREATOR]: entry("owner"), [EDITOR]: entry("editor") };

  describe("getApp", () => {
    test("a 'Default' caller opens an app stored as 'default' when one live organisation proves it", async () => {
      seedApp(ACCESS, "default");

      const app = (await getApp("Default")) as { appId: string } | null;

      expect(app?.appId).toBe(APP_ID);
    });

    test("a 'default' caller opens an app stored as 'Default'", async () => {
      seedApp(ACCESS, "Default");

      await expect(getApp("default")).resolves.not.toBeNull();
    });

    test("an exact-case match opens the app without reading the organisations table", async () => {
      seedApp(ACCESS, "Default");

      await expect(getApp("Default")).resolves.not.toBeNull();
      expect(orgScans()).toHaveLength(0);
    });

    test("returns null when 'default' and 'Default' are two live organisations", async () => {
      liveOrganisations("Default", "default");
      seedApp(ACCESS, "default");

      await expect(getApp("Default")).resolves.toBeNull();
    });

    test("returns null when the organisations table does not list the name", async () => {
      liveOrganisations("Other");
      seedApp(ACCESS, "default");

      await expect(getApp("Default")).resolves.toBeNull();
    });

    test("returns null when the organisations table cannot be read", async () => {
      ddbMock
        .on(ScanCommand, { TableName: ORGS_TABLE })
        .rejects(new Error("AccessDeniedException"));
      seedApp(ACCESS, "default");

      await expect(getApp("Default")).resolves.toBeNull();
    });

    test("returns null when no organisations table is configured", async () => {
      delete process.env.ORGANIZATIONS_TABLE;
      seedApp(ACCESS, "default");

      await expect(getApp("Default")).resolves.toBeNull();
    });

    test("an organisation that differs by more than case is refused without a lookup", async () => {
      seedApp(ACCESS, "default");

      await expect(getApp("Defaults")).resolves.toBeNull();
      expect(orgScans()).toHaveLength(0);
    });

    test("a caller with no organisation claim is refused", async () => {
      seedApp(ACCESS, "default");

      await expect(getApp(undefined)).resolves.toBeNull();
    });
  });

  describe("the manifest role gate (editor gate on updateApp)", () => {
    test("a 'Default' editor updates an app stored as 'default'", async () => {
      seedApp(ACCESS, "default");

      await expect(updateName("Default")).resolves.toBeDefined();
      expect(getUpdateResourceCallCount()).toBe(1);
    });

    test("the explicit role still decides: a 'Default' viewer cannot edit", async () => {
      seedApp({ ...ACCESS, [EDITOR]: entry("viewer") }, "default");

      await expect(updateName("Default")).rejects.toThrow(/Access denied/);
      expect(getUpdateResourceCallCount()).toBe(0);
    });

    test("a 'Default' caller with no entry is refused even though the organisation matches", async () => {
      seedApp({ [CREATOR]: entry("owner") }, "default");

      await expect(updateName("Default")).rejects.toThrow(/Access denied/);
    });

    test("refuses when 'default' and 'Default' are two live organisations", async () => {
      liveOrganisations("Default", "default");
      seedApp(ACCESS, "default");

      await expect(updateName("Default")).rejects.toThrow(/Access denied/);
      expect(getUpdateResourceCallCount()).toBe(0);
    });

    test("refuses when the organisations table cannot be read", async () => {
      ddbMock
        .on(ScanCommand, { TableName: ORGS_TABLE })
        .rejects(new Error("AccessDeniedException"));
      seedApp(ACCESS, "default");

      await expect(updateName("Default")).rejects.toThrow(/Access denied/);
    });

    test("refuses when no organisations table is configured", async () => {
      delete process.env.ORGANIZATIONS_TABLE;
      seedApp(ACCESS, "default");

      await expect(updateName("Default")).rejects.toThrow(/Access denied/);
    });

    test("reads the organisations table once per request, however many gates run", async () => {
      seedApp(ACCESS, "default");

      await updateName("Default");

      expect(orgScans()).toHaveLength(1);
    });

    test("an owner in a 'Default' claim can grant access on an app stored as 'default'", async () => {
      seedApp({ [CREATOR]: entry("owner") }, "default");

      await grant(EDITOR, "editor", CREATOR, "Default");

      expect(emittedTypes()).toContain("app.access.granted");
    });
  });

  describe("updateApp orgId reassignment check", () => {
    test("accepts an input orgId that is the app's organisation by case", async () => {
      seedApp(ACCESS, "default");

      await expect(
        updateName("default", { orgId: "Default" }),
      ).resolves.toBeDefined();
    });

    test("still rejects an input orgId of another organisation", async () => {
      seedApp(ACCESS, "default");

      await expect(updateName("default", { orgId: "Other" })).rejects.toThrow(
        /orgId cannot be changed/,
      );
      expect(getUpdateResourceCallCount()).toBe(0);
    });

    test("rejects a case-only input orgId when two live organisations differ by case", async () => {
      liveOrganisations("Default", "default");
      seedApp(ACCESS, "default");

      await expect(updateName("default", { orgId: "Default" })).rejects.toThrow(
        /orgId cannot be changed/,
      );
    });
  });
});
