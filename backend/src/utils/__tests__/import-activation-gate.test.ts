/**
 * The shared activation gate for imported agents (CIT-579). The activation path
 * (agent-config-resolver) and the dispatch path (agent-message-handler) both go
 * through it, so its decisions are pinned here without either caller.
 */

const mockGetGovernanceEnforce = jest.fn();
const mockResolveModeForOrg = jest.fn();
jest.mock("../governance-flag", () => ({
  getGovernanceEnforce: (...args: unknown[]) =>
    mockGetGovernanceEnforce(...args),
  resolveEnforcementModeForOrgName: (...args: unknown[]) =>
    mockResolveModeForOrg(...args),
}));
jest.mock("../../services/registry-service", () => ({
  RegistryRecordStatusValues: { APPROVED: "APPROVED" },
}));

import {
  assertImportedAgentDispatchable,
  evaluateImportActivationGate,
  ImportedAgentNotDispatchableError,
} from "../import-activation-gate";
import type { RegistryService } from "../../services/registry-service";

const registryService = {
  deserializeCustomMetadata: (json: string | null, defaults: unknown) => ({
    ...(defaults as Record<string, unknown>),
    ...(json ? JSON.parse(json) : {}),
  }),
} as unknown as RegistryService;

const content = (status?: "pending" | "attested") =>
  JSON.stringify(status ? { governanceAttestation: { status } } : {});

beforeEach(() => {
  jest.clearAllMocks();
  process.env.ENVIRONMENT = "dev";
  mockGetGovernanceEnforce.mockResolvedValue("strict");
  mockResolveModeForOrg.mockResolvedValue("strict");
});

describe("evaluateImportActivationGate", () => {
  it("does not apply, reading no flag, to a record with no attestation block", async () => {
    await expect(
      evaluateImportActivationGate(registryService, content(), "org"),
    ).resolves.toEqual({ applies: false });
    expect(mockGetGovernanceEnforce).not.toHaveBeenCalled();
    expect(mockResolveModeForOrg).not.toHaveBeenCalled();
  });

  it("does not apply to an attested record", async () => {
    await expect(
      evaluateImportActivationGate(registryService, content("attested"), "org"),
    ).resolves.toEqual({ applies: false });
    expect(mockResolveModeForOrg).not.toHaveBeenCalled();
  });

  it("does not apply when the record has no descriptor at all", async () => {
    await expect(
      evaluateImportActivationGate(registryService, undefined, "org"),
    ).resolves.toEqual({ applies: false });
  });

  it("blocks a pending attestation under strict, resolving the mode for the org", async () => {
    await expect(
      evaluateImportActivationGate(registryService, content("pending"), "org"),
    ).resolves.toEqual({
      applies: true,
      blocked: true,
      mode: "strict",
      attestationStatus: "pending",
    });
    expect(mockResolveModeForOrg).toHaveBeenCalledWith("org", "dev");
  });

  it.each(["shadow", "permissive"])(
    "applies but does not block under %s",
    async (mode) => {
      mockResolveModeForOrg.mockResolvedValue(mode);
      await expect(
        evaluateImportActivationGate(
          registryService,
          content("pending"),
          "org",
        ),
      ).resolves.toMatchObject({ applies: true, blocked: false, mode });
    },
  );

  it("uses the deployment mode when the record has no organisation", async () => {
    mockGetGovernanceEnforce.mockResolvedValue("shadow");
    await expect(
      evaluateImportActivationGate(
        registryService,
        content("pending"),
        undefined,
      ),
    ).resolves.toMatchObject({ applies: true, blocked: false, mode: "shadow" });
    expect(mockGetGovernanceEnforce).toHaveBeenCalledWith("dev");
    expect(mockResolveModeForOrg).not.toHaveBeenCalled();
  });
});

describe("assertImportedAgentDispatchable", () => {
  const call = (
    recordStatus: string | undefined,
    descriptor: string | undefined,
  ) =>
    assertImportedAgentDispatchable({
      registryService,
      agentId: "a1",
      recordStatus,
      customDescriptorContent: descriptor,
      orgId: "org",
    });

  it.each([undefined, "DRAFT", "PENDING_APPROVAL", "REJECTED", "DEPRECATED"])(
    "refuses status %s with reason not_approved",
    async (status) => {
      await expect(call(status, content("attested"))).rejects.toMatchObject({
        name: "ImportedAgentNotDispatchableError",
        reason: "not_approved",
        agentId: "a1",
        recordStatus: status,
      });
    },
  );

  it("names the status in the user-facing message", async () => {
    await expect(call("DRAFT", content())).rejects.toThrow(
      "Imported agent a1 cannot be invoked: its registry record is not approved (status: DRAFT)",
    );
    await expect(call(undefined, content())).rejects.toThrow(
      "(status: unknown)",
    );
  });

  it("maps a strict attestation block to reason attestation_pending", async () => {
    const attempt = call("APPROVED", content("pending"));
    await expect(attempt).rejects.toBeInstanceOf(
      ImportedAgentNotDispatchableError,
    );
    await expect(attempt).rejects.toMatchObject({
      reason: "attestation_pending",
    });
    await expect(attempt).rejects.toThrow(/attestation is pending/);
  });

  it("allows an approved, attested record", async () => {
    await expect(call("APPROVED", content("attested"))).resolves.toEqual({
      wouldBlock: false,
    });
  });

  it("allows an approved record with no attestation block", async () => {
    await expect(call("APPROVED", content())).resolves.toEqual({
      wouldBlock: false,
    });
  });

  it("allows an approved, unattested record under shadow and reports would-block", async () => {
    mockResolveModeForOrg.mockResolvedValue("shadow");
    await expect(call("APPROVED", content("pending"))).resolves.toEqual({
      wouldBlock: true,
      mode: "shadow",
      attestationStatus: "pending",
    });
  });

  it("does not hide an unexpected failure as a refusal", async () => {
    mockResolveModeForOrg.mockRejectedValue(new Error("ssm exploded"));
    await expect(call("APPROVED", content("pending"))).rejects.toThrow(
      "ssm exploded",
    );
  });
});
