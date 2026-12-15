/**
 * Tests for backfill-datastore-read-twins.ts (CIT-787 part 2).
 *
 * The script makes the read-only twin role of each CONNECTED S3 data store
 * that has none, and changes nothing else. Every client is a fake over a
 * stateful account: no test makes an AWS call, and the script is never run
 * against a real account from here.
 */
import {
  GetRoleCommand,
  GetRolePolicyCommand,
  ListRolesCommand,
} from "@aws-sdk/client-iam";
import { ScanCommand } from "@aws-sdk/lib-dynamodb";
import {
  parseArgs,
  runBackfill,
  type BackfillArgs,
} from "../backfill-datastore-read-twins";

const ACCOUNT = "123456789012";
const RESOLVER = `arn:aws:iam::${ACCOUNT}:role/ResolverRole`;
const BROKER = `arn:aws:iam::${ACCOUNT}:role/BrokerRole`;
const ID_A = "0b6f3c1e-8f0e-4a39-9d52-3c1f6a7b9d10";
const ID_B = "7c2d4e90-1b3a-4c5d-8e6f-0a1b2c3d4e5f";
const ID_X = "11111111-2222-3333-4444-555555555555";

interface Row {
  dataStoreId: string;
  orgId: string;
  type: string;
  status: string;
  config: string | Record<string, unknown>;
}
const row = (id: string, bucket: unknown, over: Partial<Row> = {}): Row => ({
  dataStoreId: id,
  orgId: "org-a",
  type: "S3",
  status: "CONNECTED",
  config: JSON.stringify({ bucketName: bucket }),
  ...over,
});

interface FakeRole {
  trust: string[];
  policyResources: string[];
}

function policyDoc(bucket: string) {
  return {
    Version: "2012-10-17",
    Statement: [
      {
        Effect: "Allow",
        Action: ["s3:GetObject"],
        Resource: [`arn:aws:s3:::${bucket}/*`],
      },
    ],
  };
}

function world(rows: Row[], roles: Record<string, FakeRole> = {}) {
  const state = new Map(Object.entries(roles));
  const calls: string[] = [];
  const ensure: unknown[][] = [];
  const noSuch = () =>
    Object.assign(new Error("no such role"), { name: "NoSuchEntityException" });

  const ddb = {
    send: async (cmd: unknown) => {
      if (!(cmd instanceof ScanCommand)) throw new Error("unexpected ddb call");
      calls.push("Scan");
      const input = cmd.input;
      const values = input.ExpressionAttributeValues ?? {};
      const out = rows.filter(
        (r) =>
          r.type === values[":s3"] &&
          r.status === values[":connected"] &&
          (values[":id"] === undefined || r.dataStoreId === values[":id"]),
      );
      return { Items: out };
    },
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
        return {
          PolicyDocument: encodeURIComponent(
            JSON.stringify({
              Version: "2012-10-17",
              Statement: [
                {
                  Effect: "Allow",
                  Action: ["s3:GetObject"],
                  Resource: r.policyResources,
                },
              ],
            }),
          ),
        };
      }
      if (cmd instanceof ListRolesCommand) {
        calls.push("ListRoles");
        return {
          Roles: [...state.keys(), "citadel-ds-" + ID_A, "citadel-agent-x"].map(
            (RoleName) => ({ RoleName }),
          ),
          IsTruncated: false,
        };
      }
      throw new Error(
        `unexpected iam call ${(cmd as object).constructor.name}`,
      );
    },
  };
  const pm = {
    ensureRole: async (...args: unknown[]) => {
      calls.push("ensureRole");
      ensure.push(args);
      const [resourceId, policies, , , , extra, , , options] = args as [
        string,
        { resources: string[] }[],
        string,
        string,
        unknown,
        string[],
        unknown,
        unknown,
        { trustedCallerRoleArn: string },
      ];
      const name = `citadel-ds-${resourceId}`;
      const existing = state.get(name);
      state.set(name, {
        trust: existing?.trust ?? [options.trustedCallerRoleArn, ...extra],
        policyResources: policies.flatMap((p) => p.resources),
      });
    },
  };
  return { ddb, iam, pm, state, calls, ensure };
}

const args = (over: Partial<BackfillArgs> = {}): BackfillArgs => ({
  table: "citadel-datastores-test",
  resolverRoleArn: RESOLVER,
  brokerRoleArn: BROKER,
  dataStoreId: undefined,
  apply: false,
  ...over,
});
const deps = (w: ReturnType<typeof world>) => ({
  ddb: w.ddb as never,
  iam: w.iam as never,
  pm: w.pm as never,
  accountId: ACCOUNT,
});

