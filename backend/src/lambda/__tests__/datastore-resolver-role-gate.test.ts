/**
 * Role gate on datastore-resolver's createDataStore, updateDataStore,
 * deleteDataStore, connectDataStore, disconnectDataStore and
 * testDataStoreConnection. These run the real write gate
 * (utils/write-gate.ts, "datastore" kind) against a mocked SSM mode parameter.
 *
 * Roles: the same grants integration-resolver applies to integration writes
 * (requireRegistryWritePermission): registry:create to create, registry:update
 * to update, delete, connect, disconnect and test. architect and admin hold them; project_manager,
 * developer and unknown groups do not.
 *
 *   - strict : a caller without the grant is refused before any DynamoDB,
 *              Secrets Manager or IAM access;
 *   - shadow : the same caller is logged (`role_gate_denied`) and counted, and
 *              the call proceeds into the handler's own checks.
 *
 * An allowed call is proven by reaching the handler's own outcome: no org
 * claim for createDataStore, row not found for update/connect/disconnect/test, and the
 * "not found or already deleted" result for deleteDataStore.
 */
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { SSMClient, GetParameterCommand } from "@aws-sdk/client-ssm";
import { mockClient } from "aws-sdk-client-mock";

const dynamoMock = mockClient(DynamoDBDocumentClient);
const ssmMock = mockClient(SSMClient);

// These tests cover the claim-role gate wiring of the resolver. The live role
// (CIT-551) is covered by utils/__tests__/write-gate-live-role.test.ts, so the
// live-membership mode is permissive here and the membership row is not read.
jest.mock("../../utils/live-membership-mode", () => ({
  getLiveMembershipMode: jest.fn().mockResolvedValue("permissive"),
}));

const emitMetricsMock = jest.fn();
jest.mock("../../utils/emf", () => ({
  emitMetrics: (...args: unknown[]) => emitMetricsMock(...args),
}));

jest.mock("../adapters/registry", () => ({
  getAdapter: jest.fn(),
}));
jest.mock("../../utils/policy-manager", () => ({
  PolicyManager: jest.fn().mockImplementation(() => ({})),
}));
jest.mock("uuid", () => ({ v4: jest.fn().mockReturnValue("ds-uuid") }));

process.env.DATASTORES_TABLE = "TestDataStoresTable";

import { handler } from "../datastore-resolver";
import { __resetRoleGateModeForTest } from "../../utils/role-gate-mode";
import { __resetWriteGateForTest } from "../../utils/write-gate";

type HandlerEvent = Parameters<typeof handler>[0];

const PARAM = "/citadel/authz/role-gate/test";

type GatedField =
  | "createDataStore"
  | "updateDataStore"
  | "deleteDataStore"
  | "connectDataStore"
  | "disconnectDataStore"
  | "testDataStoreConnection";

const ARGS: Record<GatedField, Record<string, unknown>> = {
  createDataStore: {
    input: { name: "ds", type: "S3", config: "{}", orgId: "acme" },
  },
  updateDataStore: { input: { dataStoreId: "ds-1", version: 1, name: "n" } },
  deleteDataStore: { dataStoreId: "ds-1" },
  connectDataStore: { dataStoreId: "ds-1" },
  disconnectDataStore: { dataStoreId: "ds-1" },
  testDataStoreConnection: { dataStoreId: "ds-1" },
};

/** What each field does once the gate lets it through (empty table, no org). */
const PAST_GATE: Record<GatedField, { rejects?: string; resolves?: unknown }> =
  {
    createDataStore: { rejects: "no organization is provisioned" },
    updateDataStore: { rejects: "Data store not found" },
    deleteDataStore: {
      resolves: {
        success: true,
        message: "Data store not found or already deleted",
      },
    },
    connectDataStore: { rejects: "Data store not found" },
    disconnectDataStore: { rejects: "Data store not found" },
    testDataStoreConnection: { rejects: "Data store not found" },
  };

const FIELDS = Object.keys(ARGS) as GatedField[];

function makeEvent(
  groups: string[],
  fieldName: string,
  args: Record<string, unknown> = {},
  org: string | null = fieldName === "createDataStore" ? null : "acme",
): HandlerEvent {
  return {
    info: { fieldName },
    arguments: args,
    identity: {
      sub: "user-1",
      username: "user-1",
      claims: {
        "cognito:groups": groups,
        ...(org ? { "custom:organization": org } : {}),
      },
    },
  } as unknown as HandlerEvent;
}

function setMode(value: string) {
  ssmMock.on(GetParameterCommand).resolves({ Parameter: { Value: value } });
}

