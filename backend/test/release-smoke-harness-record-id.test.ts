/**
 * release-smoke-harness-record-id.test.ts (CIT-659)
 *
 * The release-path smoke harness (scripts/smoke/release-path) must cut with
 * the registry-assigned recordId of its fixture agent. cutAgentRelease
 * refuses a registry record whose recordId is not the release's
 * agentTargetId (CIT-639), and the eval run it pins must target the same
 * agentTargetId. The harness used to pass the agent NAME as both ids.
 *
 * Nothing here reaches AWS. The harness's AppSync client and Cognito auth
 * are replaced by an in-memory fake whose registry assigns its own recordId
 * (as the real registry does: input.agentId is only a hint), and the real
 * cutAgentRelease runs behind the fake's CutAgentRelease mutation with its
 * DynamoDB, Cognito and registry clients mocked. The harness code under test
 * (fixtures.ts arrange, run-smoke.ts buildCutInput and main) is the real
 * code.
 */
import {
  DynamoDBDocumentClient,
  GetCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { CognitoIdentityProviderClient } from "@aws-sdk/client-cognito-identity-provider";
import { mockClient } from "aws-sdk-client-mock";

// A client that escapes every mock must fail locally, never reach AWS.
process.env.AWS_ACCESS_KEY_ID = "test";
process.env.AWS_SECRET_ACCESS_KEY = "test";
process.env.AWS_ENDPOINT_URL = "http://127.0.0.1:1";
delete process.env.AWS_PROFILE;

process.env.AGENT_RELEASES_TABLE = "citadel-agent-releases-test";
process.env.EXECUTION_SPECS_TABLE = "citadel-execution-specifications-test";
process.env.EVAL_RUNS_TABLE = "citadel-eval-runs-test";
process.env.EVAL_SUITES_TABLE = "citadel-eval-suites-test";
process.env.PROJECTS_TABLE = "citadel-projects-test";
process.env.USER_POOL_ID = "us-west-2_testpool";
process.env.USER_ORG_MEMBERSHIP_TABLE = "citadel-user-org-membership-test";
process.env.REGISTRY_ENABLED = "true";
process.env.REGISTRY_ID = "test-registry";
process.env.AWS_REGION = "us-east-1";
process.env.SMOKE_GOVERNANCE_TRANSCRIPTS_BUCKET_NAME =
  "citadel-governance-transcripts-test";

const ddbMock = mockClient(DynamoDBDocumentClient);
const cognitoMock = mockClient(CognitoIdentityProviderClient);

// The registry the fake AppSync creates records in. getResource answers the
// way the real RegistryService does: by recordId only (a name is a 404).
interface FakeRecord {
  recordId: string;
  name: string;
  orgId: string;
}
const fakeRegistry: FakeRecord[] = [];
const mockGetResource = jest.fn(async (_type: string, id: string) => {
  const rec = fakeRegistry.find((r) => r.recordId === id);
  if (!rec) return null;
  return {
    recordId: rec.recordId,
    name: rec.name,
    status: "APPROVED",
    customDescriptorContent: JSON.stringify({ orgId: rec.orgId }),
  };
});
jest.mock("../src/services/registry-service", () => ({
  RegistryService: jest.fn().mockImplementation(() => ({
    getResource: (type: string, id: string) => mockGetResource(type, id),
  })),
}));

// The harness's network edges: AppSync over fetch, and Cognito auth.
const mockAppsync = jest.fn();
jest.mock("../../scripts/smoke/release-path/appsync-client", () => ({
  appsyncRequest: (...args: unknown[]) => mockAppsync(...args),
}));
jest.mock("../../scripts/smoke/release-path/env", () => ({
  ...jest.requireActual("../../scripts/smoke/release-path/env"),
  cognitoAuth: async () => "test-token",
}));

// The harness's one direct DynamoDB write lives in its own module, so this
// interception does not depend on which node_modules copy of the AWS SDK
// the harness resolves (its own, once `npm install` ran in its directory).
jest.mock("../../scripts/smoke/release-path/eval-runs-ddb", () => ({
  putEvalRunIfAbsent: async (
    _tableName: string,
    _region: string,
    item: Record<string, unknown> & { evalRunId: string },
  ) => {
    if (state.evalRuns[item.evalRunId]) {
      const err = new Error("exists");
      err.name = "ConditionalCheckFailedException";
      throw err;
    }
    state.evalRuns[item.evalRunId] = item;
  },
}));

import { cutAgentRelease } from "../src/lambda/release-resolver";
import {
  arrange,
  SENTINEL_ORG,
} from "../../scripts/smoke/release-path/fixtures";
import {
  buildCutInput,
  main as runSmoke,
} from "../../scripts/smoke/release-path/run-smoke";

/** The agent name the harness registers; the registry assigns a different id. */
const FIXTURE_AGENT_NAME = "smoke-release-fixture-agent";
/** A registry-assigned recordId (12 chars, unlike the name). */
const REGISTRY_RECORD_ID = "k3Zp9QwX7rTb";
const OWNER_SUB = "11111111-1111-4111-8111-111111111111";

interface FakeState {
  projects: { id: string; name: string; owner: string }[];
  specs: {
    specId: string;
    status: string;
    version: number;
    structuredPayload: string;
    projectId: string;
  }[];
  suites: Record<string, unknown>[];
  cases: { caseId: string; name: string }[];
  evalRuns: Record<string, Record<string, unknown>>;
  releases: Record<string, { agentTargetId: string }>;
  pointers: Record<string, { releaseId: string; version: number }>;
  createAgentConfigCalls: number;
  cutInputs: Record<string, unknown>[];
  promoteInputs: Record<string, unknown>[];
}

let state: FakeState;

function freshState(): FakeState {
  return {
    projects: [],
    specs: [],
    suites: [],
    cases: [],
    evalRuns: {},
    releases: {},
    pointers: {},
    createAgentConfigCalls: 0,
    cutInputs: [],
    promoteInputs: [],
  };
}

/** AWSJSON arrives parsed at the resolver; the harness sends JSON strings. */
function parseAwsJson(input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...input };
  for (const key of [
    "promptVersions",
    "modelConfigSnapshots",
    "toolConfigs",
    "policySnapshot",
  ]) {
    if (typeof out[key] === "string") out[key] = JSON.parse(out[key] as string);
  }
  return out;
}

