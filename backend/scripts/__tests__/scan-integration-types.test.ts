/**
 * Read-only scan for integration rows whose type has no connector (CIT-574).
 * Covers the pure classifier with fixtures, table name resolution, the CLI
 * contract (no --apply) and that the runner prints ids, types and
 * organisations only.
 */
import * as fs from "fs";
import * as path from "path";
import {
  MISSING_TYPE,
  classifyIntegrationRows,
  parseArgs,
  resolveTableName,
  runScanIntegrationTypes,
  type IntegrationRow,
} from "../scan-integration-types";
import { getAllConnectorTypes } from "../../src/utils/connector-registry";

function row(
  integrationId: string,
  integrationType: unknown,
  extra: Partial<IntegrationRow> = {},
): IntegrationRow {
  return {
    PK: "ORG#org-a",
    integrationId,
    integrationType,
    orgId: "org-a",
    ...extra,
  };
}

describe("classifyIntegrationRows", () => {
  it("reports nothing when every row has a registry type", () => {
    const rows = getAllConnectorTypes().map((t, i) => row(`i${i}`, t));
    const r = classifyIntegrationRows(rows);
    expect(r.findings).toEqual([]);
    expect(r.supported).toBe(rows.length);
    expect(r.rowsScanned).toBe(rows.length);
  });

  it.each(["SHAREPOINT", "SALESFORCE", "GITHUB"])(
    "flags a %s row, which has no connector",
    (type) => {
      const r = classifyIntegrationRows([row("i1", type)]);
      expect(r.findings).toEqual([
        { integrationId: "i1", type, organisation: "org-a" },
      ]);
      expect(r.unknownByType).toEqual({ [type]: 1 });
    },
  );

  it("flags a row with no integrationType as (missing)", () => {
    const r = classifyIntegrationRows([row("i1", undefined)]);
    expect(r.findings[0].type).toBe(MISSING_TYPE);
  });

  it("flags a row whose integrationType is not a string", () => {
    const r = classifyIntegrationRows([row("i1", 42), row("i2", "")]);
    expect(r.findings.map((f) => f.type)).toEqual([MISSING_TYPE, MISSING_TYPE]);
  });

  it("is case sensitive, as createIntegration is", () => {
    const r = classifyIntegrationRows([row("i1", "slack")]);
    expect(r.findings).toHaveLength(1);
  });

  it("takes the organisation from the ORG# partition key when orgId is absent", () => {
    const r = classifyIntegrationRows([
      row("i1", "GITHUB", { orgId: undefined, PK: "ORG#org-z" }),
    ]);
    expect(r.findings[0].organisation).toBe("org-z");
  });

  it("prints (unknown) when neither orgId nor a usable key exists", () => {
    const r = classifyIntegrationRows([
      { integrationType: "GITHUB", PK: "OTHER#1" },
    ]);
    expect(r.findings[0]).toEqual({
      integrationId: "(unknown)",
      type: "GITHUB",
      organisation: "(unknown)",
    });
  });

  it("counts a mixed table by type", () => {
    const r = classifyIntegrationRows([
      row("i1", "SLACK"),
      row("i2", "GITHUB"),
      row("i3", "GITHUB"),
      row("i4", "SALESFORCE"),
    ]);
    expect(r.supported).toBe(1);
    expect(r.unknownByType).toEqual({ GITHUB: 2, SALESFORCE: 1 });
  });

  it("uses the injected predicate", () => {
    const r = classifyIntegrationRows([row("i1", "SLACK")], () => false);
    expect(r.findings).toHaveLength(1);
  });
});

