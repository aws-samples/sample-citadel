/**
 * Read-only scan for stored cross-account allowlist account entries (CIT-651).
 * The account-level allowlist exempts nothing once the role-ARN allowlist is
 * deployed. The scan lists, per organisation, the stored account entries and
 * the cross-account role ARNs the organisation's data stores and imported
 * agents use in those accounts, so an administrator can register them.
 * These tests use stubs only: nothing here talks to AWS.
 */
import * as fs from "fs";
import * as path from "path";
import {
  buildReport,
  parseArgs,
  runScanTrustedAccountEntries,
  type AgentRow,
  type DataStoreRow,
  type OrganisationRow,
} from "../scan-trusted-account-entries";

const ACCOUNT_A = "222222222222";
const ACCOUNT_B = "444455556666";
const ROLE_A1 = `arn:aws:iam::${ACCOUNT_A}:role/citadel-access`;
const ROLE_A2 = `arn:aws:iam::${ACCOUNT_A}:role/citadel-analysis`;
const ROLE_B1 = `arn:aws:iam::${ACCOUNT_B}:role/team/citadel-access`;
const ROLE_OTHER = `arn:aws:iam::999999999999:role/unlisted-account`;

function org(
  name: string,
  accounts: string[] | undefined,
  roleArns?: string[],
): OrganisationRow {
  return {
    name,
    ...(accounts ? { trustedCrossAccountIds: accounts } : {}),
    ...(roleArns ? { trustedCrossAccountRoleArns: roleArns } : {}),
  };
}

function store(
  dataStoreId: string,
  orgId: string,
  config: Record<string, unknown> | string,
): DataStoreRow {
  return { dataStoreId, orgId, config };
}

function agent(
  recordId: string,
  orgId: string | undefined,
  invocation: Record<string, unknown> | undefined,
): AgentRow {
  return {
    recordId,
    customDescriptorContent: JSON.stringify({
      citadelKind: "agent",
      ...(orgId === undefined ? {} : { orgId }),
      ...(invocation ? { invocation } : {}),
    }),
  };
}

