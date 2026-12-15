/**
 * Tests for mint-import-invoke-roles.ts (CIT-218).
 *
 * The script makes the invoke role of each existing import that carries an
 * administrator's approval of a platform-account target, and changes nothing
 * else. Every client is a fake over a stateful account: no test makes an AWS
 * call, and the script is never run against a real account from here.
 */
import { GetRegistryRecordCommand } from "@aws-sdk/client-agent-registry-control";
import {
  GetRoleCommand,
  GetRolePolicyCommand,
  ListRolesCommand,
} from "@aws-sdk/client-iam";
import { parseArgs, runMint, type MintArgs } from "../mint-import-invoke-roles";
import { computeImportInvokePolicies } from "../../src/utils/import-invoke-role";
import type { AgentInvocationBlock } from "../../src/services/registry-service";

const ACCOUNT = "123456789012";
const REGION = "us-east-1";
const RESOLVER = `arn:aws:iam::${ACCOUNT}:role/ImportResolverRole`;
const HANDLER = `arn:aws:iam::${ACCOUNT}:role/MessageHandlerRole`;
const RUNTIME = `arn:aws:bedrock-agentcore:${REGION}:${ACCOUNT}:runtime/pay`;
const FUNCTION = `arn:aws:lambda:${REGION}:${ACCOUNT}:function:orders`;

function approved(
  protocol: AgentInvocationBlock["protocol"],
  target: string,
): AgentInvocationBlock {
  return {
    protocol,
    target,
    auth: { mode: "NONE" },
    mode: "sync",
    platformTargetApproval: {
      target,
      approvedBy: "admin-1",
      approvedAt: "2026-12-01T00:00:00.000Z",
    },
  } as AgentInvocationBlock;
}

interface Rec {
  recordId: string;
  customDescriptorContent: string;
}
const rec = (
  id: string,
  invocation: Partial<AgentInvocationBlock> | undefined,
  orgId = "org-a",
): Rec => ({
  recordId: id,
  customDescriptorContent: JSON.stringify({
    citadelKind: "agent",
    ...(orgId ? { orgId } : {}),
    ...(invocation ? { invocation } : {}),
  }),
});

interface FakeRole {
  trust: string[];
  policy: AgentInvocationBlock | "other";
}

interface WorldOpts {
  /** Record ids whose detail GET never succeeds (not a throttle). */
  failRecords?: string[];
  /** Record ids whose detail GET is throttled for the first n tries. */
  throttleFirst?: Record<string, number>;
  /**
   * Like dev on 2026-12-15: a detail GET that starts while another one is
   * still running is answered with ThrottlingException.
   */
  throttleConcurrent?: boolean;
  extraRoleNames?: string[];
}

const throttled = () =>
  Object.assign(new Error("Rate exceeded"), { name: "ThrottlingException" });

