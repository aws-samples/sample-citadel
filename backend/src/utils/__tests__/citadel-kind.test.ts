/**
 * CIT-544: shape inference for registry records that carry no explicit
 * `citadelKind` stamp.
 *
 * Rule under test (inferKindFromParsed): a manifest that has `tools` and none
 * of `agentBindings`, `access`, `workflowIds` (all under the manifest) or a
 * top-level `appId` is an agent. Any one of those app markers makes the record
 * an app, even when it also has `tools`. An explicit `citadelKind` always wins
 * over inference (resolveKind).
 *
 * The two "hybrid" shapes seen in the live registry stay app unless somebody
 * stamps them explicitly:
 *   - mRrYn4PhKWoQ: manifest.tools = [] plus 2 agentBindings
 *   - 5vQK7yuKGHiv: a stray top-level `appId` on an otherwise agent-shaped record
 */
import {
  extractCitadelKind,
  inferKindFromParsed,
  inferKindFromShape,
  resolveKind,
  resolveKindFromParsed,
  type CitadelKind,
} from "../citadel-kind";

type Case = {
  name: string;
  parsed: Record<string, unknown>;
  expected: CitadelKind;
};

const agentManifest = {
  name: "ap-triage-agent-v1",
  description: "Triage",
  tools: ["lookup-invoice"],
  version: "1",
};

const cases: Case[] = [
  {
    name: "manifest with tools and nothing else is an agent",
    parsed: { manifest: agentManifest },
    expected: "agent",
  },
  {
    name: "tools plus a top-level config (the usual fabricated agent) is an agent",
    parsed: { manifest: agentManifest, config: { prompt: "p" } },
    expected: "agent",
  },
  {
    name: "empty tools array and no app markers is still an agent",
    parsed: { manifest: { ...agentManifest, tools: [] } },
    expected: "agent",
  },
  {
    name: "tools plus agentBindings is an app",
    parsed: {
      manifest: { ...agentManifest, agentBindings: [{ agentId: "a1" }] },
    },
    expected: "app",
  },
  {
    name: "tools plus an empty agentBindings array is an app (marker is presence)",
    parsed: { manifest: { ...agentManifest, agentBindings: [] } },
    expected: "app",
  },
  {
    name: "tools plus access is an app",
    parsed: {
      manifest: { ...agentManifest, access: { u1: { role: "owner" } } },
    },
    expected: "app",
  },
  {
    name: "tools plus workflowIds is an app",
    parsed: { manifest: { ...agentManifest, workflowIds: ["wf-1"] } },
    expected: "app",
  },
  {
    name: "tools plus an empty workflowIds array is an app",
    parsed: { manifest: { ...agentManifest, workflowIds: [] } },
    expected: "app",
  },
  {
    name: "tools plus a top-level appId is an app",
    parsed: { appId: "app-1", manifest: agentManifest },
    expected: "app",
  },
  {
    name: "a createApp-shaped descriptor (bindings, access, workflowIds, appId) is an app",
    parsed: {
      appId: "app-1",
      manifest: {
        workflowIds: [],
        agentBindings: [],
        access: { u1: { role: "owner" } },
      },
    },
    expected: "app",
  },
  {
    // mRrYn4PhKWoQ (TestPostGovAgent): an agent record that later gained two
    // agentBindings through the add-component path. It stays an app unless
    // someone stamps citadelKind=agent explicitly.
    name: "hybrid mRrYn4PhKWoQ shape (tools [] plus two agentBindings) stays app",
    parsed: {
      manifest: {
        name: "TestPostGovAgent",
        description: "d",
        tools: [],
        agentBindings: [
          { agentId: "fabricator", status: "DESIGN" },
          { agentId: "reporter", status: "DESIGN" },
        ],
      },
    },
    expected: "app",
  },
  {
    // 5vQK7yuKGHiv (ap-arbiter-v1): agent-shaped record with a stray top-level
    // `appId` key. Stays app unless stamped explicitly.
    name: "hybrid 5vQK7yuKGHiv shape (agent manifest plus a stray top-level appId) stays app",
    parsed: {
      appId: "stray",
      manifest: { name: "ap-arbiter-v1", description: "d", tools: ["t"] },
      config: { prompt: "p" },
    },
    expected: "app",
  },
  {
    name: "a manifest with no tools and no app markers keeps the legacy agent default",
    parsed: { manifest: { name: "x", version: "1" } },
    expected: "agent",
  },
  {
    name: "no manifest is a tool",
    parsed: { categories: ["billing"], state: "active" },
    expected: "tool",
  },
  {
    name: "a non-object manifest is a tool",
    parsed: { manifest: "oops" },
    expected: "tool",
  },
  {
    name: "a null manifest is a tool",
    parsed: { manifest: null },
    expected: "tool",
  },
];

