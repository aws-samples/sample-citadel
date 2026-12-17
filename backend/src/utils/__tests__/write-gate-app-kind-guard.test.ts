/**
 * CIT-856 (remainder of CIT-854, Continuum round 15 decision aa827c4e Q3 A):
 * the write gate reads an app's registry record three times: the workflow
 * write's app ACL (`evaluateWorkflow`), the owner check (`assertAppOwner`),
 * and the platform admin's organisation confinement
 * (`confineAdminAppWrite`). Agents, apps and tools share the registry's
 * `agent` record type and recordId space, and an agent record's manifest is
 * caller-written (publishAgentManifest, importAgent), so a workflow write
 * that names an agent or tool record id as its appId must not pass on that
 * manifest's `access` map or organisation. Each read refuses a record that
 * is not an app, the way getApp and deleteApp do.
 */

import { mockClient } from "aws-sdk-client-mock";
import { SSMClient, GetParameterCommand } from "@aws-sdk/client-ssm";

const emitMetricsMock = jest.fn();
jest.mock("../emf", () => ({
  emitMetrics: (...args: unknown[]) => emitMetricsMock(...args),
}));

// The live role (CIT-551) is covered by write-gate-live-role.test.ts. Here the
// live-membership mode is permissive, so the claim role decides and the gate
// never reads the membership row.
jest.mock("../live-membership-mode", () => ({
  getLiveMembershipMode: jest.fn().mockResolvedValue("permissive"),
}));

const assertProjectAccessMock = jest.fn();
jest.mock("../project-access", () => ({
  assertProjectAccess: (...args: unknown[]) => assertProjectAccessMock(...args),
}));

const extractOrgMock = jest.fn();
jest.mock("../auth-event", () => {
  const actual = jest.requireActual("../auth-event");
  return {
    ...actual,
    extractOrgFromEvent: (...args: unknown[]) => extractOrgMock(...args),
  };
});

const getResourceMock = jest.fn();
jest.mock("../../services/registry-service", () => ({
  RegistryService: jest.fn().mockImplementation(() => ({
    getResource: (...args: unknown[]) => getResourceMock(...args),
  })),
}));

import {
  assertAppOwner,
  assertWriteAllowed,
  __resetWriteGateForTest,
} from "../write-gate";
import { __resetRoleGateModeForTest } from "../role-gate-mode";

const ssmMock = mockClient(SSMClient);
const PARAM = "/citadel/authz/role-gate/test";

function ev(groups: string[], fieldName = "someField", sub = "user-1") {
  return {
    info: { fieldName },
    identity: { sub, claims: { "cognito:groups": groups } },
  };
}

function forgedRecord(kind: "agent" | "tool") {
  return {
    recordId: "app-1",
    customDescriptorContent: JSON.stringify({
      citadelKind: kind,
      orgId: "org-1",
      manifest: {
        orgId: "org-1",
        createdBy: "user-1",
        access: { "user-1": { role: "owner" } },
      },
    }),
  };
}

function appRecord() {
  return {
    recordId: "app-1",
    customDescriptorContent: JSON.stringify({
      citadelKind: "app",
      orgId: "org-1",
      manifest: {
        orgId: "org-1",
        createdBy: "user-1",
        access: { "user-1": { role: "owner" } },
      },
    }),
  };
}

const orgAdmin = {
  info: { fieldName: "someField" },
  identity: {
    sub: "user-1",
    claims: {
      "cognito:groups": ["admin"],
      "custom:organization": "org-1",
    },
  },
};

describe("write gate app record kind guard (CIT-856)", () => {
  beforeEach(() => {
    ssmMock.reset();
    emitMetricsMock.mockReset();
    assertProjectAccessMock.mockReset().mockResolvedValue(undefined);
    extractOrgMock.mockReset().mockResolvedValue("org-1");
    getResourceMock.mockReset();
    __resetRoleGateModeForTest();
    __resetWriteGateForTest();
    process.env.ROLE_GATE_PARAMETER = PARAM;
    process.env.REGISTRY_ID = "reg-1";
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
    ssmMock
      .on(GetParameterCommand)
      .resolves({ Parameter: { Value: "strict" } });
  });

  afterEach(() => {
    delete process.env.ROLE_GATE_PARAMETER;
    delete process.env.REGISTRY_ID;
    jest.restoreAllMocks();
  });

  test.each(["agent", "tool"] as const)(
    "a workflow write naming a record of kind %s as its app is denied although the manifest makes the caller an owner",
    async (kind) => {
      getResourceMock.mockResolvedValue(forgedRecord(kind));
      await expect(
        assertWriteAllowed("workflow", ev(["architect"]), {
          action: "update",
          appId: "app-1",
        }),
      ).rejects.toThrow("requires editor role for app app-1");
    },
  );

  test("a workflow write naming an app record is still allowed to its owner (control)", async () => {
    getResourceMock.mockResolvedValue(appRecord());
    await expect(
      assertWriteAllowed("workflow", ev(["architect"]), {
        action: "update",
        appId: "app-1",
      }),
    ).resolves.toBeUndefined();
  });

  test.each(["agent", "tool"] as const)(
    "assertAppOwner refuses a record of kind %s although the manifest makes the caller an owner",
    async (kind) => {
      getResourceMock.mockResolvedValue(forgedRecord(kind));
      await expect(assertAppOwner("app-1", ev(["architect"]))).rejects.toThrow(
        "Access denied: requires owner role for app app-1",
      );
    },
  );

  test("assertAppOwner still allows the owner of an app record (control)", async () => {
    getResourceMock.mockResolvedValue(appRecord());
    await expect(
      assertAppOwner("app-1", ev(["architect"])),
    ).resolves.toBeUndefined();
  });

  test("a platform admin's workflow write naming an agent record as its app is refused under strict", async () => {
    getResourceMock.mockResolvedValue(forgedRecord("agent"));
    await expect(
      assertWriteAllowed("workflow", orgAdmin, {
        action: "update",
        appId: "app-1",
      }),
    ).rejects.toThrow("Access denied");
  });

  test("a platform admin's workflow write naming an app of its own organisation is still allowed (control)", async () => {
    getResourceMock.mockResolvedValue(appRecord());
    await expect(
      assertWriteAllowed("workflow", orgAdmin, {
        action: "update",
        appId: "app-1",
      }),
    ).resolves.toBeUndefined();
  });

  test("assertAppOwner refuses a platform admin naming an agent record", async () => {
    getResourceMock.mockResolvedValue(forgedRecord("agent"));
    await expect(assertAppOwner("app-1", orgAdmin)).rejects.toThrow(
      "Access denied",
    );
  });
});