function world(
  records: Rec[],
  roles: Record<string, FakeRole> = {},
  opts: WorldOpts = {},
) {
  const state = new Map(Object.entries(roles));
  const calls: string[] = [];
  const ensure: Array<{
    resourceId: string;
    policies: Array<{ actions: string[]; resources: string[] }>;
    scope: unknown;
    additional: unknown;
    tags: unknown;
    options: unknown;
  }> = [];
  const noSuch = () =>
    Object.assign(new Error("no such role"), { name: "NoSuchEntityException" });

  let inFlight = 0;
  let maxInFlight = 0;
  const tries = new Map<string, number>();
  const getRecord = async (recordId: string) => {
    calls.push("GetRecord");
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      // Yield so that concurrent callers overlap.
      await new Promise((resolve) => setImmediate(resolve));
      const n = (tries.get(recordId) ?? 0) + 1;
      tries.set(recordId, n);
      if (opts.throttleConcurrent && inFlight > 1) throw throttled();
      if (n <= (opts.throttleFirst?.[recordId] ?? 0)) throw throttled();
      if (opts.failRecords?.includes(recordId)) {
        throw new Error("AccessDenied");
      }
      const r = records.find((x) => x.recordId === recordId)!;
      return {
        recordId,
        name: recordId,
        status: "APPROVED",
        descriptors: { custom: { data: r.customDescriptorContent } },
      };
    } finally {
      inFlight--;
    }
  };

  const registry = {
    getRegistryId: () => "reg-1",
    getClient: () => ({
      send: async (cmd: unknown) => {
        if (cmd instanceof GetRegistryRecordCommand) {
          return getRecord(cmd.input.recordId!);
        }
        throw new Error(
          `unexpected registry call ${(cmd as object).constructor.name}`,
        );
      },
    }),
    listResourceSummaries: async () => {
      calls.push("List");
      return records.map((r) => ({ recordId: r.recordId }));
    },
    // What the script called before CIT-824: the concurrent N+1 listing. A
    // dropped detail GET makes the listing partial.
    listResourcesChecked: async () => {
      calls.push("ListChecked");
      const results = await Promise.allSettled(
        records.map((r) => getRecord(r.recordId)),
      );
      const dropped = results.filter((x) => x.status === "rejected").length;
      return {
        items: records.filter((_, i) => results[i].status === "fulfilled"),
        partial: dropped > 0,
        droppedCount: dropped,
        throttled: dropped > 0,
      };
    },
    deserializeCustomMetadata: <T>(json: string | null | undefined): T =>
      (json ? JSON.parse(json) : {}) as T,
  };
  const iam = {
    send: async (cmd: unknown) => {
      if (cmd instanceof GetRoleCommand) {
        calls.push("GetRole");
        const r = state.get(cmd.input.RoleName!);
        if (!r) throw noSuch();
        return {
          Role: {
            RoleName: cmd.input.RoleName,
            AssumeRolePolicyDocument: encodeURIComponent(
              JSON.stringify({
                Version: "2012-10-17",
                Statement: [
                  {
                    Effect: "Allow",
                    Principal: { AWS: r.trust },
                    Action: "sts:AssumeRole",
                  },
                ],
              }),
            ),
          },
        };
      }
      if (cmd instanceof GetRolePolicyCommand) {
        calls.push("GetRolePolicy");
        const r = state.get(cmd.input.RoleName!);
        if (!r) throw noSuch();
        const statements =
          r.policy === "other"
            ? [
                {
                  Effect: "Allow",
                  Action: ["lambda:InvokeFunction"],
                  Resource: ["arn:aws:lambda:*:*:function:*"],
                },
              ]
            : computeImportInvokePolicies(r.policy, {
                accountId: ACCOUNT,
                region: REGION,
              })!.map((p) => ({
                Effect: "Allow",
                Action: p.actions,
                Resource: p.resources,
              }));
        return {
          PolicyDocument: encodeURIComponent(
            JSON.stringify({ Version: "2012-10-17", Statement: statements }),
          ),
        };
      }
      if (cmd instanceof ListRolesCommand) {
        calls.push("ListRoles");
        return {
          Roles: [
            ...state.keys(),
            ...(opts.extraRoleNames ?? []),
            "citadel-ds-x",
            "citadel-agent-y",
            "citadel-int-z",
          ].map((RoleName) => ({ RoleName })),
          IsTruncated: false,
        };
      }
      throw new Error(
        `unexpected iam call ${(cmd as object).constructor.name}`,
      );
    },
  };
  const pm = {
    ensureRole: async (
      resourceId: string,
      policies: Array<{ actions: string[]; resources: string[] }>,
      _account: string,
      scope: unknown,
      _cross: unknown,
      additional: unknown,
      _ext: unknown,
      tags: unknown,
      options: unknown,
    ) => {
      calls.push("ensureRole");
      ensure.push({ resourceId, policies, scope, additional, tags, options });
    },
  };
  return {
    deps: {
      registry,
      iam,
      pm,
      accountId: ACCOUNT,
      region: REGION,
      delayMs: 0,
      sleepFn: async () => undefined,
    },
    calls,
    ensure,
    maxInFlight: () => maxInFlight,
  };
}

