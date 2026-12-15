/**
 * Read-only report: Projects without a completed design assessment per
 * organisation (CIT-735, PR 3 of 3). Covers the pure counting, the CLI
 * contract (no --apply), the paginated loader against a stub client that
 * records every command, and that the runner prints ids only with --verbose.
 */
import * as fs from "fs";
import * as path from "path";
import { ScanCommand } from "@aws-sdk/lib-dynamodb";
import {
  NO_ORGANISATION,
  countProjectsWithoutAssessment,
  loadAllRows,
  parseArgs,
  runReport,
  type AssessmentRow,
  type ProjectRow,
} from "../report-projects-without-assessment";

const project = (id: string, organization?: unknown): ProjectRow => ({
  id,
  organization,
});

describe("countProjectsWithoutAssessment", () => {
  it("counts per organisation the Projects with no assessment row", () => {
    const r = countProjectsWithoutAssessment(
      [project("p1", "Acme"), project("p2", "Acme"), project("p3", "Beta")],
      [],
    );
    expect(r.byOrganisation).toEqual([
      { organisation: "Acme", total: 2, without: 2, projectIds: ["p1", "p2"] },
      { organisation: "Beta", total: 1, without: 1, projectIds: ["p3"] },
    ]);
    expect(r.totalWithout).toBe(3);
  });

  it("counts a started but not completed assessment as without", () => {
    const rows: AssessmentRow[] = [
      { projectId: "p1", completedAt: null },
      { projectId: "p2" },
      { projectId: "p3", completedAt: "" },
    ];
    const r = countProjectsWithoutAssessment(
      [project("p1", "Acme"), project("p2", "Acme"), project("p3", "Acme")],
      rows,
    );
    expect(r.totalWithout).toBe(3);
  });

  it("does not count a Project whose assessment is completed", () => {
    const r = countProjectsWithoutAssessment(
      [project("p1", "Acme"), project("p2", "Acme")],
      [{ projectId: "p1", completedAt: "2026-01-02T00:00:00Z" }],
    );
    expect(r.byOrganisation).toEqual([
      { organisation: "Acme", total: 2, without: 1, projectIds: ["p2"] },
    ]);
  });

  it("lists an organisation whose Projects are all completed with zero", () => {
    const r = countProjectsWithoutAssessment(
      [project("p1", "Acme")],
      [{ projectId: "p1", completedAt: "2026-01-02T00:00:00Z" }],
    );
    expect(r.byOrganisation).toEqual([
      { organisation: "Acme", total: 1, without: 0, projectIds: [] },
    ]);
    expect(r.totalWithout).toBe(0);
  });

  it("groups Projects with a missing or empty organisation under one label", () => {
    const r = countProjectsWithoutAssessment(
      [project("p1"), project("p2", ""), project("p3", 7)],
      [],
    );
    expect(r.byOrganisation).toEqual([
      {
        organisation: NO_ORGANISATION,
        total: 3,
        without: 3,
        projectIds: ["p1", "p2", "p3"],
      },
    ]);
  });

  it("skips a row with no id and ignores an assessment for an unknown Project", () => {
    const r = countProjectsWithoutAssessment(
      [{ organization: "Acme" }, project("p1", "Acme")],
      [{ projectId: "ghost", completedAt: "2026-01-02T00:00:00Z" }],
    );
    expect(r.projectsScanned).toBe(1);
    expect(r.totalWithout).toBe(1);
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

  it("derives both table names from --env", () => {
    expect(parseArgs(["--env", "dev"])).toEqual({
      projectsTable: "citadel-projects-dev",
      assessmentsTable: "citadel-agent-design-assessments-dev",
      verbose: false,
    });
  });

  it("lets explicit tables win and parses --verbose", () => {
    expect(
      parseArgs([
        "--projects-table",
        "p",
        "--assessments-table",
        "a",
        "--verbose",
      ]),
    ).toEqual({ projectsTable: "p", assessmentsTable: "a", verbose: true });
  });

  it("refuses --apply: the report is read-only", () => {
    expect(() => parseArgs(["--env", "dev", "--apply"])).toThrow("exit:1");
    expect(errSpy.mock.calls.flat().join(" ")).toMatch(/read-only/i);
  });

  it("refuses an unknown flag and a missing table", () => {
    expect(() => parseArgs(["--env", "dev", "--nope"])).toThrow("exit:1");
    expect(() => parseArgs([])).toThrow("exit:1");
    expect(() => parseArgs(["--projects-table", "p"])).toThrow("exit:1");
  });

  it("refuses an --env that is not a plain environment name", () => {
    expect(() => parseArgs(["--env", "Dev;rm"])).toThrow("exit:1");
  });
});

describe("loadAllRows", () => {
  it("follows LastEvaluatedKey to the last page and sends only ScanCommand", async () => {
    const sent: unknown[] = [];
    const pages = [
      { Items: [{ id: "a" }, { id: "b" }], LastEvaluatedKey: { id: "b" } },
      { Items: [{ id: "c" }], LastEvaluatedKey: { id: "c" } },
      { Items: [{ id: "d" }] },
    ];
    const client = {
      send: jest.fn(async (cmd: unknown) => {
        sent.push(cmd);
        return pages[sent.length - 1];
      }),
    };
    const rows = await loadAllRows(client, "t", "#i", { "#i": "id" });
    expect(rows).toEqual([{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }]);
    expect(sent).toHaveLength(3);
    expect(sent.every((c) => c instanceof ScanCommand)).toBe(true);
    const inputs = sent.map((c) => (c as ScanCommand).input);
    expect(inputs[0].ExclusiveStartKey).toBeUndefined();
    expect(inputs[1].ExclusiveStartKey).toEqual({ id: "b" });
    expect(inputs[2].ExclusiveStartKey).toEqual({ id: "c" });
    expect(inputs[0].TableName).toBe("t");
  });
});

describe("runReport", () => {
  const loaders = () => ({
    loadProjects: jest.fn(async () => [
      project("p1", "Acme"),
      project("p2", "Acme"),
      project("p3", "Beta"),
    ]),
    loadAssessments: jest.fn(async () => [
      { projectId: "p1", completedAt: "2026-01-02T00:00:00Z" },
    ]),
  });
  const args = (verbose: boolean) => ({
    projectsTable: "pt",
    assessmentsTable: "at",
    verbose,
  });

  it("prints counts per organisation and no project id by default", async () => {
    const lines: string[] = [];
    const log = jest
      .spyOn(console, "log")
      .mockImplementation((m) => void lines.push(String(m)));
    try {
      const r = await runReport(args(false), loaders());
      const out = lines.join("\n");
      expect(out).toMatch(/organisation=Acme without=1 of=2/);
      expect(out).toMatch(/organisation=Beta without=1 of=1/);
      expect(out).not.toMatch(/p1|p2|p3/);
      expect(r.totalWithout).toBe(2);
    } finally {
      log.mockRestore();
    }
  });

  it("prints the ids of Projects without a completed assessment with --verbose", async () => {
    const lines: string[] = [];
    const log = jest
      .spyOn(console, "log")
      .mockImplementation((m) => void lines.push(String(m)));
    try {
      await runReport(args(true), loaders());
      const out = lines.join("\n");
      expect(out).toMatch(/projectId=p2/);
      expect(out).toMatch(/projectId=p3/);
      expect(out).not.toMatch(/projectId=p1/);
    } finally {
      log.mockRestore();
    }
  });

  it("reads each table once and has no write path", async () => {
    const l = loaders();
    const log = jest.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await runReport(args(false), l);
    } finally {
      log.mockRestore();
    }
    expect(l.loadProjects).toHaveBeenCalledWith("pt");
    expect(l.loadAssessments).toHaveBeenCalledWith("at");
    expect(Object.keys(l).sort()).toEqual(["loadAssessments", "loadProjects"]);
  });
});

describe("source", () => {
  it("imports no write command", () => {
    const src = fs.readFileSync(
      path.join(__dirname, "..", "report-projects-without-assessment.ts"),
      "utf8",
    );
    expect(src).not.toMatch(
      /PutCommand|UpdateCommand|DeleteCommand|BatchWrite|TransactWrite/,
    );
  });
});
