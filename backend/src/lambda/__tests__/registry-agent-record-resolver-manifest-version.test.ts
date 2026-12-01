/**
 * RED-first tests for CIT-462 part B (decision 6af3d3f1, Continuum MEDIUM
 * 01a22e89520f74): every app manifest write is a read-modify-write of the
 * whole `customDescriptorContent`, so two concurrent writers silently
 * clobbered each other (lost update), and a stale write could even restore an
 * access grant that an owner had just revoked.
 *
 * The write path now reads the record, re-checks the caller's role against
 * THAT manifest, applies the mutation, and writes with the record version it
 * read. A stale version is refused by the registry (ConflictException), and the
 * resolver re-reads, re-authorizes and re-applies, up to 3 attempts.
 *
 * Concurrency is simulated with the shared registry mock fixture's
 * `setBeforeUpdateResourceHook` + `simulateConcurrentWrite`: the competing
 * writer commits between the resolver's read and its write.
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

const ebMock = mockClient(EventBridgeClient);

import {
  seedMockRegistry,
  resetMockRegistry,
  getUpdateResourceCallCount,
  getGetResourceCallCount,
  setBeforeUpdateResourceHook,
  simulateConcurrentWrite,
  readMockDescriptor,
  type MockDescriptor,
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
const AGENT_ID = "agent-1";
const APP_ORG = "org-1";
const OWNER_ID = "owner-user";
const EDITOR_ID = "editor-user";
const OTHER_EDITOR_ID = "other-editor";
const VICTIM_ID = "revoked-user";

function makeEvent(
  fieldName: string,
  args: Record<string, unknown>,
  userId: string,
): HandlerEvent {
  return {
    info: { fieldName },
    arguments: args,
    identity: {
      sub: userId,
      claims: { sub: userId, "custom:organization": APP_ORG },
    },
  } as unknown as HandlerEvent;
}

const grant = (role: string) => ({
  role,
  grantedAt: "2024-01-01T00:00:00Z",
  grantedBy: OWNER_ID,
});

function seedApp(): void {
  seedMockRegistry("agent", APP_ID, {
    name: "Test App",
    description: "Test",
    status: "DRAFT",
    recordVersion: "1",
    customDescriptorContent: JSON.stringify({
      appId: APP_ID,
      manifest: {
        orgId: APP_ORG,
        version: 1,
        status: "DRAFT",
        workflowIds: [],
        agentBindings: [
          { agentId: AGENT_ID, status: "DESIGN", addedAt: "2024-01-01" },
        ],
        permissions: [
          {
            permissionId: "perm-x",
            actions: ["bedrock:InvokeModel"],
            resources: ["*"],
          },
        ],
        configSchema: null,
        configValues: null,
        authConfig: null,
        access: {
          [OWNER_ID]: grant("owner"),
          [EDITOR_ID]: grant("editor"),
          [OTHER_EDITOR_ID]: grant("editor"),
          [VICTIM_ID]: grant("viewer"),
        },
        routingConfig: null,
      },
    }),
  });
  // The bound agent must exist as an agent record for updateAgentBinding.
  seedMockRegistry("agent", AGENT_ID, {
    name: "Bound Agent",
    description: "agent",
    status: "APPROVED",
    customDescriptorContent: JSON.stringify({
      manifest: { orgId: APP_ORG },
      state: "active",
    }),
  });
}

/** The competing writer commits `mutate` once, before the resolver's first write. */
function competingWriteOnce(
  mutate: (descriptor: Record<string, any>) => void, // eslint-disable-line @typescript-eslint/no-explicit-any
): void {
  let fired = false;
  setBeforeUpdateResourceHook(({ type, id }) => {
    if (fired || id !== APP_ID) return;
    fired = true;
    simulateConcurrentWrite(type, id, mutate);
  });
}

/** The competing writer commits on every write attempt (never lets it through). */
function competingWriteAlways(): void {
  let n = 0;
  setBeforeUpdateResourceHook(({ type, id }) => {
    if (id !== APP_ID) return;
    n += 1;
    simulateConcurrentWrite(type, id, (d) => {
      d.manifest.routingConfig = { churn: n };
    });
  });
}

