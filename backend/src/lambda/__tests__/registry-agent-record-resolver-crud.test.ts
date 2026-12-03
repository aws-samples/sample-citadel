/**
 * Unit tests for the registry-native AgentApp-shape resolver CRUD + list
 * operations. PR 6a replacement for `agent-app-shim-resolver.test.ts` and
 * `agent-app-shim-listapps.test.ts` (tests ported verbatim; only the import
 * path, describe label, and resolver file name differ).
 *
 * Registry-backed contract: the resolver reads and writes AgentApp state
 * through RegistryService's customDescriptorContent JSON. Tests seed records
 * via `seedApp()` → `seedMockRegistry('agent', 'app-1', { customDescriptorContent })`
 * then assert on (a) handler return-shape projection, (b) thrown errors, and
 * (c) EventBridge entries captured by `ebMock`.
 */
// Env vars MUST be set BEFORE `import { handler }` — the resolver captures
// EVENT_BUS_NAME / APPS_TABLE / DEFAULT_REGION at module-load time, so a
// `beforeAll` assignment would be too late.
process.env.REGISTRY_ID = "test-registry-id";
process.env.APPS_TABLE = "citadel-apps-test";
process.env.WORKFLOWS_TABLE = "citadel-workflows-test";
process.env.AGENT_CONFIG_TABLE = "citadel-agents-test";
process.env.EVENT_BUS_NAME = "citadel-agents-test";
process.env.USER_POOL_ID = "us-east-1_test";
process.env.AWS_REGION = "us-east-1";
// Leave AUTHORITY_UNITS_TABLE unset so grantFabricatorAuthority /
// revokeFabricatorAuthority become no-ops inside createApp / deleteApp and
// we do not need to mock a DynamoDB client for the authority write path.
delete process.env.AUTHORITY_UNITS_TABLE;

import {
  EventBridgeClient,
  PutEventsCommand,
} from "@aws-sdk/client-eventbridge";
import {
  DynamoDBDocumentClient,
  QueryCommand,
  ScanCommand,
  PutCommand,
  UpdateCommand,
  DeleteCommand,
} from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";

const ebMock = mockClient(EventBridgeClient);
const ddbMock = mockClient(DynamoDBDocumentClient);

import {
  seedMockRegistry,
  resetMockRegistry,
  getMockRegistryService,
} from "./fixtures/registry-service-mock";
import { planRegistryRecord } from "../../../scripts/reconcile-apps-meta";

// deleteApp writes its delete audit row before any destructive step; the
// ledger itself is covered by the delete-app-cascade and ledger-writer suites.
jest.mock("../../utils/governance-ledger-writer", () => ({
  ...jest.requireActual("../../utils/governance-ledger-writer"),
  recordDeleteAudit: jest.fn().mockResolvedValue("finding-1"),
}));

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

jest.mock("../../utils/appsync", () => ({
  getUserId: jest.fn().mockReturnValue("user-123"),
}));

// sourceProjectId org-ownership is covered by
// registry-agent-record-resolver-source-project-org.test.ts; here the gate is
// stubbed so this suite stays focused on propagation/mirroring behaviour.
jest.mock("../../utils/project-access", () => ({
  ...jest.requireActual("../../utils/project-access"),
  assertProjectAccess: jest.fn().mockResolvedValue(undefined),
}));

jest.mock("../../utils/appsync-publish", () => ({
  publishAppStatusEvent: jest.fn().mockResolvedValue(undefined),
}));

import { handler } from "../registry-agent-record-resolver";
import { APP_META_SORT_VALUE } from "../../utils/apps-table-meta";
import type {
  QueryCommandInput,
  ScanCommandInput,
} from "@aws-sdk/lib-dynamodb";

type HandlerEvent = Parameters<typeof handler>[0];

// aws-lambda's Handler type declares legacy required context and callback
// parameters, but the implementation is a one-parameter async (event)
// function that never uses them — invoke through the real signature
// (single cast here) so calls don't pass superfluous arguments.
const invokeHandler = handler as (event: HandlerEvent) => Promise<unknown>;

