/**
 * CIT-657 (PR 6 of 6): activateProjectAgents no longer leaves a platform admin
 * unfiltered. The project itself is confined by assertProjectOrgAccess (PR 5);
 * the agent records linked to it can belong to other organisations, and
 * activating one submits it for approval. The admin's write skips the records
 * of other organisations, staged under the role-gate mode (decision 67cfcecc,
 * P7 B): strict drops them, shadow keeps them and records one would-block
 * metric. Records without an organisation are not another organisation's.
 */
import {
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
} from "@aws-sdk/lib-dynamodb";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { mockClient } from "aws-sdk-client-mock";

const dynamoMock = mockClient(DynamoDBDocumentClient);
const ssmMock = mockClient(SSMClient);

// ── Mock RegistryService ──────────────────────────────────────────────────
const mockGetResource = jest.fn();
const mockListResources = jest.fn();
const mockListResourcesChecked = jest.fn();
const mockSubmitForApproval = jest.fn();
const mockUpdateResource = jest.fn();
const mockUpdateResourceStatus = jest.fn();
const mockSerializeCustomMetadata = jest.fn((meta: unknown) =>
  JSON.stringify(meta),
);
const mockDeserializeCustomMetadata = jest.fn(
  (json: string | null, defaults: Record<string, unknown>) => {
    if (!json) return defaults;
    try {
      return { ...defaults, ...JSON.parse(json) };
    } catch {
      return defaults;
    }
  },
);
const mockToRegistryStatus = jest.fn((state: string) =>
  state === "active" ? "APPROVED" : "DRAFT",
);
const mockMapToAgentConfig = jest.fn(
  (record: { recordId: string; description?: string }) => ({
    agentId: record.recordId,
    config: record.description || "",
    state: "active",
    categories: [],
  }),
);

jest.mock("../../services/registry-service", () => {
  const MockRS = jest.fn().mockImplementation(() => ({
    getResource: mockGetResource,
    updateResource: mockUpdateResource,
    updateResourceStatus: mockUpdateResourceStatus,
    submitForApproval: mockSubmitForApproval,
    listResources: mockListResources,
    listResourcesChecked: mockListResourcesChecked,
    serializeCustomMetadata: mockSerializeCustomMetadata,
    deserializeCustomMetadata: mockDeserializeCustomMetadata,
    toRegistryStatus: mockToRegistryStatus,
    mapToAgentConfig: mockMapToAgentConfig,
  }));
  MockRS.isThrottlingError = (err: unknown): boolean => {
    const name = (err as { name?: string })?.name ?? "";
    const statusCode = (err as { $metadata?: { httpStatusCode?: number } })
      ?.$metadata?.httpStatusCode;
    return (
      name === "ThrottlingException" ||
      name === "TooManyRequestsException" ||
      statusCode === 429
    );
  };
  return {
    __esModule: true,
    RegistryService: MockRS,
    RegistryRecordStatusValues: {
      DRAFT: "DRAFT",
      PENDING_APPROVAL: "PENDING_APPROVAL",
      APPROVED: "APPROVED",
      REJECTED: "REJECTED",
      DEPRECATED: "DEPRECATED",
      CREATING: "CREATING",
      UPDATING: "UPDATING",
      CREATE_FAILED: "CREATE_FAILED",
      UPDATE_FAILED: "UPDATE_FAILED",
    },
    RegistryThrottledError: class RegistryThrottledError extends Error {
      retryable = true;
      retryAfterMs: number;
      constructor(message: string, retryAfterMs = 5000) {
        super(message);
        this.name = "RegistryThrottledError";
        this.retryAfterMs = retryAfterMs;
      }
    },
  };
});

// ── Mock trust-path (needed by activateProjectAgents imports) ─────────────
const mockComputeTrustPath = jest.fn();
const mockAssumeAnalysisRoleClient = jest.fn();
jest.mock("../../utils/trust-path", () => ({
  ...jest.requireActual("../../utils/trust-path"),
  computeTrustPath: mockComputeTrustPath,
  assumeAnalysisRoleClient: mockAssumeAnalysisRoleClient,
}));