const args = (over: Partial<MintArgs> = {}): MintArgs => ({
  registryId: "reg-1",
  resolverRoleArn: RESOLVER,
  handlerRoleArn: HANDLER,
  recordId: undefined,
  apply: false,
  delayMs: 0,
  ...over,
});

let logSpy: jest.SpyInstance;
let errSpy: jest.SpyInstance;
beforeEach(() => {
  logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
  errSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  logSpy.mockRestore();
  errSpy.mockRestore();
});

describe("parseArgs", () => {
  const base = [
    "--registry-id",
    "reg-1",
    "--resolver-role-arn",
    RESOLVER,
    "--handler-role-arn",
    HANDLER,
  ];

  it("is a dry run by default", () => {
    expect(parseArgs(base)).toEqual({
      registryId: "reg-1",
      resolverRoleArn: RESOLVER,
      handlerRoleArn: HANDLER,
      recordId: undefined,
      apply: false,
      delayMs: 250,
    });
  });

  it("--delay-ms sets the pause between registry reads; it must be a non-negative integer", () => {
    expect(parseArgs([...base, "--delay-ms", "0"]).delayMs).toBe(0);
    expect(parseArgs([...base, "--delay-ms", "500"]).delayMs).toBe(500);
    expect(() => parseArgs([...base, "--delay-ms", "-1"])).toThrow();
    expect(() => parseArgs([...base, "--delay-ms", "x"])).toThrow();
    expect(() => parseArgs([...base, "--delay-ms"])).toThrow();
  });

  it("--dry-run keeps it a dry run, --apply writes, --record-id is the canary", () => {
    expect(parseArgs([...base, "--dry-run"]).apply).toBe(false);
    const a = parseArgs([...base, "--apply", "--record-id", "abc123"]);
    expect(a.apply).toBe(true);
    expect(a.recordId).toBe("abc123");
  });

  it.each([
    ["an unknown flag", [...base, "--force"]],
    ["no registry id", base.slice(2)],
    [
      "a resolver role that is not a role ARN",
      [...base.slice(0, 3), "x", ...base.slice(4)],
    ],
    [
      "a citadel-agent role as the handler",
      [...base.slice(0, 5), `arn:aws:iam::${ACCOUNT}:role/citadel-agent-x`],
    ],
    ["the same role twice", [...base.slice(0, 5), RESOLVER]],
    ["a record id with a slash", [...base, "--record-id", "a/b"]],
    ["an empty record id", [...base, "--record-id", ""]],
  ])("refuses %s", (_label, argv) => {
    expect(() => parseArgs(argv as string[])).toThrow();
  });
});

describe("runMint — dry run (the default)", () => {
  it("lists what it would create and writes nothing", async () => {
    const w = world([
      rec("rec1", approved("AGENTCORE_RUNTIME", RUNTIME)),
      rec("rec2", approved("LAMBDA_INVOKE", FUNCTION)),
    ]);

    const summary = await runMint(args(), w.deps);

    expect(summary).toMatchObject({
      scanned: 2,
      wouldCreate: 2,
      created: 0,
      errors: 0,
    });
    expect(w.ensure).toEqual([]);
    expect(w.calls).not.toContain("ensureRole");
  });

  it("makes no call but reads: list, get role, get policy, list roles", async () => {
    const w = world([rec("rec1", approved("AGENTCORE_RUNTIME", RUNTIME))]);
    await runMint(args(), w.deps);
    expect(new Set(w.calls)).toEqual(
      new Set(["List", "GetRecord", "GetRole", "ListRoles"]),
    );
  });
});

