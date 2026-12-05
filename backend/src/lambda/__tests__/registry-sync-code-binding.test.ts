/**
 * registry-sync carries the agent code binding (CIT-625) into the AgentConfig
 * cache row, so the worker's digest check (`agent.get('codeSha256')`) runs for
 * fabricated agents. Records without the fields stay legacy (undefined).
 */

process.env.AGENT_CONFIG_TABLE = "test-agents-table";
process.env.TOOLS_CONFIG_TABLE = "test-tools-table";
process.env.REGISTRY_ID = "test-registry-id";
process.env.DLQ_URL = "https://sqs.us-east-1.amazonaws.com/123456789/test-dlq";

import {
  buildAgentCacheRecord,
  buildAgentCacheRecordBase,
  buildAgentProjectionRow,
} from "../registry-sync";
import type { RegistryRecord } from "../../services/registry-service";

const SHA = "c".repeat(64);
const KEY = "agents/rec-1/my_agent.py";

const CONFIG = {
  name: "bound-agent",
  filename: "my_agent.py",
  description: "Does a thing",
  schema: {
    type: "object",
    properties: { q: { type: "string", description: "query" } },
    required: ["q"],
  },
};

function descriptor(extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    citadelKind: "agent",
    categories: ["worker"],
    icon: "",
    state: "inactive",
    orgId: "org-a",
    manifest: { name: "bound-agent" },
    config: CONFIG,
    ...extra,
  });
}

function payload(extra: Record<string, unknown> = {}) {
  return {
    name: "bound-agent",
    description: "Does a thing",
    customDescriptorContent: descriptor(extra),
  } as never;
}

function record(extra: Record<string, unknown> = {}): RegistryRecord {
  return {
    recordId: "rec-1",
    name: "bound-agent",
    description: "Does a thing",
    status: "DRAFT",
    customDescriptorContent: descriptor(extra),
    createdAt: new Date("2026-12-01T00:00:00.000Z"),
    updatedAt: new Date("2026-12-01T00:00:00.000Z"),
  } as unknown as RegistryRecord;
}

beforeEach(() => {
  jest.spyOn(console, "warn").mockImplementation();
  jest.spyOn(console, "log").mockImplementation();
});

afterEach(() => jest.restoreAllMocks());

describe("buildAgentCacheRecordBase — code binding", () => {
  test("carries codeSha256 and codeKey from the record's metadata", () => {
    const row = buildAgentCacheRecordBase(
      "rec-1",
      payload({ codeSha256: SHA, codeKey: KEY }),
    );

    expect(row.codeSha256).toBe(SHA);
    expect(row.codeKey).toBe(KEY);
  });

  test("a legacy record leaves both undefined", () => {
    const row = buildAgentCacheRecordBase("rec-1", payload());

    expect(row.codeSha256).toBeUndefined();
    expect(row.codeKey).toBeUndefined();
  });

  test.each([
    ["number", 12345],
    ["blank string", "   "],
    ["object", { a: 1 }],
    ["null", null],
  ])("a %s digest is not copied", (_label, value) => {
    const row = buildAgentCacheRecordBase(
      "rec-1",
      payload({ codeSha256: value }),
    );

    expect(row.codeSha256).toBeUndefined();
  });
});

describe("buildAgentCacheRecord — code binding", () => {
  test("the live-event row carries the binding", () => {
    const row = buildAgentCacheRecord(
      "rec-1",
      payload({ codeSha256: SHA, codeKey: KEY }),
    );

    expect(row.codeSha256).toBe(SHA);
    expect(row.codeKey).toBe(KEY);
  });
});

describe("buildAgentProjectionRow — code binding", () => {
  test("the projection row carries the binding", () => {
    const row = buildAgentProjectionRow(
      record({ codeSha256: SHA, codeKey: KEY }),
    );

    expect(row.codeSha256).toBe(SHA);
    expect(row.codeKey).toBe(KEY);
  });

  test("a legacy projection row has no binding fields", () => {
    const row = buildAgentProjectionRow(record());

    expect(row.codeSha256).toBeUndefined();
    expect(row.codeKey).toBeUndefined();
  });

  test("a re-stamp (new digest) replaces the old value on the next projection", () => {
    const first = buildAgentProjectionRow(
      record({ codeSha256: SHA, codeKey: KEY }),
    );
    const second = buildAgentProjectionRow(
      record({ codeSha256: "d".repeat(64), codeKey: KEY }),
    );

    expect(first.codeSha256).toBe(SHA);
    expect(second.codeSha256).toBe("d".repeat(64));
  });
});