async function fakeAppsync(
  _token: string,
  query: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the fake reads arbitrary GraphQL variables
  variables: Record<string, any> = {},
): Promise<unknown> {
  const op = /(?:query|mutation)\s+(\w+)/.exec(query)?.[1];
  switch (op) {
    case "ListProjects":
      return { listProjects: { items: state.projects } };
    case "CreateProject": {
      const p = {
        id: `project-${state.projects.length + 1}`,
        name: variables.input.name,
        owner: OWNER_SUB,
      };
      state.projects.push(p);
      return { createProject: p };
    }
    case "ListAgentConfigs":
      return {
        listAgentConfigs: fakeRegistry.map((r) => ({
          agentId: r.recordId,
          name: r.name,
          orgId: r.orgId,
          state: "active",
          registryStatus: "APPROVED",
        })),
      };
    case "CreateAgentConfig": {
      state.createAgentConfigCalls += 1;
      // The registry assigns the recordId; input.agentId is only a hint.
      const rec = {
        recordId: REGISTRY_RECORD_ID,
        name: JSON.parse(variables.input.config).name as string,
        orgId: SENTINEL_ORG,
      };
      fakeRegistry.push(rec);
      return {
        createAgentConfig: {
          agentId: rec.recordId,
          orgId: rec.orgId,
          state: "active",
        },
      };
    }
    case "ListExecutionSpecifications":
      return {
        listExecutionSpecifications: state.specs.filter(
          (s) => s.projectId === variables.projectId,
        ),
      };
    case "CreateExecSpec": {
      const s = {
        specId: `spec-${state.specs.length + 1}`,
        status: "DRAFT",
        version: 1,
        structuredPayload: variables.input.structuredPayload as string,
        projectId: variables.input.projectId as string,
      };
      state.specs.push(s);
      return { createExecutionSpecification: s };
    }
    case "ApproveExecSpec": {
      const s = state.specs.find((x) => x.specId === variables.specId)!;
      s.status = "APPROVED";
      return { approveExecutionSpecification: s };
    }
    case "ListEvalSuites":
      return {
        listEvalSuites: state.suites.filter(
          (s) =>
            s.orgId === variables.orgId &&
            (!variables.agentTargetId ||
              s.agentTargetId === variables.agentTargetId),
        ),
      };
    case "CreateEvalSuite": {
      const s = {
        suiteId: `suite-${state.suites.length + 1}`,
        status: "DRAFT",
        version: 1,
        references: [] as string[],
        ...variables.input,
      };
      state.suites.push(s);
      return { createEvalSuite: s };
    }
    case "ListEvalCases":
      return { listEvalCases: state.cases };
    case "AddEvalCase": {
      state.cases.push({
        caseId: `case-${state.cases.length + 1}`,
        name: variables.input.name,
      });
      return { addEvalCase: state.cases[state.cases.length - 1] };
    }
    case "FreezeEvalSuite": {
      const s = state.suites.find((x) => x.suiteId === variables.suiteId)!;
      s.status = "FROZEN";
      return { freezeEvalSuite: s };
    }
    case "GetEvalRun":
      return { getEvalRun: state.evalRuns[variables.evalRunId] ?? null };
    case "CutAgentRelease": {
      state.cutInputs.push(variables.input);
      const release = await cutAgentRelease(
        parseAwsJson(variables.input) as never,
        {
          userId: "fixture-user",
          username: "smoke-release-fixture",
          groups: ["architect"],
          roles: ["architect"],
        },
        SENTINEL_ORG,
      );
      state.releases[release.releaseId] = {
        agentTargetId: release.agentTargetId,
      };
      return { cutAgentRelease: release };
    }
    case "GetCurrentPointer": {
      const p = state.pointers[variables.agentTargetId];
      return { getCurrentEnvironmentReleasePointer: p ?? null };
    }
    case "PromotePointer": {
      const input = variables.input;
      state.promoteInputs.push(input);
      // Mirrors assertReleaseBelongsToAgent in the pointer resolver.
      const release = state.releases[input.releaseId];
      if (!release || release.agentTargetId !== input.agentTargetId) {
        throw new Error(
          "ValidationError: release was cut for a different agent",
        );
      }
      const previous = state.pointers[input.agentTargetId];
      const next = {
        releaseId: input.releaseId as string,
        version: (previous?.version ?? 0) + 1,
      };
      state.pointers[input.agentTargetId] = next;
      return {
        promoteEnvironmentReleasePointer: {
          orgId: SENTINEL_ORG,
          agentTargetId: input.agentTargetId,
          environment: input.environment,
          releaseId: next.releaseId,
          previousReleaseId: previous?.releaseId ?? null,
          version: next.version,
          promotedAt: "2026-01-01T00:00:00.000Z",
        },
      };
    }
    default:
      throw new Error(`fake AppSync: unhandled operation ${String(op)}`);
  }
}

