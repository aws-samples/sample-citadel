/**
 * CIT-737 (Continuum 01a257e4915f): RegistryService.resolveRecordId matched an
 * agent name over the whole shared registry with no organisation, and cached
 * the hit process-wide. A member of any organisation who created an agent named
 * like another organisation's legacy-only agent therefore made that
 * organisation's bind, READY and publish refuse the agent.
 *
 * With a `scope` the name resolves only to a record of the caller's
 * organisation or of the all-organisations scope, the organisation is part of
 * the cache key, and a miss throws the same not-found error as before so the
 * caller falls through to the legacy row. Without a `scope` nothing changes.
 * Synthetic ids only.
 */

import { RegistryService } from "../registry-service";

const sendMock = jest.fn();

jest.mock("@aws-sdk/client-agent-registry-control", () => ({
  AgentRegistryControlClient: jest.fn().mockImplementation(() => ({
    send: sendMock,
  })),
  CreateRegistryRecordCommand: jest.fn(),
  GetRegistryRecordCommand: jest.fn((input) => ({ __type: "Get", input })),
  UpdateRegistryRecordCommand: jest.fn(),
  UpdateRegistryRecordStatusCommand: jest.fn(),
  DeleteRegistryRecordCommand: jest.fn(),
  ListRegistryRecordsCommand: jest.fn((input) => ({ __type: "List", input })),
  SubmitRegistryRecordForApprovalCommand: jest.fn(),
  RegistryRecordStatus: {},
  RegistryRecordFilterName: {
    NAME: "name",
    RECORD_TYPE: "recordType",
    STATUS: "status",
  },
  RecordType: {
    AGENT: "AGENT",
    CUSTOM: "CUSTOM",
    GATEWAY: "GATEWAY",
    MCP: "MCP",
    SKILL: "SKILL",
  },
}));

const NAME = "legacy_email_validator";
const ORG_A = "org-A";
const ORG_B = "org-B";
const ALL_ORGS = "All Organizations";
const NOT_FOUND = `Registry record not found for agent: ${NAME}`;

interface FakeRecord {
  recordId: string;
  name: string;
  /** Descriptor object; `null` = a tool record (no manifest). */
  descriptor: Record<string, unknown>;
}

function agentRecord(
  recordId: string,
  orgId: string | undefined,
  name: string = NAME,
): FakeRecord {
  return {
    recordId,
    name,
    descriptor: {
      citadelKind: "agent",
      manifest: { name, tools: [] },
      ...(orgId !== undefined && { orgId }),
    },
  };
}

function toolRecord(recordId: string, name: string = NAME): FakeRecord {
  return { recordId, name, descriptor: { toolConfig: {} } };
}

/** Serves the given records over `pageSize`-sized ListRegistryRecords pages. */
function serve(records: FakeRecord[], pageSize = 100): void {
  sendMock.mockImplementation(
    async (command: {
      __type?: string;
      input?: { recordId?: string; nextToken?: string };
    }) => {
      if (command.__type === "Get") {
        const rec = records.find((r) => r.recordId === command.input?.recordId);
        if (!rec) {
          const err = new Error("not found");
          err.name = "ResourceNotFoundException";
          throw err;
        }
        return {
          recordId: rec.recordId,
          name: rec.name,
          status: "APPROVED",
          descriptors: { custom: { data: JSON.stringify(rec.descriptor) } },
        };
      }
      const start = Number(command.input?.nextToken ?? 0);
      const page = records.slice(start, start + pageSize);
      const next = start + pageSize;
      return {
        registryRecords: page.map((r) => ({
          recordId: r.recordId,
          name: r.name,
          status: "APPROVED",
        })),
        nextToken: next < records.length ? String(next) : undefined,
      };
    },
  );
}

const getCalls = (): string[] =>
  sendMock.mock.calls
    .map(([c]) => c as { __type?: string; input?: { recordId?: string } })
    .filter((c) => c.__type === "Get")
    .map((c) => c.input?.recordId as string);