describe("buildReport", () => {
  it("reports nothing when no organisation holds an account entry", () => {
    const r = buildReport(
      [org("acme", undefined), org("beta", [], [ROLE_A1])],
      [store("ds1", "acme", { crossAccountRoleArn: ROLE_A1 })],
      [],
    );
    expect(r.organisationsScanned).toBe(2);
    expect(r.organisations).toEqual([]);
  });

  it("lists a data store's crossAccountRoleArn and not its analysisRoleArn", () => {
    // The guard decides on a data store's crossAccountRoleArn only. Its
    // analysis role is read inside the inspection and never checked against
    // the allowlist, so registering it would exempt nothing for the store.
    const r = buildReport(
      [org("acme", [ACCOUNT_A])],
      [
        store("ds1", "acme", {
          crossAccountRoleArn: ROLE_A1,
          analysisRoleArn: ROLE_A2,
        }),
      ],
      [],
    );
    expect(r.organisations).toHaveLength(1);
    const o = r.organisations[0];
    expect(o.organisation).toBe("acme");
    expect(o.accountEntries).toEqual([ACCOUNT_A]);
    expect(o.roles.map((x) => x.roleArn)).toEqual([ROLE_A1]);
    expect(o.roles[0].usedBy).toEqual(["data-store:ds1 (crossAccountRoleArn)"]);
    expect(o.roles.map((x) => x.roleArn)).not.toContain(ROLE_A2);
    expect(JSON.stringify(r)).not.toContain("data-store:ds1 (analysisRoleArn)");
    expect(o.accountsWithoutRoles).toEqual([]);
  });

  it("does not count a data store's analysisRoleArn as an unregistrable use", () => {
    const r = buildReport(
      [org("acme", [ACCOUNT_A])],
      [
        store("ds1", "acme", {
          crossAccountRoleArn: ROLE_A1,
          analysisRoleArn: `arn:aws:iam::${ACCOUNT_A}:role/*`,
        }),
      ],
      [],
    );
    expect(r.organisations[0].roles.map((x) => x.roleArn)).toEqual([ROLE_A1]);
    expect(r.organisations[0].unregistrableUses).toBe(0);
  });

  it("keeps an analysis role listed when an imported agent uses it", () => {
    const r = buildReport(
      [org("acme", [ACCOUNT_A])],
      [
        store("ds1", "acme", {
          crossAccountRoleArn: ROLE_A1,
          analysisRoleArn: ROLE_A2,
        }),
      ],
      [agent("rec1", "acme", { roleArn: ROLE_A1, analysisRoleArn: ROLE_A2 })],
    );
    const roles = r.organisations[0].roles;
    expect(roles.map((x) => x.roleArn)).toEqual([ROLE_A1, ROLE_A2]);
    expect(roles[1].usedBy).toEqual([
      "imported-agent:rec1 (invocation.analysisRoleArn)",
    ]);
  });

  it("accepts a data store config stored as a JSON string", () => {
    const r = buildReport(
      [org("acme", [ACCOUNT_A])],
      [store("ds1", "acme", JSON.stringify({ crossAccountRoleArn: ROLE_A1 }))],
      [],
    );
    expect(r.organisations[0].roles.map((x) => x.roleArn)).toEqual([ROLE_A1]);
  });

  it("lists an imported agent's invocation roleArn and analysisRoleArn", () => {
    const r = buildReport(
      [org("acme", [ACCOUNT_A, ACCOUNT_B])],
      [],
      [agent("rec1", "acme", { roleArn: ROLE_B1, analysisRoleArn: ROLE_A2 })],
    );
    const o = r.organisations[0];
    expect(o.roles.map((x) => x.roleArn)).toEqual([ROLE_A2, ROLE_B1]);
    expect(o.roles[1].usedBy).toEqual([
      "imported-agent:rec1 (invocation.roleArn)",
    ]);
  });

  it("lists a role once, with every resource that uses it", () => {
    const r = buildReport(
      [org("acme", [ACCOUNT_A])],
      [
        store("ds1", "acme", { crossAccountRoleArn: ROLE_A1 }),
        store("ds2", "acme", { crossAccountRoleArn: ROLE_A1 }),
      ],
      [agent("rec1", "acme", { roleArn: ROLE_A1 })],
    );
    const roles = r.organisations[0].roles;
    expect(roles).toHaveLength(1);
    expect(roles[0].usedBy).toEqual([
      "data-store:ds1 (crossAccountRoleArn)",
      "data-store:ds2 (crossAccountRoleArn)",
      "imported-agent:rec1 (invocation.roleArn)",
    ]);
  });

  it("ignores roles in accounts the organisation never listed", () => {
    const r = buildReport(
      [org("acme", [ACCOUNT_A])],
      [store("ds1", "acme", { crossAccountRoleArn: ROLE_OTHER })],
      [],
    );
    expect(r.organisations[0].roles).toEqual([]);
    expect(r.organisations[0].accountsWithoutRoles).toEqual([ACCOUNT_A]);
  });

  it("ignores another organisation's data stores and agents", () => {
    const r = buildReport(
      [org("acme", [ACCOUNT_A]), org("beta", undefined)],
      [store("ds1", "beta", { crossAccountRoleArn: ROLE_A1 })],
      [agent("rec1", "beta", { roleArn: ROLE_A2 })],
    );
    expect(r.organisations[0].roles).toEqual([]);
  });

  it("ignores an agent with no invocation block or no organisation", () => {
    const r = buildReport(
      [org("acme", [ACCOUNT_A])],
      [],
      [
        agent("rec1", "acme", undefined),
        agent("rec2", undefined, { roleArn: ROLE_A1 }),
      ],
    );
    expect(r.organisations[0].roles).toEqual([]);
  });

  it("marks a role that is already registered by ARN", () => {
    const r = buildReport(
      [org("acme", [ACCOUNT_A], [ROLE_A1])],
      [
        store("ds1", "acme", { crossAccountRoleArn: ROLE_A1 }),
        store("ds2", "acme", { crossAccountRoleArn: ROLE_A2 }),
      ],
      [],
    );
    const roles = r.organisations[0].roles;
    expect(roles.map((x) => [x.roleArn, x.registered])).toEqual([
      [ROLE_A1, true],
      [ROLE_A2, false],
    ]);
    expect(r.organisations[0].registeredRoleArns).toEqual([ROLE_A1]);
  });

  it("skips and counts a used value that could never be registered (a wildcard, a non-string)", () => {
    const r = buildReport(
      [org("acme", [ACCOUNT_A])],
      [
        store("ds1", "acme", {
          crossAccountRoleArn: `arn:aws:iam::${ACCOUNT_A}:role/*`,
        }),
        store("ds2", "acme", { crossAccountRoleArn: 42 }),
      ],
      [],
    );
    expect(r.organisations[0].roles).toEqual([]);
    expect(r.organisations[0].unregistrableUses).toBe(2);
  });

  it("copes with a malformed config, descriptor and account entry", () => {
    const r = buildReport(
      [org("acme", [ACCOUNT_A, "not-an-account" as string])],
      [store("ds1", "acme", "{not json"), store("ds2", "acme", "null")],
      [{ recordId: "rec1", customDescriptorContent: "{not json" }],
    );
    expect(r.organisations[0].accountEntries).toEqual([ACCOUNT_A]);
    expect(r.organisations[0].roles).toEqual([]);
  });

  it("skips non-organisation rows such as name reservations", () => {
    const r = buildReport(
      [
        {
          ...org("acme", [ACCOUNT_A]),
          itemType: "name_reservation",
        },
      ],
      [],
      [],
    );
    expect(r.organisationsScanned).toBe(0);
    expect(r.organisations).toEqual([]);
  });

  it("orders organisations by name", () => {
    const r = buildReport(
      [org("zeta", [ACCOUNT_A]), org("alpha", [ACCOUNT_B])],
      [],
      [],
    );
    expect(r.organisations.map((o) => o.organisation)).toEqual([
      "alpha",
      "zeta",
    ]);
  });
});

