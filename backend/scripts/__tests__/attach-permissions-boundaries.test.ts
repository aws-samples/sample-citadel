/**
 * Tests for attach-permissions-boundaries.ts (CIT-557): lists the existing
 * citadel-agent-*, citadel-ds-*, citadel-int-* and citadel-imp-* roles that lack their
 * family's permissions boundary, and attaches it with --apply.
 *
 * A stateful fake IAM client stands in for the account: it holds roles, their
 * boundaries and inline policies, answers the list/read commands the script
 * sends and records every write.
 */
import { spawnSync } from "child_process";
import * as path from "path";
import {
  parseArgs,
  runAttach,
  runCli,
  formatReport,
  formatCheckLine,
  exitCodeFor,
  BoundaryPoliciesMissingError,
  EXIT_BOUNDARY_POLICIES_MISSING,
  type AttachDeps,
} from "../attach-permissions-boundaries";
import { boundaryPolicyArn } from "../../src/utils/permissions-boundary";

const ACCOUNT = "123456789012";
const ENV = "dev";
const AGENT_BOUNDARY = boundaryPolicyArn("agent", ACCOUNT, ENV);
const DS_BOUNDARY = boundaryPolicyArn("datastore", ACCOUNT, ENV);
const INT_BOUNDARY = boundaryPolicyArn("integration", ACCOUNT, ENV);
const IMP_BOUNDARY = boundaryPolicyArn("import", ACCOUNT, ENV);

interface FakeRole {
  boundary?: string;
  policy?: Array<{
    Effect: string;
    Action: string | string[];
    Resource: string | string[];
  }>;
}

function notFound(): Error {
  const err = new Error("NoSuchEntity");
  err.name = "NoSuchEntityException";
  return err;
}

function createFakeIam(
  roles: Record<string, FakeRole>,
  opts: { policies?: string[]; pageSize?: number; failPut?: string[] } = {},
) {
  const existing = new Set(
    opts.policies ?? [AGENT_BOUNDARY, DS_BOUNDARY, INT_BOUNDARY, IMP_BOUNDARY],
  );
  const state = new Map(Object.entries(roles));
  const writes: Array<{ roleName: string; boundary: string }> = [];
  const pageSize = opts.pageSize ?? 100;

  const send = async (command: {
    constructor: { name: string };
    input: Record<string, unknown>;
  }) => {
    const input = command.input;
    switch (command.constructor.name) {
      case "GetPolicyCommand": {
        if (!existing.has(input.PolicyArn as string)) throw notFound();
        return { Policy: { Arn: input.PolicyArn } };
      }
      case "ListRolesCommand": {
        const names = [...state.keys()];
        const start = input.Marker ? Number(input.Marker) : 0;
        const page = names.slice(start, start + pageSize);
        const next = start + pageSize;
        return {
          Roles: page.map((RoleName) => ({ RoleName })),
          IsTruncated: next < names.length,
          Marker: next < names.length ? String(next) : undefined,
        };
      }
      case "GetRoleCommand": {
        const role = state.get(input.RoleName as string);
        if (!role) throw notFound();
        return {
          Role: {
            RoleName: input.RoleName,
            ...(role.boundary
              ? {
                  PermissionsBoundary: {
                    PermissionsBoundaryArn: role.boundary,
                  },
                }
              : {}),
          },
        };
      }
      case "GetRolePolicyCommand": {
        const role = state.get(input.RoleName as string);
        if (!role?.policy) throw notFound();
        return {
          PolicyName: input.PolicyName,
          PolicyDocument: encodeURIComponent(
            JSON.stringify({ Version: "2012-10-17", Statement: role.policy }),
          ),
        };
      }
      case "PutRolePermissionsBoundaryCommand": {
        const roleName = input.RoleName as string;
        if (opts.failPut?.includes(roleName)) {
          const err = new Error("denied");
          err.name = "AccessDenied";
          throw err;
        }
        state.get(roleName)!.boundary = input.PermissionsBoundary as string;
        writes.push({
          roleName,
          boundary: input.PermissionsBoundary as string,
        });
        return {};
      }
      default:
        throw new Error(`Unexpected IAM command: ${command.constructor.name}`);
    }
  };
  return { send, state, writes };
}

