/**
 * Class 2 (best-effort aggregation): each per-source query keeps degrading
 * to [] on failure, but must log at error with error.name + the source and
 * emit the BestEffortReadFailed metric, so AccessDenied/Throttling is not
 * indistinguishable from "no recent activity".
 */
import type {
  DynamoDBDocumentClient,
  QueryCommand,
} from "@aws-sdk/lib-dynamodb";
import { getRecentActivity } from "../recent-activity-resolver";

const mockSend = jest.fn();
const deps = {
  docClient: { send: mockSend } as unknown as DynamoDBDocumentClient,
  projectsTable: "projects",
  agentConfigTable: "agents",
  workflowsTable: "workflows",
  integrationsTable: "integrations",
};

const named = (name: string): Error =>
  Object.assign(new Error(`${name} from SDK`), { name });

/** Fails the source selected by `failing`; the other two return no items. */
function failSource(
  failing: "projects" | "workflows" | "integrations",
  err: Error,
) {
  mockSend.mockImplementation(async (command: QueryCommand) => {
    const { IndexName } = command.input as { IndexName?: string };
    const source =
      IndexName === "OrganizationIndex"
        ? "projects"
        : IndexName === "OrgStatusIndex"
          ? "workflows"
          : "integrations";
    if (source === failing) throw err;
    return { Items: [] };
  });
}

describe("getRecentActivity — degraded sources are visible", () => {
  let errorSpy: jest.SpyInstance;
  let logSpy: jest.SpyInstance;

  beforeEach(() => {
    mockSend.mockReset();
    errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    errorSpy.mockRestore();
    logSpy.mockRestore();
  });

  const cases: Array<["projects" | "workflows" | "integrations", string]> = [
    ["projects", "AccessDeniedException"],
    ["projects", "ThrottlingException"],
    ["workflows", "AccessDeniedException"],
    ["workflows", "ThrottlingException"],
    ["integrations", "AccessDeniedException"],
    ["integrations", "ThrottlingException"],
  ];

  test.each(cases)(
    "%s source failing with %s still returns the degraded result, logs error.name + source, emits the metric",
    async (source, name) => {
      failSource(source, named(name));

      const result = await getRecentActivity("org1", 10, deps);

      expect(result.items).toEqual([]);
      const logged = JSON.stringify(errorSpy.mock.calls);
      expect(logged).toContain(name);
      expect(logged).toContain(`recent-activity:${source}`);
      const emf = logSpy.mock.calls
        .map((c) => c[0])
        .find(
          (l) =>
            typeof l === "string" &&
            l.includes("BestEffortReadFailed") &&
            l.includes(`recent-activity:${source}`),
        );
      expect(emf).toBeDefined();
    },
  );

  test("healthy sources do not log or emit the failure metric", async () => {
    mockSend.mockResolvedValue({ Items: [] });
    await getRecentActivity("org1", 10, deps);
    expect(errorSpy).not.toHaveBeenCalled();
    const emf = logSpy.mock.calls
      .map((c) => c[0])
      .find((l) => typeof l === "string" && l.includes("BestEffortReadFailed"));
    expect(emf).toBeUndefined();
  });
});