function wireDynamo(): void {
  ddbMock.on(GetCommand).callsFake((input) => {
    switch (input.TableName) {
      case process.env.EXECUTION_SPECS_TABLE:
        return { Item: state.specs.find((s) => s.specId === input.Key.specId) };
      case process.env.PROJECTS_TABLE:
        return { Item: state.projects.find((p) => p.id === input.Key.id) };
      case process.env.USER_ORG_MEMBERSHIP_TABLE:
        return { Item: { sub: OWNER_SUB, orgName: SENTINEL_ORG } };
      case process.env.EVAL_RUNS_TABLE:
        return { Item: state.evalRuns[input.Key.evalRunId] };
      case process.env.EVAL_SUITES_TABLE:
        return {
          Item: state.suites.find((s) => s.suiteId === input.Key.suiteId),
        };
      default:
        return {};
    }
  });
  ddbMock.on(UpdateCommand).resolves({});
}

beforeEach(() => {
  ddbMock.reset();
  cognitoMock.reset();
  mockAppsync.mockReset();
  mockAppsync.mockImplementation(fakeAppsync);
  fakeRegistry.length = 0;
  state = freshState();
  wireDynamo();
  jest.spyOn(console, "log").mockImplementation(() => undefined);
  // The resolver logs each opaque refusal; the refusals are the point here.
  jest.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("release-path smoke harness cuts with the registry record id (CIT-659)", () => {
  test("arrange takes the fixture agent's id from the registry, not from its name", async () => {
    const arranged = await arrange();
    expect(arranged.registryRecordId).toBe(REGISTRY_RECORD_ID);
    expect(arranged.registryRecordId).not.toBe(FIXTURE_AGENT_NAME);
  });

  test("the cut input sends the record id as agentTargetId and as registryRecordId", async () => {
    const input = buildCutInput(await arrange());
    expect(input.agentTargetId).toBe(REGISTRY_RECORD_ID);
    expect(input.registryRecordId).toBe(REGISTRY_RECORD_ID);
  });

  test("the seeded eval run and its suite target the record id", async () => {
    await arrange();
    const runs = Object.values(state.evalRuns);
    expect(runs).toHaveLength(1);
    expect(runs[0].agentTargetId).toBe(REGISTRY_RECORD_ID);
    expect(state.suites).toHaveLength(1);
    expect(state.suites[0].agentTargetId).toBe(REGISTRY_RECORD_ID);
  });

  test("cutAgentRelease accepts the harness's cut input", async () => {
    const input = buildCutInput(await arrange());
    const release = await cutAgentRelease(
      parseAwsJson(input) as never,
      {
        userId: "fixture-user",
        username: "smoke-release-fixture",
        groups: ["architect"],
        roles: ["architect"],
      },
      SENTINEL_ORG,
    );
    expect(release.agentTargetId).toBe(REGISTRY_RECORD_ID);
    expect(release.agentConfig.sourceId).toBe(REGISTRY_RECORD_ID);
  });

  test("cutAgentRelease still refuses the old input (the agent name as both ids)", async () => {
    const input = {
      ...buildCutInput(await arrange()),
      agentTargetId: FIXTURE_AGENT_NAME,
      registryRecordId: FIXTURE_AGENT_NAME,
    };
    await expect(
      cutAgentRelease(
        parseAwsJson(input) as never,
        {
          userId: "fixture-user",
          username: "smoke-release-fixture",
          groups: ["architect"],
          roles: ["architect"],
        },
        SENTINEL_ORG,
      ),
    ).rejects.toThrow(/registry record not found/);
  });

  test("cutAgentRelease still refuses the record id with the name as agentTargetId (binding rule)", async () => {
    const input = {
      ...buildCutInput(await arrange()),
      agentTargetId: FIXTURE_AGENT_NAME,
    };
    await expect(
      cutAgentRelease(
        parseAwsJson(input) as never,
        {
          userId: "fixture-user",
          username: "smoke-release-fixture",
          groups: ["architect"],
          roles: ["architect"],
        },
        SENTINEL_ORG,
      ),
    ).rejects.toThrow(
      "ValidationError: registry record belongs to a different agent than the release",
    );
  });

  test("a rerun finds the registered agent and keeps the same ids", async () => {
    const first = await arrange();
    const second = await arrange();
    expect(state.createAgentConfigCalls).toBe(1);
    expect(second.registryRecordId).toBe(first.registryRecordId);
    expect(second.evalRunId).toBe(first.evalRunId);
    expect(state.suites).toHaveLength(1);
  });

  test("run-smoke main cuts and promotes end to end with the record id", async () => {
    await runSmoke();
    expect(state.cutInputs).toHaveLength(2);
    for (const sent of state.cutInputs) {
      expect(sent.agentTargetId).toBe(REGISTRY_RECORD_ID);
      expect(sent.registryRecordId).toBe(REGISTRY_RECORD_ID);
    }
    expect(state.promoteInputs.length).toBeGreaterThan(0);
    for (const sent of state.promoteInputs) {
      expect(sent.agentTargetId).toBe(REGISTRY_RECORD_ID);
    }
  });
});
