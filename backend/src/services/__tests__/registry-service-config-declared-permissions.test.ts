/**
 * The details view shows what the agent declares (CIT-847).
 *
 * The brokers enforce `requiredPermissions` from the descriptor
 * (`customDescriptorContent`), not from the record description that
 * `mapToAgentConfig` builds the GraphQL `config` from. A fabricated record has
 * a plain-text description, so the view showed no declared integrations and a
 * save could clear them. The returned config now carries the descriptor's
 * `requiredPermissions`.
 */
import {
  RegistryService,
  RegistryRecord,
  RegistryRecordStatusValues,
} from "../registry-service";

const ID_A = "5dc3b769-4838-46e2-92e1-207bfadd10c4";
const ID_B = "0b9f1c2e-7f34-4d57-9d0e-2f6f1d3a8b11";

function record(
  description: string,
  descriptor: Record<string, unknown>,
): RegistryRecord {
  return {
    recordId: "agent-1",
    name: "settlement_reconciliation_agent",
    status: RegistryRecordStatusValues.DRAFT,
    description,
    customDescriptorContent: JSON.stringify({
      citadelKind: "agent",
      orgId: "org-a",
      ...descriptor,
    }),
  } as RegistryRecord;
}

describe("RegistryService.mapToAgentConfig: declared permissions (CIT-847)", () => {
  let service: RegistryService;

  beforeEach(() => {
    service = new RegistryService({
      registryId: "test-registry",
      region: "us-east-1",
    });
  });

  function configOf(rec: RegistryRecord): {
    name?: string;
    version?: string;
    requiredPermissions?: { integrations?: string[]; models?: string[] };
  } {
    return JSON.parse(service.mapToAgentConfig(rec).config as string);
  }

  it("returns the integrations the descriptor config declares for a plain-text description", () => {
    const cfg = configOf(
      record("Reconciles settlement statements.", {
        config: {
          name: "a",
          requiredPermissions: { integrations: [ID_A], models: ["m"] },
        },
      }),
    );

    expect(cfg.requiredPermissions).toEqual({
      integrations: [ID_A],
      models: ["m"],
    });
  });

  it("prefers the descriptor over an older copy in the description", () => {
    const cfg = configOf(
      record(
        JSON.stringify({ requiredPermissions: { integrations: [ID_B] } }),
        {
          config: { name: "a", requiredPermissions: { integrations: [] } },
        },
      ),
    );

    expect(cfg.requiredPermissions.integrations).toEqual([]);
  });

  it("reads a descriptor config that is stored as a JSON string", () => {
    const cfg = configOf(
      record("text", {
        config: JSON.stringify({
          requiredPermissions: { integrations: [ID_A] },
        }),
      }),
    );

    expect(cfg.requiredPermissions.integrations).toEqual([ID_A]);
  });

  it("falls back to the top-level mirror when the descriptor has no config", () => {
    const cfg = configOf(
      record("text", { requiredPermissions: { integrations: [ID_A] } }),
    );

    expect(cfg.requiredPermissions.integrations).toEqual([ID_A]);
  });

  it("keeps the other keys of the description config", () => {
    const cfg = configOf(
      record(JSON.stringify({ name: "kept", version: "0.1" }), {
        config: { requiredPermissions: { integrations: [ID_A] } },
      }),
    );

    expect(cfg.name).toBe("kept");
    expect(cfg.version).toBe("0.1");
  });

  it("adds no requiredPermissions when the descriptor declares none", () => {
    const cfg = configOf(
      record(
        JSON.stringify({ name: "x", requiredPermissions: { models: ["old"] } }),
        {
          config: { name: "x" },
        },
      ),
    );

    expect(cfg.requiredPermissions).toEqual({ models: ["old"] });
  });
});