describe("runMint — apply", () => {
  it("creates the role under the import scope: trust is the two named roles, the operator is not in it", async () => {
    const w = world([rec("rec1", approved("AGENTCORE_RUNTIME", RUNTIME))]);

    const summary = await runMint(args({ apply: true }), w.deps);

    expect(summary.created).toBe(1);
    expect(w.ensure).toHaveLength(1);
    const call = w.ensure[0];
    expect(call.resourceId).toBe("rec1");
    expect(call.scope).toBe("import");
    expect(call.additional).toEqual([HANDLER]);
    expect(call.options).toEqual({ trustedCallerRoleArn: RESOLVER });
    expect(call.tags).toEqual({ orgId: "org-a", agentId: "rec1" });
    expect(call.policies).toEqual([
      {
        actions: ["bedrock-agentcore:InvokeAgentRuntime"],
        resources: [RUNTIME, `${RUNTIME}/runtime-endpoint/*`],
      },
    ]);
  });

  it("names the one target of each record, never a wildcard", async () => {
    const w = world([
      rec("rec1", approved("AGENTCORE_RUNTIME", RUNTIME)),
      rec("rec2", approved("LAMBDA_INVOKE", FUNCTION)),
      rec("rec3", approved("BEDROCK_AGENT", "AGENT12345/ALIAS67890")),
    ]);
    await runMint(args({ apply: true }), w.deps);
    const resources = w.ensure.flatMap((c) =>
      c.policies.flatMap((p) => p.resources),
    );
    expect(resources.length).toBeGreaterThanOrEqual(4);
    for (const r of resources.filter(
      (x) => !x.endsWith("/*") && !x.endsWith(":*"),
    )) {
      expect(r).not.toContain("*");
    }
    expect(resources.join()).not.toMatch(
      /function:\*|runtime\/\*|agent-alias\/\*/,
    );
  });

  it("a second run finds every role as it should be and changes nothing", async () => {
    const inv = approved("AGENTCORE_RUNTIME", RUNTIME);
    const w = world([rec("rec1", inv)], {
      "citadel-imp-rec1": { trust: [RESOLVER, HANDLER], policy: inv },
    });

    const summary = await runMint(args({ apply: true }), w.deps);

    expect(summary).toMatchObject({ unchanged: 1, created: 0, updated: 0 });
    expect(w.ensure).toEqual([]);
  });

  it("writes the one-statement policy again when it differs", async () => {
    const w = world([rec("rec1", approved("AGENTCORE_RUNTIME", RUNTIME))], {
      "citadel-imp-rec1": { trust: [RESOLVER, HANDLER], policy: "other" },
    });

    const summary = await runMint(args({ apply: true }), w.deps);

    expect(summary).toMatchObject({ updated: 1, created: 0 });
    expect(w.ensure).toHaveLength(1);
  });

  it("reports a role whose trust differs and does not touch it, policy included", async () => {
    const w = world([rec("rec1", approved("AGENTCORE_RUNTIME", RUNTIME))], {
      "citadel-imp-rec1": {
        trust: [RESOLVER, `arn:aws:iam::${ACCOUNT}:role/Someone`],
        policy: "other",
      },
    });

    const summary = await runMint(args({ apply: true }), w.deps);

    expect(summary.trustDiffers).toEqual(["citadel-imp-rec1"]);
    expect(w.ensure).toEqual([]);
  });

  it("--record-id mints one record and skips the orphan scan", async () => {
    const w = world([
      rec("rec1", approved("AGENTCORE_RUNTIME", RUNTIME)),
      rec("rec2", approved("LAMBDA_INVOKE", FUNCTION)),
    ]);

    const summary = await runMint(
      args({ apply: true, recordId: "rec2" }),
      w.deps,
    );

    expect(summary.scanned).toBe(1);
    expect(w.ensure.map((c) => c.resourceId)).toEqual(["rec2"]);
    expect(w.calls).not.toContain("ListRoles");
  });

  it("counts an ensureRole failure as an error and carries on with the next record", async () => {
    const w = world([
      rec("rec1", approved("AGENTCORE_RUNTIME", RUNTIME)),
      rec("rec2", approved("LAMBDA_INVOKE", FUNCTION)),
    ]);
    const original = w.deps.pm.ensureRole;
    let n = 0;
    w.deps.pm.ensureRole = async (...a: Parameters<typeof original>) => {
      if (n++ === 0) throw new Error("iam refused");
      return original(...a);
    };

    const summary = await runMint(args({ apply: true }), w.deps);

    expect(summary).toMatchObject({ errors: 1, created: 1 });
  });
});