describe("resolveTableName", () => {
  it("prefers --table", () => {
    expect(
      resolveTableName({ env: "dev", table: "t1" }, [
        { OutputKey: "ExportsOutputRefIntegrationsTableX", OutputValue: "t2" },
      ]),
    ).toEqual({ table: "t1", source: "flag" });
  });

  it("uses the first stack output whose key contains IntegrationsTable", () => {
    expect(
      resolveTableName({ env: "dev", table: undefined }, [
        { OutputKey: "UserPoolId", OutputValue: "pool" },
        {
          OutputKey: "ExportsOutputRefIntegrationsTableAB12",
          OutputValue: "t2",
        },
      ]),
    ).toEqual({ table: "t2", source: "stack-output" });
  });

  it("falls back to the fixed table name", () => {
    expect(resolveTableName({ env: "prod", table: undefined }, [])).toEqual({
      table: "citadel-integrations-prod",
      source: "fixed-name",
    });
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

  it("parses --env", () => {
    expect(parseArgs(["--env", "dev"])).toEqual({
      env: "dev",
      table: undefined,
    });
  });

  it("parses --table", () => {
    expect(parseArgs(["--table", "t"])).toEqual({
      env: undefined,
      table: "t",
    });
  });

  it("requires --env or --table", () => {
    expect(() => parseArgs([])).toThrow("exit:1");
  });

  it("rejects --apply: the scan is read-only", () => {
    expect(() => parseArgs(["--env", "dev", "--apply"])).toThrow("exit:1");
    expect(errSpy.mock.calls[0][0]).toMatch(/read-only/);
  });

  it("rejects an unknown flag", () => {
    expect(() => parseArgs(["--env", "dev", "--delete"])).toThrow("exit:1");
  });

  it("rejects an env that is not a plain name", () => {
    expect(() => parseArgs(["--env", "dev; rm"])).toThrow("exit:1");
  });
});

describe("runScanIntegrationTypes", () => {
  let log: jest.SpyInstance;
  beforeEach(() => {
    log = jest.spyOn(console, "log").mockImplementation(() => undefined);
  });
  afterEach(() => log.mockRestore());

  const output = (): string => log.mock.calls.map((c) => c[0]).join("\n");

  it("prints id, type and organisation for each finding and a summary", async () => {
    const loadRows = jest
      .fn()
      .mockResolvedValue([row("i1", "SLACK"), row("i2", "GITHUB")]);
    const r = await runScanIntegrationTypes(
      { env: "dev", table: undefined },
      { loadStackOutputs: jest.fn().mockResolvedValue([]), loadRows },
    );
    expect(r.findings).toHaveLength(1);
    expect(output()).toContain(
      "[FINDING] integrationId=i2 type=GITHUB organisation=org-a",
    );
    expect(output()).toContain("rows scanned:      2");
    expect(loadRows).toHaveBeenCalledWith("citadel-integrations-dev");
  });

  it("does not print config, secrets or credentials", async () => {
    await runScanIntegrationTypes(
      { env: undefined, table: "t" },
      {
        loadStackOutputs: jest.fn(),
        loadRows: jest.fn().mockResolvedValue([
          row("i1", "GITHUB", {
            secretArn: "arn:aws:secretsmanager:us-east-1:111111111111:secret:s",
            config: { baseUrl: "https://example.test" },
          } as Partial<IntegrationRow>),
        ]),
      },
    );
    expect(output()).not.toMatch(/secretsmanager|baseUrl|example\.test/);
  });

  it("does not read stack outputs when --table is given", async () => {
    const loadStackOutputs = jest.fn();
    await runScanIntegrationTypes(
      { env: undefined, table: "t" },
      { loadStackOutputs, loadRows: jest.fn().mockResolvedValue([]) },
    );
    expect(loadStackOutputs).not.toHaveBeenCalled();
  });

  it("reads the backend stack for the environment", async () => {
    const loadStackOutputs = jest
      .fn()
      .mockResolvedValue([
        { OutputKey: "ExportsOutputRefIntegrationsTableQ", OutputValue: "tbl" },
      ]);
    const loadRows = jest.fn().mockResolvedValue([]);
    await runScanIntegrationTypes(
      { env: "staging", table: undefined },
      { loadStackOutputs, loadRows },
    );
    expect(loadStackOutputs).toHaveBeenCalledWith("citadel-backend-staging");
    expect(loadRows).toHaveBeenCalledWith("tbl");
  });
});

describe("read-only contract", () => {
  const source = fs.readFileSync(
    path.resolve(__dirname, "../scan-integration-types.ts"),
    "utf8",
  );

  it("imports no DynamoDB write command", () => {
    expect(source).not.toMatch(
      /\b(PutCommand|UpdateCommand|DeleteCommand|BatchWriteCommand|TransactWriteCommand|PutItemCommand|DeleteItemCommand|UpdateItemCommand)\b/,
    );
  });

  it("is wired as the integrations:scan-types npm script", () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, "../../package.json"), "utf8"),
    );
    expect(pkg.scripts["integrations:scan-types"]).toMatch(
      /scripts\/scan-integration-types\.ts/,
    );
  });
});
