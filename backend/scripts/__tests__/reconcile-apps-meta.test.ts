/**
 * Unit tests for the pure-logic helpers in reconcile-apps-meta.ts.
 *
 * Per the Step 4 task spec, we exercise only the decision/projection
 * helpers — the main loop, AWS clients, and the Pass 1 / Pass 2 orchestration
 * are integration-level concerns out of scope here. AWS clients are mocked
 * defensively to verify the helpers do NOT touch any SDK.
 */

import {
  classifyDrift,
  projectRegistryRecordToMeta,
  firstDifferingField,
  runReconciliation,
  planRegistryRecord,
  exitCodeForSummary,
  staleFieldUpdates,
} from "../reconcile-apps-meta";
import { AppMetaRow } from "../../src/utils/apps-table-meta";

import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  GetCommand,
  ScanCommand,
} from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";

// Mock RegistryService with a per-test-controllable `listResources` so the
// runReconciliation tests below stay in the pure-helper file. The AWS SDK
// (DynamoDBClient) is mocked via aws-sdk-client-mock so the reconciler can
// run end-to-end without real network calls.
const mockListResources = jest.fn();
jest.mock("../../src/services/registry-service", () => ({
  RegistryService: jest.fn().mockImplementation(() => ({
    listResources: mockListResources,
  })),
}));

// upsertAppMeta is the ONLY write path of the reconciler; stub it so tests can
// assert exactly which rows would be written (and that dry-run writes none).
const mockUpsertAppMeta = jest.fn();

// updateAppMetaFields is the write path for 'stale' rows in apply mode.
const mockUpdateAppMetaFields = jest.fn();

// setAppMetaStatusUnlessPublished is the write path for a row's status
// (CIT-865): conditional, so a PUBLISHED row is never overwritten.
const mockSetStatus = jest.fn();
jest.mock("../../src/utils/apps-table-meta", () => ({
  ...jest.requireActual("../../src/utils/apps-table-meta"),
  upsertAppMeta: (...args: unknown[]) => mockUpsertAppMeta(...args),
  updateAppMetaFields: (...args: unknown[]) => mockUpdateAppMetaFields(...args),
  setAppMetaStatusUnlessPublished: (...args: unknown[]) =>
    mockSetStatus(...args),
}));

const ddbMock = mockClient(DynamoDBClient);
const docClientMock = mockClient(DynamoDBDocumentClient);

// ---------------------------------------------------------------------------
// Test fixtures
// ---------------------------------------------------------------------------

/** Returns a fully-populated projection. Override fields per-test. */
function makeProjection(overrides: Partial<AppMetaRow> = {}): AppMetaRow {
  return {
    appId: "app-123",
    orgId: "org-1",
    name: "My App",
    description: "desc",
    status: "DRAFT",
    workflowIds: ["wf-1"],
    routingConfig: "",
    createdBy: "alice",
    createdAt: "2024-01-01T00:00:00.000Z",
    updatedAt: "2024-01-02T00:00:00.000Z",
    version: 1,
    ...overrides,
  };
}