const manifestOf = () => readMockDescriptor("agent", APP_ID).manifest;

describe("app manifest writes are serialised with the registry record version", () => {
  beforeEach(() => {
    resetMockRegistry();
    ebMock.reset();
    ebMock.on(PutEventsCommand).resolves({});
    jest.spyOn(console, "warn").mockImplementation(() => {});
    jest.spyOn(console, "error").mockImplementation(() => {});
    seedApp();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe("stale version -> conflict -> retry re-reads and re-applies", () => {
    test("a concurrent write is not lost: the retry re-applies on top of it", async () => {
      competingWriteOnce((d) => {
        d.manifest.permissions.push({
          permissionId: "perm-concurrent",
          actions: ["bedrock:InvokeModel"],
          resources: ["*"],
        });
      });

      await invokeHandler(
        makeEvent(
          "addAppComponent",
          {
            appId: APP_ID,
            component: {
              type: "permission",
              data: JSON.stringify({
                permissionId: "perm-mine",
                actions: ["bedrock:InvokeModel"],
                resources: ["*"],
              }),
            },
          },
          EDITOR_ID,
        ),
      );

      const ids = manifestOf().permissions.map(
        (p: { permissionId: string }) => p.permissionId,
      );
      expect(ids.sort()).toEqual(["perm-concurrent", "perm-mine", "perm-x"]);
      expect(getUpdateResourceCallCount()).toBe(2);
    });

    test("the retry reads the record again", async () => {
      competingWriteOnce((d) => {
        d.manifest.routingConfig = { by: "someone-else" };
      });

      await invokeHandler(
        makeEvent(
          "setAppAuthConfig",
          { appId: APP_ID, authConfig: { type: "API_KEY" } },
          EDITOR_ID,
        ),
      );

      expect(getGetResourceCallCount("agent", APP_ID)).toBeGreaterThanOrEqual(
        2,
      );
      expect(manifestOf().authConfig).toEqual({ type: "API_KEY" });
      expect(manifestOf().routingConfig).toEqual({ by: "someone-else" });
    });

    test("the first write carries the version it read", async () => {
      const seen: Array<string | undefined> = [];
      setBeforeUpdateResourceHook(({ expectedVersion }) => {
        seen.push(expectedVersion);
      });

      await invokeHandler(
        makeEvent(
          "setAppAuthConfig",
          { appId: APP_ID, authConfig: { type: "API_KEY" } },
          EDITOR_ID,
        ),
      );

      expect(seen).toEqual(["1"]);
    });

    test("the retry carries the NEW version, not the stale one", async () => {
      const seen: Array<string | undefined> = [];
      let fired = false;
      setBeforeUpdateResourceHook(({ type, id, expectedVersion }) => {
        seen.push(expectedVersion);
        if (!fired) {
          fired = true;
          simulateConcurrentWrite(type, id, (d) => {
            d.manifest.routingConfig = { by: "someone-else" };
          });
        }
      });

      await invokeHandler(
        makeEvent(
          "setAppAuthConfig",
          { appId: APP_ID, authConfig: { type: "API_KEY" } },
          EDITOR_ID,
        ),
      );

      expect(seen).toEqual(["1", "2"]);
    });

    test("the config version check runs against the fresh manifest on retry", async () => {
      // A competing write that bumps manifest.version makes the caller's
      // `version` argument stale: the retry must surface the existing
      // 'Conflict: app was modified concurrently' error, not overwrite.
      competingWriteOnce((d) => {
        d.manifest.version = 2;
      });

      await expect(
        invokeHandler(
          makeEvent(
            "setAppConfigValues",
            { appId: APP_ID, values: { a: 1 }, version: 1 },
            EDITOR_ID,
          ),
        ),
      ).rejects.toThrow(/Conflict: app was modified concurrently/);

      expect(manifestOf().configValues).toBeNull();
    });
  });

  describe("revoke followed by a stale write cannot restore access", () => {
    test("a stale editor write does not bring back a grant the owner just revoked", async () => {
      // The editor read the manifest while VICTIM_ID still had a grant; the
      // owner revokes it before the editor's write lands.
      competingWriteOnce((d) => {
        delete d.manifest.access[VICTIM_ID];
      });

      await invokeHandler(
        makeEvent(
          "setAppAuthConfig",
          { appId: APP_ID, authConfig: { type: "API_KEY" } },
          EDITOR_ID,
        ),
      );

      expect(manifestOf().access[VICTIM_ID]).toBeUndefined();
      expect(manifestOf().authConfig).toEqual({ type: "API_KEY" });
    });

    test("revokeAppAccess followed by a stale grantAppAccess of the same user is re-applied, not resurrected from the stale copy", async () => {
      // Owner A grants EDITOR2 while owner B concurrently revokes VICTIM_ID.
      // The stale copy still has VICTIM_ID: it must not be written back.
      competingWriteOnce((d) => {
        delete d.manifest.access[VICTIM_ID];
      });

      await invokeHandler(
        makeEvent(
          "grantAppAccess",
          { appId: APP_ID, userId: "new-user", role: "viewer" },
          OWNER_ID,
        ),
      );

      expect(manifestOf().access[VICTIM_ID]).toBeUndefined();
      expect(manifestOf().access["new-user"]).toBeDefined();
    });
  });

  describe("authorization is re-checked against the fresh manifest on retry", () => {
    test("an editor revoked mid-flight is denied on retry and writes nothing", async () => {
      competingWriteOnce((d) => {
        delete d.manifest.access[EDITOR_ID];
      });

      await expect(
        invokeHandler(
          makeEvent(
            "setAppAuthConfig",
            { appId: APP_ID, authConfig: { type: "API_KEY" } },
            EDITOR_ID,
          ),
        ),
      ).rejects.toThrow(/Access denied/);

      expect(manifestOf().authConfig).toBeNull();
      expect(manifestOf().access[EDITOR_ID]).toBeUndefined();
      // First write conflicted; the retry was refused before a second write.
      expect(getUpdateResourceCallCount()).toBe(1);
    });

    test("an owner demoted mid-flight cannot complete grantAppAccess", async () => {
      competingWriteOnce((d) => {
        d.manifest.access[OWNER_ID].role = "viewer";
      });

      await expect(
        invokeHandler(
          makeEvent(
            "grantAppAccess",
            { appId: APP_ID, userId: "new-user", role: "owner" },
            OWNER_ID,
          ),
        ),
      ).rejects.toThrow(/Access denied/);

      expect(manifestOf().access["new-user"]).toBeUndefined();
    });
  });

  describe("retry budget", () => {
    test("persistent conflicts exhaust after 3 attempts and throw a clear conflict error", async () => {
      competingWriteAlways();

      await expect(
        invokeHandler(
          makeEvent(
            "setAppAuthConfig",
            { appId: APP_ID, authConfig: { type: "API_KEY" } },
            EDITOR_ID,
          ),
        ),
      ).rejects.toThrow(/Conflict: .*modified concurrently/);

      expect(getUpdateResourceCallCount()).toBe(3);
      expect(manifestOf().authConfig).toBeNull();
    });

    test("no success event is emitted when the write never lands", async () => {
      competingWriteAlways();

      await invokeHandler(
        makeEvent(
          "setAppAuthConfig",
          { appId: APP_ID, authConfig: { type: "API_KEY" } },
          EDITOR_ID,
        ),
      ).catch(() => undefined);

      const types = ebMock
        .commandCalls(PutEventsCommand)
        .flatMap((c) => c.args[0].input.Entries ?? [])
        .map((e) => e?.DetailType);
      expect(types).not.toContain("app.auth.config.set");
    });

    test("a non-conflict error from the write is not retried", async () => {
      setBeforeUpdateResourceHook(() => {
        throw new Error("boom");
      });

      await expect(
        invokeHandler(
          makeEvent(
            "setAppAuthConfig",
            { appId: APP_ID, authConfig: { type: "API_KEY" } },
            EDITOR_ID,
          ),
        ),
      ).rejects.toThrow(/boom/);

      expect(getUpdateResourceCallCount()).toBe(1);
    });
  });

  describe("every manifest write site is serialised", () => {
    const concurrentRouting = (d: MockDescriptor) => {
      d.manifest.routingConfig = { by: "someone-else" };
    };

    const sites: Array<{
      name: string;
      field: string;
      args: () => Record<string, unknown>;
      caller: string;
      landed: (m: MockDescriptor) => unknown;
    }> = [
      {
        name: "updateApp",
        field: "updateApp",
        args: () => ({
          input: { appId: APP_ID, description: "A new description" },
        }),
        caller: EDITOR_ID,
        landed: () => readMockDescriptor("agent", APP_ID).manifest.version,
      },
      {
        name: "addAppComponent (agent)",
        field: "addAppComponent",
        args: () => ({
          appId: APP_ID,
          component: {
            type: "agent",
            data: JSON.stringify({ agentId: "agent-2" }),
          },
        }),
        caller: EDITOR_ID,
        landed: (m) =>
          m.agentBindings.some(
            (b: { agentId: string }) => b.agentId === "agent-2",
          ),
      },
      {
        name: "addAppComponent (permission)",
        field: "addAppComponent",
        args: () => ({
          appId: APP_ID,
          component: {
            type: "permission",
            data: JSON.stringify({
              permissionId: "perm-new",
              actions: ["bedrock:InvokeModel"],
              resources: ["*"],
            }),
          },
        }),
        caller: EDITOR_ID,
        landed: (m) =>
          m.permissions.some(
            (p: { permissionId: string }) => p.permissionId === "perm-new",
          ),
      },
      {
        name: "removeAppComponent",
        field: "removeAppComponent",
        args: () => ({
          appId: APP_ID,
          componentType: "permission",
          componentId: "perm-x",
        }),
        caller: EDITOR_ID,
        landed: (m) => m.permissions.length === 0,
      },
      {
        name: "updateAgentBinding",
        field: "updateAgentBinding",
        args: () => ({
          input: {
            appId: APP_ID,
            agentId: AGENT_ID,
            systemPromptAddition: "be brief",
          },
        }),
        caller: EDITOR_ID,
        landed: (m) => m.agentBindings[0].systemPromptAddition === "be brief",
      },
      {
        name: "setAppConfigSchema",
        field: "setAppConfigSchema",
        args: () => ({
          appId: APP_ID,
          schema: { type: "object", properties: { a: { type: "number" } } },
          version: 1,
        }),
        caller: EDITOR_ID,
        landed: (m) => m.configSchema !== null,
      },
      {
        name: "setAppConfigValues",
        field: "setAppConfigValues",
        args: () => ({ appId: APP_ID, values: { a: 1 }, version: 1 }),
        caller: EDITOR_ID,
        landed: (m) => m.configValues?.a === 1,
      },
      {
        name: "setAppAuthConfig",
        field: "setAppAuthConfig",
        args: () => ({ appId: APP_ID, authConfig: { type: "API_KEY" } }),
        caller: EDITOR_ID,
        landed: (m) => m.authConfig?.type === "API_KEY",
      },
      {
        name: "grantAppAccess",
        field: "grantAppAccess",
        args: () => ({ appId: APP_ID, userId: "new-user", role: "viewer" }),
        caller: OWNER_ID,
        landed: (m) => m.access["new-user"]?.role === "viewer",
      },
      {
        name: "revokeAppAccess",
        field: "revokeAppAccess",
        args: () => ({ appId: APP_ID, userId: VICTIM_ID }),
        caller: OWNER_ID,
        landed: (m) => m.access[VICTIM_ID] === undefined,
      },
    ];

    test.each(sites)(
      "$name survives a concurrent write (conflict, re-read, re-apply)",
      async ({ field, args, caller, landed }) => {
        competingWriteOnce(concurrentRouting);

        await invokeHandler(makeEvent(field, args(), caller));

        const manifest = manifestOf();
        expect(landed(manifest)).toBeTruthy();
        // The competing write survived: nothing was clobbered.
        expect(manifest.routingConfig).toEqual({ by: "someone-else" });
        expect(getUpdateResourceCallCount()).toBe(2);
      },
    );

    test.each(sites)(
      "$name throws a conflict error when the record never settles",
      async ({ field, args, caller }) => {
        competingWriteAlways();

        await expect(
          invokeHandler(makeEvent(field, args(), caller)),
        ).rejects.toThrow(/Conflict/);

        expect(getUpdateResourceCallCount()).toBe(3);
      },
    );
  });
});