function deniedLogs(warn: jest.SpyInstance): Array<Record<string, unknown>> {
  return warn.mock.calls
    .map((c) => c[0])
    .filter((s) => typeof s === "string" && s.includes("role_gate_denied"))
    .map((s) => JSON.parse(s as string));
}

describe("datastore-resolver role gate", () => {
  let warn: jest.SpyInstance;

  beforeEach(() => {
    dynamoMock.reset();
    ssmMock.reset();
    emitMetricsMock.mockReset();
    __resetRoleGateModeForTest();
    __resetWriteGateForTest();
    process.env.ROLE_GATE_PARAMETER = PARAM;
    // An empty table: no data store row exists.
    dynamoMock.onAnyCommand().resolves({});
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    delete process.env.ROLE_GATE_PARAMETER;
    jest.restoreAllMocks();
  });

  describe("strict", () => {
    beforeEach(() => setMode("strict"));

    describe.each(FIELDS)("%s", (field) => {
      test.each([
        ["developer", ["developer"]],
        ["project_manager", ["project_manager"]],
        ["a group the matrix does not know (viewer)", ["viewer"]],
        ["no groups", []],
      ])("is refused for %s before any DynamoDB access", async (_l, groups) => {
        await expect(
          handler(makeEvent(groups, field, ARGS[field])),
        ).rejects.toThrow(/^UnauthorizedError: registry:(create|update) /);
        expect(dynamoMock.calls()).toHaveLength(0);
      });

      test.each([["architect"], ["admin"]])(
        "is allowed for %s and reaches the handler's own checks",
        async (group) => {
          const call = handler(makeEvent([group], field, ARGS[field]));
          const expected = PAST_GATE[field];
          if (expected.rejects) {
            await expect(call).rejects.toThrow(expected.rejects);
          } else {
            await expect(call).resolves.toEqual(expected.resolves);
          }
          expect(deniedLogs(warn)).toEqual([]);
        },
      );
    });

    test("createDataStore needs registry:create and the others registry:update (integration-resolver's grants)", async () => {
      await expect(
        handler(
          makeEvent(["developer"], "createDataStore", ARGS.createDataStore),
        ),
      ).rejects.toThrow(
        "UnauthorizedError: registry:create permission required to create a data store",
      );
      for (const [field, verb] of [
        ["updateDataStore", "update"],
        ["deleteDataStore", "delete"],
        ["connectDataStore", "connect"],
        ["disconnectDataStore", "disconnect"],
        ["testDataStoreConnection", "test"],
      ] as const) {
        await expect(
          handler(makeEvent(["developer"], field, ARGS[field])),
        ).rejects.toThrow(
          `UnauthorizedError: registry:update permission required to ${verb} a data store`,
        );
      }
    });

    test("an unreadable mode parameter fails closed to strict", async () => {
      ssmMock.reset();
      ssmMock.on(GetParameterCommand).rejects(new Error("AccessDenied"));
      await expect(
        handler(
          makeEvent(["developer"], "deleteDataStore", ARGS.deleteDataStore),
        ),
      ).rejects.toThrow("UnauthorizedError");
      expect(dynamoMock.calls()).toHaveLength(0);
    });

    test("a read (listDataStores) is not role-gated", async () => {
      await handler(makeEvent(["developer"], "listDataStores", {})).catch(
        () => undefined,
      );
      expect(ssmMock.calls()).toHaveLength(0);
    });
  });

  describe("shadow", () => {
    beforeEach(() => setMode("shadow"));

    test.each(FIELDS)(
      "%s by a developer is logged and counted, then proceeds",
      async (field) => {
        const call = handler(makeEvent(["developer"], field, ARGS[field]));
        const expected = PAST_GATE[field];
        if (expected.rejects) {
          await expect(call).rejects.toThrow(expected.rejects);
        } else {
          await expect(call).resolves.toEqual(expected.resolves);
        }
        expect(deniedLogs(warn)).toEqual([
          expect.objectContaining({
            kind: "datastore",
            field,
            userId: "user-1",
            reason: `missing_permission:${
              field === "createDataStore"
                ? "registry:create"
                : "registry:update"
            }`,
            mode: "shadow",
          }),
        ]);
        expect(emitMetricsMock).toHaveBeenCalledWith(
          expect.objectContaining({
            dimensions: { Kind: "datastore", Field: field },
          }),
        );
      },
    );

    test("an architect's call logs nothing", async () => {
      await handler(
        makeEvent(["architect"], "deleteDataStore", ARGS.deleteDataStore),
      );
      expect(deniedLogs(warn)).toEqual([]);
      expect(emitMetricsMock).not.toHaveBeenCalled();
    });
  });
});