// ── Mock governance-flag ──────────────────────────────────────────────────
jest.mock("../../utils/governance-flag", () => ({
  getGovernanceEnforce: jest.fn().mockResolvedValue("permissive"),
}));

// ── Mock events ───────────────────────────────────────────────────────────
jest.mock("../../utils/events", () => ({
  publishEvent: jest.fn(),
}));

// ── Mock CloudWatch ───────────────────────────────────────────────────────
jest.mock("@aws-sdk/client-cloudwatch", () => ({
  CloudWatchClient: jest.fn().mockImplementation(() => ({
    send: jest.fn(),
  })),
  PutMetricDataCommand: jest.fn(),
}));

// ── Env ───────────────────────────────────────────────────────────────────
process.env.AGENT_CONFIG_TABLE = "test-agents";
process.env.REGISTRY_ENABLED = "true";
process.env.REGISTRY_ID = "test-registry";

import {
  findProjectAgentRecords,
  handler,
  _resetRegistryService,
} from "../agent-config-resolver";
import { __resetRoleGateModeForTest } from "../../utils/role-gate-mode";

beforeEach(() => {
  jest.clearAllMocks();
  dynamoMock.reset();
  _resetRegistryService();
});

const SITE = "agent-config-resolver#handler";

function adminEvent(org?: string) {
  return {
    identity: {
      sub: "u-admin",
      claims: {
        "cognito:groups": ["admin"],
        ...(org ? { "custom:organization": org } : {}),
      },
    },
  };
}

function gsiRow(registryRecordId: string, orgId: string | undefined) {
  return {
    agentId: registryRecordId,
    registryRecordId,
    sourceProjectId: "proj-1",
    ...(orgId ? { orgId } : {}),
  };
}

function record(recordId: string, orgId: string | undefined) {
  return {
    recordId,
    name: recordId,
    description: "d",
    status: "DRAFT",
    customDescriptorContent: JSON.stringify({
      citadelKind: "agent",
      sourceProjectId: "proj-1",
      ...(orgId ? { orgId } : {}),
    }),
  };
}

function setMode(mode: string): void {
  ssmMock.reset();
  ssmMock.on(GetParameterCommand).resolves({ Parameter: { Value: mode } });
}

