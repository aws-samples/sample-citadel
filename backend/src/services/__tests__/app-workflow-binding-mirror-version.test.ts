/**
 * CIT-462 part B: the registry manifest mirror is a read-modify-write of the
 * whole manifest. It must send the record version it read and, on a conflict,
 * re-read and re-apply, so it can never restore an access entry that was
 * revoked between its read and its write.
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

const ddbMock = mockClient(DynamoDBDocumentClient);

const APP_ID = "app-mirror-ver";
const WF_ID = "wf-mirror-ver";

function makeDeps(registryService: RegistryLike): BindingServiceDeps {
  return {
    docClient: DynamoDBDocumentClient.from(new DynamoDBClient({})),
    workflowsTable: "test-workflows",
    appsTable: "test-apps",
    registryService,
  };
}

function conflict(): Error {
  const e = new Error("Conflict: record was modified concurrently");
  e.name = "RegistryConflictError";
  return e;
}

/** Registry fake with a monotonically increasing recordVersion. */
class VersionedRegistry implements RegistryLike {
  version = 1;
  manifest: Record<string, unknown>;
  getCalls = 0;
  updateCalls: Array<{ expectedVersion?: string }> = [];
  /** Runs once, right after the first getResource (a concurrent writer). */
  afterFirstGet?: () => void;

  constructor(manifest: Record<string, unknown>) {
    this.manifest = manifest;
  }

  async getResource(_t: string, id: string): Promise<RegistryRecordLike> {
    this.getCalls++;
    const snapshot: RegistryRecordLike = {
      recordId: id,
      name: "Test",
      customDescriptorContent: JSON.stringify({ manifest: this.manifest }),
      recordVersion: String(this.version),
    };
    if (this.getCalls === 1 && this.afterFirstGet) this.afterFirstGet();
    return snapshot;
  }

  async updateResource(
    _t: string,
    id: string,
    input: { customMetadata?: string; expectedVersion?: string },
  ): Promise<RegistryRecordLike> {
    this.updateCalls.push({ expectedVersion: input.expectedVersion });
    if (
      input.expectedVersion !== undefined &&
      input.expectedVersion !== String(this.version)
    ) {
      throw conflict();
    }
    this.manifest = JSON.parse(input.customMetadata!).manifest;
    this.version++;
    return {
      recordId: id,
      name: "Test",
      customDescriptorContent: input.customMetadata,
      recordVersion: String(this.version),
    };
  }

  /** A concurrent revoke: drops the editor and bumps the version. */
  revokeEditor(): void {
    const access = { ...(this.manifest.access as Record<string, string>) };
    delete access.editor;
    this.manifest = { ...this.manifest, access };
    this.version++;
  }
}

beforeEach(() => {
  jest.restoreAllMocks();
  ddbMock.reset();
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

describe("mirrorToRegistry optimistic locking", () => {
  it("sends the recordVersion it read as expectedVersion", async () => {
    const reg = new VersionedRegistry({ workflowIds: [], version: 1 });

    await bind(makeDeps(reg), APP_ID, WF_ID, { userId: "u1" });

    expect(reg.updateCalls).toEqual([{ expectedVersion: "1" }]);
    expect(reg.manifest.workflowIds).toEqual([WF_ID]);
  });

  it("on conflict re-reads and re-applies the change to the fresh manifest", async () => {
    const reg = new VersionedRegistry({
      workflowIds: [],
      version: 1,
      access: { owner: "owner", editor: "editor" },
    });
    reg.afterFirstGet = () => reg.revokeEditor();

    await bind(makeDeps(reg), APP_ID, WF_ID, { userId: "u1" });

    expect(reg.getCalls).toBe(2);
    expect(reg.updateCalls.map((c) => c.expectedVersion)).toEqual(["1", "2"]);
    expect(reg.manifest.workflowIds).toEqual([WF_ID]);
  });

  it("a stale mirror write cannot restore an access entry revoked mid-flight", async () => {
    const reg = new VersionedRegistry({
      workflowIds: [],
      version: 1,
      access: { owner: "owner", editor: "editor" },
    });
    reg.afterFirstGet = () => reg.revokeEditor();

    await bind(makeDeps(reg), APP_ID, WF_ID, { userId: "u1" });

    expect(reg.manifest.access).toEqual({ owner: "owner" });
  });

  it("gives up after 3 conflicts without throwing, and logs the conflict", async () => {
    const reg = new VersionedRegistry({ workflowIds: [], version: 1 });
    reg.updateResource = async (_t, _id, input) => {
      reg.updateCalls.push({ expectedVersion: input.expectedVersion });
      throw conflict();
    };
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    await expect(
      bind(makeDeps(reg), APP_ID, WF_ID, { userId: "u1" }),
    ).resolves.toBeUndefined();

    expect(reg.getCalls).toBe(3);
    expect(reg.updateCalls).toHaveLength(3);
    const call = errorSpy.mock.calls.find(
      (a) => typeof a[0] === "string" && a[0].includes("mirrorToRegistry"),
    );
    expect(call![1]).toHaveProperty("errorClass", "RegistryConflictError");
  });
});
