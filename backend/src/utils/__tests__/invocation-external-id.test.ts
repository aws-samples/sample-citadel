import {
  hydrateInvocationExternalId,
  redactInvocationExternalIdFromConfig,
} from "../invocation-external-id";
import type { AgentInvocationBlock } from "../../services/registry-service";

const mockGetAgentInvocationSecret = jest.fn();
jest.mock("../credential-manager", () => ({
  __esModule: true,
  getAgentInvocationSecret: (...a: unknown[]) =>
    mockGetAgentInvocationSecret(...a),
}));

const mockResolveHop = jest.fn();
jest.mock("../external-id", () => ({
  __esModule: true,
  resolveHopExternalId: (...a: unknown[]) => mockResolveHop(...a),
}));

const REF =
  "arn:aws:secretsmanager:us-east-1:111122223333:secret:/citadel/agents/org-a/abc-AbCdEf";

function block(extra: Record<string, unknown> = {}): AgentInvocationBlock {
  return {
    protocol: "LAMBDA_INVOKE",
    target: "arn:aws:lambda:us-east-1:111122223333:function:f",
    auth: { mode: "NONE" },
    mode: "sync",
    roleArn: "arn:aws:iam::999988887777:role/r",
    ...extra,
  } as AgentInvocationBlock;
}

beforeEach(() => {
  mockGetAgentInvocationSecret.mockReset();
  mockResolveHop.mockReset();
  // Mirrors the real rule: a stored (legacy) id wins, else the org's id.
  mockResolveHop.mockImplementation(
    async (a: { legacyId?: string }) => a.legacyId ?? "ORG-ID",
  );
});

describe("hydrateInvocationExternalId", () => {
  it("legacy: reads the stored secret and resolves it through the legacy rule", async () => {
    mockGetAgentInvocationSecret.mockResolvedValue("from-secret");
    const original = block({ externalIdRef: REF });

    const hydrated = await hydrateInvocationExternalId(original, "org-a");

    expect(mockGetAgentInvocationSecret).toHaveBeenCalledWith(REF, "org-a");
    expect(mockResolveHop).toHaveBeenCalledWith({
      org: "org-a",
      hop: "import-invoke",
      legacyId: "from-secret",
    });
    expect(hydrated.externalId).toBe("from-secret");
    expect(original.externalId).toBeUndefined();
  });

  it("legacy: prefers the stored secret over a legacy inline externalId", async () => {
    mockGetAgentInvocationSecret.mockResolvedValue("from-secret");

    const hydrated = await hydrateInvocationExternalId(
      block({ externalIdRef: REF, externalId: "legacy-inline" }),
      "org-a",
    );

    expect(hydrated.externalId).toBe("from-secret");
  });

  it("legacy: keeps an inline externalId working when there is no reference", async () => {
    const hydrated = await hydrateInvocationExternalId(
      block({ externalId: "legacy-inline" }),
      "org-a",
    );

    expect(hydrated.externalId).toBe("legacy-inline");
    expect(mockGetAgentInvocationSecret).not.toHaveBeenCalled();
    expect(mockResolveHop).toHaveBeenCalledWith({
      org: "org-a",
      hop: "import-invoke",
      legacyId: "legacy-inline",
    });
  });

  it("new records: a role with no stored id gets the organisation's id", async () => {
    const original = block();

    const hydrated = await hydrateInvocationExternalId(original, "org-a");

    expect(hydrated.externalId).toBe("ORG-ID");
    expect(original.externalId).toBeUndefined();
    expect(mockResolveHop).toHaveBeenCalledWith({
      org: "org-a",
      hop: "import-invoke",
      legacyId: undefined,
    });
    expect(mockGetAgentInvocationSecret).not.toHaveBeenCalled();
  });

  it("passes the hop name through for the attestation analysis role", async () => {
    await hydrateInvocationExternalId(
      block({ roleArn: undefined, analysisRoleArn: "arn:aws:iam::1:role/a" }),
      "org-a",
      "import-attest",
    );
    expect(mockResolveHop).toHaveBeenCalledWith(
      expect.objectContaining({ hop: "import-attest" }),
    );
  });

  it("returns the block untouched when it names no role to assume", async () => {
    const original = block({ roleArn: undefined });

    expect(await hydrateInvocationExternalId(original, "org-a")).toBe(original);
    expect(mockResolveHop).not.toHaveBeenCalled();
  });

  it("fails closed when the org is unknown and there is no stored id", async () => {
    mockResolveHop.mockRejectedValue(new Error("org unknown"));
    await expect(
      hydrateInvocationExternalId(block(), undefined),
    ).rejects.toThrow(/org unknown/);
  });

  it("fails closed when the stored secret cannot be read", async () => {
    mockGetAgentInvocationSecret.mockRejectedValue(new Error("denied"));

    await expect(
      hydrateInvocationExternalId(block({ externalIdRef: REF }), "org-a"),
    ).rejects.toThrow(/denied/);
  });

  it("refuses a reference when the org is unknown", async () => {
    await expect(
      hydrateInvocationExternalId(block({ externalIdRef: REF }), undefined),
    ).rejects.toThrow(/organization/i);
    expect(mockGetAgentInvocationSecret).not.toHaveBeenCalled();
  });

  it("after the legacy cutoff the stored id is refused", async () => {
    mockResolveHop.mockRejectedValue(new Error("re-attest the record"));
    await expect(
      hydrateInvocationExternalId(block({ externalId: "legacy" }), "org-a"),
    ).rejects.toThrow(/re-attest/);
  });
});

describe("redactInvocationExternalIdFromConfig", () => {
  it("removes invocation.externalId from a config JSON string and keeps the rest", () => {
    const cfg = JSON.stringify({
      name: "A",
      invocation: block({ externalId: "secret-ext", externalIdRef: REF }),
      origin: { substrate: "LAMBDA" },
    });

    const out = redactInvocationExternalIdFromConfig(cfg);

    expect(out).not.toContain("secret-ext");
    const parsed = JSON.parse(out);
    expect(parsed.invocation.externalIdRef).toBe(REF);
    expect(parsed.invocation.roleArn).toBe("arn:aws:iam::999988887777:role/r");
    expect(parsed.name).toBe("A");
  });

  it("returns non-JSON and invocation-less input unchanged", () => {
    expect(redactInvocationExternalIdFromConfig("plain text")).toBe(
      "plain text",
    );
    const noInv = JSON.stringify({ name: "A" });
    expect(redactInvocationExternalIdFromConfig(noInv)).toBe(noInv);
  });

  it("passes undefined through", () => {
    expect(redactInvocationExternalIdFromConfig(undefined)).toBeUndefined();
  });
});
