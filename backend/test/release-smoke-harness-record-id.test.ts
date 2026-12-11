/**
 * release-smoke-harness-record-id.test.ts (CIT-659)
 *
 * The release-path smoke harness (scripts/smoke/release-path) must cut with
 * the registry-assigned recordId of its fixture agent. cutAgentRelease
 * refuses a registry record whose recordId is not the release's
 * agentTargetId (CIT-639), and the eval run it pins must target the same
 * agentTargetId. The harness used to pass the agent NAME as both ids.
 *
 * CIT-728: the harness no longer creates its project or its agent record. An
 * operator creates both once (RUNBOOK.md, step 1d) and the harness only reads
 * them. The fake therefore has no CreateProject and no CreateAgentConfig
 * operation: a call to either throws, so the tests prove the harness issues
 * neither.
 *
 * Nothing here reaches AWS. The harness's AppSync client and Cognito auth
 * are replaced by an in-memory fake whose registry assigns its own recordId
 * (as the real registry does: input.agentId is only a hint), and the real
 * cutAgentRelease runs behind the fake's CutAgentRelease mutation with its
 * DynamoDB, Cognito and registry clients mocked. The harness code under test
 * (fixtures.ts arrange, run-smoke.ts buildCutInput and main) is the real
 * code.
 */
import * as fs from "fs";
import * as path from "path";
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  EventBridgeClient,
  PutEventsCommand,
} from "@aws-sdk/client-eventbridge";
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
process.env.EVENT_BUS_NAME = "citadel-agents-test";
// A bucket name in the shape the real stack gives it (the resolver checks the
// narrative URI against NARRATIVE_URI_ALLOWLIST), with a synthetic account id.
process.env.SMOKE_GOVERNANCE_TRANSCRIPTS_BUCKET_NAME =
  "citadel-governance-transcripts-test-123456789012-us-east-1";

const ddbMock = mockClient(DynamoDBDocumentClient);
const cognitoMock = mockClient(CognitoIdentityProviderClient);
const ebMock = mockClient(EventBridgeClient);

// The registry the fake AppSync creates records in. getResource answers the
// way the real RegistryService does: by recordId only (a name is a 404).
interface FakeRecord {
  recordId: string;
  name: string;
  orgId: string;
  status: string;
}
const fakeRegistry: FakeRecord[] = [];
const mockGetResource = jest.fn(async (_type: string, id: string) => {
  const rec = fakeRegistry.find((r) => r.recordId === id);
  if (!rec) return null;
  return {
    recordId: rec.recordId,
    name: rec.name,
    status: rec.status,
    // An operator approved the record before the harness seeds its run
    // (CIT-766: the cut refuses a run that started before the last change).
    updatedAt: new Date("2020-01-01T00:00:00.000Z"),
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
import { handler as execSpecHandler } from "../src/lambda/execspec-resolver";
import { __resetGovernanceNotifierForTest } from "../src/utils/notifier-base";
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
    [field: string]: unknown;
  }[];
  suites: Record<string, unknown>[];
  cases: { caseId: string; name: string }[];
  evalRuns: Record<string, Record<string, unknown>>;
  releases: Record<string, { agentTargetId: string }>;
  pointers: Record<string, { releaseId: string; version: number }>;
  /** Every GraphQL operation name the harness sent, in order. */
  operations: string[];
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
    operations: [],
    cutInputs: [],
    promoteInputs: [],
  };
}

/** What an operator creates once, before the first run (RUNBOOK.md, step 1d):
 * the fixture project in the fixture organisation, and the fixture agent's
 * registry record, which an admin has approved. */
function seedOperatorPrerequisites(): void {
  state.projects.push({
    id: "project-1",
    name: "SMOKE-RELEASE-FIXTURE-PROJECT",
    owner: OWNER_SUB,
  });
  fakeRegistry.push({
    recordId: REGISTRY_RECORD_ID,
    name: FIXTURE_AGENT_NAME,
    orgId: SENTINEL_ORG,
    status: "APPROVED",
  });
}

/** The identity AppSync hands the resolvers for the fixture user. */
const FIXTURE_IDENTITY = {
  sub: OWNER_SUB,
  username: "smoke-release-fixture",
  "cognito:groups": ["architect"],
  "custom:organization": SENTINEL_ORG,
};