function deps(fake: ReturnType<typeof createFakeIam>): AttachDeps {
  return {
    iam: fake as unknown as AttachDeps["iam"],
    accountId: ACCOUNT,
    region: "us-west-2",
    log: () => {},
  };
}

const dsPolicy: FakeRole["policy"] = [
  {
    Effect: "Allow",
    Action: ["dynamodb:GetItem"],
    Resource: [`arn:aws:dynamodb:us-west-2:${ACCOUNT}:table/t1`],
  },
];

describe("parseArgs", () => {
  test("--environment is required", () => {
    const exit = jest.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("exit");
    }) as never);
    const err = jest.spyOn(console, "error").mockImplementation(() => {});
    expect(() => parseArgs([])).toThrow("exit");
    expect(err.mock.calls.join("\n")).toMatch(/--environment is required/);
    exit.mockRestore();
    err.mockRestore();
  });

  test("dry-run is the default; --apply turns writes on", () => {
    expect(parseArgs(["--environment", "dev"])).toEqual({
      environment: "dev",
      apply: false,
      check: false,
      roleName: undefined,
    });
    expect(parseArgs(["--environment", "dev", "--apply"]).apply).toBe(true);
  });

  test("--dry-run is accepted and wins over nothing; --role-name selects a canary", () => {
    expect(
      parseArgs([
        "--environment",
        "prod",
        "--dry-run",
        "--role-name",
        "citadel-ds-x",
      ]),
    ).toEqual({
      environment: "prod",
      apply: false,
      check: false,
      roleName: "citadel-ds-x",
    });
  });

  test("--check selects the read-only preflight and leaves apply off", () => {
    expect(parseArgs(["--environment", "dev", "--check"])).toEqual({
      environment: "dev",
      apply: false,
      check: true,
      roleName: undefined,
    });
  });

  test("--check together with --apply is refused", () => {
    const exit = jest.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("exit");
    }) as never);
    const err = jest.spyOn(console, "error").mockImplementation(() => {});
    expect(() =>
      parseArgs(["--environment", "dev", "--check", "--apply"]),
    ).toThrow("exit");
    expect(exit).toHaveBeenCalledWith(1);
    expect(err.mock.calls.join("\n")).toMatch(
      /cannot be combined with --apply/,
    );
    exit.mockRestore();
    err.mockRestore();
  });

  test("--apply followed by --check is refused too (order does not matter)", () => {
    const exit = jest.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("exit");
    }) as never);
    const err = jest.spyOn(console, "error").mockImplementation(() => {});
    expect(() =>
      parseArgs(["--environment", "dev", "--apply", "--check"]),
    ).toThrow("exit");
    exit.mockRestore();
    err.mockRestore();
  });

  test("an unknown flag exits", () => {
    const exit = jest.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("exit");
    }) as never);
    const err = jest.spyOn(console, "error").mockImplementation(() => {});
    expect(() => parseArgs(["--environment", "dev", "--force"])).toThrow(
      "exit",
    );
    exit.mockRestore();
    err.mockRestore();
  });
});