/** Returns a fully-populated meta row (DDB Item shape). */
function makeMetaRow(overrides: Partial<AppMetaRow> = {}): Partial<AppMetaRow> {
  // Spread last so test overrides win even when they explicitly set undefined.
  return {
    appId: "app-123",
    orgId: "org-1",
    name: "My App",
    description: "desc",
    status: "DRAFT",
    workflowIds: ["wf-1"],
    routingConfig: "",
    createdBy: "alice",
    createdAt: "2024-01-01T00:00:00.000Z",
    updatedAt: "2024-01-02T00:00:00.000Z",
    version: 1,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// classifyDrift
// ---------------------------------------------------------------------------

describe("classifyDrift", () => {
  beforeEach(() => {
    ddbMock.reset();
  });

  it("returns 'missing' when metaRow is null", () => {
    expect(classifyDrift(makeProjection(), null)).toBe("missing");
  });

  it("returns 'missing' when metaRow is undefined", () => {
    expect(classifyDrift(makeProjection(), undefined)).toBe("missing");
  });

  it("returns 'in-sync' when every comparison field matches", () => {
    expect(classifyDrift(makeProjection(), makeMetaRow())).toBe("in-sync");
  });

  it("returns 'stale' when name differs", () => {
    expect(
      classifyDrift(
        makeProjection({ name: "Registry Name" }),
        makeMetaRow({ name: "Old Meta Name" }),
      ),
    ).toBe("stale");
  });

  it("returns 'stale' when status differs", () => {
    expect(
      classifyDrift(
        makeProjection({ status: "APPROVED" }),
        makeMetaRow({ status: "DRAFT" }),
      ),
    ).toBe("stale");
  });

  it("returns 'stale' when orgId differs", () => {
    expect(
      classifyDrift(
        makeProjection({ orgId: "org-1" }),
        makeMetaRow({ orgId: "org-2" }),
      ),
    ).toBe("stale");
  });

  it("returns 'stale' when version differs", () => {
    expect(
      classifyDrift(
        makeProjection({ version: 2 }),
        makeMetaRow({ version: 1 }),
      ),
    ).toBe("stale");
  });

  // The #META row owns an app's workflow list; the registry manifest's
  // workflowIds is an informational mirror that goes stale. A difference
  // between the two is not drift, in either direction.
  it("returns 'in-sync' when the manifest list has entries the #META row lacks", () => {
    expect(
      classifyDrift(
        makeProjection({ workflowIds: ["wf-1", "wf-2"] }),
        makeMetaRow({ workflowIds: ["wf-1"] }),
      ),
    ).toBe("in-sync");
  });

  it("returns 'in-sync' when the #META row has entries the manifest list lacks", () => {
    expect(
      classifyDrift(
        makeProjection({ workflowIds: [] }),
        makeMetaRow({ workflowIds: ["wf-1"] }),
      ),
    ).toBe("in-sync");
  });

  it("does not name workflowIds as the differing field", () => {
    expect(
      firstDifferingField(
        makeProjection({ workflowIds: ["wf-old"] }),
        makeMetaRow({ workflowIds: ["wf-new"] }),
      ),
    ).toBeNull();
  });

  it("still reports 'stale' for a real field when workflowIds also differs", () => {
    expect(
      classifyDrift(
        makeProjection({ name: "Renamed", workflowIds: ["wf-old"] }),
        makeMetaRow({ workflowIds: ["wf-new"] }),
      ),
    ).toBe("stale");
  });

  it("returns 'in-sync' when fields differ on a key NOT in the comparison set", () => {
    // description, routingConfig, createdBy, createdAt, updatedAt all live
    // OUTSIDE the (name, status, orgId, version) drift
    // comparison set — they must not promote 'in-sync' to 'stale'.
    const projection = makeProjection();
    const metaRow = {
      ...makeMetaRow(),
      description: "mutated description",
      routingConfig: '{"strategy":"changed"}',
      createdBy: "bob",
      createdAt: "2099-01-01T00:00:00.000Z",
      updatedAt: "2099-01-02T00:00:00.000Z",
      // Add an extra field that the row doesn't normally carry — should
      // also be ignored.
      extra: "extra-field-value",
    } as Partial<AppMetaRow> & { extra: string };
    expect(classifyDrift(projection, metaRow)).toBe("in-sync");
  });

  it("returns 'orphan' when projection is null but metaRow is present", () => {
    expect(classifyDrift(null, makeMetaRow())).toBe("orphan");
  });

  it("returns 'orphan' when projection is undefined but metaRow is present", () => {
    expect(classifyDrift(undefined, makeMetaRow())).toBe("orphan");
  });

  it("returns 'refused' when there is no projection, a meta row exists and the registry record was refused", () => {
    expect(classifyDrift(null, makeMetaRow(), true)).toBe("refused");
  });

  it("returns 'orphan' when the registry-refused flag is false or omitted", () => {
    expect(classifyDrift(null, makeMetaRow(), false)).toBe("orphan");
    expect(classifyDrift(null, makeMetaRow())).toBe("orphan");
  });

  it("ignores the registry-refused flag when a projection exists", () => {
    expect(classifyDrift(makeProjection(), null, true)).toBe("missing");
    expect(classifyDrift(makeProjection(), makeMetaRow(), true)).toBe(
      "in-sync",
    );
  });

  it("treats a numeric version on the meta row as equal to the same number on projection", () => {
    // DDB DocumentClient returns numbers as JS numbers; defensive coercion
    // also tolerates a stringified number on either side without flagging
    // it as drift.
    expect(
      classifyDrift(
        makeProjection({ version: 5 }),
        makeMetaRow({ version: 5 }),
      ),
    ).toBe("in-sync");
    expect(
      classifyDrift(
        makeProjection({ version: 5 }),
        makeMetaRow({ version: "5" as unknown as number }),
      ),
    ).toBe("in-sync");
  });

  it("does not call any AWS SDK from the helper", () => {
    classifyDrift(makeProjection(), makeMetaRow());
    classifyDrift(makeProjection(), null);
    classifyDrift(null, makeMetaRow());
    expect(ddbMock.calls().length).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// firstDifferingField
// ---------------------------------------------------------------------------

describe("firstDifferingField", () => {
  it("returns null when all comparison fields match", () => {
    expect(firstDifferingField(makeProjection(), makeMetaRow())).toBeNull();
  });

  it("returns 'name' when name differs first", () => {
    expect(
      firstDifferingField(
        makeProjection({ name: "A" }),
        makeMetaRow({ name: "B" }),
      ),
    ).toBe("name");
  });

  it("returns 'status' when only status differs", () => {
    expect(
      firstDifferingField(
        makeProjection({ status: "APPROVED" }),
        makeMetaRow({ status: "DRAFT" }),
      ),
    ).toBe("status");
  });
});

// ---------------------------------------------------------------------------
// projectRegistryRecordToMeta
// ---------------------------------------------------------------------------

describe("projectRegistryRecordToMeta", () => {
  it("projects every field correctly when manifest carries them all", () => {
    const customDescriptor = {
      citadelKind: "app",
      appId: "app-xyz",
      // Server-stamped record fields: the ONLY source of orgId / createdBy.
      orgId: "org-acme",
      createdBy: "user-1",
      manifest: {
        orgId: "org-acme",
        version: 4,
        status: "PUBLISHED",
        createdBy: "user-1",
        workflowIds: ["wf-a", "wf-b"],
        routingConfig: { strategy: "round-robin" },
      },
    };
    const record = {
      recordId: "app-xyz",
      name: "XYZ App",
      description: "a human description",
      status: "APPROVED",
      customDescriptorContent: JSON.stringify(customDescriptor),
      createdAt: new Date("2024-03-01T12:00:00.000Z"),
      updatedAt: new Date("2024-03-02T12:00:00.000Z"),
    };

    const meta = projectRegistryRecordToMeta(record);

    expect(meta).toEqual({
      appId: "app-xyz",
      orgId: "org-acme",
      name: "XYZ App",
      description: "a human description",
      // manifest.status wins over record.status — matches resolver write.
      status: "PUBLISHED",
      // The manifest list is never read: the #META row owns the workflow list.
      workflowIds: [],
      // routingConfig serialised to a string (resolver-side contract).
      routingConfig: '{"strategy":"round-robin"}',
      createdBy: "user-1",
      createdAt: "2024-03-01T12:00:00.000Z",
      updatedAt: "2024-03-02T12:00:00.000Z",
      version: 4,
    });
  });

  it("applies defaults for every field missing from the manifest", () => {
    const record = {
      recordId: "app-empty",
      name: "Empty",
      description: undefined,
      status: "DRAFT",
      customDescriptorContent: undefined,
      createdAt: undefined,
      updatedAt: undefined,
    };

    const meta = projectRegistryRecordToMeta(record);

    expect(meta).toEqual({
      appId: "app-empty",
      orgId: "", // default
      name: "Empty",
      description: "", // extractHumanDescription(undefined) → ''
      // manifest absent → record.status; record.status='DRAFT' wins.
      status: "DRAFT",
      workflowIds: [], // default
      routingConfig: "", // default
      createdBy: "", // default
      createdAt: "", // undefined Date → ''
      updatedAt: "", // undefined Date → ''
      version: 1, // default
    });
  });

  it("reads orgId / createdBy from the server-stamped descriptor fields and version from descriptor when manifest is absent", () => {
    const customDescriptor = {
      citadelKind: "app",
      orgId: "org-from-descriptor",
      createdBy: "descriptor-user",
      version: 7,
      // No manifest at all.
    };
    const record = {
      recordId: "app-1",
      name: "App",
      description: "",
      status: "DRAFT",
      customDescriptorContent: JSON.stringify(customDescriptor),
    };

    const meta = projectRegistryRecordToMeta(record);

    expect(meta.orgId).toBe("org-from-descriptor");
    expect(meta.createdBy).toBe("descriptor-user");
    expect(meta.version).toBe(7);
  });

  it("falls back to record.status when manifest.status is missing", () => {
    const record = {
      recordId: "app-1",
      name: "App",
      description: "",
      status: "APPROVED",
      customDescriptorContent: JSON.stringify({
        manifest: { orgId: "o", workflowIds: [] },
      }),
    };
    expect(projectRegistryRecordToMeta(record).status).toBe("APPROVED");
  });

  it("defaults status to 'DRAFT' when neither manifest nor record provides it", () => {
    const record = {
      recordId: "app-1",
      name: "App",
      description: "",
      status: undefined as unknown as string,
      customDescriptorContent: undefined,
    };
    expect(projectRegistryRecordToMeta(record).status).toBe("DRAFT");
  });

  it("extracts the embedded human description from a JSON-blob description field", () => {
    // Mirrors the legacy fabricator pattern where the entire manifest is
    // serialised into the Registry description column and the human-
    // readable text lives at .description or .info.description.
    const record1 = {
      recordId: "app-1",
      name: "App",
      description: JSON.stringify({ description: "Human readable text" }),
      status: "DRAFT",
      customDescriptorContent: undefined,
    };
    expect(projectRegistryRecordToMeta(record1).description).toBe(
      "Human readable text",
    );

    const record2 = {
      recordId: "app-2",
      name: "App2",
      description: JSON.stringify({
        info: { description: "OpenAPI-style description" },
      }),
      status: "DRAFT",
      customDescriptorContent: undefined,
    };
    expect(projectRegistryRecordToMeta(record2).description).toBe(
      "OpenAPI-style description",
    );
  });

  it("preserves a plain-text description unchanged", () => {
    const record = {
      recordId: "app-1",
      name: "App",
      description: "plain text only",
      status: "DRAFT",
      customDescriptorContent: undefined,
    };
    expect(projectRegistryRecordToMeta(record).description).toBe(
      "plain text only",
    );
  });

  it("serialises a structured manifest.routingConfig to JSON", () => {
    const record = {
      recordId: "app-1",
      name: "App",
      description: "",
      status: "DRAFT",
      customDescriptorContent: JSON.stringify({
        manifest: { routingConfig: { strategy: "first", weight: 0.5 } },
      }),
    };
    expect(projectRegistryRecordToMeta(record).routingConfig).toBe(
      '{"strategy":"first","weight":0.5}',
    );
  });

  it("passes through an already-stringified manifest.routingConfig unchanged", () => {
    const stringified = '{"strategy":"first"}';
    const record = {
      recordId: "app-1",
      name: "App",
      description: "",
      status: "DRAFT",
      customDescriptorContent: JSON.stringify({
        manifest: { routingConfig: stringified },
      }),
    };
    expect(projectRegistryRecordToMeta(record).routingConfig).toBe(stringified);
  });

  it("tolerates malformed customDescriptorContent without throwing", () => {
    const record = {
      recordId: "app-1",
      name: "App",
      description: "",
      status: "DRAFT",
      customDescriptorContent: "{ not valid json",
    };
    expect(() => projectRegistryRecordToMeta(record)).not.toThrow();
    const meta = projectRegistryRecordToMeta(record);
    // Falls back to defaults for every manifest-sourced field.
    expect(meta.orgId).toBe("");
    expect(meta.workflowIds).toEqual([]);
    expect(meta.version).toBe(1);
  });

  it("tolerates a non-object customDescriptorContent (e.g. JSON array)", () => {
    const record = {
      recordId: "app-1",
      name: "App",
      description: "",
      status: "DRAFT",
      customDescriptorContent: "[1,2,3]",
    };
    const meta = projectRegistryRecordToMeta(record);
    expect(meta.orgId).toBe("");
    expect(meta.workflowIds).toEqual([]);
  });

  it("never takes workflowIds from the manifest", () => {
    const record = {
      recordId: "app-1",
      name: "App",
      description: "",
      status: "DRAFT",
      customDescriptorContent: JSON.stringify({
        manifest: { workflowIds: ["wf-stale"] },
      }),
    };
    expect(projectRegistryRecordToMeta(record).workflowIds).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// runReconciliation — end-to-end with mocked AWS clients and Registry.
// ---------------------------------------------------------------------------

describe("runReconciliation", () => {
  const ORIGINAL_ENV = { ...process.env };

  beforeEach(() => {
    ddbMock.reset();
    docClientMock.reset();
    mockListResources.mockReset();
    process.env = { ...ORIGINAL_ENV };
    process.env.REGISTRY_ID = "reg-test";
    process.env.APPS_TABLE = "citadel-apps-test";
    process.env.AWS_REGION = "us-west-2";
  });

  afterAll(() => {
    process.env = ORIGINAL_ENV;
  });

  it("returns a 'dry-run' summary with zeroed counters when both Registry and AppsTable are empty", async () => {
    mockListResources.mockResolvedValue([]);
    docClientMock.on(ScanCommand).resolves({ Items: [] });

    const summary = await runReconciliation({ apply: false });

    expect(summary).toEqual({
      mode: "dry-run",
      scannedRegistry: 0,
      scannedMeta: 0,
      inSync: 0,
      missing: 0,
      stale: 0,
      orphan: 0,
      fixed: 0,
      errors: 0,
      refused: 0,
      refusedMeta: 0,
      skippedNonApp: 0,
    });
  });

  it("returns mode='apply' when called with apply: true", async () => {
    mockListResources.mockResolvedValue([]);
    docClientMock.on(ScanCommand).resolves({ Items: [] });

    const summary = await runReconciliation({ apply: true });
    expect(summary.mode).toBe("apply");
  });

  it("throws when REGISTRY_ID is unset", async () => {
    delete process.env.REGISTRY_ID;
    await expect(runReconciliation({ apply: false })).rejects.toThrow(
      /REGISTRY_ID/,
    );
  });

  it("throws when APPS_TABLE is unset", async () => {
    delete process.env.APPS_TABLE;
    await expect(runReconciliation({ apply: false })).rejects.toThrow(
      /APPS_TABLE/,
    );
  });
});

// ---------------------------------------------------------------------------
// Tenant isolation: only server-stamped registry fields drive the mirror.
// ---------------------------------------------------------------------------

/** Registry record whose descriptor carries the server-stamped fields. */
function makeAppRecord(
  recordId: string,
  descriptor: Record<string, unknown>,
  overrides: Record<string, unknown> = {},
) {
  return {
    recordId,
    name: `Name ${recordId}`,
    description: "",
    status: "DRAFT",
    customDescriptorContent: JSON.stringify(descriptor),
    createdAt: new Date("2024-03-01T12:00:00.000Z"),
    updatedAt: new Date("2024-03-02T12:00:00.000Z"),
    ...overrides,
  };
}

/** A well-formed app: kind + orgId + createdBy stamped by the server. */
function serverApp(recordId: string, orgId = "org-A", createdBy = "user-a") {
  return makeAppRecord(recordId, {
    citadelKind: "app",
    orgId,
    createdBy,
    manifest: { orgId, createdBy, workflowIds: [] },
  });
}

describe("planRegistryRecord (server-stamped kind and fields)", () => {
  it("plans a mirror for a citadelKind=app record using top-level orgId and createdBy", () => {
    const plan = planRegistryRecord(serverApp("app-1", "org-A", "user-a"));
    expect(plan.action).toBe("mirror");
    if (plan.action !== "mirror") throw new Error("unreachable");
    expect(plan.row.orgId).toBe("org-A");
    expect(plan.row.createdBy).toBe("user-a");
  });

  it("skips an agent record (citadelKind=agent) as non-app", () => {
    const plan = planRegistryRecord(
      makeAppRecord("agent-1", {
        citadelKind: "agent",
        orgId: "org-A",
        createdBy: "user-a",
        manifest: { orgId: "org-A" },
      }),
    );
    expect(plan.action).toBe("skip-non-app");
  });

  it("skips a tool record (citadelKind=tool) as non-app", () => {
    const plan = planRegistryRecord(
      makeAppRecord("tool-1", { citadelKind: "tool", orgId: "org-A" }),
    );
    expect(plan.action).toBe("skip-non-app");
  });

  it("skips a record with no citadelKind even when its shape looks like an app", () => {
    // appId / manifest.agentBindings are importer-controllable shape hints;
    // only the explicit server-stamped kind may qualify a record.
    const plan = planRegistryRecord(
      makeAppRecord("forged-1", {
        appId: "forged-1",
        orgId: "org-A",
        createdBy: "user-a",
        manifest: { agentBindings: [], access: {}, orgId: "org-A" },
      }),
    );
    expect(plan.action).toBe("skip-non-app");
  });

  it("skips a record with malformed descriptor JSON as non-app", () => {
    const plan = planRegistryRecord(
      makeAppRecord("bad-1", {}, { customDescriptorContent: "{ nope" }),
    );
    expect(plan.action).toBe("skip-non-app");
  });

  it("ignores a forged nested manifest.orgId: row org comes from the server field", () => {
    const plan = planRegistryRecord(
      makeAppRecord("app-2", {
        citadelKind: "app",
        orgId: "org-A",
        createdBy: "user-a",
        manifest: {},
      }),
    );
    expect(plan.action).toBe("mirror");
    if (plan.action !== "mirror") throw new Error("unreachable");
    expect(plan.row.orgId).toBe("org-A");
  });

  it("refuses when manifest.orgId disagrees with the server orgId", () => {
    const plan = planRegistryRecord(
      makeAppRecord("forged-2", {
        citadelKind: "app",
        orgId: "org-A",
        createdBy: "user-a",
        manifest: { orgId: "org-VICTIM", createdBy: "user-a" },
      }),
    );
    expect(plan).toEqual({ action: "refuse", reason: "manifest-mismatch" });
  });

  it("refuses when manifest.createdBy disagrees with the server createdBy", () => {
    const plan = planRegistryRecord(
      makeAppRecord("forged-3", {
        citadelKind: "app",
        orgId: "org-A",
        createdBy: "user-a",
        manifest: { orgId: "org-A", createdBy: "someone-else" },
      }),
    );
    expect(plan).toEqual({ action: "refuse", reason: "manifest-mismatch" });
  });

  it("refuses an app record whose server-stamped orgId is missing, even if the manifest has one", () => {
    const plan = planRegistryRecord(
      makeAppRecord("noserver-1", {
        citadelKind: "app",
        createdBy: "user-a",
        manifest: { orgId: "org-VICTIM", createdBy: "user-a" },
      }),
    );
    expect(plan).toEqual({
      action: "refuse",
      reason: "server-fields-missing",
    });
  });

  it("refuses an app record whose server-stamped createdBy is missing", () => {
    const plan = planRegistryRecord(
      makeAppRecord("noserver-2", {
        citadelKind: "app",
        orgId: "org-A",
        manifest: { orgId: "org-A", createdBy: "forged" },
      }),
    );
    expect(plan).toEqual({
      action: "refuse",
      reason: "server-fields-missing",
    });
  });
});

describe("exitCodeForSummary", () => {
  const base = { errors: 0, refused: 0 };

  it("is 0 when nothing was refused and nothing errored", () => {
    expect(exitCodeForSummary(base)).toBe(0);
  });

  it("is non-zero when any record was refused", () => {
    expect(exitCodeForSummary({ ...base, refused: 1 })).not.toBe(0);
  });

  it("is non-zero when errors were counted", () => {
    expect(exitCodeForSummary({ ...base, errors: 1 })).not.toBe(0);
  });
});

describe("runReconciliation (tenant isolation)", () => {
  const ORIGINAL_ENV = { ...process.env };
  let logSpy: jest.SpyInstance;

  beforeEach(() => {
    ddbMock.reset();
    docClientMock.reset();
    mockListResources.mockReset();
    mockUpsertAppMeta.mockReset();
    mockUpsertAppMeta.mockResolvedValue(true);
    process.env = { ...ORIGINAL_ENV };
    process.env.REGISTRY_ID = "reg-test";
    process.env.APPS_TABLE = "citadel-apps-test";
    process.env.AWS_REGION = "us-west-2";
    docClientMock.on(GetCommand).resolves({});
    docClientMock.on(ScanCommand).resolves({ Items: [] });
    logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
  });

  afterEach(() => {
    logSpy.mockRestore();
    jest.spyOn(console, "error").mockRestore();
  });

  afterAll(() => {
    process.env = ORIGINAL_ENV;
  });

  const loggedLines = (): string[] =>
    logSpy.mock.calls.map((c: unknown[]) => String(c[0]));

  it("(1) mirrors only app records and never writes agent or tool records", async () => {
    mockListResources.mockResolvedValue([
      serverApp("app-1"),
      makeAppRecord("agent-1", {
        citadelKind: "agent",
        orgId: "org-A",
        createdBy: "user-a",
        manifest: { orgId: "org-A" },
      }),
      makeAppRecord("tool-1", { citadelKind: "tool", orgId: "org-A" }),
    ]);

    const summary = await runReconciliation({ apply: true });

    expect(mockUpsertAppMeta).toHaveBeenCalledTimes(1);
    expect(mockUpsertAppMeta.mock.calls[0][1].appId).toBe("app-1");
    expect(summary.skippedNonApp).toBe(2);
    expect(summary.missing).toBe(1);
    expect(summary.scannedRegistry).toBe(3);
  });

  it("(2) writes the server-stamped orgId and createdBy, not the manifest values", async () => {
    mockListResources.mockResolvedValue([
      makeAppRecord("app-1", {
        citadelKind: "app",
        orgId: "org-A",
        createdBy: "user-a",
        // Manifest agrees on identity fields here; only server fields are used.
        manifest: { orgId: "org-A", createdBy: "user-a" },
      }),
    ]);

    await runReconciliation({ apply: true });

    const written = mockUpsertAppMeta.mock.calls[0][1];
    expect(written.orgId).toBe("org-A");
    expect(written.createdBy).toBe("user-a");
  });

  it("(3) refuses a record whose manifest orgId/createdBy disagree, counts it, and writes nothing for it", async () => {
    mockListResources.mockResolvedValue([
      serverApp("good-1"),
      makeAppRecord("forged-1", {
        citadelKind: "app",
        orgId: "org-A",
        createdBy: "user-a",
        manifest: { orgId: "org-VICTIM", createdBy: "victim-user" },
      }),
    ]);
    const errSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    const summary = await runReconciliation({ apply: true });

    expect(summary.refused).toBe(1);
    expect(exitCodeForSummary(summary)).not.toBe(0);
    const writtenIds = mockUpsertAppMeta.mock.calls.map((c) => c[1].appId);
    expect(writtenIds).toEqual(["good-1"]);
    // Log ids only: neither the forged nor the server org/user values leak.
    const output = [
      ...loggedLines(),
      ...errSpy.mock.calls.map((c) => String(c[0])),
    ].join("\n");
    expect(output).toMatch(/forged-1/);
    expect(output).not.toMatch(/org-VICTIM|victim-user/);
    errSpy.mockRestore();
  });

  it("(3) a refused record is not counted as missing or fixed", async () => {
    mockListResources.mockResolvedValue([
      makeAppRecord("forged-1", {
        citadelKind: "app",
        orgId: "org-A",
        createdBy: "user-a",
        manifest: { orgId: "org-VICTIM" },
      }),
    ]);
    jest.spyOn(console, "error").mockImplementation(() => {});

    const summary = await runReconciliation({ apply: true });

    expect(summary.missing).toBe(0);
    expect(summary.fixed).toBe(0);
    expect(summary.refused).toBe(1);
  });

  it("(4) dry run performs no write and prints the planned set (ids and org)", async () => {
    mockListResources.mockResolvedValue([
      serverApp("app-1", "org-A"),
      serverApp("app-2", "org-B"),
    ]);

    const summary = await runReconciliation({ apply: false });

    expect(mockUpsertAppMeta).not.toHaveBeenCalled();
    expect(summary.mode).toBe("dry-run");
    const lines = loggedLines();
    expect(lines.some((l) => /appId=app-1\b.*orgId=org-A\b/.test(l))).toBe(
      true,
    );
    expect(lines.some((l) => /appId=app-2\b.*orgId=org-B\b/.test(l))).toBe(
      true,
    );
  });

  it("(4) apply mode prints the planned set before the first write", async () => {
    mockListResources.mockResolvedValue([serverApp("app-1", "org-A")]);

    await runReconciliation({ apply: true });

    expect(mockUpsertAppMeta).toHaveBeenCalledTimes(1);
    const planLogIdx = logSpy.mock.calls.findIndex((c: unknown[]) =>
      /appId=app-1\b.*orgId=org-A\b/.test(String(c[0])),
    );
    expect(planLogIdx).toBeGreaterThanOrEqual(0);
    const planLogOrder = logSpy.mock.invocationCallOrder[planLogIdx];
    const writeOrder = mockUpsertAppMeta.mock.invocationCallOrder[0];
    expect(planLogOrder).toBeLessThan(writeOrder);
  });

  it("(4) the planned set excludes refused and non-app records", async () => {
    mockListResources.mockResolvedValue([
      serverApp("app-1", "org-A"),
      makeAppRecord("agent-1", { citadelKind: "agent", orgId: "org-A" }),
      makeAppRecord("forged-1", {
        citadelKind: "app",
        orgId: "org-A",
        createdBy: "user-a",
        manifest: { orgId: "org-VICTIM" },
      }),
    ]);
    jest.spyOn(console, "error").mockImplementation(() => {});

    await runReconciliation({ apply: false });

    const planned = loggedLines().filter((l) => /planned\b.*orgId=/.test(l));
    expect(planned.length).toBe(1);
    expect(planned[0]).toMatch(/app-1/);
  });
});

// ---------------------------------------------------------------------------
// A #META row whose registry record was refused is 'refused', not 'orphan'.
// ---------------------------------------------------------------------------

describe("runReconciliation (refused records' #META rows)", () => {
  const ORIGINAL_ENV = { ...process.env };
  let logSpy: jest.SpyInstance;
  let errSpy: jest.SpyInstance;

  /** App record with no server-stamped orgId/createdBy: refused. */
  const unstampedApp = (recordId: string) =>
    makeAppRecord(recordId, {
      citadelKind: "app",
      manifest: { orgId: "org-A", createdBy: "user-a" },
    });

  /** App record whose manifest disagrees with the server stamp: refused. */
  const mismatchedApp = (recordId: string) =>
    makeAppRecord(recordId, {
      citadelKind: "app",
      orgId: "org-A",
      createdBy: "user-a",
      manifest: { orgId: "org-B", createdBy: "user-a" },
    });

  const scanReturns = (...appIds: string[]) =>
    docClientMock.on(ScanCommand).resolves({
      Items: appIds.map((appId) => ({ appId, sortId: "#META" })),
    });

  beforeEach(() => {
    ddbMock.reset();
    docClientMock.reset();
    mockListResources.mockReset();
    mockUpsertAppMeta.mockReset();
    mockUpsertAppMeta.mockResolvedValue(true);
    process.env = { ...ORIGINAL_ENV };
    process.env.REGISTRY_ID = "reg-test";
    process.env.APPS_TABLE = "citadel-apps-test";
    process.env.AWS_REGION = "us-west-2";
    docClientMock.on(GetCommand).resolves({});
    logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
    errSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    logSpy.mockRestore();
    errSpy.mockRestore();
  });

  afterAll(() => {
    process.env = ORIGINAL_ENV;
  });

  const loggedLines = (): string[] =>
    logSpy.mock.calls.map((c: unknown[]) => String(c[0]));

  it("counts the #META row of a record refused for missing server fields as refused, not orphan", async () => {
    mockListResources.mockResolvedValue([unstampedApp("app-unstamped")]);
    scanReturns("app-unstamped");

    const summary = await runReconciliation({ apply: true });

    expect(summary.refused).toBe(1);
    expect(summary.refusedMeta).toBe(1);
    expect(summary.orphan).toBe(0);
    expect(summary.scannedMeta).toBe(1);
  });

  it("does the same for a record refused for a manifest mismatch", async () => {
    mockListResources.mockResolvedValue([mismatchedApp("app-forged")]);
    scanReturns("app-forged");

    const summary = await runReconciliation({ apply: true });

    expect(summary.refusedMeta).toBe(1);
    expect(summary.orphan).toBe(0);
  });

  it("still reports a #META row with no registry record as an orphan", async () => {
    mockListResources.mockResolvedValue([unstampedApp("app-unstamped")]);
    scanReturns("app-unstamped", "app-gone");

    const summary = await runReconciliation({ apply: true });

    expect(summary.refusedMeta).toBe(1);
    expect(summary.orphan).toBe(1);
  });

  it("still reports the #META row of a non-app registry record as an orphan", async () => {
    mockListResources.mockResolvedValue([
      makeAppRecord("agent-1", { citadelKind: "agent", orgId: "org-A" }),
    ]);
    scanReturns("agent-1");

    const summary = await runReconciliation({ apply: true });

    expect(summary.orphan).toBe(1);
    expect(summary.refusedMeta).toBe(0);
  });

  it("logs the refused row as drift=refused and no drift=orphan line for it", async () => {
    mockListResources.mockResolvedValue([unstampedApp("app-unstamped")]);
    scanReturns("app-unstamped");

    await runReconciliation({ apply: true });

    const lines = loggedLines().filter((l) => l.includes("app-unstamped"));
    expect(lines.some((l) => /drift=refused\b/.test(l))).toBe(true);
    expect(lines.some((l) => /drift=orphan\b/.test(l))).toBe(false);
  });

  it("leaves the refused record's #META row alone: no write", async () => {
    mockListResources.mockResolvedValue([unstampedApp("app-unstamped")]);
    scanReturns("app-unstamped");

    await runReconciliation({ apply: true });

    expect(mockUpsertAppMeta).not.toHaveBeenCalled();
  });

  it("reports refused-meta in the CLI summary block", async () => {
    mockListResources.mockResolvedValue([unstampedApp("app-unstamped")]);
    scanReturns("app-unstamped");
    process.argv = ["node", "reconcile-apps-meta.ts", "--apply"];
    const { main } = await import("../reconcile-apps-meta");

    await main();

    const lines = loggedLines();
    expect(lines.some((l) => /refused-meta:\s+1\b/.test(l))).toBe(true);
    expect(lines.some((l) => /orphan:\s+0\b/.test(l))).toBe(true);
    process.exitCode = 0;
  });
});

// ---------------------------------------------------------------------------
// Stale rows: --apply rewrites the lagging fields from the projection.
// ---------------------------------------------------------------------------

describe("staleFieldUpdates", () => {
  it("returns only the comparison fields that differ, taken from the projection", () => {
    const updates = staleFieldUpdates(
      makeProjection({ version: 1, status: "APPROVED" }),
      makeMetaRow({ version: 19, status: "DRAFT" }),
    );
    expect(updates).toEqual({ version: 1, status: "APPROVED" });
  });

  it("returns an empty object when every comparison field matches", () => {
    expect(staleFieldUpdates(makeProjection(), makeMetaRow())).toEqual({});
  });

  it("includes name and orgId when they differ, and never workflowIds", () => {
    // The #META row owns the workflow list; a manifest mirror that differs is
    // not drift (DRIFT_FIELDS), so a repair must not overwrite it.
    const updates = staleFieldUpdates(
      makeProjection({ name: "New", orgId: "org-2", workflowIds: ["wf-2"] }),
      makeMetaRow({ name: "Old", orgId: "org-1", workflowIds: ["wf-1"] }),
    );
    expect(updates).toEqual({ name: "New", orgId: "org-2" });
  });

  it("does not include fields outside the comparison set", () => {
    const updates = staleFieldUpdates(
      makeProjection({ description: "new", version: 2 }),
      makeMetaRow({ description: "old", version: 1 }),
    );
    expect(updates).toEqual({ version: 2 });
  });
});

describe("runReconciliation (stale rows)", () => {
  const ORIGINAL_ENV = { ...process.env };
  let logSpy: jest.SpyInstance;

  /** The #META row serverApp() projects to, with `overrides` applied. */
  const metaFor = (appId: string, overrides: Record<string, unknown> = {}) => ({
    appId,
    orgId: "org-A",
    name: `Name ${appId}`,
    status: "DRAFT",
    workflowIds: [],
    version: 1,
    ...overrides,
  });

  beforeEach(() => {
    ddbMock.reset();
    docClientMock.reset();
    mockListResources.mockReset();
    mockUpsertAppMeta.mockReset();
    mockUpsertAppMeta.mockResolvedValue(true);
    mockUpdateAppMetaFields.mockReset();
    mockUpdateAppMetaFields.mockResolvedValue(true);
    mockSetStatus.mockReset();
    mockSetStatus.mockResolvedValue("written");
    process.env = { ...ORIGINAL_ENV };
    process.env.REGISTRY_ID = "reg-test";
    process.env.APPS_TABLE = "citadel-apps-test";
    process.env.AWS_REGION = "us-west-2";
    docClientMock.on(ScanCommand).resolves({ Items: [] });
    logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
  });

  afterEach(() => {
    logSpy.mockRestore();
  });

  afterAll(() => {
    process.env = ORIGINAL_ENV;
  });

  it("apply rewrites a row whose version lags the registry (19 vs 1) and counts it as fixed", async () => {
    mockListResources.mockResolvedValue([serverApp("app-1")]);
    docClientMock
      .on(GetCommand)
      .resolves({ Item: metaFor("app-1", { version: 19 }) });

    const summary = await runReconciliation({ apply: true });

    expect(mockUpdateAppMetaFields).toHaveBeenCalledTimes(1);
    expect(mockUpdateAppMetaFields).toHaveBeenCalledWith(
      "citadel-apps-test",
      "app-1",
      { version: 1 },
    );
    expect(mockUpsertAppMeta).not.toHaveBeenCalled();
    expect(summary.stale).toBe(1);
    expect(summary.fixed).toBe(1);
    expect(summary.errors).toBe(0);
  });

  it("apply rewrites a row whose status lags the registry projection", async () => {
    mockListResources.mockResolvedValue([
      makeAppRecord("app-1", {
        citadelKind: "app",
        orgId: "org-A",
        createdBy: "user-a",
        manifest: { orgId: "org-A", createdBy: "user-a", status: "PUBLISHED" },
      }),
    ]);
    docClientMock
      .on(GetCommand)
      .resolves({ Item: metaFor("app-1", { status: "DRAFT" }) });

    const summary = await runReconciliation({ apply: true });

    // The status goes through the conditional write (never over a PUBLISHED
    // row); the row had no other lagging field.
    expect(mockSetStatus).toHaveBeenCalledWith(
      "citadel-apps-test",
      "app-1",
      "PUBLISHED",
      expect.any(String),
    );
    expect(mockUpdateAppMetaFields).not.toHaveBeenCalled();
    expect(summary.fixed).toBe(1);
  });

  it("apply writes only the lagging fields of a stale row", async () => {
    mockListResources.mockResolvedValue([serverApp("app-1")]);
    docClientMock.on(GetCommand).resolves({
      Item: metaFor("app-1", { version: 19, status: "APPROVED" }),
    });

    await runReconciliation({ apply: true });

    expect(mockUpdateAppMetaFields.mock.calls[0][2]).toEqual({ version: 1 });
    expect(mockSetStatus).toHaveBeenCalledWith(
      "citadel-apps-test",
      "app-1",
      "DRAFT",
      expect.any(String),
    );
  });

  it("dry run reports the stale row but performs no write", async () => {
    mockListResources.mockResolvedValue([serverApp("app-1")]);
    docClientMock
      .on(GetCommand)
      .resolves({ Item: metaFor("app-1", { version: 19 }) });

    const summary = await runReconciliation({ apply: false });

    expect(mockUpdateAppMetaFields).not.toHaveBeenCalled();
    expect(mockUpsertAppMeta).not.toHaveBeenCalled();
    expect(summary.stale).toBe(1);
    expect(summary.fixed).toBe(0);
  });

  it("apply leaves an in-sync row alone", async () => {
    mockListResources.mockResolvedValue([serverApp("app-1")]);
    docClientMock.on(GetCommand).resolves({ Item: metaFor("app-1") });

    const summary = await runReconciliation({ apply: true });

    expect(mockUpdateAppMetaFields).not.toHaveBeenCalled();
    expect(summary.inSync).toBe(1);
    expect(summary.fixed).toBe(0);
  });

  it("counts a failed stale repair as an error, not as fixed", async () => {
    mockListResources.mockResolvedValue([serverApp("app-1")]);
    docClientMock
      .on(GetCommand)
      .resolves({ Item: metaFor("app-1", { version: 19 }) });
    mockUpdateAppMetaFields.mockResolvedValue(false);

    const summary = await runReconciliation({ apply: true });

    expect(summary.stale).toBe(1);
    expect(summary.fixed).toBe(0);
    expect(summary.errors).toBe(1);
  });

  it("repairs stale rows and mirrors missing rows in the same run", async () => {
    mockListResources.mockResolvedValue([
      serverApp("stale-1"),
      serverApp("missing-1"),
    ]);
    docClientMock
      .on(GetCommand, { Key: { appId: "stale-1" } })
      .resolves({ Item: metaFor("stale-1", { version: 19 }) })
      .on(GetCommand, { Key: { appId: "missing-1" } })
      .resolves({});

    const summary = await runReconciliation({ apply: true });

    expect(mockUpdateAppMetaFields).toHaveBeenCalledTimes(1);
    expect(mockUpsertAppMeta).toHaveBeenCalledTimes(1);
    expect(mockUpsertAppMeta.mock.calls[0][1].appId).toBe("missing-1");
    expect(summary.fixed).toBe(2);
  });

  it("prints the planned stale repair (id and field names) before the first write", async () => {
    mockListResources.mockResolvedValue([serverApp("app-1")]);
    docClientMock
      .on(GetCommand)
      .resolves({ Item: metaFor("app-1", { version: 19 }) });

    await runReconciliation({ apply: true });

    const planIdx = logSpy.mock.calls.findIndex((c: unknown[]) =>
      /planned stale repair appId=app-1\b.*fields=version/.test(String(c[0])),
    );
    expect(planIdx).toBeGreaterThanOrEqual(0);
    expect(logSpy.mock.invocationCallOrder[planIdx]).toBeLessThan(
      mockUpdateAppMetaFields.mock.invocationCallOrder[0],
    );
  });

  it("dry run also prints the planned stale repair", async () => {
    mockListResources.mockResolvedValue([serverApp("app-1")]);
    docClientMock
      .on(GetCommand)
      .resolves({ Item: metaFor("app-1", { version: 19 }) });

    await runReconciliation({ apply: false });

    const lines = logSpy.mock.calls.map((c: unknown[]) => String(c[0]));
    expect(
      lines.some((l) => /planned stale repair appId=app-1\b/.test(l)),
    ).toBe(true);
  });

  it("a second apply pass over the repaired row is a no-op", async () => {
    mockListResources.mockResolvedValue([serverApp("app-1")]);
    docClientMock.on(GetCommand).resolves({ Item: metaFor("app-1") });

    const summary = await runReconciliation({ apply: true });

    expect(summary.stale).toBe(0);
    expect(mockUpdateAppMetaFields).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// CIT-865: the registry's status wins for every row that is not PUBLISHED.
// ---------------------------------------------------------------------------

describe("projectRegistryRecordToMeta (status source, CIT-865)", () => {
  const withStatuses = (
    manifestStatus: string | undefined,
    record: string,
  ) => ({
    recordId: "app-1",
    name: "App",
    description: "",
    status: record,
    customDescriptorContent: JSON.stringify({
      citadelKind: "app",
      orgId: "o",
      createdBy: "u",
      manifest: { orgId: "o", createdBy: "u", status: manifestStatus },
    }),
  });

  it("takes the registry status over a stale manifest status", () => {
    // A decision never writes the manifest: after approval it still says
    // PENDING_APPROVAL.
    expect(
      projectRegistryRecordToMeta(withStatuses("PENDING_APPROVAL", "APPROVED"))
        .status,
    ).toBe("APPROVED");
  });

  it("takes DRAFT from the registry when the manifest still says APPROVED", () => {
    expect(
      projectRegistryRecordToMeta(withStatuses("APPROVED", "DRAFT")).status,
    ).toBe("DRAFT");
  });

  it("keeps PUBLISHED from the manifest: the registry has no such status", () => {
    expect(
      projectRegistryRecordToMeta(withStatuses("PUBLISHED", "APPROVED")).status,
    ).toBe("PUBLISHED");
  });
});

describe("a PUBLISHED row is never status drift (CIT-865)", () => {
  it("classifies a PUBLISHED row as in-sync although the registry says DRAFT", () => {
    expect(
      classifyDrift(
        makeProjection({ status: "DRAFT" }),
        makeMetaRow({ status: "PUBLISHED" }),
      ),
    ).toBe("in-sync");
  });

  it("returns no status update for a PUBLISHED row", () => {
    expect(
      staleFieldUpdates(
        makeProjection({ status: "APPROVED" }),
        makeMetaRow({ status: "PUBLISHED" }),
      ),
    ).toEqual({});
  });

  it("still reports another field of a PUBLISHED row, without the status", () => {
    const projection = makeProjection({ status: "DRAFT", name: "New" });
    const row = makeMetaRow({ status: "PUBLISHED", name: "Old" });
    expect(classifyDrift(projection, row)).toBe("stale");
    expect(firstDifferingField(projection, row)).toBe("name");
    expect(staleFieldUpdates(projection, row)).toEqual({ name: "New" });
  });

  it("still reports a non-PUBLISHED row whose status differs", () => {
    expect(
      classifyDrift(
        makeProjection({ status: "DRAFT" }),
        makeMetaRow({ status: "APPROVED" }),
      ),
    ).toBe("stale");
  });
});

describe("runReconciliation (rows that lag the registry's status, CIT-865)", () => {
  const ORIGINAL_ENV = { ...process.env };
  let logSpy: jest.SpyInstance;

  const appWith = (
    recordStatus: string,
    manifestStatus?: string,
    appId = "app-1",
  ) =>
    makeAppRecord(
      appId,
      {
        citadelKind: "app",
        orgId: "org-A",
        createdBy: "user-a",
        manifest: {
          orgId: "org-A",
          createdBy: "user-a",
          ...(manifestStatus !== undefined && { status: manifestStatus }),
        },
      },
      { status: recordStatus },
    );

  const rowWith = (status: string, appId = "app-1") => ({
    appId,
    orgId: "org-A",
    name: `Name ${appId}`,
    status,
    workflowIds: [],
    version: 1,
  });

  beforeEach(() => {
    ddbMock.reset();
    docClientMock.reset();
    mockListResources.mockReset();
    mockUpsertAppMeta.mockReset();
    mockUpsertAppMeta.mockResolvedValue(true);
    mockUpdateAppMetaFields.mockReset();
    mockUpdateAppMetaFields.mockResolvedValue(true);
    mockSetStatus.mockReset();
    mockSetStatus.mockResolvedValue("written");
    process.env = { ...ORIGINAL_ENV };
    process.env.REGISTRY_ID = "reg-test";
    process.env.APPS_TABLE = "citadel-apps-test";
    process.env.AWS_REGION = "us-west-2";
    docClientMock.on(ScanCommand).resolves({ Items: [] });
    logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
  });

  afterEach(() => {
    logSpy.mockRestore();
  });

  afterAll(() => {
    process.env = ORIGINAL_ENV;
  });

  it("apply sets an APPROVED row to the registry's DRAFT (the owner's app)", async () => {
    mockListResources.mockResolvedValue([appWith("DRAFT")]);
    docClientMock.on(GetCommand).resolves({ Item: rowWith("APPROVED") });

    const summary = await runReconciliation({ apply: true });

    expect(mockSetStatus).toHaveBeenCalledTimes(1);
    expect(mockSetStatus).toHaveBeenCalledWith(
      "citadel-apps-test",
      "app-1",
      "DRAFT",
      expect.any(String),
    );
    expect(mockUpdateAppMetaFields).not.toHaveBeenCalled();
    expect(summary.stale).toBe(1);
    expect(summary.fixed).toBe(1);
    expect(summary.errors).toBe(0);
  });

  it("heals a row whose manifest also holds the stale APPROVED (registry wins)", async () => {
    mockListResources.mockResolvedValue([appWith("DRAFT", "APPROVED")]);
    docClientMock.on(GetCommand).resolves({ Item: rowWith("APPROVED") });

    await runReconciliation({ apply: true });

    expect(mockSetStatus.mock.calls[0].slice(0, 3)).toEqual([
      "citadel-apps-test",
      "app-1",
      "DRAFT",
    ]);
  });

  it("does not write the manifest's stale status over a row that equals the registry's", async () => {
    // Approved by a decision: registry APPROVED, row APPROVED, manifest still
    // PENDING_APPROVAL. The old projection took the manifest first and would
    // have rewritten the row to PENDING_APPROVAL on every run.
    mockListResources.mockResolvedValue([
      appWith("APPROVED", "PENDING_APPROVAL"),
    ]);
    docClientMock.on(GetCommand).resolves({ Item: rowWith("APPROVED") });

    const summary = await runReconciliation({ apply: true });

    expect(mockSetStatus).not.toHaveBeenCalled();
    expect(mockUpdateAppMetaFields).not.toHaveBeenCalled();
    expect(summary.inSync).toBe(1);
  });

  it("never writes a status over a PUBLISHED row", async () => {
    mockListResources.mockResolvedValue([appWith("DRAFT")]);
    docClientMock.on(GetCommand).resolves({ Item: rowWith("PUBLISHED") });

    const summary = await runReconciliation({ apply: true });

    expect(mockSetStatus).not.toHaveBeenCalled();
    expect(mockUpdateAppMetaFields).not.toHaveBeenCalled();
    expect(summary.stale).toBe(0);
    expect(summary.inSync).toBe(1);
  });

  it("splits a stale row: other fields by field update, the status by the conditional write", async () => {
    mockListResources.mockResolvedValue([
      appWith("REJECTED", undefined, "app-1"),
    ]);
    docClientMock.on(GetCommand).resolves({
      Item: { ...rowWith("APPROVED"), name: "Old name" },
    });

    await runReconciliation({ apply: true });

    expect(mockUpdateAppMetaFields).toHaveBeenCalledWith(
      "citadel-apps-test",
      "app-1",
      { name: "Name app-1" },
    );
    expect(mockSetStatus.mock.calls[0].slice(0, 3)).toEqual([
      "citadel-apps-test",
      "app-1",
      "REJECTED",
    ]);
  });

  it("a status write that the condition refuses (row published meanwhile) is neither fixed nor an error", async () => {
    mockListResources.mockResolvedValue([appWith("DRAFT")]);
    docClientMock.on(GetCommand).resolves({ Item: rowWith("APPROVED") });
    mockSetStatus.mockResolvedValue("refused");

    const summary = await runReconciliation({ apply: true });

    expect(summary.stale).toBe(1);
    expect(summary.fixed).toBe(0);
    expect(summary.errors).toBe(0);
  });

  it("counts a failed status write as an error, not as fixed", async () => {
    mockListResources.mockResolvedValue([appWith("DRAFT")]);
    docClientMock.on(GetCommand).resolves({ Item: rowWith("APPROVED") });
    mockSetStatus.mockResolvedValue("failed");

    const summary = await runReconciliation({ apply: true });

    expect(summary.fixed).toBe(0);
    expect(summary.errors).toBe(1);
  });

  it("dry run reports the lagging status and writes nothing", async () => {
    mockListResources.mockResolvedValue([appWith("DRAFT")]);
    docClientMock.on(GetCommand).resolves({ Item: rowWith("APPROVED") });

    const summary = await runReconciliation({ apply: false });

    expect(mockSetStatus).not.toHaveBeenCalled();
    expect(mockUpdateAppMetaFields).not.toHaveBeenCalled();
    expect(summary.stale).toBe(1);
    const lines = logSpy.mock.calls.map((c: unknown[]) => String(c[0]));
    expect(
      lines.some((l) =>
        /planned stale repair appId=app-1\b.*fields=status/.test(l),
      ),
    ).toBe(true);
  });

  it("a second apply pass over the healed row is a no-op", async () => {
    mockListResources.mockResolvedValue([appWith("DRAFT")]);
    docClientMock.on(GetCommand).resolves({ Item: rowWith("DRAFT") });

    const summary = await runReconciliation({ apply: true });

    expect(summary.stale).toBe(0);
    expect(mockSetStatus).not.toHaveBeenCalled();
  });
});
