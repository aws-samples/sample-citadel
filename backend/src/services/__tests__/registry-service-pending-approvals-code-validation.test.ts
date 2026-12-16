/**
 * CIT-833: the approval queue carries the code validator's findings for an
 * agent, bound to the code's digest. A result for other code is STALE, a
 * record with no result is NOT_CHECKED, and a tool has none.
 */
import {
  AgentRegistryControlClient,
  GetRegistryRecordCommand,
  ListRegistryRecordsCommand,
} from "@aws-sdk/client-agent-registry-control";
import { mockClient } from "aws-sdk-client-mock";
import { RegistryService } from "../registry-service";

const sdkMock = mockClient(AgentRegistryControlClient);
const SHA = "a".repeat(64);
const OTHER = "b".repeat(64);
const now = new Date("2026-12-16T12:00:00Z");

function agentMeta(extra: Record<string, unknown>): string {
  return JSON.stringify({
    citadelKind: "agent",
    manifest: { name: "A" },
    orgId: "org-1",
    createdBy: "user-alice",
    categories: [],
    icon: "",
    state: "active",
    ...extra,
  });
}

function pending(recordId: string, descriptor: string) {
  sdkMock.on(GetRegistryRecordCommand, { recordId }).resolves({
    recordId,
    name: recordId,
    displayName: recordId,
    status: "PENDING_APPROVAL",
    descriptors: { custom: { data: descriptor } },
    createdAt: now,
    updatedAt: now,
  });
}

describe("RegistryService.listPendingApprovals — code validation (CIT-833)", () => {
  let service: RegistryService;
  beforeEach(() => {
    sdkMock.reset();
    service = new RegistryService({ registryId: "r", region: "us-east-1" });
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  async function listed(descriptors: Record<string, string>) {
    sdkMock.on(ListRegistryRecordsCommand).resolves({
      registryRecords: Object.keys(descriptors).map((recordId) => ({
        recordId,
        name: recordId,
        status: "PENDING_APPROVAL",
      })),
    });
    for (const [id, d] of Object.entries(descriptors)) pending(id, d);
    const out = await service.listPendingApprovals();
    return Object.fromEntries(out.items.map((i) => [i.recordId, i]));
  }

  it("returns the findings of code whose digest matches", async () => {
    const items = await listed({
      agentFind001: agentMeta({
        codeSha256: SHA,
        codeValidation: {
          codeSha256: SHA,
          status: "findings",
          findings: ["import of 'subprocess' is not allowed"],
          checkedAt: "2026-12-16T11:00:00.000Z",
        },
      }),
    });
    expect(items.agentFind001.codeValidation).toEqual({
      state: "FINDINGS",
      findings: ["import of 'subprocess' is not allowed"],
      checkedAt: "2026-12-16T11:00:00.000Z",
    });
  });

  it("returns PASSED for a pass on the same digest", async () => {
    const items = await listed({
      agentPass0001: agentMeta({
        codeSha256: SHA,
        codeValidation: {
          codeSha256: SHA,
          status: "passed",
          findings: [],
          checkedAt: "t",
        },
      }),
    });
    expect(items.agentPass0001.codeValidation?.state).toBe("PASSED");
  });

  it("returns STALE, with no findings, when the record's digest moved on", async () => {
    const items = await listed({
      agentStale001: agentMeta({
        codeSha256: OTHER,
        codeValidation: {
          codeSha256: SHA,
          status: "findings",
          findings: ["old"],
          checkedAt: "t",
        },
      }),
    });
    expect(items.agentStale001.codeValidation).toEqual({
      state: "STALE",
      findings: [],
      checkedAt: "t",
    });
  });

  it("returns NOT_CHECKED for a record with no result", async () => {
    const items = await listed({
      agentNone0001: agentMeta({ codeSha256: SHA }),
    });
    expect(items.agentNone0001.codeValidation).toEqual({
      state: "NOT_CHECKED",
      findings: [],
      checkedAt: null,
    });
  });

  it("returns clean text for a finding that carries markup or override characters", async () => {
    const items = await listed({
      agentHostile1: agentMeta({
        codeSha256: SHA,
        codeValidation: {
          codeSha256: SHA,
          status: "findings",
          findings: ["<img src=x onerror=alert(1)>\u202e\u0000"],
          checkedAt: "t",
        },
      }),
    });
    expect(items.agentHostile1.codeValidation?.findings).toEqual([
      "<img src=x onerror=alert(1)>",
    ]);
  });

  it("leaves a tool record without a code validation", async () => {
    const items = await listed({
      toolRec00001: JSON.stringify({
        citadelKind: "tool",
        config: "{}",
        orgId: "org-2",
        createdBy: "bob",
        categories: [],
        icon: "",
        state: "active",
        codeValidation: { codeSha256: SHA, status: "passed", findings: [] },
      }),
    });
    expect(items.toolRec00001.recordType).toBe("tool");
    expect(items.toolRec00001.codeValidation).toBeUndefined();
  });
});