function makeEvent(
  fieldName: string,
  args: Record<string, unknown>,
  sub = "user-123",
) {
  return {
    info: { fieldName },
    arguments: args,
    // custom:organization defaults to "org-1" — matching seedApp's default
    // manifest.orgId and createdBy ("user-123") — so callers of the plain
    // makeEvent satisfy the finding-8f8fd119 editor gate on updateApp
    // (assertManifestAccess) via the same-org + implicit-creator-owner
    // fallback path, without weakening the admin-gate test above (that test
    // asserts on the SEPARATE isAdminFromEvent check, unaffected by org).
    identity: { sub, claims: { sub, "custom:organization": "org-1" } },
  } as unknown as HandlerEvent;
}

/**
 * Event helper for callers who need the admin role claim to pass the
 * `listApps` "All Organizations" gate introduced by Phase 1 org-scoping.
 * Mirrors `makeEvent` but sets `custom:role = 'admin'` on the identity.
 */
function makeAdminEvent(
  fieldName: string,
  args: Record<string, unknown>,
  sub = "user-123",
) {
  return {
    info: { fieldName },
    arguments: args,
    identity: {
      sub,
      "custom:role": "admin",
      "cognito:groups": ["admin"],
      claims: { sub, "custom:role": "admin" },
    },
  } as unknown as HandlerEvent;
}

/**
 * Event helper for callers who need a `custom:organization` claim matching
 * the org being queried, to pass the getApp/listApps tenant-authorization
 * gate (a non-admin caller may only read their own org's apps).
 */
function makeOrgEvent(
  fieldName: string,
  args: Record<string, unknown>,
  orgId: string,
  sub = "user-123",
) {
  return {
    info: { fieldName },
    arguments: args,
    identity: { sub, claims: { sub, "custom:organization": orgId } },
  } as unknown as HandlerEvent;
}

function seedApp(
  opts: {
    status?: string;
    version?: number;
    orgId?: string;
    manifest?: Record<string, unknown>;
  } = {},
): void {
  seedMockRegistry("agent", "app-1", {
    name: "Test App",
    description: "Test",
    status: opts.status ?? "DRAFT",
    customDescriptorContent: JSON.stringify({
      appId: "app-1",
      manifest: {
        orgId: opts.orgId ?? "org-1",
        version: opts.version ?? 1,
        status: opts.status ?? "DRAFT",
        workflowIds: [],
        agentBindings: [],
        permissions: [],
        configSchema: null,
        configValues: null,
        authConfig: null,
        // createdBy stamps the default caller ("user-123", plain makeEvent's
        // default sub) as the implicit creator-owner fallback in
        // assertManifestAccess, so these CRUD tests exercise the legitimate
        // editor/owner path rather than being refused by the finding-8f8fd119
        // gate now on updateApp. Callers testing cross-org/non-editor refusal
        // use a distinct seeded app or override via opts.manifest.
        createdBy: "user-123",
        access: {},
        routingConfig: null,
        ...(opts.manifest ?? {}),
      },
    }),
  });
}

