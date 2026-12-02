/**
 * CIT-462 part B (decision 0c1463eb, Continuum MEDIUM 01a22e89520f74): every
 * app manifest write is a read-modify-write of the whole
 * `customDescriptorContent`, so two concurrent writers silently clobbered each
 * other (lost update), and a stale write could even restore an access grant
 * that an owner had just revoked.
 *
 * The registry's `recordVersion` is a client-set label, not compare-and-set,
 * so it cannot fence that. Writers serialise on a per-app lock item in the
 * AppsTable instead: acquire (conditional put), read -> re-authorize ->
 * mutate -> write, release (conditional delete). The AppsTable is an
 * in-memory fake (fixtures/fake-apps-table.ts) with the same conditional
 * semantics; the registry is the shared mock fixture, with an update delay so
 * two in-flight writers genuinely interleave between their read and write.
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
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";

const ebMock = mockClient(EventBridgeClient);
const ddbMock = mockClient(DynamoDBDocumentClient);

import {
  seedMockRegistry,
  resetMockRegistry,
  getUpdateResourceCallCount,
  setBeforeUpdateResourceHook,
  setUpdateResourceDelayMs,
  readMockDescriptor,
  type MockDescriptor,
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
import { APP_LOCK_MAX_ATTEMPTS } from "../../utils/app-manifest-lock";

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
      // Registry agent records carry their tenant at the descriptor's top
      // level (see readRawManifestOrgId); the binding org guard reads it.
      orgId: APP_ORG,
      manifest: { orgId: APP_ORG },
      state: "active",
    }),
  });
  // A second same-org agent, bound by the addAppComponent (agent) case.
  seedMockRegistry("agent", "agent-2", {
    name: "Second Agent",
    description: "agent",
    status: "APPROVED",
    customDescriptorContent: JSON.stringify({
      citadelKind: "agent",
      orgId: APP_ORG,
      state: "active",
    }),
  });
}

const LOCK_KEY = `${APP_ID}#LOCK`;
const manifestOf = () => readMockDescriptor("agent", APP_ID).manifest;
const permissionIds = (): string[] =>
  manifestOf()
    .permissions.map((p: { permissionId: string }) => p.permissionId)
    .sort();

const permissionEvent = (id: string, userId: string) =>
  makeEvent(
    "addAppComponent",
    {
      appId: APP_ID,
      component: {
        type: "permission",
        data: JSON.stringify({
          permissionId: id,
          actions: ["bedrock:InvokeModel"],
          resources: ["*"],
        }),
      },
    },
    userId,
  );

/** Another writer's lock that stays live for the whole test. */
function seedLiveLock(): void {
  table.seed({
    appId: LOCK_KEY,
    sortId: "LOCK",
    ownerToken: "other-writer",
    expiresAtMs: Date.now() + 60_000,
  });
}

/** Replace the stored descriptor, as a previous lock holder's write would. */
function overwriteStoredManifest(mutate: (d: MockDescriptor) => void): void {
  const d = readMockDescriptor("agent", APP_ID);
  mutate(d);
  seedMockRegistry("agent", APP_ID, {
    name: "Test App",
    description: "Test",
    status: "DRAFT",
    customDescriptorContent: JSON.stringify(d),
  });
}

/** Backoff sleeps run instantly (tests that exhaust the lock budget). */
function instantBackoff(): void {
  jest.spyOn(global, "setTimeout").mockImplementation(((fn: () => void) => {
    fn();
    return 0 as unknown as NodeJS.Timeout;
  }) as unknown as typeof setTimeout);
}

let table: FakeAppsTable;

