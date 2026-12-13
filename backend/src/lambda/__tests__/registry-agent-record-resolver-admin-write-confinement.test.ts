/**
 * CIT-657 (PR 6 of 6): `assertManifestAccess` (through
 * `callerMeetsManifestRole`) confines a platform admin's editor and owner
 * checks, which guard every write on an app (manifest edits, access grants,
 * workflow bindings, publish state, key rotation), to the admin's own
 * organisation, staged under the role-gate mode (decision 67cfcecc, P7 B).
 * The viewer check guards reads (`getApp`-style, `listAppApiKeys`,
 * `getAppMetrics`): the admin still passes and the use is audited as a read.
 */
process.env.REGISTRY_ID = "test-registry-id";
process.env.APPS_TABLE = "test-apps";
process.env.WORKFLOWS_TABLE = "test-workflows";
process.env.AGENT_CONFIG_TABLE = "test-agents";
process.env.EVENT_BUS_NAME = "test-bus";
process.env.USER_POOL_ID = "us-east-1_test";
process.env.AUTHORITY_UNITS_TABLE = "test-authority-units";

import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { mockClient } from "aws-sdk-client-mock";

const ssmMock = mockClient(SSMClient);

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
  getUserId: jest.fn(
    (identity: { sub?: string }) => identity?.sub ?? "anonymous",
  ),
}));

import { assertManifestAccess } from "../registry-agent-record-resolver";
import { __resetRoleGateModeForTest } from "../../utils/role-gate-mode";

const SITE = "registry-agent-record-resolver#callerMeetsManifestRole";

function adminEvent(org?: string) {
  return {
    identity: {
      sub: "u-admin",
      claims: {
        sub: "u-admin",
        "cognito:groups": ["admin"],
        ...(org ? { "custom:organization": org } : {}),
      },
    },
  };
}

function appRecord(org: string | undefined) {
  return {
    recordId: "app-1",
    customDescriptorContent: JSON.stringify({
      manifest: {
        ...(org ? { orgId: org } : {}),
        access: { "u-owner": { role: "owner" } },
      },
    }),
  } as never;
}

function setMode(mode: string): void {
  ssmMock.reset();
  ssmMock.on(GetParameterCommand).resolves({ Parameter: { Value: mode } });
}

let logSpy: jest.SpyInstance;
function emitted(metric: string): Record<string, unknown>[] {
  return logSpy.mock.calls
    .map((c) => String(c[0]))
    .filter((l) => l.startsWith("{") && l.includes(`"${metric}"`))
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

beforeEach(() => {
  process.env.ROLE_GATE_PARAMETER = "/citadel/authz/role-gate/test";
  __resetRoleGateModeForTest();
  setMode("strict");
  logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
  jest.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
  delete process.env.ROLE_GATE_PARAMETER;
});

describe.each(["editor", "owner"] as const)(
  "assertManifestAccess(%s): platform-admin write confinement",
  (role) => {
    test("strict: refuses an admin of org-a on an app of org-b", async () => {
      await expect(
        assertManifestAccess(
          "app-1",
          appRecord("org-b"),
          adminEvent("org-a"),
          role,
        ),
      ).rejects.toThrow(`Access denied: requires ${role} role for app app-1`);
      expect(emitted("PlatformAdminCrossOrgAccess")).toHaveLength(0);
    });

    test("strict: refuses an admin with no organisation claim", async () => {
      await expect(
        assertManifestAccess("app-1", appRecord("org-b"), adminEvent(), role),
      ).rejects.toThrow("Access denied");
    });

    test("strict: an admin of org-b passes on an app of org-b", async () => {
      await expect(
        assertManifestAccess(
          "app-1",
          appRecord("org-b"),
          adminEvent("org-b"),
          role,
        ),
      ).resolves.toBeUndefined();
    });

    test("an unreadable mode reads strict and refuses", async () => {
      ssmMock.reset();
      ssmMock.on(GetParameterCommand).rejects(new Error("ssm down"));
      await expect(
        assertManifestAccess(
          "app-1",
          appRecord("org-b"),
          adminEvent("org-a"),
          role,
        ),
      ).rejects.toThrow("Access denied");
    });

    test("shadow: passes and records one would-block metric", async () => {
      setMode("shadow");
      await expect(
        assertManifestAccess(
          "app-1",
          appRecord("org-b"),
          adminEvent("org-a"),
          role,
        ),
      ).resolves.toBeUndefined();
      const wouldBlock = emitted("PlatformAdminWriteWouldBlock");
      expect(wouldBlock).toHaveLength(1);
      expect(wouldBlock[0].Site).toBe(SITE);
    });
  },
);

describe("assertManifestAccess(viewer): reads stay and are audited", () => {
  test("strict: an admin of org-a reads an app of org-b; one Access=read metric", async () => {
    await expect(
      assertManifestAccess(
        "app-1",
        appRecord("org-b"),
        adminEvent("org-a"),
        "viewer",
      ),
    ).resolves.toBeUndefined();
    const reads = emitted("PlatformAdminCrossOrgAccess");
    expect(reads).toHaveLength(1);
    expect(reads[0]).toMatchObject({ Site: SITE, Access: "read" });
    expect(emitted("PlatformAdminWriteWouldBlock")).toHaveLength(0);
  });
});

describe("assertManifestAccess(editor, platformDecision): approvals stay platform-wide", () => {
  test("strict: an admin of org-a passes the editor check on an app of org-b for a status-only decision", async () => {
    await expect(
      assertManifestAccess(
        "app-1",
        appRecord("org-b"),
        adminEvent("org-a"),
        "editor",
        { platformDecision: true },
      ),
    ).resolves.toBeUndefined();
    expect(emitted("PlatformAdminWriteWouldBlock")).toHaveLength(0);
  });

  test("the option is not read for a non-admin: a member of another organisation is still refused", async () => {
    const member = {
      identity: {
        sub: "u-member",
        claims: { sub: "u-member", "custom:organization": "org-a" },
      },
    };
    await expect(
      assertManifestAccess("app-1", appRecord("org-b"), member, "editor", {
        platformDecision: true,
      }),
    ).rejects.toThrow("Access denied");
  });
});