describe("inferKindFromParsed (table)", () => {
  test.each(cases)("$name", ({ parsed, expected }) => {
    expect(inferKindFromParsed(parsed)).toBe(expected);
  });
});

describe("inferKindFromShape agrees with inferKindFromParsed", () => {
  test.each(cases)("$name", ({ parsed, expected }) => {
    expect(
      inferKindFromShape({ customDescriptorContent: JSON.stringify(parsed) }),
    ).toBe(expected);
  });
});

describe("explicit citadelKind wins over inference", () => {
  beforeEach(() => {
    jest.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  const stamped = (
    kind: string,
    parsed: Record<string, unknown>,
  ): { customDescriptorContent: string; recordId: string } => ({
    recordId: "rec-1",
    customDescriptorContent: JSON.stringify({ citadelKind: kind, ...parsed }),
  });

  test("hybrid mRrYn4PhKWoQ shape stamped agent resolves to agent", () => {
    const record = stamped("agent", {
      manifest: {
        name: "TestPostGovAgent",
        tools: [],
        agentBindings: [{ agentId: "fabricator" }],
      },
    });
    expect(extractCitadelKind(record)).toBe("agent");
    expect(resolveKind(record)).toBe("agent");
    // No fallback was needed, so no inference WARN.
    expect(console.warn).not.toHaveBeenCalled();
  });

  test("stray-appId shape stamped agent resolves to agent", () => {
    const record = stamped("agent", {
      appId: "stray",
      manifest: { name: "ap-arbiter-v1", tools: ["t"] },
    });
    expect(resolveKind(record)).toBe("agent");
  });

  test("agent-shaped manifest stamped app resolves to app", () => {
    const record = stamped("app", { manifest: agentManifest });
    expect(resolveKind(record)).toBe("app");
  });

  test("the same hybrid shapes without a stamp resolve to app and WARN once", () => {
    const record = {
      recordId: "rec-hybrid",
      customDescriptorContent: JSON.stringify({
        manifest: { name: "n", tools: [], agentBindings: [{ agentId: "a" }] },
      }),
    };
    expect(resolveKind(record)).toBe("app");
    expect(console.warn).toHaveBeenCalledTimes(1);
  });
});

// CIT-760: the type gate of RegistryService.getResource / listResources reads
// the kind through resolveKindFromParsed. The server's stamp decides; the shape
// only answers for a record with no valid stamp.
describe("resolveKindFromParsed (stamp first, shape as fallback)", () => {
  test("an agent stamp with no manifest is an agent (the createAgentConfig descriptor)", () => {
    expect(
      resolveKindFromParsed({
        citadelKind: "agent",
        categories: [],
        orgId: "o",
      }),
    ).toBe("agent");
  });

  test("a tool stamp with a top-level appId is a tool", () => {
    expect(
      resolveKindFromParsed({
        citadelKind: "tool",
        appId: "app-1",
        config: "{}",
      }),
    ).toBe("tool");
  });

  test("an agent stamp with an app marker in the manifest is an agent", () => {
    expect(
      resolveKindFromParsed({
        citadelKind: "agent",
        manifest: { ...agentManifest, access: {} },
      }),
    ).toBe("agent");
  });

  test("an app stamp on an agent-shaped manifest is an app", () => {
    expect(
      resolveKindFromParsed({ citadelKind: "app", manifest: agentManifest }),
    ).toBe("app");
  });

  test("a tool stamp on a manifest-bearing record is a tool", () => {
    expect(
      resolveKindFromParsed({ citadelKind: "tool", manifest: agentManifest }),
    ).toBe("tool");
  });

  test.each([
    ["an unknown stamp value", "bogus"],
    ["a non-string stamp", 7],
    ["a null stamp", null],
    ["an empty stamp", ""],
  ])("%s falls back to the shape (manifest: agent)", (_name, stamp) => {
    expect(
      resolveKindFromParsed({ citadelKind: stamp, manifest: agentManifest }),
    ).toBe("agent");
  });

  test("an unknown stamp falls back to the shape (no manifest: tool)", () => {
    expect(resolveKindFromParsed({ citadelKind: "bogus" })).toBe("tool");
  });

  test.each(cases)(
    "with no stamp it matches inferKindFromParsed: $name",
    ({ parsed, expected }) => {
      expect(resolveKindFromParsed(parsed)).toBe(expected);
    },
  );

  test("it does not log (it runs once per record on every read and list)", () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    resolveKindFromParsed({ manifest: agentManifest });
    resolveKindFromParsed({ categories: [] });
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});