describe("registry-agent-record-resolver — CRUD", () => {
  beforeEach(() => {
    resetMockRegistry();
    ebMock.reset();
    ebMock.on(PutEventsCommand).resolves({});
    ddbMock.reset();
    // Default DDB behaviour: meta-mirror writes succeed silently. listApps
    // tests override these with QueryCommand / ScanCommand mocks below.
    ddbMock.on(PutCommand).resolves({});
    ddbMock.on(UpdateCommand).resolves({});
    ddbMock.on(DeleteCommand).resolves({});
    ddbMock
      .on(QueryCommand)
      .resolves({ Items: [], LastEvaluatedKey: undefined });
    ddbMock
      .on(ScanCommand)
      .resolves({ Items: [], LastEvaluatedKey: undefined });
  });

  afterAll(() => {
    delete process.env.APPS_TABLE;
    delete process.env.WORKFLOWS_TABLE;
    delete process.env.AGENT_CONFIG_TABLE;
    delete process.env.EVENT_BUS_NAME;
    delete process.env.USER_POOL_ID;
    delete process.env.AWS_REGION;
    delete process.env.REGISTRY_ID;
  });

  // ─── getApp ────────────────────────────────────────────────────

  describe("getApp", () => {
    test("returns item when caller orgId matches", async () => {
      seedApp({ orgId: "org-1" });

      const result = await invokeHandler(
        makeOrgEvent("getApp", { appId: "app-1" }, "org-1"),
      );

      expect(result.appId).toBe("app-1");
      expect(result.name).toBe("Test App");
    });
  });

  // ─── listApps ──────────────────────────────────────────────────
  //
  // Phase 3: listApps reads from AppsTable.OrgIndex (GSI Query) for org-scoped
  // calls and ScanCommand+filter for the admin "All Organizations" path. The
  // tests below mock the DocumentClient directly — `seedAgentApp` (Registry)
  // is no longer relevant to the listApps read path.

  /** Build a metadata row as it would appear in the AppsTable / OrgIndex. */
  function metaRow(
    over: Partial<Record<string, unknown>> = {},
  ): Record<string, unknown> {
    return {
      appId: "app-1",
      sortId: APP_META_SORT_VALUE,
      orgId: "org-1",
      name: "App 1",
      description: "",
      status: "DRAFT",
      workflowIds: [],
      routingConfig: "",
      createdBy: "user-123",
      createdAt: "2025-01-01T00:00:00.000Z",
      updatedAt: "2025-01-01T00:00:00.000Z",
      version: 1,
      ...over,
    };
  }

  describe('listApps — "All Organizations" scope', () => {
    test("returns every #META row regardless of orgId (admin caller, ScanCommand)", async () => {
      ddbMock.on(ScanCommand).resolves({
        Items: [
          metaRow({ appId: "app-1", orgId: "org-a", name: "App A" }),
          metaRow({ appId: "app-2", orgId: "org-b", name: "App B" }),
          metaRow({ appId: "app-3", orgId: "org-c", name: "App C" }),
        ],
        LastEvaluatedKey: undefined,
      });

      const result = await invokeHandler(
        makeAdminEvent("listApps", { orgId: "All Organizations" }),
      );

      expect(result.items).toHaveLength(3);
      const ids = result.items.map((a: { appId: string }) => a.appId).sort();
      expect(ids).toEqual(["app-1", "app-2", "app-3"]);
      expect(result.nextToken).toBeNull();

      // Sanity: the admin path uses Scan, not Query.
      expect(ddbMock.commandCalls(ScanCommand).length).toBeGreaterThanOrEqual(
        1,
      );
      expect(ddbMock.commandCalls(QueryCommand).length).toBe(0);
    });

    test("Scan keeps metadata rows of apps only: unstamped legacy rows or citadelKind = app", async () => {
      ddbMock
        .on(ScanCommand)
        .resolves({ Items: [], LastEvaluatedKey: undefined });

      await invokeHandler(
        makeAdminEvent("listApps", { orgId: "All Organizations" }),
      );

      const scanCalls = ddbMock.commandCalls(ScanCommand);
      expect(scanCalls.length).toBe(1);
      const input = scanCalls[0].args[0].input as ScanCommandInput;
      expect(input.TableName).toBe("citadel-apps-test");
      expect(input.FilterExpression).toBe(
        "sortId = :meta AND (attribute_not_exists(citadelKind) OR citadelKind = :app)",
      );
      expect(input.ExpressionAttributeValues[":meta"]).toBe(
        APP_META_SORT_VALUE,
      );
      expect(input.ExpressionAttributeValues[":app"]).toBe("app");
    });

    test("returns empty items array when AppsTable is empty (admin caller)", async () => {
      ddbMock
        .on(ScanCommand)
        .resolves({ Items: [], LastEvaluatedKey: undefined });

      const result = await invokeHandler(
        makeAdminEvent("listApps", { orgId: "All Organizations" }),
      );

      expect(result.items).toEqual([]);
      expect(result.nextToken).toBeNull();
    });

    test('rejects non-admin callers with an "Only admins …" error (no DDB call)', async () => {
      await expect(
        invokeHandler(makeEvent("listApps", { orgId: "All Organizations" })),
      ).rejects.toThrow(/Only admins/i);

      // Admin gate must short-circuit before any DDB read.
      expect(ddbMock.commandCalls(ScanCommand).length).toBe(0);
      expect(ddbMock.commandCalls(QueryCommand).length).toBe(0);
    });
  });

  describe("listApps — specific orgId scope", () => {
    test("queries OrgIndex for the requested orgId and returns the projected rows", async () => {
      ddbMock.on(QueryCommand).resolves({
        Items: [
          metaRow({ appId: "app-1", orgId: "org-1", name: "App 1" }),
          metaRow({ appId: "app-2", orgId: "org-1", name: "App 2" }),
        ],
        LastEvaluatedKey: undefined,
      });

      const result = await invokeHandler(
        makeOrgEvent("listApps", { orgId: "org-1" }, "org-1"),
      );

      expect(result.items).toHaveLength(2);
      const ids = result.items.map((a: { appId: string }) => a.appId).sort();
      expect(ids).toEqual(["app-1", "app-2"]);
      for (const app of result.items) {
        expect(app.orgId).toBe("org-1");
      }

      // Org-scoped path must use Query against OrgIndex, not Scan.
      const queryCalls = ddbMock.commandCalls(QueryCommand);
      expect(queryCalls.length).toBe(1);
      const input = queryCalls[0].args[0].input as QueryCommandInput;
      expect(input.TableName).toBe("citadel-apps-test");
      expect(input.IndexName).toBe("OrgIndex");
      expect(input.KeyConditionExpression).toBe("orgId = :org");
      // OrgIndex GSI auto-excludes non-metadata rows by construction (they
      // lack `orgId` or `createdAt`), so no sortId filter is needed. The
      // kind filter keeps unstamped legacy rows and drops rows stamped as
      // another kind (CIT-544).
      expect(input.FilterExpression).toBe(
        "attribute_not_exists(citadelKind) OR citadelKind = :app",
      );
      expect(input.ExpressionAttributeValues[":org"]).toBe("org-1");
      expect(input.ExpressionAttributeValues[":app"]).toBe("app");
      expect(input.ExpressionAttributeValues[":meta"]).toBeUndefined();
      expect(ddbMock.commandCalls(ScanCommand).length).toBe(0);
    });

    test("returns empty items when OrgIndex Query returns no rows", async () => {
      ddbMock
        .on(QueryCommand)
        .resolves({ Items: [], LastEvaluatedKey: undefined });

      const result = await invokeHandler(
        makeOrgEvent("listApps", { orgId: "org-other" }, "org-other"),
      );

      expect(result.items).toEqual([]);
      expect(result.nextToken).toBeNull();
    });

    test("each item is projected onto the listApps response shape", async () => {
      ddbMock.on(QueryCommand).resolves({
        Items: [
          metaRow({
            appId: "app-1",
            orgId: "org-1",
            name: "My App",
            status: "DRAFT",
            version: 1,
            workflowIds: [],
          }),
        ],
        LastEvaluatedKey: undefined,
      });

      const result = await invokeHandler(
        makeOrgEvent("listApps", { orgId: "org-1" }, "org-1"),
      );

      expect(result.items).toHaveLength(1);
      const app = result.items[0];
      expect(app.appId).toBe("app-1");
      expect(app.orgId).toBe("org-1");
      expect(app.name).toBe("My App");
      expect(app.status).toBe("DRAFT");
      expect(app.version).toBe(1);
      expect(app.workflowIds).toEqual([]);
    });

    test("projects each #META row to the listApps response shape via metaRowToAppShape (defaults applied for missing fields)", async () => {
      // A sparse row simulating an old #META written before all fields existed.
      // metaRowToAppShape must fill in safe defaults so callers see a complete shape.
      ddbMock.on(QueryCommand).resolves({
        Items: [
          { appId: "sparse-1", sortId: APP_META_SORT_VALUE, orgId: "org-1" },
        ],
        LastEvaluatedKey: undefined,
      });

      const result = await invokeHandler(
        makeOrgEvent("listApps", { orgId: "org-1" }, "org-1"),
      );

      expect(result.items).toHaveLength(1);
      const app = result.items[0];
      expect(app.appId).toBe("sparse-1");
      expect(app.orgId).toBe("org-1");
      expect(app.name).toBe("");
      expect(app.description).toBe("");
      expect(app.status).toBe("DRAFT");
      expect(app.workflowIds).toEqual([]);
      expect(app.routingConfig).toBe("");
      expect(app.createdBy).toBe("");
      expect(app.createdAt).toBe("");
      expect(app.updatedAt).toBe("");
      expect(app.version).toBe(1);
    });

    test("paginates via LastEvaluatedKey across multiple Query pages and concatenates items", async () => {
      const page1Cursor = { orgId: "org-1", createdAt: "2025-01-01" };
      ddbMock
        .on(QueryCommand)
        .resolvesOnce({
          Items: [metaRow({ appId: "app-1", orgId: "org-1", name: "Page1 A" })],
          LastEvaluatedKey: page1Cursor,
        })
        .resolvesOnce({
          Items: [metaRow({ appId: "app-2", orgId: "org-1", name: "Page2 A" })],
          LastEvaluatedKey: undefined,
        });

      const result = await invokeHandler(
        makeOrgEvent("listApps", { orgId: "org-1" }, "org-1"),
      );

      expect(result.items).toHaveLength(2);
      expect(result.items.map((a: { appId: string }) => a.appId)).toEqual([
        "app-1",
        "app-2",
      ]);
      // External cursor is not surfaced — pagination is fully drained internally.
      expect(result.nextToken).toBeNull();

      const queryCalls = ddbMock.commandCalls(QueryCommand);
      expect(queryCalls.length).toBe(2);
      // First call has no cursor; second call carries the page1 cursor.
      expect(
        (queryCalls[0].args[0].input as QueryCommandInput).ExclusiveStartKey,
      ).toBeUndefined();
      expect(
        (queryCalls[1].args[0].input as QueryCommandInput).ExclusiveStartKey,
      ).toEqual(page1Cursor);
    });
  });

  // ─── createApp ─────────────────────────────────────────────────

  describe("createApp", () => {
    test("sets version=1, status=DRAFT, workflowIds=[], generates UUID", async () => {
      const result = await invokeHandler(
        makeEvent("createApp", {
          input: {
            name: "New App",
            description: "A test app",
            orgId: "org-1",
          },
        }),
      );

      expect(result).toMatchObject({
        name: "New App",
        orgId: "org-1",
        status: "DRAFT",
        version: 1,
        workflowIds: [],
      });
      expect(typeof result.appId).toBe("string");
    });

    test("emits app.created event", async () => {
      await invokeHandler(
        makeEvent("createApp", {
          input: { name: "EB Test App", orgId: "org-1" },
        }),
      );

      const ebCalls = ebMock.commandCalls(PutEventsCommand);
      const allEntries = ebCalls.flatMap((c) => c.args[0].input.Entries || []);
      const createdEvents = allEntries.filter(
        (e) => e?.DetailType === "app.created" && e?.Source === "citadel.apps",
      );
      expect(createdEvents.length).toBe(1);
    });

    // ─── server-derived org (board task a6ff10ff, ITEM2) ────────────

    test("stamps the caller's server-derived org even when input.orgId matches (same-org, no change in behaviour)", async () => {
      const result = await invokeHandler(
        makeEvent("createApp", {
          input: { name: "Derived Org App", orgId: "org-1" },
        }),
      );
      expect(result).toMatchObject({ orgId: "org-1" });
    });

    test("rejects a mismatching client input.orgId (caller's real org is org-1, input claims org-2)", async () => {
      await expect(
        invokeHandler(
          makeEvent("createApp", {
            input: { name: "Cross-org App", orgId: "org-2" },
          }),
        ),
      ).rejects.toThrow(/org/i);
    });

    test("rejects an org-less Cognito caller with OrgUnresolvedError (fail-closed)", async () => {
      const orglessEvent = {
        info: { fieldName: "createApp" },
        arguments: {
          input: { name: "Orgless App", orgId: "default" },
        },
        identity: { sub: "user-1", claims: { sub: "user-1" } },
      } as unknown as HandlerEvent;

      await expect(invokeHandler(orglessEvent)).rejects.toThrow(
        /organisation could not be determined/i,
      );
    });

    test("rejects an org-less Cognito caller even without an orgId claim", async () => {
      const orglessEvent = {
        info: { fieldName: "createApp" },
        arguments: {
          input: { name: "Orgless App No Claim" },
        },
        identity: { sub: "user-1", claims: { sub: "user-1" } },
      } as unknown as HandlerEvent;

      await expect(invokeHandler(orglessEvent)).rejects.toThrow(
        /organisation could not be determined/i,
      );
    });

    test("intake-style internal call (no event) still trusts input.orgId verbatim", async () => {
      const { createApp } = jest.requireActual(
        "../registry-agent-record-resolver",
      );
      const result = await createApp(
        { name: "Intake App", orgId: "intake-org" },
        "user-123",
      );
      expect(result).toMatchObject({ orgId: "intake-org" });
    });

    // ─── cross-org isolation (sentinel removal) ─────────────────────

    test("org-A caller cannot create an app stamped with org-B", async () => {
      await expect(
        invokeHandler(
          makeOrgEvent(
            "createApp",
            { input: { name: "Smuggled App", orgId: "org-B" } },
            "org-A",
          ),
        ),
      ).rejects.toThrow(/org/i);
    });

    test("admin caller with an org still stamps the admin's resolved org", async () => {
      // An admin who also has a custom:organization claim creates apps under
      // that org — requireCallerOrg reads the claim for admins too.
      const adminWithOrg = {
        info: { fieldName: "createApp" },
        arguments: { input: { name: "Admin App" } },
        identity: {
          sub: "user-123",
          "cognito:groups": ["admin"],
          claims: {
            sub: "user-123",
            "custom:organization": "org-admin",
            "cognito:groups": ["admin"],
          },
        },
      } as unknown as HandlerEvent;
      const result = await invokeHandler(adminWithOrg);
      expect(result).toMatchObject({ orgId: "org-admin" });
    });
  });

  // ─── server-stamped top-level orgId / createdBy ────────────────
  //
  // The reconciler (scripts/reconcile-apps-meta.ts) trusts ONLY the
  // descriptor's top-level orgId/createdBy and refuses an app that lacks
  // them. createApp (AppSync + intake) must therefore stamp both at the top
  // level of the registry record, derived server-side — never from input.

  describe("createApp top-level server-stamped fields", () => {
    async function readDescriptor(appId: string) {
      const record = await getMockRegistryService().getResource("agent", appId);
      expect(record).toBeTruthy();
      return {
        record: record!,
        descriptor: JSON.parse(record!.customDescriptorContent as string),
      };
    }

    test("AppSync path stamps top-level orgId (caller org) and createdBy (caller identity)", async () => {
      const result = (await invokeHandler(
        makeEvent("createApp", {
          input: { name: "Stamped App", orgId: "org-1" },
        }),
      )) as { appId: string };

      const { descriptor } = await readDescriptor(result.appId);
      expect(descriptor.citadelKind).toBe("app");
      expect(descriptor.orgId).toBe("org-1");
      expect(descriptor.createdBy).toBe("user-123");
    });

    test("AppSync path derives the top-level orgId from the claim when input omits it", async () => {
      const result = (await invokeHandler(
        makeOrgEvent(
          "createApp",
          { input: { name: "Claim Org App" } },
          "org-claim",
        ),
      )) as { appId: string };

      const { descriptor } = await readDescriptor(result.appId);
      expect(descriptor.orgId).toBe("org-claim");
      // getUserId is mocked module-wide to return "user-123".
      expect(descriptor.createdBy).toBe("user-123");
    });

    test("top-level fields equal the manifest copies (single server-derived source)", async () => {
      const result = (await invokeHandler(
        makeEvent("createApp", {
          input: { name: "Consistent App", orgId: "org-1" },
        }),
      )) as { appId: string };

      const { descriptor } = await readDescriptor(result.appId);
      expect(descriptor.manifest.orgId).toBe(descriptor.orgId);
      expect(descriptor.manifest.createdBy).toBe(descriptor.createdBy);
    });

    test("a caller-supplied createdBy in the input is ignored", async () => {
      const result = (await invokeHandler(
        makeEvent("createApp", {
          input: {
            name: "Spoof Creator",
            orgId: "org-1",
            createdBy: "attacker",
          },
        }),
      )) as { appId: string };

      const { descriptor } = await readDescriptor(result.appId);
      expect(descriptor.createdBy).toBe("user-123");
      expect(descriptor.manifest.createdBy).toBe("user-123");
    });

    test("a mismatching caller-supplied orgId is still rejected and nothing is stamped", async () => {
      await expect(
        invokeHandler(
          makeEvent("createApp", {
            input: { name: "Spoof Org", orgId: "org-2" },
          }),
        ),
      ).rejects.toThrow(/org/i);

      const records = await getMockRegistryService().searchResources(
        "agent",
        "",
      );
      expect(records).toHaveLength(0);
    });

    test("intake path (no event) stamps top-level orgId and createdBy from its server-derived values", async () => {
      const { createApp } = jest.requireActual(
        "../registry-agent-record-resolver",
      );
      const result = (await createApp(
        {
          name: "Intake Stamped",
          orgId: "intake-org",
          sourceProjectId: "sess-1",
        },
        "intake-user",
      )) as { appId: string };

      const { descriptor } = await readDescriptor(result.appId);
      expect(descriptor.orgId).toBe("intake-org");
      expect(descriptor.createdBy).toBe("intake-user");
      expect(descriptor.manifest.orgId).toBe("intake-org");
      expect(descriptor.manifest.createdBy).toBe("intake-user");
    });

    test("updateApp preserves the top-level orgId and createdBy", async () => {
      const created = (await invokeHandler(
        makeEvent("createApp", {
          input: { name: "Update Me", orgId: "org-1" },
        }),
      )) as { appId: string };

      await invokeHandler(
        makeEvent("updateApp", {
          input: {
            appId: created.appId,
            version: 1,
            name: "Renamed",
            status: "DRAFT",
          },
        }),
      );

      const { descriptor } = await readDescriptor(created.appId);
      expect(descriptor.orgId).toBe("org-1");
      expect(descriptor.createdBy).toBe("user-123");
      expect(descriptor.citadelKind).toBe("app");
    });

    test("grantAppAccess (writeManifestMutation) preserves the top-level orgId and createdBy", async () => {
      const created = (await invokeHandler(
        makeEvent("createApp", {
          input: { name: "Grant Me", orgId: "org-1" },
        }),
      )) as { appId: string };

      await invokeHandler(
        makeEvent("grantAppAccess", {
          appId: created.appId,
          userId: "target-user",
          role: "editor",
        }),
      );

      const { descriptor } = await readDescriptor(created.appId);
      expect(descriptor.orgId).toBe("org-1");
      expect(descriptor.createdBy).toBe("user-123");
    });

    test("a freshly created app record is mirrored (not refused) by the reconciler", async () => {
      const created = (await invokeHandler(
        makeEvent("createApp", {
          input: { name: "Reconcile Me", orgId: "org-1" },
        }),
      )) as { appId: string };

      const { record } = await readDescriptor(created.appId);
      const plan = planRegistryRecord(record);

      expect(plan.action).toBe("mirror");
      if (plan.action === "mirror") {
        expect(plan.row.orgId).toBe("org-1");
        expect(plan.row.createdBy).toBe("user-123");
      }
    });

    test("an updated app record is still mirrored by the reconciler", async () => {
      const created = (await invokeHandler(
        makeEvent("createApp", {
          input: { name: "Reconcile After Update", orgId: "org-1" },
        }),
      )) as { appId: string };
      await invokeHandler(
        makeEvent("updateApp", {
          input: { appId: created.appId, version: 1, name: "Renamed Again" },
        }),
      );

      const { record } = await readDescriptor(created.appId);
      expect(planRegistryRecord(record).action).toBe("mirror");
    });
  });

  // ─── updateApp ─────────────────────────────────────────────────

  describe("updateApp", () => {
    test("succeeds with correct version (optimistic lock)", async () => {
      seedApp({ version: 1, orgId: "org-1" });

      await expect(
        invokeHandler(
          makeEvent("updateApp", {
            input: { appId: "app-1", version: 1, name: "Updated Name" },
          }),
        ),
      ).resolves.toBeDefined();

      const ebCalls = ebMock.commandCalls(PutEventsCommand);
      const allEntries = ebCalls.flatMap((c) => c.args[0].input.Entries || []);
      const updatedEvents = allEntries.filter(
        (e) => e?.DetailType === "app.updated",
      );
      expect(updatedEvents.length).toBeGreaterThanOrEqual(1);
    });

    test("throws conflict error when version is stale", async () => {
      seedApp({ version: 3 });

      await expect(
        invokeHandler(
          makeEvent("updateApp", {
            input: { appId: "app-1", name: "Stale", version: 1 },
          }),
        ),
      ).rejects.toThrow(/Conflict/);
    });

    test("emits app.updated event", async () => {
      seedApp({ version: 1 });

      await invokeHandler(
        makeEvent("updateApp", {
          input: { appId: "app-1", name: "Updated", version: 1 },
        }),
      );

      const ebCalls = ebMock.commandCalls(PutEventsCommand);
      const allEntries = ebCalls.flatMap((c) => c.args[0].input.Entries || []);
      const updatedEvents = allEntries.filter(
        (e) => e?.DetailType === "app.updated",
      );
      expect(updatedEvents.length).toBeGreaterThanOrEqual(1);
    });
  });

  // ─── deleteApp ─────────────────────────────────────────────────

  describe("deleteApp", () => {
    test("deletes and emits app.deleted", async () => {
      seedApp({ manifest: { workflowIds: ["wf-1", "wf-2"] } });

      const result = await invokeHandler(
        makeEvent("deleteApp", { appId: "app-1" }),
      );

      expect(result.success).toBe(true);

      const ebCalls = ebMock.commandCalls(PutEventsCommand);
      const allEntries = ebCalls.flatMap((c) => c.args[0].input.Entries || []);
      const deletedEvents = allEntries.filter(
        (e) => e?.DetailType === "app.deleted",
      );
      expect(deletedEvents.length).toBe(1);
    });

    test("emits app.deleted event on simple delete", async () => {
      seedApp();

      await invokeHandler(makeEvent("deleteApp", { appId: "app-1" }));

      const ebCalls = ebMock.commandCalls(PutEventsCommand);
      const allEntries = ebCalls.flatMap((c) => c.args[0].input.Entries || []);
      const deletedEvents = allEntries.filter(
        (e) => e?.DetailType === "app.deleted",
      );
      expect(deletedEvents.length).toBe(1);
    });
  });

  // ─── sourceProjectId propagation (US-ARB-017) ─────────────────

  describe("sourceProjectId propagation (US-ARB-017)", () => {
    test("projects sourceProjectId onto createApp result when provided", async () => {
      const result = await invokeHandler(
        makeEvent("createApp", {
          input: {
            name: "Governed App",
            description: "An app with a governance source",
            orgId: "org-1",
            sourceProjectId: "proj-1",
          },
        }),
      );

      expect(result.sourceProjectId).toBe("proj-1");
      expect(result.status).toBe("DRAFT");
      expect(result.version).toBe(1);
      expect(result.orgId).toBe("org-1");
    });

    test("returns sourceProjectId as null when not provided", async () => {
      const result = await invokeHandler(
        makeEvent("createApp", {
          input: {
            name: "Ungoverned App",
            description: "No source project",
            orgId: "org-1",
          },
        }),
      );

      expect(result.sourceProjectId == null).toBe(true);
    });

    test("updateApp succeeds with sourceProjectId in input", async () => {
      seedApp({ version: 1 });

      await expect(
        invokeHandler(
          makeEvent("updateApp", {
            input: {
              appId: "app-1",
              version: 1,
              sourceProjectId: "proj-2",
            },
          }),
        ),
      ).resolves.toBeDefined();

      const ebCalls = ebMock.commandCalls(PutEventsCommand);
      const allEntries = ebCalls.flatMap((c) => c.args[0].input.Entries || []);
      const updatedEvents = allEntries.filter(
        (e) => e?.DetailType === "app.updated",
      );
      expect(updatedEvents.length).toBeGreaterThanOrEqual(1);
    });

    test("updateApp succeeds without sourceProjectId (regression)", async () => {
      seedApp({ version: 1 });

      await expect(
        invokeHandler(
          makeEvent("updateApp", {
            input: {
              appId: "app-1",
              name: "Renamed",
              version: 1,
            },
          }),
        ),
      ).resolves.toBeDefined();

      const ebCalls = ebMock.commandCalls(PutEventsCommand);
      const allEntries = ebCalls.flatMap((c) => c.args[0].input.Entries || []);
      const updatedEvents = allEntries.filter(
        (e) => e?.DetailType === "app.updated",
      );
      expect(updatedEvents.length).toBeGreaterThanOrEqual(1);
    });
  });
});