describe("parseArgs", () => {
  let exitSpy: jest.SpyInstance;
  let errSpy: jest.SpyInstance;
  beforeEach(() => {
    exitSpy = jest.spyOn(process, "exit").mockImplementation(((
      code?: number,
    ) => {
      throw new Error(`exit:${code}`);
    }) as never);
    errSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    exitSpy.mockRestore();
    errSpy.mockRestore();
  });

  it("derives the table names from --env", () => {
    expect(parseArgs(["--env", "dev", "--registry-id", "reg1"])).toEqual({
      organisationsTable: "citadel-organisations-dev",
      datastoresTable: "citadel-datastores-dev",
      registryId: "reg1",
      delayMs: 250,
    });
  });

  it("lets explicit tables win over --env", () => {
    const a = parseArgs([
      "--env",
      "dev",
      "--organisations-table",
      "o",
      "--datastores-table",
      "d",
      "--registry-id",
      "reg1",
      "--delay-ms",
      "0",
    ]);
    expect(a).toMatchObject({
      organisationsTable: "o",
      datastoresTable: "d",
      delayMs: 0,
    });
  });

  it("refuses --apply: the scan is read-only", () => {
    expect(() =>
      parseArgs(["--env", "dev", "--registry-id", "r", "--apply"]),
    ).toThrow("exit:1");
    expect(errSpy.mock.calls.flat().join(" ")).toMatch(/read-only/i);
  });

  it.each([
    ["no tables", ["--registry-id", "r"]],
    ["no registry id", ["--env", "dev"]],
    ["an unknown flag", ["--env", "dev", "--registry-id", "r", "--nope"]],
    [
      "a bad --delay-ms",
      ["--env", "dev", "--registry-id", "r", "--delay-ms", "-1"],
    ],
    ["a bad --env", ["--env", "Dev Env", "--registry-id", "r"]],
  ])("exits 1 for %s", (_label, argv) => {
    expect(() => parseArgs(argv)).toThrow("exit:1");
    expect(exitSpy).toHaveBeenCalledWith(1);
  });
});