describe("runAttach", () => {
  test("dry run lists the roles that lack their boundary and writes nothing", async () => {
    const fake = createFakeIam({
      "citadel-agent-a1": {},
      "citadel-ds-d1": { policy: dsPolicy },
      "citadel-int-i1": {},
      "citadel-imp-m1": {},
    });
    const summary = await runAttach(
      { environment: ENV, apply: false },
      deps(fake),
    );

    expect(fake.writes).toEqual([]);
    expect(summary.roles.map((r) => [r.roleName, r.status]).sort()).toEqual([
      ["citadel-agent-a1", "would-attach"],
      ["citadel-ds-d1", "would-attach"],
      ["citadel-imp-m1", "would-attach"],
      ["citadel-int-i1", "would-attach"],
    ]);
    expect(summary.errors).toBe(0);
  });

  test("--apply attaches each family's own boundary", async () => {
    const fake = createFakeIam({
      "citadel-agent-a1": {},
      "citadel-ds-d1": {},
      "citadel-ds-kb-svc-k1": {},
      "citadel-int-i1": {},
      "citadel-imp-m1": {},
    });
    const summary = await runAttach(
      { environment: ENV, apply: true },
      deps(fake),
    );

    expect(
      fake.writes.sort((a, b) => a.roleName.localeCompare(b.roleName)),
    ).toEqual([
      { roleName: "citadel-agent-a1", boundary: AGENT_BOUNDARY },
      { roleName: "citadel-ds-d1", boundary: DS_BOUNDARY },
      { roleName: "citadel-ds-kb-svc-k1", boundary: DS_BOUNDARY },
      { roleName: "citadel-imp-m1", boundary: IMP_BOUNDARY },
      { roleName: "citadel-int-i1", boundary: INT_BOUNDARY },
    ]);
    expect(summary.roles.every((r) => r.status === "attached")).toBe(true);
  });

  test("a second apply finds nothing to change", async () => {
    const fake = createFakeIam({ "citadel-agent-a1": {}, "citadel-ds-d1": {} });
    await runAttach({ environment: ENV, apply: true }, deps(fake));
    fake.writes.length = 0;

    const second = await runAttach(
      { environment: ENV, apply: true },
      deps(fake),
    );
    expect(fake.writes).toEqual([]);
    expect(second.roles.every((r) => r.status === "already-attached")).toBe(
      true,
    );
  });

  test("a role with a different boundary is a conflict and is never overwritten", async () => {
    const other = `arn:aws:iam::${ACCOUNT}:policy/some-other-boundary`;
    const fake = createFakeIam({ "citadel-agent-a1": { boundary: other } });
    const summary = await runAttach(
      { environment: ENV, apply: true },
      deps(fake),
    );

    expect(fake.writes).toEqual([]);
    expect(fake.state.get("citadel-agent-a1")!.boundary).toBe(other);
    expect(summary.roles[0].status).toBe("conflict");
    expect(summary.conflicts).toBe(1);
  });

  test("a role holding another family's boundary is a conflict", async () => {
    const fake = createFakeIam({
      "citadel-ds-d1": { boundary: AGENT_BOUNDARY },
    });
    const summary = await runAttach(
      { environment: ENV, apply: true },
      deps(fake),
    );
    expect(summary.roles[0].status).toBe("conflict");
    expect(fake.writes).toEqual([]);
  });

  test("roles outside the four families are left alone; eval roles are reported", async () => {
    const fake = createFakeIam({
      "citadel-eval-run1": {},
      "citadel-backend-dev-ServiceRole": {},
      "other-role": {},
      "citadel-agent-a1": {},
    });
    const summary = await runAttach(
      { environment: ENV, apply: true },
      deps(fake),
    );

    expect(fake.writes.map((w) => w.roleName)).toEqual(["citadel-agent-a1"]);
    expect(summary.roles.map((r) => r.roleName)).toEqual(["citadel-agent-a1"]);
    expect(summary.evalRolesLeftAlone).toEqual(["citadel-eval-run1"]);
  });

  test("a name that only starts like a prefix is not a family role", async () => {
    const fake = createFakeIam({ "citadel-agentx": {}, "citadel-dsx": {} });
    const summary = await runAttach(
      { environment: ENV, apply: true },
      deps(fake),
    );
    expect(summary.roles).toEqual([]);
  });

  test("reads every page of ListRoles", async () => {
    const roles: Record<string, FakeRole> = {};
    for (let i = 0; i < 7; i++) roles[`citadel-agent-a${i}`] = {};
    const fake = createFakeIam(roles, { pageSize: 3 });
    const summary = await runAttach(
      { environment: ENV, apply: true },
      deps(fake),
    );
    expect(summary.roles).toHaveLength(7);
    expect(fake.writes).toHaveLength(7);
  });

  test("--role-name limits the run to one role (canary)", async () => {
    const fake = createFakeIam({
      "citadel-agent-a1": {},
      "citadel-agent-a2": {},
    });
    const summary = await runAttach(
      { environment: ENV, apply: true, roleName: "citadel-agent-a2" },
      deps(fake),
    );
    expect(fake.writes.map((w) => w.roleName)).toEqual(["citadel-agent-a2"]);
    expect(summary.roles).toHaveLength(1);
  });

  test("a failed attach is recorded and the run goes on to the next role", async () => {
    const fake = createFakeIam(
      { "citadel-agent-a1": {}, "citadel-agent-a2": {} },
      { failPut: ["citadel-agent-a1"] },
    );
    const summary = await runAttach(
      { environment: ENV, apply: true },
      deps(fake),
    );
    const byName = Object.fromEntries(
      summary.roles.map((r) => [r.roleName, r.status]),
    );
    expect(byName).toEqual({
      "citadel-agent-a1": "error",
      "citadel-agent-a2": "attached",
    });
    expect(summary.errors).toBe(1);
  });

  test("stops before reading any role when a boundary policy is not deployed", async () => {
    const fake = createFakeIam(
      { "citadel-agent-a1": {} },
      { policies: [AGENT_BOUNDARY, INT_BOUNDARY] },
    );
    await expect(
      runAttach({ environment: ENV, apply: true }, deps(fake)),
    ).rejects.toThrow(
      /citadel-boundary-ds-dev.*Deploy the citadel-backend-dev stack/s,
    );
    expect(fake.writes).toEqual([]);
  });

  test("reports the permissions a boundary will cut from a legacy wildcard role", async () => {
    const fake = createFakeIam({
      "citadel-ds-legacy": {
        policy: [
          { Effect: "Allow", Action: ["dynamodb:DeleteTable"], Resource: "*" },
          ...dsPolicy!,
        ],
      },
    });
    const summary = await runAttach(
      { environment: ENV, apply: false },
      deps(fake),
    );
    expect(summary.roles[0].cut).toEqual(["dynamodb:DeleteTable on *"]);
    expect(formatReport(summary, false)).toMatch(
      /citadel-ds-legacy[\s\S]*dynamodb:DeleteTable on \*/,
    );
  });

  test("a role with no inline policy has nothing to cut", async () => {
    const fake = createFakeIam({ "citadel-agent-a1": {} });
    const summary = await runAttach(
      { environment: ENV, apply: false },
      deps(fake),
    );
    expect(summary.roles[0].cut).toEqual([]);
  });
});