/**
 * One AppSync call into the REAL execspec resolver (not a stub of it). AppSync
 * parses an AWSJSON value before the Lambda sees it: a JSON object arrives as
 * an object, and a JSON string literal arrives as a string. The resolver
 * refuses anything but a string structuredPayload, so the harness has to send
 * a JSON string literal.
 */
async function callExecSpecResolver(
  fieldName: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const input = args.input as Record<string, unknown> | undefined;
  const parsed =
    input && typeof input.structuredPayload === "string"
      ? { ...input, structuredPayload: JSON.parse(input.structuredPayload) }
      : input;
  return execSpecHandler({
    info: { fieldName },
    arguments: { ...args, ...(parsed ? { input: parsed } : {}) },
    identity: FIXTURE_IDENTITY,
  } as never);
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
  state.operations.push(String(op));
  switch (op) {
    case "ListProjects":
      return { listProjects: { items: state.projects } };
    case "ListAgentConfigs":
      return {
        listAgentConfigs: fakeRegistry.map((r) => ({
          agentId: r.recordId,
          name: r.name,
          orgId: r.orgId,
          state: "active",
          registryStatus: r.status,
        })),
      };
    case "ListExecutionSpecifications":
      return {
        listExecutionSpecifications: await callExecSpecResolver(
          "listExecutionSpecifications",
          { projectId: variables.projectId },
        ),
      };
    case "CreateExecSpec":
      return {
        createExecutionSpecification: await callExecSpecResolver(
          "createExecutionSpecification",
          { input: variables.input },
        ),
      };
    case "SubmitExecSpec":
      return {
        submitExecutionSpecification: await callExecSpecResolver(
          "submitExecutionSpecification",
          { specId: variables.specId },
        ),
      };
    case "ApproveExecSpec":
      return {
        approveExecutionSpecification: await callExecSpecResolver(
          "approveExecutionSpecification",
          { specId: variables.specId },
        ),
      };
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
  // The execution-specification table behaves like the real one for the three
  // calls the resolver makes: put a new row, query a project's rows, and the
  // optimistic-lock status update (ReturnValues ALL_NEW).
  ddbMock.on(PutCommand).callsFake((input) => {
    if (input.TableName === process.env.EXECUTION_SPECS_TABLE) {
      state.specs.push(input.Item);
    }
    return {};
  });
  ddbMock.on(QueryCommand).callsFake((input) => {
    if (input.TableName === process.env.EXECUTION_SPECS_TABLE) {
      return {
        Items: state.specs.filter(
          (s) => s.projectId === input.ExpressionAttributeValues[":pid"],
        ),
      };
    }
    return { Items: [] };
  });
  ddbMock.on(UpdateCommand).callsFake((input) => {
    if (input.TableName !== process.env.EXECUTION_SPECS_TABLE) return {};
    const spec = state.specs.find((s) => s.specId === input.Key.specId);
    const values = input.ExpressionAttributeValues;
    if (
      !spec ||
      spec.version !== values[":currentVersion"] ||
      spec.status !== values[":currentStatus"]
    ) {
      const err = new Error("conditional check failed");
      err.name = "ConditionalCheckFailedException";
      throw err;
    }
    for (const attr of Object.values(
      input.ExpressionAttributeNames as Record<string, string>,
    )) {
      const valueKey =
        attr === "status"
          ? ":newStatus"
          : attr === "version"
            ? ":newVersion"
            : `:${attr}`;
      (spec as Record<string, unknown>)[attr] = values[valueKey];
    }
    return { Attributes: spec };
  });
}

beforeEach(() => {
  ddbMock.reset();
  cognitoMock.reset();
  mockAppsync.mockReset();
  mockAppsync.mockImplementation(fakeAppsync);
  fakeRegistry.length = 0;
  state = freshState();
  seedOperatorPrerequisites();
  wireDynamo();
  ebMock.reset();
  ebMock
    .on(PutEventsCommand)
    .resolves({ FailedEntryCount: 0, Entries: [{ EventId: "evt-1" }] });
  __resetGovernanceNotifierForTest();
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

describe("release-path smoke harness sends execution-specification input the real resolver accepts (CIT-771)", () => {
  test("arrange creates the spec through the real resolver and ends with it APPROVED", async () => {
    const arranged = await arrange();
    expect(state.specs).toHaveLength(1);
    expect(state.specs[0].specId).toBe(arranged.execSpecId);
    expect(state.specs[0].status).toBe("APPROVED");
    expect(state.specs[0].projectId).toBe("project-1");
  });

  test("the stored structuredPayload is the fixture's JSON marker", async () => {
    await arrange();
    expect(typeof state.specs[0].structuredPayload).toBe("string");
    expect(JSON.parse(state.specs[0].structuredPayload)).toEqual({
      marker: "SMOKE-RELEASE-FIXTURE-EXEC-SPEC",
    });
  });

  test("the spec goes through submit before approve (DRAFT cannot be approved directly)", async () => {
    await arrange();
    const ops = state.operations.filter((o) => /ExecSpec$/.test(o));
    expect(ops).toEqual([
      "CreateExecSpec",
      "SubmitExecSpec",
      "ApproveExecSpec",
    ]);
  });

  test("a rerun finds the spec by its marker and creates no second one", async () => {
    await arrange();
    state.operations.length = 0;
    await arrange();
    expect(state.specs).toHaveLength(1);
    expect(state.operations).not.toContain("CreateExecSpec");
    expect(state.operations).not.toContain("ApproveExecSpec");
  });

  test("a rerun finishes a spec an earlier run left in DRAFT", async () => {
    await arrange();
    state.specs[0].status = "DRAFT";
    state.specs[0].version = 1;
    const arranged = await arrange();
    expect(arranged.execSpecId).toBe(state.specs[0].specId);
    expect(state.specs[0].status).toBe("APPROVED");
    expect(state.specs).toHaveLength(1);
  });

  test("the real resolver still refuses a payload that is a JSON object (the shape the harness used to send)", async () => {
    await expect(
      callExecSpecResolver("createExecutionSpecification", {
        input: {
          projectId: "project-1",
          sourceAdrIds: ["SMOKE-RELEASE-FIXTURE-ADR"],
          structuredPayload: JSON.stringify({ marker: "x" }),
          narrativeS3Uri: `s3://${process.env.SMOKE_GOVERNANCE_TRANSCRIPTS_BUCKET_NAME}/projects/project-1/n.md`,
        },
      }),
    ).rejects.toThrow("ValidationError: structuredPayload is required");
  });

  test("the real resolver refuses to approve a DRAFT spec", async () => {
    await arrange();
    state.specs[0].status = "DRAFT";
    await expect(
      callExecSpecResolver("approveExecutionSpecification", {
        specId: state.specs[0].specId,
      }),
    ).rejects.toThrow(/Invalid status transition: DRAFT/);
  });
});

describe("release-path smoke harness reads its project and agent record, never creates them (CIT-728)", () => {
  const FIX_PROJECT = "SMOKE-RELEASE-FIXTURE-PROJECT";

  test("arrange uses the operator-created project and sends no createProject or createAgentConfig", async () => {
    const arranged = await arrange();
    expect(arranged.projectId).toBe("project-1");
    expect(state.operations).toContain("ListProjects");
    expect(state.operations).toContain("ListAgentConfigs");
    expect(state.operations).not.toContain("CreateProject");
    expect(state.operations).not.toContain("CreateAgentConfig");
    expect(state.projects).toHaveLength(1);
    expect(fakeRegistry).toHaveLength(1);
  });

  test("a whole run sends no createProject or createAgentConfig", async () => {
    await runSmoke();
    expect(state.operations).not.toContain("CreateProject");
    expect(state.operations).not.toContain("CreateAgentConfig");
    expect(state.operations).toContain("CutAgentRelease");
    expect(state.operations).toContain("PromotePointer");
  });

  test("a missing project stops the run, names the project and RUNBOOK.md, and writes nothing", async () => {
    state.projects.length = 0;
    const err = await arrange().then(
      () => "",
      (e: unknown) => String(e),
    );
    expect(err).toContain(FIX_PROJECT);
    expect(err).toMatch(/RUNBOOK\.md/);
    expect(err).toMatch(/step 1d/);
    expect(state.operations).not.toContain("CreateProject");
    expect(state.specs).toHaveLength(0);
    expect(state.suites).toHaveLength(0);
    expect(Object.keys(state.evalRuns)).toHaveLength(0);
  });

  test("a project under another name is not taken for the fixture project", async () => {
    state.projects[0].name = "some-other-project";
    await expect(arrange()).rejects.toThrow(FIX_PROJECT);
  });

  test("a missing agent record stops the run, names the agent and RUNBOOK.md, and writes nothing", async () => {
    fakeRegistry.length = 0;
    const err = await arrange().then(
      () => "",
      (e: unknown) => String(e),
    );
    expect(err).toContain(FIXTURE_AGENT_NAME);
    expect(err).toMatch(/RUNBOOK\.md/);
    expect(err).toMatch(/step 1d/);
    expect(state.operations).not.toContain("CreateAgentConfig");
    expect(state.specs).toHaveLength(0);
    expect(state.suites).toHaveLength(0);
    expect(Object.keys(state.evalRuns)).toHaveLength(0);
  });

  test.each([["PENDING_APPROVAL"], ["DRAFT"], ["REJECTED"], ["DEPRECATED"]])(
    "a %s agent record stops the run before any write and says an admin must approve it",
    async (status) => {
      fakeRegistry[0].status = status;
      const err = await arrange().then(
        () => "",
        (e: unknown) => String(e),
      );
      expect(err).toContain(FIXTURE_AGENT_NAME);
      expect(err).toContain(status);
      expect(err).toMatch(/APPROVED/);
      expect(err).toMatch(/RUNBOOK\.md/);
      expect(state.specs).toHaveLength(0);
      expect(state.suites).toHaveLength(0);
      expect(Object.keys(state.evalRuns)).toHaveLength(0);
    },
  );

  test("a record with no registry status (a legacy row) is not taken as approved", async () => {
    // `registryStatus` is null on a legacy row that no registry record backs.
    fakeRegistry[0].status = null as unknown as string;
    await expect(arrange()).rejects.toThrow(/APPROVED/);
    expect(state.suites).toHaveLength(0);
  });

  test("an approved record, once the operator has made it, lets the run through to the cut", async () => {
    fakeRegistry[0].status = "PENDING_APPROVAL";
    await expect(runSmoke()).rejects.toThrow(/PENDING_APPROVAL/);
    expect(state.cutInputs).toHaveLength(0);
    fakeRegistry[0].status = "APPROVED"; // an admin decided it
    await runSmoke();
    expect(state.cutInputs).toHaveLength(2);
  });

  test("the harness's TypeScript sources hold no createProject or createAgentConfig document", () => {
    const dir = path.resolve(__dirname, "../../scripts/smoke/release-path");
    for (const f of fs.readdirSync(dir).filter((n) => n.endsWith(".ts"))) {
      const text = fs.readFileSync(path.join(dir, f), "utf8");
      // A GraphQL operation: `mutation CreateProject(...)` or a call field.
      expect([f, /mutation\s+CreateProject\b/.test(text)]).toEqual([f, false]);
      expect([f, /mutation\s+CreateAgentConfig\b/.test(text)]).toEqual([
        f,
        false,
      ]);
      expect([f, /\bcreateProject\s*\(\s*input/.test(text)]).toEqual([
        f,
        false,
      ]);
      expect([f, /\bcreateAgentConfig\s*\(\s*input/.test(text)]).toEqual([
        f,
        false,
      ]);
    }
  });

  test("the eval run is the harness's only direct DynamoDB write", () => {
    const dir = path.resolve(__dirname, "../../scripts/smoke/release-path");
    const writers = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".ts"))
      .filter((f) => {
        // Comments may name a command; only code counts.
        const code = fs
          .readFileSync(path.join(dir, f), "utf8")
          .replace(/\/\*[\s\S]*?\*\//g, "")
          .replace(/^\s*\/\/.*$/gm, "");
        return /\b(PutCommand|UpdateCommand|DeleteCommand|BatchWriteCommand|TransactWriteCommand|PutItemCommand|UpdateItemCommand|DeleteItemCommand)\b/.test(
          code,
        );
      });
    expect(writers).toEqual(["eval-runs-ddb.ts"]);
  });
});
