/**
 * CIT-657 (PR 6 of 6): a platform admin's write on an app of another
 * organisation is confined at the two write-gate sites that skipped the app's
 * ACL (`evaluateWorkflow` for app-bound workflow writes, `assertAppOwner`),
 * staged under the role-gate mode (decision 67cfcecc, P7 B).
 *
 *   strict      refused before the caller's first write
 *   shadow      allowed; one PlatformAdminWriteWouldBlock metric
 *   unreadable  an app record that cannot be read has no known organisation,
 *               so strict refuses
 */
import { mockClient } from "aws-sdk-client-mock";
import { SSMClient, GetParameterCommand } from "@aws-sdk/client-ssm";

jest.mock("../live-membership-mode", () => ({
  getLiveMembershipMode: jest.fn().mockResolvedValue("permissive"),
}));

jest.mock("../project-access", () => ({
  assertProjectAccess: jest.fn().mockResolvedValue(undefined),
}));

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

function admin(org?: string) {
  return {
    info: { fieldName: "updateWorkflow" },
    identity: {
      sub: "u-admin",
      claims: {
        "cognito:groups": ["admin"],
        ...(org ? { "custom:organization": org } : {}),
      },
    },
  };
}

function appIn(org: string | undefined) {
  return {
    recordId: "app-1",
    customDescriptorContent: JSON.stringify({
      manifest: { ...(org ? { orgId: org } : {}), access: {} },
    }),
  };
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
  process.env.ROLE_GATE_PARAMETER = PARAM;
  process.env.REGISTRY_ID = "reg-1";
  __resetRoleGateModeForTest();
  __resetWriteGateForTest();
  getResourceMock.mockReset();
  setMode("strict");
  logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
  jest.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
  delete process.env.ROLE_GATE_PARAMETER;
  delete process.env.REGISTRY_ID;
});

const SITES = [
  {
    name: "evaluateWorkflow (assertWriteAllowed workflow)",
    site: "write-gate#evaluateWorkflow",
    call: (event: unknown) =>
      assertWriteAllowed("workflow", event, {
        action: "update",
        appId: "app-1",
      }),
  },
  {
    name: "assertAppOwner",
    site: "write-gate#assertAppOwner",
    call: (event: unknown) => assertAppOwner("app-1", event),
  },
];

describe.each(SITES)("$name", (s) => {
  test("strict: refuses an admin of org-a on an app of org-b", async () => {
    getResourceMock.mockResolvedValue(appIn("org-b"));
    await expect(s.call(admin("org-a"))).rejects.toThrow(/Access denied/);
    expect(emitted("PlatformAdminCrossOrgAccess")).toHaveLength(0);
  });

  test("strict: an admin of org-a on an app of org-a passes", async () => {
    getResourceMock.mockResolvedValue(appIn("org-a"));
    await expect(s.call(admin("org-a"))).resolves.toBeUndefined();
  });

  test("strict: an admin with no organisation claim is refused on an organisation-owned app", async () => {
    getResourceMock.mockResolvedValue(appIn("org-b"));
    await expect(s.call(admin())).rejects.toThrow(/Access denied/);
  });

  test("strict: an unreadable app record is refused", async () => {
    getResourceMock.mockRejectedValue(new Error("registry down"));
    await expect(s.call(admin("org-a"))).rejects.toThrow(/Access denied/);
  });

  test("shadow: allows the write and records one would-block metric", async () => {
    setMode("shadow");
    getResourceMock.mockResolvedValue(appIn("org-b"));
    await expect(s.call(admin("org-a"))).resolves.toBeUndefined();
    const metrics = emitted("PlatformAdminWriteWouldBlock");
    expect(metrics).toHaveLength(1);
    expect(metrics[0].Site).toBe(s.site);
  });

  test("shadow: an unreadable app record is allowed and recorded as would-block", async () => {
    setMode("shadow");
    getResourceMock.mockRejectedValue(new Error("registry down"));
    await expect(s.call(admin("org-a"))).resolves.toBeUndefined();
    expect(emitted("PlatformAdminWriteWouldBlock")).toHaveLength(1);
  });

  test("an app with no organisation is not another organisation's", async () => {
    getResourceMock.mockResolvedValue(appIn(undefined));
    await expect(s.call(admin("org-a"))).resolves.toBeUndefined();
  });
});
