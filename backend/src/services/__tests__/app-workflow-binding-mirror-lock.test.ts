/**
 * CIT-462 part B (decision 0c1463eb): the registry manifest mirror is a
 * read-modify-write of the whole manifest, so it takes the same per-app lock
 * item as the resolver's manifest writes. Reading under the lock means it can
 * never restore an access entry that another writer revoked between the
 * mirror's read and its write.
 */
import {
  DynamoDBDocumentClient,
  GetCommand,
  TransactWriteCommand,
} from "@aws-sdk/lib-dynamodb";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { mockClient } from "aws-sdk-client-mock";

import {
  bind,
  type BindingServiceDeps,
  type RegistryLike,
  type RegistryRecordLike,
} from "../../services/app-workflow-binding";
import {
  AppLockLostError,
  type HeldAppLock,
} from "../../utils/app-manifest-lock";
import { FakeAppsTable } from "../../lambda/__tests__/fixtures/fake-apps-table";

const ddbMock = mockClient(DynamoDBDocumentClient);

const APP_ID = "app-mirror-lock";
const WF_ID = "wf-mirror-lock";
const LOCK_KEY = `${APP_ID}#LOCK`;

function makeDeps(registryService: RegistryLike): BindingServiceDeps {
  return {
    docClient: DynamoDBDocumentClient.from(new DynamoDBClient({})),
    workflowsTable: "test-workflows",
    appsTable: "test-apps",
    registryService,
  };
}

/** Registry fake that records every call and what the lock looked like. */
class FakeRegistry implements RegistryLike {
  manifest: Record<string, unknown>;
  getCalls = 0;
  updateInputs: Array<Record<string, unknown>> = [];
  /** Lock row presence observed at each write. */
  lockHeldAtWrite: boolean[] = [];
  failWrites = false;

  constructor(
    manifest: Record<string, unknown>,
    private readonly table: FakeAppsTable,
  ) {
    this.manifest = manifest;
  }

  async getResource(_t: string, id: string): Promise<RegistryRecordLike> {
    this.getCalls++;
    return {
      recordId: id,
      name: "Test",
      customDescriptorContent: JSON.stringify({ manifest: this.manifest }),
    };
  }

  async updateResource(
    _t: string,
    id: string,
    input: { customMetadata?: string },
  ): Promise<RegistryRecordLike> {
    this.updateInputs.push({ ...input });
    this.lockHeldAtWrite.push(this.table.has(LOCK_KEY));
    if (this.failWrites) throw new Error("registry unavailable");
    this.manifest = JSON.parse(input.customMetadata!).manifest;
    return {
      recordId: id,
      name: "Test",
      customDescriptorContent: input.customMetadata,
    };
  }

  /** Another writer revokes the editor (what the stale copy must not undo). */
  revokeEditor(): void {
    const access = { ...(this.manifest.access as Record<string, string>) };
    delete access.editor;
    this.manifest = { ...this.manifest, access };
  }
}

let table: FakeAppsTable;

beforeEach(() => {
  jest.restoreAllMocks();
  jest.spyOn(console, "warn").mockImplementation(() => {});
  ddbMock.reset();
  table = new FakeAppsTable();
  table.install(ddbMock);
  ddbMock.on(GetCommand).callsFake((input) => {
    if (input.TableName === "test-workflows") {
      return {
        Item: { workflowId: WF_ID, orgId: "org-1", appId: undefined },
      };
    }
    return { Item: { appId: APP_ID, orgId: "org-1", workflowIds: [] } };
  });
  ddbMock.on(TransactWriteCommand).callsFake(() => ({}));
});

