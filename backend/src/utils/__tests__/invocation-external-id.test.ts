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
});

describe("hydrateInvocationExternalId", () => {
  it("reads the stored secret first and fills externalId on a copy", async () => {
    mockGetAgentInvocationSecret.mockResolvedValue("from-secret");
    const original = block({ externalIdRef: REF });

    const hydrated = await hydrateInvocationExternalId(original, "org-a");

    expect(mockGetAgentInvocationSecret).toHaveBeenCalledWith(REF, "org-a");
    expect(hydrated.externalId).toBe("from-secret");
    expect(original.externalId).toBeUndefined();
  });

  it("prefers the stored secret over a legacy inline externalId", async () => {
    mockGetAgentInvocationSecret.mockResolvedValue("from-secret");

    const hydrated = await hydrateInvocationExternalId(
      block({ externalIdRef: REF, externalId: "legacy-inline" }),
      "org-a",
    );

    expect(hydrated.externalId).toBe("from-secret");
  });

  it("keeps a legacy inline externalId working when there is no reference", async () => {
    const original = block({ externalId: "legacy-inline" });

    const hydrated = await hydrateInvocationExternalId(original, "org-a");

    expect(hydrated.externalId).toBe("legacy-inline");
    expect(mockGetAgentInvocationSecret).not.toHaveBeenCalled();
  });

  it("returns the block untouched when neither is present", async () => {
    const original = block();

    expect(await hydrateInvocationExternalId(original, "org-a")).toBe(original);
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