let logSpy: jest.SpyInstance;
beforeEach(() => {
  logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe("parseArgs", () => {
  const ok = [
    "--table",
    "t",
    "--resolver-role-arn",
    RESOLVER,
    "--broker-role-arn",
    BROKER,
  ];

  test("is a dry run unless --apply is given", () => {
    expect(parseArgs(ok)).toEqual({
      table: "t",
      resolverRoleArn: RESOLVER,
      brokerRoleArn: BROKER,
      dataStoreId: undefined,
      apply: false,
    });
    expect(parseArgs([...ok, "--apply"]).apply).toBe(true);
    expect(parseArgs([...ok, "--dry-run"]).apply).toBe(false);
  });

  test("takes one data store for a canary run", () => {
    expect(parseArgs([...ok, "--data-store-id", ID_A]).dataStoreId).toBe(ID_A);
  });

  test.each([
    [
      "no table",
      ["--resolver-role-arn", RESOLVER, "--broker-role-arn", BROKER],
    ],
    ["no resolver role", ["--table", "t", "--broker-role-arn", BROKER]],
    ["no broker role", ["--table", "t", "--resolver-role-arn", RESOLVER]],
    ["a flag it does not know", [...ok, "--force"]],
    [
      "a role that is not a role ARN",
      [
        "--table",
        "t",
        "--resolver-role-arn",
        "arn:aws:iam::123456789012:user/me",
        "--broker-role-arn",
        BROKER,
      ],
    ],
    [
      "a broker role that is a citadel-agent role",
      [
        "--table",
        "t",
        "--resolver-role-arn",
        RESOLVER,
        "--broker-role-arn",
        `arn:aws:iam::${ACCOUNT}:role/citadel-agent-x`,
      ],
    ],
    ["an unsafe data store id", [...ok, "--data-store-id", "../x"]],
  ])("refuses %s", (_why, argv) => {
    expect(() => parseArgs(argv)).toThrow();
  });
});

describe("a dry run", () => {
  test("reports what it would make and writes nothing", async () => {
    const w = world([row(ID_A, "citadel-docs-a"), row(ID_B, "citadel-docs-b")]);
    const s = await runBackfill(args(), deps(w));
    expect(s).toMatchObject({ scanned: 2, wouldCreate: 2, created: 0 });
    expect(w.ensure).toHaveLength(0);
    expect(w.calls).not.toContain("ensureRole");
    expect(w.state.size).toBe(0);
    expect(logSpy.mock.calls.flat().join("\n")).toContain("DRY RUN");
  });
});

describe("--apply", () => {
  test("creates a twin for a store that has none: one-bucket GetObject, trust is the resolver role and the broker role, never the operator", async () => {
    const w = world([row(ID_A, "Citadel-Docs-A")]);
    const s = await runBackfill(args({ apply: true }), deps(w));
    expect(s).toMatchObject({ scanned: 1, created: 1, errors: 0 });
    expect(w.ensure).toHaveLength(1);
    const [id, policies, account, scope, cross, extra, ext, tags, options] =
      w.ensure[0];
    expect(id).toBe(`ro-${ID_A}`);
    expect(policies).toEqual([
      {
        actions: ["s3:GetObject"],
        resources: ["arn:aws:s3:::citadel-docs-a/*"],
      },
    ]);
    expect([account, scope, cross, ext]).toEqual([
      ACCOUNT,
      "datastore",
      undefined,
      undefined,
    ]);
    expect(extra).toEqual([BROKER]);
    expect(options).toEqual({ trustedCallerRoleArn: RESOLVER });
    expect(tags).toEqual(
      expect.objectContaining({
        orgId: "org-a",
        agentId: ID_A,
        tags: expect.objectContaining({ "citadel:read-twin": "true" }),
      }),
    );
  });

  test("a second run changes nothing", async () => {
    const w = world([row(ID_A, "citadel-docs-a")]);
    await runBackfill(args({ apply: true }), deps(w));
    w.ensure.length = 0;
    const s = await runBackfill(args({ apply: true }), deps(w));
    expect(s).toMatchObject({
      scanned: 1,
      created: 0,
      updated: 0,
      unchanged: 1,
    });
    expect(w.ensure).toHaveLength(0);
  });

  test("a twin that names another bucket gets its policy corrected, and its trust is left as it is", async () => {
    const w = world([row(ID_A, "citadel-docs-a")], {
      [`citadel-ds-ro-${ID_A}`]: {
        trust: [RESOLVER, BROKER],
        policyResources: ["arn:aws:s3:::citadel-old/*"],
      },
    });
    const s = await runBackfill(args({ apply: true }), deps(w));
    expect(s).toMatchObject({ updated: 1, created: 0, trustDiffers: 0 });
    expect(w.state.get(`citadel-ds-ro-${ID_A}`)?.policyResources).toEqual([
      "arn:aws:s3:::citadel-docs-a/*",
    ]);
    expect(w.state.get(`citadel-ds-ro-${ID_A}`)?.trust).toEqual([
      RESOLVER,
      BROKER,
    ]);
  });

  test("a twin whose trust is not the expected pair is reported, never changed", async () => {
    const other = `arn:aws:iam::${ACCOUNT}:role/Stale`;
    const w = world([row(ID_A, "citadel-docs-a")], {
      [`citadel-ds-ro-${ID_A}`]: {
        trust: [RESOLVER, other],
        policyResources: ["arn:aws:s3:::citadel-docs-a/*"],
      },
    });
    const s = await runBackfill(args({ apply: true }), deps(w));
    expect(s).toMatchObject({ trustDiffers: 1, created: 0, updated: 0 });
    expect(w.ensure).toHaveLength(0);
    expect(w.state.get(`citadel-ds-ro-${ID_A}`)?.trust).toEqual([
      RESOLVER,
      other,
    ]);
  });

  test("makes nothing for a store with a customer-account role, a bad bucket or an unreadable config", async () => {
    const w = world([
      row(ID_A, "citadel-docs-a", {
        config: JSON.stringify({
          bucketName: "citadel-docs-a",
          crossAccountRoleArn: "arn:aws:iam::999988887777:role/c",
        }),
      }),
      row(ID_B, "docs-*"),
      row(ID_X, "x", { config: "{not json" }),
    ]);
    const s = await runBackfill(args({ apply: true }), deps(w));
    expect(s).toMatchObject({ scanned: 3, skipped: 3, created: 0 });
    expect(w.ensure).toHaveLength(0);
  });

  test("a store whose twin fails is counted as an error and the others are still done", async () => {
    const w = world([row(ID_A, "citadel-docs-a"), row(ID_B, "citadel-docs-b")]);
    const real = w.pm.ensureRole;
    w.pm.ensureRole = async (...a: unknown[]) => {
      if (a[0] === `ro-${ID_A}`) throw new Error("iam down");
      return real(...a);
    };
    const s = await runBackfill(args({ apply: true }), deps(w));
    expect(s).toMatchObject({ created: 1, errors: 1 });
    expect(w.state.has(`citadel-ds-ro-${ID_B}`)).toBe(true);
  });
});

describe("--data-store-id (canary)", () => {
  test("acts on that store only, and does not look for orphans", async () => {
    const w = world([row(ID_A, "citadel-docs-a"), row(ID_B, "citadel-docs-b")]);
    const s = await runBackfill(
      args({ apply: true, dataStoreId: ID_B }),
      deps(w),
    );
    expect(s).toMatchObject({ scanned: 1, created: 1 });
    expect([...w.state.keys()]).toEqual([`citadel-ds-ro-${ID_B}`]);
    expect(w.calls).not.toContain("ListRoles");
  });

  test("a store that is not a connected S3 store is not made a twin", async () => {
    const w = world([row(ID_A, "citadel-docs-a", { status: "DISCONNECTED" })]);
    const s = await runBackfill(
      args({ apply: true, dataStoreId: ID_A }),
      deps(w),
    );
    expect(s).toMatchObject({ scanned: 0, created: 0 });
    expect(w.ensure).toHaveLength(0);
  });
});

describe("orphans", () => {
  test("a twin role with no connected S3 store is listed and never deleted", async () => {
    const w = world([row(ID_A, "citadel-docs-a")], {
      [`citadel-ds-ro-${ID_X}`]: {
        trust: [RESOLVER, BROKER],
        policyResources: ["arn:aws:s3:::citadel-gone/*"],
      },
    });
    const s = await runBackfill(args({ apply: true }), deps(w));
    expect(s.orphans).toEqual([`citadel-ds-ro-${ID_X}`]);
    expect(w.state.has(`citadel-ds-ro-${ID_X}`)).toBe(true);
    expect(logSpy.mock.calls.flat().join("\n")).toContain(ID_X);
  });

  test("roles that are not twins are not listed", async () => {
    const w = world([row(ID_A, "citadel-docs-a")]);
    const s = await runBackfill(args({ apply: true }), deps(w));
    expect(s.orphans).toEqual([]);
  });
});