describe("formatReport", () => {
  test("a dry run says what --apply would do, and an apply says what it did", async () => {
    const fake = createFakeIam({ "citadel-agent-a1": {} });
    const dry = await runAttach({ environment: ENV, apply: false }, deps(fake));
    expect(formatReport(dry, false)).toMatch(/DRY RUN/);
    expect(formatReport(dry, false)).toMatch(/--apply/);

    const applied = await runAttach(
      { environment: ENV, apply: true },
      deps(fake),
    );
    expect(formatReport(applied, true)).not.toMatch(/DRY RUN/);
  });
});

describe("--check exit codes (CIT-612)", () => {
  const checkArgs = { environment: ENV, apply: false, check: true } as const;

  function capture() {
    const lines: string[] = [];
    return { lines, log: (line: string) => lines.push(line) };
  }

  test("exit 0 when every minted role carries its family boundary", async () => {
    const fake = createFakeIam({
      "citadel-agent-a1": { boundary: AGENT_BOUNDARY },
      "citadel-ds-d1": { boundary: DS_BOUNDARY },
      "citadel-int-i1": { boundary: INT_BOUNDARY },
    });
    const out = capture();
    const code = await runCli(
      { ...checkArgs, roleName: undefined },
      { ...deps(fake), log: out.log },
    );
    expect(code).toBe(0);
    expect(out.lines.at(-1)).toBe(
      "BOUNDARY_CHECK attached=3 missing=0 conflicts=0 errors=0",
    );
    expect(fake.writes).toEqual([]);
  });

  test("exit 1 when a role lacks its boundary, and nothing is written", async () => {
    const fake = createFakeIam({
      "citadel-agent-a1": { boundary: AGENT_BOUNDARY },
      "citadel-ds-d1": {},
    });
    const out = capture();
    const code = await runCli(
      { ...checkArgs, roleName: undefined },
      { ...deps(fake), log: out.log },
    );
    expect(code).toBe(1);
    expect(out.lines.at(-1)).toBe(
      "BOUNDARY_CHECK attached=1 missing=1 conflicts=0 errors=0",
    );
    expect(out.lines.join("\n")).toMatch(/citadel-ds-d1/);
    expect(fake.writes).toEqual([]);
    expect(fake.state.get("citadel-ds-d1")!.boundary).toBeUndefined();
  });

  test("exit 1 on a conflict (a role holds another boundary)", async () => {
    const fake = createFakeIam({
      "citadel-agent-a1": {
        boundary: "arn:aws:iam::123456789012:policy/other",
      },
    });
    const out = capture();
    const code = await runCli(
      { ...checkArgs, roleName: undefined },
      { ...deps(fake), log: out.log },
    );
    expect(code).toBe(1);
    expect(out.lines.at(-1)).toBe(
      "BOUNDARY_CHECK attached=0 missing=0 conflicts=1 errors=0",
    );
  });

  test("exit 1 on a per-role error", async () => {
    const fake = createFakeIam({ "citadel-agent-a1": {} });
    const original = fake.send;
    const failing = {
      ...fake,
      send: async (command: {
        constructor: { name: string };
        input: Record<string, unknown>;
      }) => {
        if (command.constructor.name === "GetRoleCommand") {
          throw new Error("throttled");
        }
        return original(command);
      },
    };
    const out = capture();
    const code = await runCli(
      { ...checkArgs, roleName: undefined },
      { ...deps(failing as unknown as typeof fake), log: out.log },
    );
    expect(code).toBe(1);
    expect(out.lines.at(-1)).toBe(
      "BOUNDARY_CHECK attached=0 missing=0 conflicts=0 errors=1",
    );
  });

  test("exit 3 with the rollout hint when the boundary policies do not exist yet", async () => {
    const fake = createFakeIam({ "citadel-agent-a1": {} }, { policies: [] });
    const out = capture();
    const code = await runCli(
      { ...checkArgs, roleName: undefined },
      { ...deps(fake), log: out.log },
    );
    expect(code).toBe(EXIT_BOUNDARY_POLICIES_MISSING);
    expect(code).toBe(3);
    expect(out.lines.join("\n")).toMatch(
      /Deploy the citadel-backend-dev stack first/,
    );
  });

  test("without --check the missing-policy error still throws (unchanged)", async () => {
    const fake = createFakeIam({}, { policies: [] });
    await expect(
      runCli(
        { environment: ENV, apply: false, check: false, roleName: undefined },
        deps(fake),
      ),
    ).rejects.toBeInstanceOf(BoundaryPoliciesMissingError);
  });

  test("a dry run without --check still exits 0 when roles lack a boundary", async () => {
    const fake = createFakeIam({ "citadel-agent-a1": {} });
    const code = await runCli(
      { environment: ENV, apply: false, check: false, roleName: undefined },
      deps(fake),
    );
    expect(code).toBe(0);
  });

  test("the BOUNDARY_CHECK line is printed only under --check", async () => {
    const fake = createFakeIam({ "citadel-agent-a1": {} });
    const out = capture();
    await runCli(
      { environment: ENV, apply: false, check: false, roleName: undefined },
      { ...deps(fake), log: out.log },
    );
    expect(out.lines.join("\n")).not.toMatch(/BOUNDARY_CHECK/);
  });

  test("exitCodeFor and formatCheckLine agree on a hand-built summary", () => {
    const summary = {
      roles: [],
      attached: 0,
      wouldAttach: 2,
      alreadyAttached: 5,
      conflicts: 0,
      errors: 0,
      evalRolesLeftAlone: [],
    };
    expect(exitCodeFor(summary, true)).toBe(1);
    expect(exitCodeFor(summary, false)).toBe(0);
    expect(formatCheckLine(summary)).toBe(
      "BOUNDARY_CHECK attached=5 missing=2 conflicts=0 errors=0",
    );
  });
});

describe("entrypoint", () => {
  test("runs as a CLI under ts-node and refuses to run without --environment", () => {
    const result = spawnSync(
      "npx",
      [
        "ts-node",
        "--project",
        "tsconfig.scripts.json",
        "scripts/attach-permissions-boundaries.ts",
      ],
      {
        cwd: path.resolve(__dirname, "..", ".."),
        env: { ...process.env, AWS_REGION: "us-west-2" },
        encoding: "utf8",
        timeout: 60000,
      },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/--environment is required/);
  }, 90000);
});