describe("runScanTrustedAccountEntries", () => {
  const args = {
    organisationsTable: "o",
    datastoresTable: "d",
    registryId: "reg1",
    delayMs: 0,
  };
  let logSpy: jest.SpyInstance;
  beforeEach(() => {
    logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
  });
  afterEach(() => logSpy.mockRestore());
  const output = () => logSpy.mock.calls.flat().join("\n");

  it("prints, per organisation, the stored accounts and the roles to register", async () => {
    const report = await runScanTrustedAccountEntries(args, {
      loadOrganisations: async () => [org("acme", [ACCOUNT_A, ACCOUNT_B])],
      loadDataStores: async () => [
        store("ds1", "acme", { crossAccountRoleArn: ROLE_A1 }),
      ],
      loadAgents: async () => ({
        agents: [agent("rec1", "acme", { roleArn: ROLE_A2 })],
        errors: 0,
      }),
    });
    expect(report.errors).toBe(0);
    const out = output();
    expect(out).toContain("organisation=acme");
    expect(out).toContain(`account=${ACCOUNT_A}`);
    expect(out).toContain(`role=${ROLE_A1}`);
    expect(out).toContain(`role=${ROLE_A2}`);
    expect(out).toContain("data-store:ds1");
    expect(out).toContain("imported-agent:rec1");
    // ACCOUNT_B has no role in use: said so, not silently dropped.
    expect(out).toMatch(new RegExp(`no role in use.*${ACCOUNT_B}`));
  });

  it("never prints other configuration, such as secrets or external ids", async () => {
    await runScanTrustedAccountEntries(args, {
      loadOrganisations: async () => [org("acme", [ACCOUNT_A])],
      loadDataStores: async () => [
        store("ds1", "acme", {
          crossAccountRoleArn: ROLE_A1,
          externalId: "EXTERNAL-ID-SHOULD-NOT-PRINT",
          password: "PASSWORD-SHOULD-NOT-PRINT",
        }),
      ],
      loadAgents: async () => ({
        agents: [
          agent("rec1", "acme", {
            roleArn: ROLE_A1,
            externalId: "EXTERNAL-ID-SHOULD-NOT-PRINT",
            externalIdRef:
              "arn:aws:secretsmanager:us-west-2:222222222222:secret:x",
          }),
        ],
        errors: 0,
      }),
    });
    expect(output()).not.toMatch(/SHOULD-NOT-PRINT/);
    expect(output()).not.toContain("secretsmanager");
  });

  it("says when no organisation holds an account entry", async () => {
    await runScanTrustedAccountEntries(args, {
      loadOrganisations: async () => [org("acme", undefined)],
      loadDataStores: async () => [],
      loadAgents: async () => ({ agents: [], errors: 0 }),
    });
    expect(output()).toMatch(/no organisation holds a stored account entry/i);
  });

  it("states that it changes nothing, and that discovery roles are not stored", async () => {
    await runScanTrustedAccountEntries(args, {
      loadOrganisations: async () => [org("acme", [ACCOUNT_A])],
      loadDataStores: async () => [],
      loadAgents: async () => ({ agents: [], errors: 0 }),
    });
    expect(output()).toMatch(/read-only/i);
    expect(output()).toMatch(/discovery role/i);
  });

  it("returns the registry read errors, so the caller can exit 1", async () => {
    const report = await runScanTrustedAccountEntries(args, {
      loadOrganisations: async () => [org("acme", [ACCOUNT_A])],
      loadDataStores: async () => [],
      loadAgents: async () => ({ agents: [], errors: 3 }),
    });
    expect(report.errors).toBe(3);
    expect(output()).toContain("errors:");
  });
});

describe("read-only by construction", () => {
  const src = fs.readFileSync(
    path.join(__dirname, "..", "scan-trusted-account-entries.ts"),
    "utf8",
  );

  it("imports and calls no write command", () => {
    expect(src).not.toMatch(
      /\b(UpdateCommand|PutCommand|DeleteCommand|BatchWriteCommand|TransactWriteCommand|updateResource|createResource|deleteResource|UpdateRegistryRecordCommand|CreateRegistryRecordCommand|DeleteRegistryRecordCommand)\b/,
    );
  });

  it("is wired to an npm script that names no write flag", () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(__dirname, "..", "..", "package.json"), "utf8"),
    ) as { scripts: Record<string, string> };
    expect(pkg.scripts["organizations:scan-trusted-accounts"]).toContain(
      "scripts/scan-trusted-account-entries.ts",
    );
    expect(pkg.scripts["organizations:scan-trusted-accounts"]).not.toMatch(
      /--apply/,
    );
  });
});