describe("RegistryService.resolveRecordId: organisation scope (CIT-737)", () => {
  let service: RegistryService;

  beforeEach(() => {
    service = new RegistryService({
      registryId: "test-registry",
      region: "us-east-1",
    });
    sendMock.mockReset();
    jest.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("returns the caller's own record when another organisation's record carries the same name and is listed first", async () => {
    serve([
      agentRecord("recA00000001", ORG_A),
      agentRecord("recB00000001", ORG_B),
    ]);

    await expect(
      service.resolveRecordId("agent", NAME, { orgId: ORG_B }),
    ).resolves.toBe("recB00000001");
  });

  it("throws the same not-found error when the only match belongs to another organisation", async () => {
    serve([agentRecord("recA00000001", ORG_A)]);

    await expect(
      service.resolveRecordId("agent", NAME, { orgId: ORG_B }),
    ).rejects.toThrow(NOT_FOUND);
  });

  it("keeps paging past a foreign match to find the caller's record on a later page", async () => {
    serve(
      [agentRecord("recA00000001", ORG_A), agentRecord("recB00000001", ORG_B)],
      1,
    );

    await expect(
      service.resolveRecordId("agent", NAME, { orgId: ORG_B }),
    ).resolves.toBe("recB00000001");
  });

  it("resolves a record shared with the all-organisations scope", async () => {
    serve([agentRecord("recS00000001", ALL_ORGS)]);

    await expect(
      service.resolveRecordId("agent", NAME, { orgId: ORG_B }),
    ).resolves.toBe("recS00000001");
  });

  it("does not resolve a record that carries no organisation (fails closed)", async () => {
    serve([agentRecord("recX00000001", undefined)]);

    await expect(
      service.resolveRecordId("agent", NAME, { orgId: ORG_B }),
    ).rejects.toThrow(NOT_FOUND);
  });

  it("does not treat a near-miss organisation name as the caller's organisation", async () => {
    serve([agentRecord("recA00000001", "org-B2")]);

    await expect(
      service.resolveRecordId("agent", NAME, { orgId: ORG_B }),
    ).rejects.toThrow(NOT_FOUND);
  });

  it("uses the supplied matcher for organisation names that differ only by case", async () => {
    serve([agentRecord("recD00000001", "Default")]);
    const matchOrg = jest.fn(async (a?: string, b?: string) => {
      return a === "Default" && b === "default";
    });

    await expect(
      service.resolveRecordId("agent", NAME, { orgId: "default", matchOrg }),
    ).resolves.toBe("recD00000001");
    expect(matchOrg).toHaveBeenCalledWith("Default", "default");
  });

  it("skips a same-named tool record and returns the agent record of the caller's organisation", async () => {
    serve([toolRecord("tool00000001"), agentRecord("recB00000001", ORG_B)]);

    await expect(
      service.resolveRecordId("agent", NAME, { orgId: ORG_B }),
    ).resolves.toBe("recB00000001");
  });

  it("does not turn a failed record lookup into a not-found (fails closed)", async () => {
    sendMock.mockImplementation(async (command: { __type?: string }) => {
      if (command.__type === "Get") {
        const err = new Error("AccessDenied: not authorised");
        err.name = "AccessDeniedException";
        throw err;
      }
      return {
        registryRecords: [{ recordId: "recB00000001", name: NAME }],
      };
    });

    await expect(
      service.resolveRecordId("agent", NAME, { orgId: ORG_B }),
    ).rejects.toThrow("AccessDenied");
  });

  it("does not share cached names between organisations", async () => {
    serve([
      agentRecord("recA00000001", ORG_A),
      agentRecord("recB00000001", ORG_B),
    ]);

    await expect(
      service.resolveRecordId("agent", NAME, { orgId: ORG_A }),
    ).resolves.toBe("recA00000001");
    await expect(
      service.resolveRecordId("agent", NAME, { orgId: ORG_B }),
    ).resolves.toBe("recB00000001");
  });

  it("does not answer another organisation from the cache entry the first organisation created", async () => {
    serve([agentRecord("recA00000001", ORG_A)]);

    await expect(
      service.resolveRecordId("agent", NAME, { orgId: ORG_A }),
    ).resolves.toBe("recA00000001");
    await expect(
      service.resolveRecordId("agent", NAME, { orgId: ORG_B }),
    ).rejects.toThrow(NOT_FOUND);
  });

  it("does not answer a scoped call from an unscoped cache entry", async () => {
    serve([agentRecord("recA00000001", ORG_A)]);

    await expect(service.resolveRecordId("agent", NAME)).resolves.toBe(
      "recA00000001",
    );
    await expect(
      service.resolveRecordId("agent", NAME, { orgId: ORG_B }),
    ).rejects.toThrow(NOT_FOUND);
  });

  it("caches a scoped hit for the same organisation (no second enumeration)", async () => {
    serve([agentRecord("recB00000001", ORG_B)]);

    await service.resolveRecordId("agent", NAME, { orgId: ORG_B });
    const callsAfterFirst = sendMock.mock.calls.length;
    await service.resolveRecordId("agent", NAME, { orgId: ORG_B });

    expect(sendMock.mock.calls.length).toBe(callsAfterFirst);
  });

  it("keeps the unscoped call as it was: the first agent record with the name wins, whatever its organisation", async () => {
    serve([
      agentRecord("recA00000001", ORG_A),
      agentRecord("recB00000001", ORG_B),
    ]);

    // Two same-name summaries on one page: the unscoped path still
    // disambiguates by type only, so the first agent record wins.
    await expect(service.resolveRecordId("agent", NAME)).resolves.toBe(
      "recA00000001",
    );
  });

  it("does not fetch records for a name no summary carries", async () => {
    serve([agentRecord("recA00000001", ORG_A, "some_other_agent")]);

    await expect(
      service.resolveRecordId("agent", NAME, { orgId: ORG_A }),
    ).rejects.toThrow(NOT_FOUND);
    expect(getCalls()).toEqual([]);
  });

  it("returns a 12-character recordId and an ARN unchanged, scope or not", async () => {
    await expect(
      service.resolveRecordId("agent", "recA00000001", { orgId: ORG_B }),
    ).resolves.toBe("recA00000001");
    await expect(
      service.resolveRecordId(
        "agent",
        "arn:aws:bedrock-agentcore:us-east-1:111122223333:registry/test-registry/record/recA00000001",
        { orgId: ORG_B },
      ),
    ).resolves.toBe("recA00000001");
    expect(sendMock).not.toHaveBeenCalled();
  });
});