describe("mirrorToRegistry per-app lock", () => {
  it("holds the app lock during the registry write and releases it after", async () => {
    const reg = new FakeRegistry({ workflowIds: [], version: 1 }, table);

    await bind(makeDeps(reg), APP_ID, WF_ID, { userId: "u1" });

    expect(reg.lockHeldAtWrite).toEqual([true]);
    expect(reg.manifest.workflowIds).toEqual([WF_ID]);
    expect(table.get(LOCK_KEY)).toBeUndefined();
  });

  it("does not send any version token to the registry", async () => {
    const reg = new FakeRegistry({ workflowIds: [], version: 1 }, table);

    await bind(makeDeps(reg), APP_ID, WF_ID, { userId: "u1" });

    expect(Object.keys(reg.updateInputs[0])).toEqual(["customMetadata"]);
  });

  it("reads the manifest after taking the lock, so it cannot restore an access entry revoked while it waited", async () => {
    // Another writer holds the lock for ~50 ms and revokes the editor at
    // ~100 ms, before this mirror's first backoff (>= 200 ms) elapses. A
    // mirror that read the manifest up front would restore the editor.
    table.seed({
      appId: LOCK_KEY,
      sortId: "LOCK",
      ownerToken: "other-writer",
      expiresAtMs: Date.now() + 50,
    });
    const reg = new FakeRegistry(
      {
        workflowIds: [],
        version: 1,
        access: { owner: "owner", editor: "editor" },
      },
      table,
    );

    const revoker = setTimeout(() => reg.revokeEditor(), 100);
    await bind(makeDeps(reg), APP_ID, WF_ID, { userId: "u1" });
    clearTimeout(revoker);

    expect(reg.manifest.access).toEqual({ owner: "owner" });
    expect(reg.manifest.workflowIds).toEqual([WF_ID]);
  });

  it("skips the mirror, without throwing or writing, when the lock stays held", async () => {
    table.seed({
      appId: LOCK_KEY,
      sortId: "LOCK",
      ownerToken: "other-writer",
      expiresAtMs: Date.now() + 60_000,
    });
    jest.spyOn(global, "setTimeout").mockImplementation(((fn: () => void) => {
      fn();
      return 0 as unknown as NodeJS.Timeout;
    }) as unknown as typeof setTimeout);
    const reg = new FakeRegistry({ workflowIds: [], version: 1 }, table);

    await expect(
      bind(makeDeps(reg), APP_ID, WF_ID, { userId: "u1" }),
    ).resolves.toBeUndefined();

    expect(reg.updateInputs).toHaveLength(0);
    expect(table.get(LOCK_KEY)?.ownerToken).toBe("other-writer");
  });

  it("waits for a held lock for 4 attempts and at most 1.4 s, not the resolver's 7 attempts and 7 s", async () => {
    // The mirror is best-effort (the 6-hourly reconciler repairs drift) and
    // runs inside a bind request that already committed its DynamoDB write,
    // so it must not keep that request waiting as long as a manifest writer.
    table.seed({
      appId: LOCK_KEY,
      sortId: "LOCK",
      ownerToken: "other-writer",
      expiresAtMs: Date.now() + 60_000,
    });
    const delays: number[] = [];
    jest.spyOn(global, "setTimeout").mockImplementation(((
      fn: () => void,
      ms?: number,
    ) => {
      delays.push(ms ?? 0);
      fn();
      return 0 as unknown as NodeJS.Timeout;
    }) as unknown as typeof setTimeout);
    const reg = new FakeRegistry({ workflowIds: [], version: 1 }, table);

    await bind(makeDeps(reg), APP_ID, WF_ID, { userId: "u1" });

    expect(
      table.log.filter((l) => l === `put:${LOCK_KEY}:denied`),
    ).toHaveLength(4);
    expect(delays).toHaveLength(3);
    expect(delays.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(1400);
    expect(reg.updateInputs).toHaveLength(0);
  });

  it("releases the lock after every failed attempt and gives up after 3 without throwing", async () => {
    const reg = new FakeRegistry({ workflowIds: [], version: 1 }, table);
    reg.failWrites = true;
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    await expect(
      bind(makeDeps(reg), APP_ID, WF_ID, { userId: "u1" }),
    ).resolves.toBeUndefined();

    expect(reg.updateInputs).toHaveLength(3);
    expect(table.log.filter((l) => l === `put:${LOCK_KEY}:ok`)).toHaveLength(3);
    expect(table.log.filter((l) => l === `delete:${LOCK_KEY}:ok`)).toHaveLength(
      3,
    );
    expect(table.get(LOCK_KEY)).toBeUndefined();
    const call = errorSpy.mock.calls.find(
      (a) => typeof a[0] === "string" && a[0].includes("mirrorToRegistry"),
    );
    expect(call![1]).toHaveProperty("operation", "updateResource");
  });

  it("mirrors under a lock the caller already holds, without taking the lock again", async () => {
    const reg = new FakeRegistry({ workflowIds: [], version: 1 }, table);
    const ensureHeld = jest.fn().mockResolvedValue(undefined);
    const heldLock: HeldAppLock = { token: "caller-token", ensureHeld };

    await bind(makeDeps(reg), APP_ID, WF_ID, { userId: "u1" }, { heldLock });

    expect(table.log.filter((l) => l.startsWith("put:"))).toEqual([]);
    expect(ensureHeld).toHaveBeenCalledTimes(1);
    expect(reg.manifest.workflowIds).toEqual([WF_ID]);
  });

  it("does not write, and does not retry, when a caller-held lock was lost", async () => {
    const reg = new FakeRegistry({ workflowIds: [], version: 1 }, table);
    const ensureHeld = jest
      .fn()
      .mockRejectedValue(new AppLockLostError(APP_ID));
    const heldLock: HeldAppLock = { token: "caller-token", ensureHeld };

    await expect(
      bind(makeDeps(reg), APP_ID, WF_ID, { userId: "u1" }, { heldLock }),
    ).resolves.toBeUndefined();

    expect(ensureHeld).toHaveBeenCalledTimes(1);
    expect(reg.updateInputs).toHaveLength(0);
  });
});