describe("runMint — which records get a role", () => {
  it("a record without the approval, a cross-account record and an HTTP record get none", async () => {
    const bare = { ...approved("AGENTCORE_RUNTIME", RUNTIME) };
    delete (bare as { platformTargetApproval?: unknown })
      .platformTargetApproval;
    const w = world([
      rec("legacy", bare),
      rec("cross", {
        ...bare,
        roleArn: "arn:aws:iam::999988887777:role/Customer",
      }),
      rec("http", {
        protocol: "HTTP_ENDPOINT",
        target: "https://x.example",
        auth: { mode: "NONE" },
        mode: "sync",
      } as AgentInvocationBlock),
      rec("tool-like", undefined),
    ]);

    const summary = await runMint(args({ apply: true }), w.deps);

    expect(summary.noRole).toBe(4);
    expect(w.ensure).toEqual([]);
  });

  it("an approval that names another target gets no role", async () => {
    const inv = approved("AGENTCORE_RUNTIME", RUNTIME);
    inv.platformTargetApproval = {
      ...inv.platformTargetApproval!,
      target: `${RUNTIME}-other`,
    };
    const w = world([rec("rec1", inv)]);
    const summary = await runMint(args({ apply: true }), w.deps);
    expect(summary.noRole).toBe(1);
    expect(w.ensure).toEqual([]);
  });

  it("an approved record with no organisation is reported, not minted", async () => {
    const w = world([rec("rec1", approved("AGENTCORE_RUNTIME", RUNTIME), "")]);
    const summary = await runMint(args({ apply: true }), w.deps);
    expect(summary.unmintable).toEqual(["rec1"]);
    expect(w.ensure).toEqual([]);
  });

  it("an approved target that is not one concrete resource is reported, not minted", async () => {
    const w = world([
      rec(
        "rec1",
        approved("LAMBDA_INVOKE", `${FUNCTION.replace("orders", "*")}`),
      ),
    ]);
    const summary = await runMint(args({ apply: true }), w.deps);
    expect(summary.unmintable).toEqual(["rec1"]);
    expect(w.ensure).toEqual([]);
  });
});

describe("runMint — orphans and safety", () => {
  it("lists citadel-imp roles that no record needs, test roles included, and deletes nothing", async () => {
    const inv = approved("AGENTCORE_RUNTIME", RUNTIME);
    const w = world(
      [rec("rec1", inv)],
      { "citadel-imp-rec1": { trust: [RESOLVER, HANDLER], policy: inv } },
      { extraRoleNames: ["citadel-imp-gone", "citadel-imp-t-1234"] },
    );

    const summary = await runMint(args({ apply: true }), w.deps);

    expect(summary.orphans.sort()).toEqual([
      "citadel-imp-gone",
      "citadel-imp-t-1234",
    ]);
    // other families are never listed
    expect(summary.orphans.join()).not.toMatch(/citadel-(ds|agent|int)-/);
    expect(w.calls.filter((c) => /Delete/.test(c))).toEqual([]);
  });

  it("refuses a partial registry listing and changes nothing", async () => {
    const w = world(
      [rec("rec1", approved("AGENTCORE_RUNTIME", RUNTIME))],
      {},
      { failRecords: ["rec1"] },
    );

    await expect(runMint(args({ apply: true }), w.deps)).rejects.toThrow(
      /incomplete/,
    );

    expect(w.ensure).toEqual([]);
    expect(w.calls).not.toContain("GetRole");
    expect(w.calls).not.toContain("ListRoles");
  });

  it("an unreadable record is named by count, and no IAM call is made", async () => {
    const w = world(
      [
        rec("rec1", approved("AGENTCORE_RUNTIME", RUNTIME)),
        rec("rec2", approved("LAMBDA_INVOKE", FUNCTION)),
      ],
      {},
      { failRecords: ["rec2"] },
    );
    await expect(runMint(args({ apply: true }), w.deps)).rejects.toThrow(
      /1 record\(s\) not read/,
    );
    expect(w.calls.filter((c) => /Role/.test(c))).toEqual([]);
  });

  it("a read error on one role is an error for that record only", async () => {
    const w = world([
      rec("rec1", approved("AGENTCORE_RUNTIME", RUNTIME)),
      rec("rec2", approved("LAMBDA_INVOKE", FUNCTION)),
    ]);
    const send = w.deps.iam.send;
    let first = true;
    w.deps.iam.send = async (cmd: unknown) => {
      if (cmd instanceof GetRoleCommand && first) {
        first = false;
        throw Object.assign(new Error("throttled"), { name: "Throttling" });
      }
      return send(cmd);
    };

    const summary = await runMint(args(), w.deps);

    expect(summary.errors).toBe(1);
    expect(summary.wouldCreate).toBe(1);
  });
});

