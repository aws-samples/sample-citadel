/**
 * The per-app manifest lock (utils/app-manifest-lock.ts) stores a `<appId>#LOCK`
 * row in the AppsTable. The reconciler must never read it as app metadata:
 * it would classify the row as an orphan (no registry record named
 * `<appId>#LOCK`) and could report or repair a row that is not an app.
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";

import { runReconciliation } from "../reconcile-apps-meta";
import { FakeAppsTable } from "../../src/lambda/__tests__/fixtures/fake-apps-table";

const mockListResources = jest.fn();
jest.mock("../../src/services/registry-service", () => ({
  RegistryService: jest.fn().mockImplementation(() => ({
    listResources: mockListResources,
  })),
}));

const mockUpsertAppMeta = jest.fn();
jest.mock("../../src/utils/apps-table-meta", () => ({
  ...jest.requireActual("../../src/utils/apps-table-meta"),
  upsertAppMeta: (...args: unknown[]) => mockUpsertAppMeta(...args),
}));

const ddbMock = mockClient(DynamoDBClient);
const docClientMock = mockClient(DynamoDBDocumentClient);

const LOCK_ROW = {
  appId: "app-1#LOCK",
  sortId: "LOCK",
  ownerToken: "holder",
  expiresAtMs: Date.now() + 60_000,
};
const META_ROW = {
  appId: "app-2",
  sortId: "METADATA",
  orgId: "org-1",
  name: "Real app",
  createdAt: "2025-01-01T00:00:00.000Z",
};

describe("reconciler ignores per-app lock rows", () => {
  const ORIGINAL_ENV = { ...process.env };
  let table: FakeAppsTable;

  beforeEach(() => {
    ddbMock.reset();
    docClientMock.reset();
    mockListResources.mockReset();
    mockListResources.mockResolvedValue([]);
    mockUpsertAppMeta.mockReset();
    mockUpsertAppMeta.mockResolvedValue(true);
    process.env = { ...ORIGINAL_ENV };
    process.env.REGISTRY_ID = "reg-test";
    process.env.APPS_TABLE = "citadel-apps-test";
    process.env.AWS_REGION = "us-west-2";
    table = new FakeAppsTable();
    table.install(docClientMock);
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(() => {
    process.env = ORIGINAL_ENV;
  });

  it("a table holding only a lock row scans zero metadata rows and reports no orphan", async () => {
    table.seed(LOCK_ROW);

    const summary = await runReconciliation({ apply: true });

    expect(summary.scannedMeta).toBe(0);
    expect(summary.orphan).toBe(0);
    expect(summary.errors).toBe(0);
  });

  it("control: a real #META row beside the lock row is scanned and, with no registry record, is the only orphan", async () => {
    table.seed(LOCK_ROW);
    table.seed(META_ROW);

    const summary = await runReconciliation({ apply: true });

    expect(summary.scannedMeta).toBe(1);
    expect(summary.orphan).toBe(1);
  });

  it("never writes or deletes the lock row", async () => {
    table.seed(LOCK_ROW);

    await runReconciliation({ apply: true });

    expect(mockUpsertAppMeta).not.toHaveBeenCalled();
    expect(table.get("app-1#LOCK")).toEqual(LOCK_ROW);
    expect(table.log).toEqual([]);
  });
});
