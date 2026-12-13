/**
 * CIT-657 (PR 6 of 6): the four import write sites that skipped the record's
 * organisation check for a platform admin (attestAgentImport,
 * probeImportReachability, acceptProposedManifestTier3, and the gateway
 * publish and unpublish through loadImportForGatewayOp) now apply an
 * organisation check only (decision 67cfcecc, P4 B: no group (b) platform
 * control over a tenant's import), staged under the role-gate mode (P7 B).
 *
 *   strict      the admin of another organisation gets the same "Agent not
 *               found" as a missing record, before any registry write
 *   shadow      allowed; one PlatformAdminWriteWouldBlock metric
 */
process.env.REGISTRY_ENABLED = "true";
process.env.REGISTRY_ID = "test-registry";
process.env.AGENT_CONFIG_TABLE = "test-agents";

const mockGetResource = jest.fn();
const mockUpdateResource = jest.fn();
const mockSerialize = jest.fn((meta: unknown) => JSON.stringify(meta));
const mockDeserialize = jest.fn(
  (json: string | null | undefined, defaults: Record<string, unknown>) =>
    json ? { ...defaults, ...JSON.parse(json) } : defaults,
);
jest.mock("../../services/registry-service", () => ({
  RegistryService: jest.fn().mockImplementation(() => ({
    getRegistryId: () => "test-registry",
    getResource: (...a: unknown[]) => mockGetResource(...a),
    updateResource: (...a: unknown[]) => mockUpdateResource(...a),
    serializeCustomMetadata: (m: unknown) => mockSerialize(m),
    deserializeCustomMetadata: (j: string | null, d: Record<string, unknown>) =>
      mockDeserialize(j, d),
    mapToAgentConfig: (r: { recordId: string }) => ({ agentId: r.recordId }),
  })),
}));
jest.mock("../../utils/events", () => ({
  ...jest.requireActual("../../utils/events"),
  publishEvent: jest.fn(),
}));
jest.mock("../../utils/governance-flag", () => ({
  getGovernanceEnforce: jest.fn().mockResolvedValue("permissive"),
}));
jest.mock("../adr-resolver", () => ({ createADR: jest.fn() }));
jest.mock("../registry-agent-authority-lifecycle", () => ({
  grantFabricatorAuthority: jest.fn(),
}));
jest.mock("../../utils/credential-manager", () => ({
  getAgentInvocationSecret: jest.fn(),
  storeAgentInvocationSecret: jest.fn(),
}));

import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { mockClient } from "aws-sdk-client-mock";
import {
  acceptProposedManifestTier3,
  attestAgentImport,
  probeImportReachability,
  publishImportToGateway,
  unpublishImportFromGateway,
} from "../agent-import-resolver";
import { __resetRoleGateModeForTest } from "../../utils/role-gate-mode";

const ssmMock = mockClient(SSMClient);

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
  } as never;
}

function importRecord(org: string | undefined) {
  return {
    recordId: "imp-1",
    name: "Imported",
    status: "DRAFT",
    customDescriptorContent: JSON.stringify({
      ...(org ? { orgId: org } : {}),
    }),
    customMetadata: JSON.stringify({}),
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

/** Each site runs its own work after the check; the work is not under test. */
const SITES = [
  {
    name: "attestAgentImport",
    site: "agent-import-resolver#attestAgentImport",
    call: (e: never) => attestAgentImport("imp-1", e),
  },
  {
    name: "probeImportReachability",
    site: "agent-import-resolver#probeImportReachability",
    call: (e: never) => probeImportReachability("imp-1", e),
  },
  {
    name: "acceptProposedManifestTier3",
    site: "agent-import-resolver#acceptProposedManifestTier3",
    call: (e: never) => acceptProposedManifestTier3("imp-1", e),
  },
  {
    name: "publishImportToGateway",
    site: "agent-import-resolver#loadImportForGatewayOp",
    call: (e: never) => publishImportToGateway("imp-1", e),
  },
  {
    name: "unpublishImportFromGateway",
    site: "agent-import-resolver#loadImportForGatewayOp",
    call: (e: never) => unpublishImportFromGateway("imp-1", e),
  },
];

beforeEach(() => {
  process.env.ROLE_GATE_PARAMETER = "/citadel/authz/role-gate/test";
  __resetRoleGateModeForTest();
  mockGetResource.mockReset();
  mockUpdateResource.mockReset().mockResolvedValue(undefined);
  setMode("strict");
  logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
  jest.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
  delete process.env.ROLE_GATE_PARAMETER;
});

describe.each(SITES)("$name: platform-admin write confinement", (s) => {
  test("strict: an admin of org-a on an import of org-b gets not-found and nothing is written", async () => {
    mockGetResource.mockResolvedValue(importRecord("org-b"));
    await expect(s.call(adminEvent("org-a"))).rejects.toThrow(
      "Agent not found: imp-1",
    );
    expect(mockUpdateResource).not.toHaveBeenCalled();
    expect(emitted("PlatformAdminCrossOrgAccess")).toHaveLength(0);
  });

  test("strict: an admin with no organisation claim gets not-found on an organisation-owned import", async () => {
    mockGetResource.mockResolvedValue(importRecord("org-b"));
    await expect(s.call(adminEvent())).rejects.toThrow(
      "Agent not found: imp-1",
    );
    expect(mockUpdateResource).not.toHaveBeenCalled();
  });

  test("an unreadable mode reads strict and refuses", async () => {
    ssmMock.reset();
    ssmMock.on(GetParameterCommand).rejects(new Error("ssm down"));
    mockGetResource.mockResolvedValue(importRecord("org-b"));
    await expect(s.call(adminEvent("org-a"))).rejects.toThrow(
      "Agent not found: imp-1",
    );
  });

  test("strict: an admin of org-b passes the check on an import of org-b", async () => {
    mockGetResource.mockResolvedValue(importRecord("org-b"));
    // The work after the check is not under test: only that the check passed.
    const outcome = await s.call(adminEvent("org-b")).then(
      () => "",
      (err: Error) => err.message,
    );
    expect(outcome).not.toContain("Agent not found");
    expect(emitted("PlatformAdminWriteWouldBlock")).toHaveLength(0);
  });

  test("shadow: passes the check and records one would-block metric", async () => {
    setMode("shadow");
    mockGetResource.mockResolvedValue(importRecord("org-b"));
    await s.call(adminEvent("org-a")).catch(() => undefined);
    const wouldBlock = emitted("PlatformAdminWriteWouldBlock");
    expect(wouldBlock).toHaveLength(1);
    expect(wouldBlock[0].Site).toBe(s.site);
  });
});