let logSpy: jest.SpyInstance;
function emitted(metric: string): Record<string, unknown>[] {
  return logSpy.mock.calls
    .map((c) => String(c[0]))
    .filter((l) => l.startsWith("{") && l.includes(`"${metric}"`))
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

const ROWS = [
  gsiRow("rec-a", "org-a"),
  gsiRow("rec-b", "org-b"),
  gsiRow("rec-none", undefined),
];

function seedRows(): void {
  dynamoMock.on(QueryCommand).resolves({ Items: ROWS });
  mockGetResource.mockImplementation(async (_kind: string, id: string) =>
    id === "rec-a"
      ? record(id, "org-a")
      : id === "rec-b"
        ? record(id, "org-b")
        : record(id, undefined),
  );
}

const ids = (records: { recordId: string }[]): string[] =>
  records.map((r) => r.recordId).sort();

describe("findProjectAgentRecords: platform-admin write confinement", () => {
  beforeEach(() => {
    process.env.ROLE_GATE_PARAMETER = "/citadel/authz/role-gate/test";
    __resetRoleGateModeForTest();
    setMode("strict");
    seedRows();
    logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
    jest.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    delete process.env.ROLE_GATE_PARAMETER;
  });

  test("strict: an admin of org-a gets the records of org-a and the unstamped one, never org-b's", async () => {
    const records = await findProjectAgentRecords("proj-1", undefined, {
      event: adminEvent("org-a"),
      site: SITE,
    });
    expect(ids(records)).toEqual(["rec-a", "rec-none"]);
    expect(mockGetResource).not.toHaveBeenCalledWith("agent", "rec-b");
  });

  test("strict: an admin with no organisation claim gets only the unstamped record", async () => {
    const records = await findProjectAgentRecords("proj-1", undefined, {
      event: adminEvent(),
      site: SITE,
    });
    expect(ids(records)).toEqual(["rec-none"]);
  });

  test("an unreadable mode reads strict and drops the other organisation's record", async () => {
    ssmMock.reset();
    ssmMock.on(GetParameterCommand).rejects(new Error("ssm down"));
    const records = await findProjectAgentRecords("proj-1", undefined, {
      event: adminEvent("org-a"),
      site: SITE,
    });
    expect(ids(records)).toEqual(["rec-a", "rec-none"]);
  });

  test("shadow: keeps every record and records one would-block metric", async () => {
    setMode("shadow");
    const records = await findProjectAgentRecords("proj-1", undefined, {
      event: adminEvent("org-a"),
      site: SITE,
    });
    expect(ids(records)).toEqual(["rec-a", "rec-b", "rec-none"]);
    const wouldBlock = emitted("PlatformAdminWriteWouldBlock");
    expect(wouldBlock).toHaveLength(1);
    expect(wouldBlock[0].Site).toBe(SITE);
  });

  test("an admin whose records are all its own reads no mode and records nothing", async () => {
    dynamoMock.on(QueryCommand).resolves({ Items: [ROWS[0]] });
    const records = await findProjectAgentRecords("proj-1", undefined, {
      event: adminEvent("org-a"),
      site: SITE,
    });
    expect(ids(records)).toEqual(["rec-a"]);
    expect(ssmMock.commandCalls(GetParameterCommand)).toHaveLength(0);
  });

  test("without the admin argument the filter by organisation is unchanged", async () => {
    const records = await findProjectAgentRecords("proj-1", "org-b");
    expect(ids(records)).toEqual(["rec-b"]);
  });
});

describe("activateProjectAgents through the handler", () => {
  const activate = handler as (event: unknown) => Promise<{
    submitted?: string[];
    activated: string[];
  }>;

  function event(org?: string) {
    return {
      info: { fieldName: "activateProjectAgents" },
      arguments: { projectId: "proj-1" },
      identity: {
        sub: "u-admin",
        claims: {
          "cognito:groups": ["admin"],
          ...(org ? { "custom:organization": org } : {}),
        },
      },
    };
  }

  beforeEach(() => {
    process.env.ROLE_GATE_PARAMETER = "/citadel/authz/role-gate/test";
    process.env.PROJECTS_TABLE = "test-projects";
    __resetRoleGateModeForTest();
    setMode("strict");
    seedRows();
    // The project belongs to org-a (the admin's own organisation) and links
    // an agent record of org-b.
    dynamoMock
      .on(GetCommand)
      .resolves({ Item: { id: "proj-1", organization: "org-a" } });
    mockSubmitForApproval.mockImplementation(async (id: string) => ({
      recordId: id,
      status: "APPROVED",
    }));
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
    jest.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    delete process.env.ROLE_GATE_PARAMETER;
    delete process.env.PROJECTS_TABLE;
  });

  test("strict: an admin of org-a submits the records of org-a and the unstamped one, not org-b's", async () => {
    await activate(event("org-a"));
    const submitted = mockSubmitForApproval.mock.calls
      .map((c) => c[0] as string)
      .sort();
    expect(submitted).toEqual(["rec-a", "rec-none"]);
  });

  test("shadow: the admin still submits every record and one would-block is recorded", async () => {
    setMode("shadow");
    await activate(event("org-a"));
    const submitted = mockSubmitForApproval.mock.calls
      .map((c) => c[0] as string)
      .sort();
    expect(submitted).toEqual(["rec-a", "rec-b", "rec-none"]);
  });
});