beforeEach(() => {
  resetMockRegistry();
  ebMock.reset();
  ebMock.on(PutEventsCommand).resolves({});
  ddbMock.reset();
  table = new FakeAppsTable();
  table.install(ddbMock);
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
  seedApp();
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("app manifest writes are serialised with a per-app lock item", () => {
  describe("two concurrent writers serialise", () => {
    test("two editors adding different permissions at the same time both land (no lost update)", async () => {
      setUpdateResourceDelayMs(40);

      await Promise.all([
        invokeHandler(permissionEvent("perm-a", EDITOR_ID)),
        invokeHandler(permissionEvent("perm-b", OTHER_EDITOR_ID)),
      ]);

      expect(permissionIds()).toEqual(["perm-a", "perm-b", "perm-x"]);
      expect(getUpdateResourceCallCount()).toBe(2);
      expect(table.get(LOCK_KEY)).toBeUndefined();
    });

    test("a stale editor write cannot restore a grant the owner revoked at the same time", async () => {
      setUpdateResourceDelayMs(40);

      await Promise.all([
        invokeHandler(
          makeEvent(
            "revokeAppAccess",
            { appId: APP_ID, userId: VICTIM_ID },
            OWNER_ID,
          ),
        ),
        invokeHandler(
          makeEvent(
            "setAppAuthConfig",
            { appId: APP_ID, authConfig: { type: "API_KEY" } },
            EDITOR_ID,
          ),
        ),
      ]);

      expect(manifestOf().access[VICTIM_ID]).toBeUndefined();
      expect(manifestOf().authConfig).toEqual({ type: "API_KEY" });
    });

    test("writes to different apps do not wait for each other's lock", async () => {
      table.seed({
        appId: "other-app#LOCK",
        sortId: "LOCK",
        ownerToken: "someone",
        expiresAtMs: Date.now() + 60_000,
      });

      await invokeHandler(permissionEvent("perm-a", EDITOR_ID));

      expect(permissionIds()).toContain("perm-a");
    });
  });

  describe("the lock surrounds read -> mutate -> write", () => {
    test("the lock item is held while the registry write happens and gone afterwards", async () => {
      const held: unknown[] = [];
      setBeforeUpdateResourceHook(() => {
        held.push(table.get(LOCK_KEY)?.ownerToken);
      });

      await invokeHandler(permissionEvent("perm-a", EDITOR_ID));

      expect(held).toHaveLength(1);
      expect(typeof held[0]).toBe("string");
      expect(table.get(LOCK_KEY)).toBeUndefined();
      expect(table.log).toEqual([
        `put:${LOCK_KEY}:ok`,
        `delete:${LOCK_KEY}:ok`,
      ]);
    });

    test("the lock is released when the write fails, and the error propagates", async () => {
      setBeforeUpdateResourceHook(() => {
        throw new Error("boom");
      });

      await expect(
        invokeHandler(permissionEvent("perm-a", EDITOR_ID)),
      ).rejects.toThrow(/boom/);

      expect(table.get(LOCK_KEY)).toBeUndefined();
    });

    test("the lock is released when authorization refuses the caller", async () => {
      await expect(
        invokeHandler(permissionEvent("perm-a", VICTIM_ID)),
      ).rejects.toThrow(/Access denied/);

      expect(table.get(LOCK_KEY)).toBeUndefined();
      expect(getUpdateResourceCallCount()).toBe(0);
    });

    test("another writer's lock is never deleted by a writer that did not own it", async () => {
      seedLiveLock();
      instantBackoff();

      await expect(
        invokeHandler(permissionEvent("perm-a", EDITOR_ID)),
      ).rejects.toThrow(/app_manifest_conflict:/);

      expect(table.get(LOCK_KEY)?.ownerToken).toBe("other-writer");
      expect(table.log.filter((l) => l.startsWith("delete:"))).toEqual([]);
    });
  });

  describe("stale lock expires", () => {
    test("a lock left by a crashed holder is taken over once its expiry has passed", async () => {
      table.seed({
        appId: LOCK_KEY,
        sortId: "LOCK",
        ownerToken: "crashed-holder",
        expiresAtMs: Date.now() - 1_000,
      });

      await invokeHandler(permissionEvent("perm-a", EDITOR_ID));

      expect(permissionIds()).toContain("perm-a");
      expect(table.get(LOCK_KEY)).toBeUndefined();
    });

    test("a lock that is still live is not taken over", async () => {
      seedLiveLock();
      instantBackoff();

      await expect(
        invokeHandler(permissionEvent("perm-a", EDITOR_ID)),
      ).rejects.toThrow(/app_manifest_conflict:/);

      expect(permissionIds()).toEqual(["perm-x"]);
    });
  });

  describe("authorization is re-checked against the record read under the lock", () => {
    test("an editor revoked while waiting for the lock is denied and writes nothing", async () => {
      // The previous holder's lock expires shortly; it revokes the editor
      // before this writer gets its turn.
      table.seed({
        appId: LOCK_KEY,
        sortId: "LOCK",
        ownerToken: "previous-holder",
        expiresAtMs: Date.now() + 50,
      });

      const pending = invokeHandler(
        makeEvent(
          "setAppAuthConfig",
          { appId: APP_ID, authConfig: { type: "API_KEY" } },
          EDITOR_ID,
        ),
      );
      overwriteStoredManifest((d) => {
        delete d.manifest.access[EDITOR_ID];
      });

      await expect(pending).rejects.toThrow(/Access denied/);

      expect(manifestOf().authConfig).toBeNull();
      expect(getUpdateResourceCallCount()).toBe(0);
    });

    test("the write is planned against the manifest the previous holder left, not an earlier read", async () => {
      table.seed({
        appId: LOCK_KEY,
        sortId: "LOCK",
        ownerToken: "previous-holder",
        expiresAtMs: Date.now() + 50,
      });

      const pending = invokeHandler(permissionEvent("perm-mine", EDITOR_ID));
      overwriteStoredManifest((d) => {
        d.manifest.permissions.push({
          permissionId: "perm-previous-holder",
          actions: ["bedrock:InvokeModel"],
          resources: ["*"],
        });
      });
      await pending;

      expect(permissionIds()).toEqual([
        "perm-mine",
        "perm-previous-holder",
        "perm-x",
      ]);
    });

    test("the config version check runs against the manifest read under the lock", async () => {
      table.seed({
        appId: LOCK_KEY,
        sortId: "LOCK",
        ownerToken: "previous-holder",
        expiresAtMs: Date.now() + 50,
      });

      const pending = invokeHandler(
        makeEvent(
          "setAppConfigValues",
          { appId: APP_ID, values: { a: 1 }, version: 1 },
          EDITOR_ID,
        ),
      );
      overwriteStoredManifest((d) => {
        d.manifest.version = 2;
      });

      await expect(pending).rejects.toThrow(
        /Conflict: app was modified concurrently/,
      );
      expect(manifestOf().configValues).toBeNull();
    });
  });

  describe("contention exhaustion", () => {
    test("a lock that stays held through every attempt throws a conflict error and writes nothing", async () => {
      seedLiveLock();
      instantBackoff();

      await expect(
        invokeHandler(
          makeEvent(
            "setAppAuthConfig",
            { appId: APP_ID, authConfig: { type: "API_KEY" } },
            EDITOR_ID,
          ),
        ),
      ).rejects.toThrow(/app_manifest_conflict: .*modified concurrently/);

      expect(
        table.log.filter((l) => l === `put:${LOCK_KEY}:denied`),
      ).toHaveLength(APP_LOCK_MAX_ATTEMPTS);
      expect(getUpdateResourceCallCount()).toBe(0);
      expect(manifestOf().authConfig).toBeNull();
    });

    test("no success event is emitted when the write never happens", async () => {
      seedLiveLock();
      instantBackoff();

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

    test("an infrastructure error on the lock is not read as 'lock free': the write does not happen", async () => {
      ddbMock.reset();
      ddbMock.rejects(new Error("ProvisionedThroughputExceededException"));

      await expect(
        invokeHandler(permissionEvent("perm-a", EDITOR_ID)),
      ).rejects.toThrow(/Throughput/);

      expect(getUpdateResourceCallCount()).toBe(0);
    });
  });

  describe("access is checked before the lock is taken", () => {
    const deniedWrites: Array<{ name: string; event: () => HandlerEvent }> = [
      {
        name: "setAppAuthConfig",
        event: () =>
          makeEvent(
            "setAppAuthConfig",
            { appId: APP_ID, authConfig: { type: "API_KEY" } },
            VICTIM_ID,
          ),
      },
      { name: "addAppComponent", event: () => permissionEvent("p", VICTIM_ID) },
      {
        name: "grantAppAccess",
        event: () =>
          makeEvent(
            "grantAppAccess",
            { appId: APP_ID, userId: VICTIM_ID, role: "owner" },
            VICTIM_ID,
          ),
      },
    ];

    test.each(deniedWrites)(
      "$name by a viewer is refused without touching the lock row",
      async ({ event }) => {
        await expect(invokeHandler(event())).rejects.toThrow(/Access denied/);

        expect(table.log.filter((l) => l.includes(LOCK_KEY))).toEqual([]);
        expect(getUpdateResourceCallCount()).toBe(0);
      },
    );

    test("a caller without edit rights gets the access error, not a conflict, while another writer holds the lock", async () => {
      seedLiveLock();
      const sleeps = jest.spyOn(global, "setTimeout");

      await expect(
        invokeHandler(permissionEvent("p", VICTIM_ID)),
      ).rejects.toThrow(/Access denied/);

      // No acquire attempt, so no backoff sleep and no denied put either.
      expect(table.log).toEqual([]);
      expect(sleeps).not.toHaveBeenCalled();
      expect(table.get(LOCK_KEY)?.ownerToken).toBe("other-writer");
    });

    test("an authorized editor still takes the lock and writes", async () => {
      await invokeHandler(permissionEvent("perm-ok", EDITOR_ID));

      expect(table.log.filter((l) => l === `put:${LOCK_KEY}:ok`)).toHaveLength(
        1,
      );
      expect(permissionIds()).toContain("perm-ok");
    });
  });

  describe("a conflict surfaces as a stable, retryable GraphQL error", () => {
    type Rejection = Error & { code?: string; appId?: string };
    const rejection = async (event: HandlerEvent): Promise<Rejection> => {
      try {
        await invokeHandler(event);
      } catch (err) {
        return err as Rejection;
      }
      throw new Error("expected the handler to reject");
    };

    test("lock contention carries errorType AppManifestConflictError, code APP_MANIFEST_CONFLICT and a stable message prefix", async () => {
      seedLiveLock();
      instantBackoff();

      const err = await rejection(permissionEvent("perm-a", EDITOR_ID));

      expect(err.name).toBe("AppManifestConflictError");
      expect(err.code).toBe("APP_MANIFEST_CONFLICT");
      expect(err.message).toMatch(/^app_manifest_conflict: /);
      expect(err.appId).toBe(APP_ID);
    });

    test("a RegistryConflictError from the registry write maps to the same error", async () => {
      setBeforeUpdateResourceHook(() => {
        const e = new Error(
          "Conflict: registry record app-1 was modified concurrently",
        );
        e.name = "RegistryConflictError";
        throw e;
      });

      const err = await rejection(permissionEvent("perm-a", EDITOR_ID));

      expect(err.name).toBe("AppManifestConflictError");
      expect(err.code).toBe("APP_MANIFEST_CONFLICT");
      expect(err.message).toMatch(/^app_manifest_conflict: /);
      expect(permissionIds()).toEqual(["perm-x"]);
      expect(table.get(LOCK_KEY)).toBeUndefined();
    });

    test("other errors are not rewritten into a conflict", async () => {
      const err = await rejection(permissionEvent("perm-a", VICTIM_ID));

      expect(err.name).not.toBe("AppManifestConflictError");
      expect(err.message).toMatch(/Access denied/);
    });
  });

  describe("every manifest write site takes the lock", () => {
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
        landed: () =>
          readMockDescriptor("agent", APP_ID).manifest.version === 2,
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
      "$name holds the lock during its registry write and releases it",
      async ({ field, args, caller, landed }) => {
        const heldDuringWrite: boolean[] = [];
        setBeforeUpdateResourceHook(({ id }) => {
          if (id === APP_ID) heldDuringWrite.push(table.has(LOCK_KEY));
        });

        await invokeHandler(makeEvent(field, args(), caller));

        expect(landed(manifestOf())).toBeTruthy();
        expect(heldDuringWrite).toEqual([true]);
        expect(table.get(LOCK_KEY)).toBeUndefined();
      },
    );

    test.each(sites)(
      "$name throws a conflict error and writes nothing when the lock stays held",
      async ({ field, args, caller }) => {
        seedLiveLock();
        instantBackoff();

        await expect(
          invokeHandler(makeEvent(field, args(), caller)),
        ).rejects.toThrow(/app_manifest_conflict:/);

        expect(getUpdateResourceCallCount()).toBe(0);
      },
    );
  });

  describe("lock rows are never read as app metadata", () => {
    const META_ROW = {
      appId: APP_ID,
      sortId: "METADATA",
      orgId: APP_ORG,
      name: "Test App",
      description: "",
      status: "DRAFT",
      workflowIds: [],
      routingConfig: "",
      createdBy: OWNER_ID,
      createdAt: "2025-01-01T00:00:00.000Z",
      updatedAt: "2025-01-01T00:00:00.000Z",
      version: 1,
    };

    const adminEvent = () =>
      ({
        info: { fieldName: "listApps" },
        arguments: { orgId: "All Organizations" },
        identity: {
          sub: "admin-1",
          "custom:role": "admin",
          "cognito:groups": ["admin"],
          claims: { sub: "admin-1", "custom:role": "admin" },
        },
      }) as unknown as HandlerEvent;

    test("listApps (all organisations, table scan) returns the metadata row and not the lock row", async () => {
      table.seed(META_ROW);
      table.seed({
        appId: LOCK_KEY,
        sortId: "LOCK",
        ownerToken: "holder",
        expiresAtMs: Date.now() + 60_000,
      });

      const result = (await invokeHandler(adminEvent())) as {
        items: Array<{ appId: string }>;
      };

      expect(result.items.map((a) => a.appId)).toEqual([APP_ID]);
    });

    test("listApps for one organisation (OrgIndex query) does not return the lock row", async () => {
      table.seed(META_ROW);
      table.seed({
        appId: LOCK_KEY,
        sortId: "LOCK",
        ownerToken: "holder",
        expiresAtMs: Date.now() + 60_000,
      });

      const result = (await invokeHandler(
        makeEvent("listApps", { orgId: APP_ORG }, OWNER_ID),
      )) as { items: Array<{ appId: string }> };

      expect(result.items.map((a) => a.appId)).toEqual([APP_ID]);
    });

    test("a live lock row does not appear while a write is in flight either", async () => {
      table.seed(META_ROW);
      let listed: string[] = [];
      setBeforeUpdateResourceHook(() => {
        listed = table
          .scan({
            FilterExpression: "sortId = :meta",
            ExpressionAttributeValues: { ":meta": "METADATA" },
          })
          .Items.map((r) => String(r.appId));
      });

      await invokeHandler(permissionEvent("perm-a", EDITOR_ID));

      expect(listed).toEqual([APP_ID]);
    });
  });
});