describe("runMint — registry throttling (CIT-824)", () => {
  const three = () => [
    rec("rec1", approved("AGENTCORE_RUNTIME", RUNTIME)),
    rec("rec2", approved("LAMBDA_INVOKE", FUNCTION)),
    rec("rec3", approved("BEDROCK_AGENT", "AGENT12345/ALIAS67890")),
  ];

  it("reads the detail of each record one at a time, so concurrent reads are never throttled", async () => {
    const w = world(three(), {}, { throttleConcurrent: true });

    const summary = await runMint(args(), w.deps);

    expect(w.maxInFlight()).toBe(1);
    expect(summary).toMatchObject({ scanned: 3, wouldCreate: 3, errors: 0 });
  });

  it("retries a throttled detail read and still completes", async () => {
    const w = world(three(), {}, { throttleFirst: { rec1: 2, rec3: 1 } });

    const summary = await runMint(args(), w.deps);

    expect(summary).toMatchObject({ scanned: 3, wouldCreate: 3 });
  });

  it("a record that stays throttled makes the listing incomplete: exit path is the throw, nothing is written", async () => {
    const w = world(three(), {}, { throttleFirst: { rec2: 99 } });

    await expect(runMint(args({ apply: true }), w.deps)).rejects.toThrow(
      /incomplete/,
    );

    expect(w.ensure).toEqual([]);
    expect(w.calls).not.toContain("GetRole");
  });

  it("--record-id with a throttled other record still reads every record before it acts", async () => {
    const w = world(three(), {}, { throttleFirst: { rec1: 1 } });
    const summary = await runMint(
      args({ apply: true, recordId: "rec2" }),
      w.deps,
    );
    expect(summary.created).toBe(1);
    expect(w.ensure.map((c) => c.resourceId)).toEqual(["rec2"]);
  });

  it("a record the reader files as a tool but the server stamped as an agent is still scanned", async () => {
    const r = rec("rec1", approved("AGENTCORE_RUNTIME", RUNTIME));
    // No manifest: the reader's shape check says tool; the stamp says agent.
    const w = world([r]);
    const summary = await runMint(args(), w.deps);
    expect(summary).toMatchObject({ scanned: 1, wouldCreate: 1 });
  });

  it("a record stamped as a tool is not scanned, whatever its descriptor holds", async () => {
    const r = rec("rec1", approved("AGENTCORE_RUNTIME", RUNTIME));
    r.customDescriptorContent = JSON.stringify({
      ...JSON.parse(r.customDescriptorContent),
      citadelKind: "tool",
    });
    const w = world([r]);
    const summary = await runMint(args({ apply: true }), w.deps);
    expect(summary.scanned).toBe(0);
    expect(w.ensure).toEqual([]);
  });

  it("a descriptor that is not JSON counts as not read and stops the run", async () => {
    const r = rec("rec1", approved("AGENTCORE_RUNTIME", RUNTIME));
    r.customDescriptorContent = "{not json";
    const w = world([r]);
    await expect(runMint(args({ apply: true }), w.deps)).rejects.toThrow(
      /1 record\(s\) not read/,
    );
    expect(w.calls).not.toContain("GetRole");
  });
});
