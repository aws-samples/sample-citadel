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
  TransactWriteCommand,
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
// The real quality gate asks for an X-Ray segment; there is none under Jest.
process.env.AWS_XRAY_CONTEXT_MISSING = "IGNORE_ERROR";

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
// The real promotion path (CIT-777): pointer store, history, evidence reads,
// the per-organisation promotion policy and the governance ledger.
process.env.ENVIRONMENT_RELEASE_POINTERS_TABLE =
  "citadel-environment-release-pointers-test";
process.env.ENVIRONMENT_RELEASE_POINTER_HISTORY_TABLE =
  "citadel-environment-release-pointer-history-test";
process.env.EVAL_RUN_CASE_RESULTS_TABLE = "citadel-eval-run-case-results-test";
process.env.PROMOTION_POLICY_CONFIG_TABLE =
  "citadel-promotion-policy-config-test";
process.env.GOVERNANCE_LEDGER_TABLE = "citadel-governance-ledger-test";
process.env.ORGANIZATIONS_TABLE = "citadel-organisations-test";
process.env.ENVIRONMENT = "test";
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

// The harness arranges and approves its execution specification as one fixture
// identity, which the separation-of-duties rule (CIT-697) refuses in strict.
// This suite is about the record id, not that rule, so the mode is pinned to
// shadow here (the rule itself is covered by the execspec and release-pointer
// separation-of-duties suites).
jest.mock("../src/utils/separation-of-duties-mode", () => ({
  getSeparationOfDutiesMode: async () => "shadow",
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

// The harness's policy preflight reads the fixture organisation's promotion
// policy row with the operator's AWS credentials (CIT-777). Its own module, so
// this interception does not depend on which copy of the AWS SDK it resolves.
jest.mock(
  "../../scripts/smoke/release-path/promotion-policy-ddb",
  () => ({
    getPromotionPolicyRow: async (
      _tableName: string,
      _region: string,
      orgId: string,
    ) => {
      state.policyReads.push(orgId);
      if (state.policyFailure) throw state.policyFailure;
      return state.policyRows[orgId];
    },
  }),
  // virtual: on a checkout where the harness has no policy reader yet, the
  // mock still loads and the preflight tests fail on their assertions.
  { virtual: true },
);

// The harness's organisation preflight reads the fixture organisation's name
// reservation with the operator's AWS credentials (CIT-805), in its own module
// for the same reason.
jest.mock(
  "../../scripts/smoke/release-path/organisation-ddb",
  () => ({
    getOrganisationItem: async (
      _tableName: string,
      _region: string,
      orgKey: string,
    ) => {
      state.orgReads.push(orgKey);
      if (state.orgFailure) throw state.orgFailure;
      return state.orgItems[orgKey];
    },
  }),
  { virtual: true },
);

import { cutAgentRelease } from "../src/lambda/release-resolver";
import {
  getCurrentEnvironmentReleasePointer,
  promoteEnvironmentReleasePointer,
  ReleaseApprovalRequiredError,
  ReleaseGateError,
  validateReleaseGate,
} from "../src/lambda/environment-release-pointer-resolver";
import { handler as promotionPolicyHandler } from "../src/lambda/promotion-policy-resolver";
import { resolvePromotionPolicy } from "../src/lambda/utils/promotion-policy-store";
import * as governanceFlag from "../src/utils/governance-flag";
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

// Loaded when a test needs it, so that a checkout without the preflight fails
// those tests and not the whole file.
async function effectiveAllowNoBaseline(
  ...args: Parameters<
    typeof import("../../scripts/smoke/release-path/promotion-policy-preflight").effectiveAllowNoBaseline
  >
) {
  const preflight =
    await import("../../scripts/smoke/release-path/promotion-policy-preflight");
  return preflight.effectiveAllowNoBaseline(...args);
}

/** The key of the fixture organisation's name reservation (createOrganization). */
const ORG_RESERVATION_KEY = `NAME#SMOKE-RELEASE-FIXTURE-ORG`;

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
  pointers: Record<
    string,
    {
      orgId: string;
      agentTargetId: string;
      releaseId: string;
      previousReleaseId: string | null;
      version: number;
    }
  >;
  /** The org's PromotionPolicyConfig rows, by orgId (an operator writes them). */
  policyRows: Record<string, Record<string, unknown>>;
  /** Every organisation the harness's preflight read a policy row for. */
  policyReads: string[];
  /** Rows of the organisations table, by orgId key (the NAME# reservations an
   * operator's createOrganization wrote). */
  orgItems: Record<string, Record<string, unknown>>;
  /** Every organisations-table key the harness's preflight read. */
  orgReads: string[];
  /** When set, the preflight's organisation read throws it. */
  orgFailure?: Error;
  /** When set, the preflight's policy read throws it. */
  policyFailure?: Error;
  /** Rows the real stores wrote: releases, pointers, history, ledger findings. */
  releaseRows: Record<string, Record<string, unknown>>;
  pointerRows: Record<string, Record<string, unknown>>;
  historyRows: Record<string, unknown>[];
  ledgerRows: Record<string, unknown>[];
  /** true: PromotePointer and GetCurrentPointer run the REAL pointer resolver
   * (real quality gate, real policy resolver); false: the fake below. */
  realPromotion: boolean;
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
    policyRows: {},
    policyReads: [],
    orgItems: {},
    orgReads: [],
    releaseRows: {},
    pointerRows: {},
    historyRows: [],
    ledgerRows: [],
    realPromotion: false,
    operations: [],
    cutInputs: [],
    promoteInputs: [],
  };
}

/** The row an operator writes once with setPromotionPolicy (RUNBOOK.md, step
 * 1e): the fixture organisation lets a first release into DEV pass on the
 * absolute floors alone. Nothing else in the row changes. */
const OPERATOR_POLICY_ROW = {
  orgId: SENTINEL_ORG,
  policy: {},
  perAgentPolicyOverrides: {},
  perEnvironmentPolicyOverrides: {
    DEV: { allowNoBaselineOnAbsoluteFloors: true },
  },
  updatedAt: "2026-12-12T00:00:00.000Z",
  updatedBy: "operator-admin",
};

/** What an operator creates once, before the first run (RUNBOOK.md, steps 1d
 * and 1e): the fixture project in the fixture organisation, the fixture
 * agent's registry record, which an admin has approved, and the fixture
 * organisation's promotion policy. */
function seedOperatorPrerequisites(): void {
  state.orgItems[ORG_RESERVATION_KEY] = {
    orgId: ORG_RESERVATION_KEY,
    itemType: "name_reservation",
    name: SENTINEL_ORG,
    reservedOrgId: "00000000-0000-4000-8000-000000000001",
    createdAt: "2026-12-14T00:00:00.000Z",
  };
  state.policyRows[SENTINEL_ORG] = structuredClone(OPERATOR_POLICY_ROW);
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
      if (state.realPromotion) {
        return {
          getCurrentEnvironmentReleasePointer:
            await getCurrentEnvironmentReleasePointer(
              SENTINEL_ORG,
              variables.agentTargetId,
              variables.environment,
            ),
        };
      }
      const p = state.pointers[variables.agentTargetId];
      return { getCurrentEnvironmentReleasePointer: p ?? null };
    }
    case "PromotePointer": {
      const input = variables.input;
      state.promoteInputs.push(input);
      if (state.realPromotion) {
        // The real resolver, with the fixture user's identity: release:promote
        // from the architect group, and the caller's organisation.
        return {
          promoteEnvironmentReleasePointer:
            await promoteEnvironmentReleasePointer(
              input,
              {
                userId: "fixture-user",
                username: "smoke-release-fixture",
                groups: ["architect"],
                roles: ["architect"],
              },
              SENTINEL_ORG,
            ),
        };
      }
      // Mirrors assertReleaseBelongsToAgent in the pointer resolver.
      const release = state.releases[input.releaseId];
      if (!release || release.agentTargetId !== input.agentTargetId) {
        throw new Error(
          "ValidationError: release was cut for a different agent",
        );
      }
      const previous = state.pointers[input.agentTargetId];
      const next = {
        orgId: SENTINEL_ORG,
        agentTargetId: input.agentTargetId as string,
        releaseId: input.releaseId as string,
        previousReleaseId: previous?.releaseId ?? null,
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
      case process.env.PROMOTION_POLICY_CONFIG_TABLE:
        return { Item: state.policyRows[input.Key.orgId] };
      case process.env.AGENT_RELEASES_TABLE:
        return { Item: state.releaseRows[input.Key.releaseId] };
      case process.env.ENVIRONMENT_RELEASE_POINTERS_TABLE:
        return {
          Item: state.pointerRows[
            `${input.Key.orgId}|${input.Key.agentTargetId_environment}`
          ],
        };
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
    if (input.TableName === process.env.AGENT_RELEASES_TABLE) {
      // attribute_not_exists(releaseId): a second put of one release fails.
      if (state.releaseRows[input.Item.releaseId]) {
        const err = new Error("conditional check failed");
        err.name = "ConditionalCheckFailedException";
        throw err;
      }
      state.releaseRows[input.Item.releaseId] = input.Item;
    }
    if (input.TableName === process.env.GOVERNANCE_LEDGER_TABLE) {
      state.ledgerRows.push(input.Item);
    }
    return {};
  });
  // The pointer store's one write: the pointer and its history row, together.
  ddbMock.on(TransactWriteCommand).callsFake((input) => {
    for (const item of input.TransactItems ?? []) {
      const put = item.Put;
      if (!put) continue;
      if (put.TableName === process.env.ENVIRONMENT_RELEASE_POINTERS_TABLE) {
        state.pointerRows[
          `${put.Item.orgId}|${put.Item.agentTargetId_environment}`
        ] = put.Item;
      } else if (
        put.TableName === process.env.ENVIRONMENT_RELEASE_POINTER_HISTORY_TABLE
      ) {
        state.historyRows.push(put.Item);
      }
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
    expect(state.promoteInputs).toHaveLength(1);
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

describe("release-path smoke harness preflights the first-release promotion policy (CIT-777)", () => {
  const RUNBOOK = path.resolve(
    __dirname,
    "../../scripts/smoke/release-path/RUNBOOK.md",
  );
  const GRAPHQL_WRITES = [
    "CreateExecSpec",
    "SubmitExecSpec",
    "ApproveExecSpec",
    "CreateEvalSuite",
    "AddEvalCase",
    "FreezeEvalSuite",
    "CutAgentRelease",
    "PromotePointer",
  ];

  /** The argument of setPromotionPolicy that RUNBOOK.md step 1e tells the
   * operator to send, parsed from the document itself so the two cannot
   * drift. AppSync hands an AWSJSON argument to the Lambda as a parsed object. */
  function runbookStep1eCall(): { orgId: string; overrides: unknown } {
    const text = fs.readFileSync(RUNBOOK, "utf8");
    const start = text.indexOf("#### 1e.");
    expect(start).toBeGreaterThan(-1);
    const next = text.indexOf("\n### ", start);
    const section = text.slice(start, next === -1 ? undefined : next);
    const mutation =
      /```graphql\n(mutation \{\n\s+setPromotionPolicy[\s\S]*?)```/.exec(
        section,
      )?.[1];
    expect(mutation).toBeDefined();
    const orgId = /orgId: "([^"]+)"/.exec(mutation!)?.[1];
    const quoted = /perEnvironmentPolicyOverrides: ("(?:[^"\\]|\\.)*")/.exec(
      mutation!,
    )?.[1];
    expect(orgId).toBeDefined();
    expect(quoted).toBeDefined();
    return { orgId: orgId!, overrides: JSON.parse(JSON.parse(quoted!)) };
  }

  function setPolicyEvent(groups: string[], org: string) {
    const { orgId, overrides } = runbookStep1eCall();
    return {
      info: { fieldName: "setPromotionPolicy" },
      identity: {
        sub: "operator-sub",
        "cognito:groups": groups,
        "custom:organization": org,
      },
      arguments: { orgId, input: { perEnvironmentPolicyOverrides: overrides } },
    } as unknown as Parameters<typeof promotionPolicyHandler>[0];
  }

  describe("the preflight", () => {
    test("with the operator's policy in place the run goes through and reads only the fixture organisation's row", async () => {
      await runSmoke();
      expect(state.policyReads.length).toBeGreaterThan(0);
      expect(new Set(state.policyReads)).toEqual(new Set([SENTINEL_ORG]));
      expect(state.operations).toContain("PromotePointer");
    });

    test("without the policy row the run stops at the preflight, names RUNBOOK.md step 1e and the gate's reasons, and writes nothing", async () => {
      delete state.policyRows[SENTINEL_ORG];
      const err = await runSmoke().then(
        () => "",
        (e: unknown) => String(e),
      );
      expect(err).toMatch(/RUNBOOK\.md/);
      expect(err).toMatch(/step 1e/);
      expect(err).toContain(SENTINEL_ORG);
      expect(err).toContain("NO_BASELINE_BOOTSTRAP_DISABLED");
      expect(err).toMatch(/Nothing was written/);
      for (const op of GRAPHQL_WRITES) {
        expect(state.operations).not.toContain(op);
      }
      expect(state.specs).toHaveLength(0);
      expect(state.suites).toHaveLength(0);
      expect(Object.keys(state.evalRuns)).toHaveLength(0);
      expect(state.cutInputs).toHaveLength(0);
      expect(state.promoteInputs).toHaveLength(0);
    });

    test("a policy row that does not allow a first release in DEV stops the run before any write", async () => {
      state.policyRows[SENTINEL_ORG] = {
        orgId: SENTINEL_ORG,
        policy: {},
        perEnvironmentPolicyOverrides: {
          DEV: { allowNoBaselineOnAbsoluteFloors: false },
        },
      };
      await expect(arrange()).rejects.toThrow(/step 1e/);
      expect(state.specs).toHaveLength(0);
      expect(Object.keys(state.evalRuns)).toHaveLength(0);
    });

    test("the preflight comes after the registry-record checks and before the first write", async () => {
      delete state.policyRows[SENTINEL_ORG];
      await expect(arrange()).rejects.toThrow(/step 1e/);
      expect(state.operations).toEqual(["ListProjects", "ListAgentConfigs"]);
    });

    test("the harness's sources send no promotion-policy mutation and write nothing new", () => {
      const dir = path.resolve(__dirname, "../../scripts/smoke/release-path");
      for (const f of fs.readdirSync(dir).filter((n) => n.endsWith(".ts"))) {
        const code = fs
          .readFileSync(path.join(dir, f), "utf8")
          .replace(/\/\*[\s\S]*?\*\//g, "")
          .replace(/^\s*\/\/.*$/gm, "");
        expect([f, /mutation\s+\w*PromotionPolicy/i.test(code)]).toEqual([
          f,
          false,
        ]);
        expect([f, /\bsetPromotionPolicy\s*\(/.test(code)]).toEqual([f, false]);
      }
      // The policy reader is read-only: no write command in its code.
      const reader = fs
        .readFileSync(path.join(dir, "promotion-policy-ddb.ts"), "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "");
      expect(reader).toMatch(/\bGetCommand\b/);
      expect(reader).not.toMatch(
        /\b(PutCommand|UpdateCommand|DeleteCommand|BatchWriteCommand|TransactWriteCommand)\b/,
      );
    });
  });

  describe("the preflight reads the field the way the real policy resolver does", () => {
    const AGENT = REGISTRY_RECORD_ID;
    const rows: [string, Record<string, unknown> | undefined][] = [
      ["no row", undefined],
      ["an empty row", { orgId: SENTINEL_ORG }],
      [
        "the org-wide policy allows it",
        {
          orgId: SENTINEL_ORG,
          policy: { allowNoBaselineOnAbsoluteFloors: true },
        },
      ],
      [
        "the org-wide policy refuses it",
        {
          orgId: SENTINEL_ORG,
          policy: { allowNoBaselineOnAbsoluteFloors: false },
        },
      ],
      [
        "only the DEV override allows it",
        {
          orgId: SENTINEL_ORG,
          perEnvironmentPolicyOverrides: {
            DEV: { allowNoBaselineOnAbsoluteFloors: true },
          },
        },
      ],
      [
        "only the STAGING override allows it",
        {
          orgId: SENTINEL_ORG,
          perEnvironmentPolicyOverrides: {
            STAGING: { allowNoBaselineOnAbsoluteFloors: true },
          },
        },
      ],
      [
        "only the PROD override allows it",
        {
          orgId: SENTINEL_ORG,
          perEnvironmentPolicyOverrides: {
            PROD: { allowNoBaselineOnAbsoluteFloors: true },
          },
        },
      ],
      [
        "the DEV override refuses what the org allows",
        {
          orgId: SENTINEL_ORG,
          policy: { allowNoBaselineOnAbsoluteFloors: true },
          perEnvironmentPolicyOverrides: {
            DEV: { allowNoBaselineOnAbsoluteFloors: false },
          },
        },
      ],
      [
        "the DEV override allows what the org refuses",
        {
          orgId: SENTINEL_ORG,
          policy: { allowNoBaselineOnAbsoluteFloors: false },
          perEnvironmentPolicyOverrides: {
            DEV: { allowNoBaselineOnAbsoluteFloors: true },
          },
        },
      ],
      [
        "a per-agent override for the fixture agent allows it",
        {
          orgId: SENTINEL_ORG,
          perAgentPolicyOverrides: {
            [AGENT]: { allowNoBaselineOnAbsoluteFloors: true },
          },
        },
      ],
      [
        "a per-agent override for another agent allows it",
        {
          orgId: SENTINEL_ORG,
          perAgentPolicyOverrides: {
            "another-agent": { allowNoBaselineOnAbsoluteFloors: true },
          },
        },
      ],
      [
        "the DEV override beats the per-agent override",
        {
          orgId: SENTINEL_ORG,
          perAgentPolicyOverrides: {
            [AGENT]: { allowNoBaselineOnAbsoluteFloors: true },
          },
          perEnvironmentPolicyOverrides: {
            DEV: { allowNoBaselineOnAbsoluteFloors: false },
          },
        },
      ],
      [
        "the field is the string 'true'",
        {
          orgId: SENTINEL_ORG,
          policy: { allowNoBaselineOnAbsoluteFloors: "true" },
        },
      ],
      [
        "the field is the number 1 in the DEV override",
        {
          orgId: SENTINEL_ORG,
          perEnvironmentPolicyOverrides: {
            DEV: { allowNoBaselineOnAbsoluteFloors: 1 },
          },
        },
      ],
      [
        "the per-agent override of another agent holds a wrong type",
        {
          orgId: SENTINEL_ORG,
          perAgentPolicyOverrides: {
            "another-agent": { allowNoBaselineOnAbsoluteFloors: "yes" },
          },
        },
      ],
      ["the policy is an array", { orgId: SENTINEL_ORG, policy: [] }],
      [
        "the row has no orgId",
        { policy: { allowNoBaselineOnAbsoluteFloors: true } },
      ],
    ];

    test.each(rows)("%s", async (_name, row) => {
      if (row) state.policyRows[SENTINEL_ORG] = row;
      else delete state.policyRows[SENTINEL_ORG];
      const real = await resolvePromotionPolicy(SENTINEL_ORG, AGENT, "DEV");
      const harness = await effectiveAllowNoBaseline(row, AGENT, "DEV");
      if (real.ok) {
        expect(harness).toEqual({
          readable: true,
          value: real.policy.allowNoBaselineOnAbsoluteFloors,
        });
      } else {
        expect(harness.readable).toBe(false);
      }
    });

    // CIT-777 review item 1: the real resolver refuses the whole row when ANY
    // policy field of the org policy, of any per-agent override or of any
    // per-environment override has the wrong primitive type, not only the one
    // field the harness reads.
    const WRONG_TYPE: Record<string, unknown> = {
      taskSuccessMin: "0.9",
      policyComplianceMin: "1",
      latencyP95TargetMs: "5000",
      avgCostBudgetUsd: "1",
      minSampleCount: "5",
      requiredGateClasses: [1],
      maxEvidenceAgeDays: "7",
      allowNoBaselineOnAbsoluteFloors: "true",
      canaryMaxBasisPoints: "2500",
    };
    const ALLOW_DEV = {
      DEV: { allowNoBaselineOnAbsoluteFloors: true },
    };
    /** The row holding one wrong-typed field at one place, plus a DEV override
     * that allows a first release (what would otherwise be accepted). */
    function rowWith(place: string, field: string, value: unknown) {
      const bad = { [field]: value };
      switch (place) {
        case "policy":
          return {
            orgId: SENTINEL_ORG,
            policy: bad,
            perEnvironmentPolicyOverrides: ALLOW_DEV,
          };
        case "the fixture agent's override":
          return {
            orgId: SENTINEL_ORG,
            perAgentPolicyOverrides: { [AGENT]: bad },
            perEnvironmentPolicyOverrides: ALLOW_DEV,
          };
        case "another agent's override":
          return {
            orgId: SENTINEL_ORG,
            perAgentPolicyOverrides: { "another-agent": bad },
            perEnvironmentPolicyOverrides: ALLOW_DEV,
          };
        case "the DEV override":
          return {
            orgId: SENTINEL_ORG,
            perEnvironmentPolicyOverrides: {
              DEV: { allowNoBaselineOnAbsoluteFloors: true, ...bad },
            },
          };
        default:
          return {
            orgId: SENTINEL_ORG,
            perEnvironmentPolicyOverrides: {
              DEV: { allowNoBaselineOnAbsoluteFloors: true },
              STAGING: bad,
            },
          };
      }
    }
    const PLACES = [
      "policy",
      "the fixture agent's override",
      "another agent's override",
      "the DEV override",
      "the STAGING override",
    ];
    const matrix = Object.keys(WRONG_TYPE).flatMap((field) =>
      PLACES.map((place) => [field, place] as [string, string]),
    );

    test.each(matrix)(
      "a wrong-typed %s in %s makes the row unreadable for the real resolver and for the harness",
      async (field, place) => {
        const row = rowWith(place, field, WRONG_TYPE[field]);
        state.policyRows[SENTINEL_ORG] = row;
        const real = await resolvePromotionPolicy(SENTINEL_ORG, AGENT, "DEV");
        const harness = await effectiveAllowNoBaseline(row, AGENT, "DEV");
        expect(real.ok).toBe(false);
        expect(harness.readable).toBe(false);
        await expect(arrange()).rejects.toThrow(/unreadable/);
        expect(state.specs).toHaveLength(0);
      },
    );

    test.each([
      ["a null field", { taskSuccessMin: null }],
      ["a string where a string array belongs", { requiredGateClasses: "a" }],
      ["an array holding a number", { requiredGateClasses: ["a", 2] }],
      ["an object where a number belongs", { minSampleCount: {} }],
      [
        "an array where a boolean belongs",
        { allowNoBaselineOnAbsoluteFloors: [] },
      ],
    ])("%s is unreadable for both", async (_name, bad) => {
      const row = {
        orgId: SENTINEL_ORG,
        policy: bad,
        perEnvironmentPolicyOverrides: ALLOW_DEV,
      };
      state.policyRows[SENTINEL_ORG] = row;
      const real = await resolvePromotionPolicy(SENTINEL_ORG, AGENT, "DEV");
      expect(real.ok).toBe(false);
      expect((await effectiveAllowNoBaseline(row, AGENT, "DEV")).readable).toBe(
        false,
      );
    });

    // The near misses: right type, wrong range. The real resolver drops such a
    // field and keeps the row, so the harness must keep reading it too.
    test.each([
      ["a rate above 1", { taskSuccessMin: 5 }],
      ["a negative count", { minSampleCount: -3 }],
      ["a basis-point ceiling above 10000", { canaryMaxBasisPoints: 99999 }],
      ["a string array of gate classes", { requiredGateClasses: ["x"] }],
      ["an empty gate class list", { requiredGateClasses: [] }],
    ])(
      "%s keeps the row readable, as for the real resolver",
      async (_n, ok) => {
        const row = {
          orgId: SENTINEL_ORG,
          policy: ok,
          perEnvironmentPolicyOverrides: ALLOW_DEV,
        };
        state.policyRows[SENTINEL_ORG] = row;
        const real = await resolvePromotionPolicy(SENTINEL_ORG, AGENT, "DEV");
        expect(real.ok).toBe(true);
        expect(await effectiveAllowNoBaseline(row, AGENT, "DEV")).toEqual({
          readable: true,
          value: true,
        });
      },
    );

    test("the harness checks exactly the fields the real PromotionPolicy has", async () => {
      const { DEFAULT_PROMOTION_POLICY } =
        await import("../src/lambda/utils/release-gate");
      const preflight =
        await import("../../scripts/smoke/release-path/promotion-policy-preflight");
      expect(Object.keys(preflight.POLICY_FIELD_TYPES).sort()).toEqual(
        Object.keys(DEFAULT_PROMOTION_POLICY).sort(),
      );
      // The wrong-type table above covers every one of them too.
      expect(Object.keys(WRONG_TYPE).sort()).toEqual(
        Object.keys(DEFAULT_PROMOTION_POLICY).sort(),
      );
    });

    test("an unreadable row is not accepted by the harness: the run stops at the preflight", async () => {
      state.policyRows[SENTINEL_ORG] = {
        orgId: SENTINEL_ORG,
        policy: { allowNoBaselineOnAbsoluteFloors: "true" },
      };
      const err = await arrange().then(
        () => "",
        (e: unknown) => String(e),
      );
      expect(err).toMatch(/unreadable/);
      expect(err).toMatch(/step 1e/);
      expect(state.specs).toHaveLength(0);
    });
  });

  describe("the operator step in RUNBOOK.md", () => {
    test("the written call is the DEV override of the fixture organisation and nothing else", () => {
      expect(runbookStep1eCall()).toEqual({
        orgId: SENTINEL_ORG,
        overrides: { DEV: { allowNoBaselineOnAbsoluteFloors: true } },
      });
    });

    test.each([["org-admin"], ["admin"]])(
      "as %s of the fixture organisation, the call goes through the real handler, and the row it writes passes the preflight",
      async (group) => {
        delete state.policyRows[SENTINEL_ORG];
        await promotionPolicyHandler(setPolicyEvent([group], SENTINEL_ORG));
        const puts = ddbMock.commandCalls(PutCommand, {
          TableName: process.env.PROMOTION_POLICY_CONFIG_TABLE,
        });
        expect(puts).toHaveLength(1);
        const item = puts[0].args[0].input.Item as Record<string, unknown>;
        expect(item.orgId).toBe(SENTINEL_ORG);
        state.policyRows[SENTINEL_ORG] = item;

        await expect(arrange()).resolves.toBeDefined();
        // DEV only: the other environments keep the default.
        for (const env of ["STAGING", "PROD"] as const) {
          const r = await resolvePromotionPolicy(
            SENTINEL_ORG,
            REGISTRY_RECORD_ID,
            env,
          );
          expect(r.ok && r.policy.allowNoBaselineOnAbsoluteFloors).toBe(false);
        }
        const dev = await resolvePromotionPolicy(
          SENTINEL_ORG,
          REGISTRY_RECORD_ID,
          "DEV",
        );
        expect(dev.ok && dev.policy.allowNoBaselineOnAbsoluteFloors).toBe(true);
      },
    );

    test("the fixture user's role (architect) cannot send it, and nothing is written", async () => {
      await expect(
        promotionPolicyHandler(setPolicyEvent(["architect"], SENTINEL_ORG)),
      ).rejects.toThrow(/admin role required/);
      expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
    });

    test.each([["org-admin"], ["admin"]])(
      "as %s of another organisation, the call is refused (no platform-admin exemption) and nothing is written",
      async (group) => {
        await expect(
          promotionPolicyHandler(setPolicyEvent([group], "Some Other Org")),
        ).rejects.toThrow(/orgId does not match your organization/);
        expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
      },
    );
  });

  describe("the real promotion resolver and gate", () => {
    /** The harness's own steps through the real pointer resolver. */
    async function cutHarnessRelease() {
      const arranged = await arrange();
      const cut = await fakeAppsync("t", "mutation CutAgentRelease", {
        input: buildCutInput(arranged),
      });
      const release = (cut as { cutAgentRelease: { releaseId: string } })
        .cutAgentRelease;
      return { arranged, releaseId: release.releaseId };
    }
    const FLOORS_MET = JSON.stringify([
      {
        dimension: "task_success",
        scoredCount: 5,
        notApplicableCount: 0,
        unknownCount: 0,
        pendingCount: 0,
        passRate: 1,
      },
    ]);
    const FIXTURE_USER = {
      userId: "fixture-user",
      username: "smoke-release-fixture",
      groups: ["architect"],
      roles: ["architect"],
    };

    beforeEach(() => {
      state.realPromotion = true;
      jest
        .spyOn(governanceFlag, "getGovernanceEnforce")
        .mockResolvedValue("strict");
    });

    test("under the default policy the gate refuses the harness's first release with the two bootstrap reasons (what the preflight prevents)", async () => {
      const { arranged, releaseId } = await cutHarnessRelease();
      delete state.policyRows[SENTINEL_ORG];
      const release = state.releaseRows[releaseId] as never;
      const err = await validateReleaseGate(
        release,
        "DEV",
        SENTINEL_ORG,
        FIXTURE_USER,
      ).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(ReleaseGateError);
      expect(String(err)).toContain("NO_BASELINE_BOOTSTRAP_DISABLED");
      expect(arranged.callerOrgId).toBe(SENTINEL_ORG);
    });

    test("with the operator's policy in place the gate accepts the harness's first release once the run meets the floors, and the promotion moves the DEV pointer", async () => {
      const { arranged, releaseId } = await cutHarnessRelease();
      state.evalRuns[arranged.evalRunId].scoreAggregates = FLOORS_MET;
      const release = state.releaseRows[releaseId] as never;
      await expect(
        validateReleaseGate(release, "DEV", SENTINEL_ORG, FIXTURE_USER),
      ).resolves.toBeUndefined();

      // The promotion with the approval strict mode asks for.
      const moved = await promoteEnvironmentReleasePointer(
        {
          agentTargetId: arranged.agentTargetId,
          environment: "DEV",
          releaseId,
          approval: { approved: true },
        },
        FIXTURE_USER,
        SENTINEL_ORG,
      );
      expect(moved.releaseId).toBe(releaseId);
      expect(moved.version).toBe(1);
      expect(moved.previousReleaseId).toBeNull();
      expect(Object.keys(state.pointerRows)).toHaveLength(1);
    });

    test("the harness's own seeded eval run carries the scores the gate needs, so the real gate accepts it with the operator's policy (no manual scores)", async () => {
      const { arranged, releaseId } = await cutHarnessRelease();
      const run = state.evalRuns[arranged.evalRunId];
      const aggregates = JSON.parse(String(run.scoreAggregates)) as {
        dimension: string;
        scoredCount: number;
        passRate: number;
      }[];
      const taskSuccess = aggregates.find(
        (a) => a.dimension === "task_success",
      );
      expect(taskSuccess?.scoredCount).toBeGreaterThanOrEqual(5);
      expect(taskSuccess?.passRate).toBeGreaterThanOrEqual(0.9);
      const release = state.releaseRows[releaseId] as never;
      await expect(
        validateReleaseGate(release, "DEV", SENTINEL_ORG, FIXTURE_USER),
      ).resolves.toBeUndefined();
    });

    test("the seeded score is what the gate reads: without it the real gate refuses with THRESHOLD_FAILED", async () => {
      const { arranged, releaseId } = await cutHarnessRelease();
      delete state.evalRuns[arranged.evalRunId].scoreAggregates;
      const release = state.releaseRows[releaseId] as never;
      const err = await validateReleaseGate(
        release,
        "DEV",
        SENTINEL_ORG,
        FIXTURE_USER,
      ).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(ReleaseGateError);
      expect(String(err)).toContain("THRESHOLD_FAILED");
    });

    test("a rerun seeds nothing twice: one run row", async () => {
      const first = await arrange();
      const second = await arrange();
      expect(second.evalRunId).toBe(first.evalRunId);
      expect(Object.keys(state.evalRuns)).toHaveLength(1);
    });

    test("a run row that an earlier harness seeded without scores is not reused: the run id is new and carries scores", async () => {
      const { createHash } = await import("crypto");
      const v5 = (name: string, ns: string) => {
        const nsBytes = Buffer.from(ns.replace(/-/g, ""), "hex");
        const h = createHash("sha1")
          .update(Buffer.concat([nsBytes, Buffer.from(name, "utf8")]))
          .digest();
        h[6] = (h[6] & 0x0f) | 0x50;
        h[8] = (h[8] & 0x3f) | 0x80;
        const x = h.subarray(0, 16).toString("hex");
        return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
      };
      const first = await arrange();
      const oldId = v5(
        `${first.evalSuiteId}:${first.evalSuiteVersion}:v0.0.1-smoke:SMOKE-RELEASE-FIXTURE-EVAL-IDEMPOTENCY-KEY`,
        "1b7e3b2a-6b7b-4b9a-9c9b-4b7b2a6b7b3a",
      );
      expect(first.evalRunId).not.toBe(oldId);
      // The earlier harness's row sits in the table, unscored: it is never read.
      state.evalRuns[oldId] = { evalRunId: oldId, status: "COMPLETED" };
      const again = await arrange();
      expect(again.evalRunId).toBe(first.evalRunId);
      expect(state.evalRuns[again.evalRunId].scoreAggregates).toBeDefined();
      expect(state.evalRuns[oldId].scoreAggregates).toBeUndefined();
    });

    test("under strict governance mode the real resolver refuses a promotion input without approval", async () => {
      const { arranged, releaseId } = await cutHarnessRelease();
      await expect(
        promoteEnvironmentReleasePointer(
          {
            agentTargetId: arranged.agentTargetId,
            environment: "DEV",
            releaseId,
          },
          FIXTURE_USER,
          SENTINEL_ORG,
        ),
      ).rejects.toBeInstanceOf(ReleaseApprovalRequiredError);
    });

    test("a whole run passes the real gate under strict mode with its approval: one promotion, the DEV pointer at version 1 (CIT-777, decision D5 B)", async () => {
      await runSmoke();
      expect(state.promoteInputs).toHaveLength(1);
      expect(state.promoteInputs[0].approval).toEqual({
        approved: true,
        justification: expect.stringMatching(/smoke/i),
      });
      const pointers = Object.values(state.pointerRows);
      expect(pointers).toHaveLength(1);
      expect(pointers[0].version).toBe(1);
      expect(pointers[0].previousReleaseId ?? null).toBeNull();
      expect(state.ledgerRows.length).toBeGreaterThan(0);
    });

    test("a rerun finds the pointer on this run's release, promotes nothing more and says so (the repeat promotion is gone)", async () => {
      await runSmoke();
      const logs = console.log as unknown as jest.Mock;
      logs.mockClear();
      await expect(runSmoke()).resolves.toBeUndefined();
      // Still the one promotion of the first run: no second send, no new
      // pointer version, no second pointer row.
      expect(state.promoteInputs).toHaveLength(1);
      const pointers = Object.values(state.pointerRows);
      expect(pointers).toHaveLength(1);
      expect(pointers[0].version).toBe(1);
      const said = logs.mock.calls.map((c) => c.join(" ")).join("\n");
      expect(said).toMatch(/did not promote/i);
      expect(said).toMatch(/version 1/);
    });

    test("a pointer that already names this run's release is accepted whatever its version", async () => {
      await runSmoke();
      const [key] = Object.keys(state.pointerRows);
      state.pointerRows[key].version = 7;
      await expect(runSmoke()).resolves.toBeUndefined();
      expect(state.promoteInputs).toHaveLength(1);
      expect(Object.values(state.pointerRows)[0].version).toBe(7);
    });

    test("a pointer that names another release stops the run: the harness does not promote over a baseline and writes nothing", async () => {
      await runSmoke();
      const [key] = Object.keys(state.pointerRows);
      state.pointerRows[key].releaseId = "0".repeat(64);
      const before = JSON.stringify(state.pointerRows);
      await expect(runSmoke()).rejects.toThrow(
        /does not name the release this run cut/,
      );
      expect(state.promoteInputs).toHaveLength(1);
      expect(JSON.stringify(state.pointerRows)).toBe(before);
    });

    test("a pointer of another agent or organisation is not taken for the fixture's", async () => {
      await runSmoke();
      const [key] = Object.keys(state.pointerRows);
      state.pointerRows[key].agentTargetId = "some-other-agent";
      await expect(runSmoke()).rejects.toThrow(/another organisation or agent/);
      expect(state.promoteInputs).toHaveLength(1);
    });

    test("the repeat promotion the old harness sent is still refused by the real gate with NOTHING_TO_COMPARE, which is why the smoke no longer sends it", async () => {
      await runSmoke();
      // A direct second promotion through the real resolver is what the old
      // harness sent. With the pointer in place the gate has a baseline and
      // compares case by case; the seeded run has no case-result rows, so no
      // case is present in both runs.
      const arranged = await arrange();
      const releaseId = Object.values(state.pointerRows)[0].releaseId as string;
      const err = await promoteEnvironmentReleasePointer(
        {
          agentTargetId: arranged.agentTargetId,
          environment: "DEV",
          releaseId,
          approval: { approved: true },
        },
        FIXTURE_USER,
        SENTINEL_ORG,
      ).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(ReleaseGateError);
      expect(String(err)).toContain("NOTHING_TO_COMPARE");
    });

    test("the whole run without the operator's policy stops at the preflight, so the gate never refuses it", async () => {
      delete state.policyRows[SENTINEL_ORG];
      await expect(runSmoke()).rejects.toThrow(/step 1e/);
      expect(state.promoteInputs).toHaveLength(0);
    });

    test("the harness sends the promotion mutation from one place only", () => {
      const code = fs
        .readFileSync(
          path.resolve(
            __dirname,
            "../../scripts/smoke/release-path/run-smoke.ts",
          ),
          "utf8",
        )
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, "");
      // The document, and one request that uses it: no repeat promotion.
      expect(code.match(/\bPROMOTE_POINTER\b/g)).toHaveLength(2);
    });

    test("the harness only ever asks for the approval of its own fixture promotion into DEV", () => {
      const code = fs
        .readFileSync(
          path.resolve(
            __dirname,
            "../../scripts/smoke/release-path/run-smoke.ts",
          ),
          "utf8",
        )
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, "");
      expect(code.match(/approved: true/g)).toHaveLength(1);
      expect(code).toMatch(/environment: SENTINEL_ENVIRONMENT/);
    });
  });
});

describe("release-path smoke harness preflights the fixture organisation's name reservation (CIT-805)", () => {
  const SDK_FAILURE = Object.assign(
    new Error(
      "User: arn:aws:iam::123456789012:user/operator is not authorized to perform: dynamodb:GetItem",
    ),
    { name: "AccessDeniedException" },
  );

  async function organisationPreflight() {
    return import("../../scripts/smoke/release-path/organisation-preflight");
  }

  test("with the reservation in place the run goes through, and the harness reads only that one key", async () => {
    await runSmoke();
    expect(new Set(state.orgReads)).toEqual(new Set([ORG_RESERVATION_KEY]));
    expect(state.operations).toContain("PromotePointer");
  });

  test("without the reservation the run stops before any AppSync call, names createOrganization and RUNBOOK.md step 1b, and writes nothing", async () => {
    delete state.orgItems[ORG_RESERVATION_KEY];
    const err = await runSmoke().then(
      () => "",
      (e: unknown) => String(e),
    );
    expect(err).toMatch(/createOrganization/);
    expect(err).toContain(SENTINEL_ORG);
    expect(err).toMatch(/RUNBOOK\.md/);
    expect(err).toMatch(/step 1b/);
    expect(err).toMatch(/Nothing was written/);
    expect(state.operations).toEqual([]);
    expect(state.policyReads).toEqual([]);
    expect(state.specs).toHaveLength(0);
    expect(state.suites).toHaveLength(0);
    expect(Object.keys(state.evalRuns)).toHaveLength(0);
    expect(state.cutInputs).toHaveLength(0);
    expect(state.promoteInputs).toHaveLength(0);
  });

  test("a tombstoned name is refused: the organisation was deleted and its name can never be reused", async () => {
    state.orgItems[ORG_RESERVATION_KEY] = {
      orgId: ORG_RESERVATION_KEY,
      itemType: "name_tombstone",
      name: SENTINEL_ORG,
      createdAt: "2026-12-01T00:00:00.000Z",
      tombstonedAt: "2026-12-02T00:00:00.000Z",
    };
    const err = await arrange().then(
      () => "",
      (e: unknown) => String(e),
    );
    expect(err).toMatch(/deleted/);
    expect(err).toMatch(/never be reused|cannot be reused/);
    expect(err).toMatch(/Nothing was written/);
    expect(state.operations).toEqual([]);
  });

  test.each([
    ["no row", undefined],
    [
      "a reservation",
      { orgId: ORG_RESERVATION_KEY, itemType: "name_reservation" },
    ],
    ["a tombstone", { orgId: ORG_RESERVATION_KEY, itemType: "name_tombstone" }],
    [
      "a row of another item type",
      { orgId: ORG_RESERVATION_KEY, itemType: "x" },
    ],
  ])(
    "%s: the harness accepts the name exactly when the real assertOrgNameExists does",
    async (_name, item) => {
      if (item) state.orgItems[ORG_RESERVATION_KEY] = item;
      else delete state.orgItems[ORG_RESERVATION_KEY];
      const { assertOrgNameExists } = await import("../src/utils/org-name");
      const real = await assertOrgNameExists(
        {
          send: async () => ({ Item: item }),
        } as never,
        "t",
        SENTINEL_ORG,
      ).then(
        () => true,
        () => false,
      );
      const { assertFixtureOrganisationExists } = await organisationPreflight();
      const harness = await assertFixtureOrganisationExists(SENTINEL_ORG).then(
        () => true,
        () => false,
      );
      expect(harness).toBe(real);
    },
  );

  test("a failed read stops the run before any write and does not echo the SDK message (it can hold an ARN)", async () => {
    state.orgFailure = SDK_FAILURE;
    const err = await arrange().then(
      () => "",
      (e: unknown) => String(e),
    );
    expect(err).toContain("ORGANIZATIONS_TABLE");
    expect(err).toContain("AccessDeniedException");
    expect(err).toMatch(/Nothing was written/);
    expect(err).not.toMatch(/arn:aws|123456789012/);
    expect(state.operations).toEqual([]);
  });

  test("a failed policy read stops the run before any write and does not echo the SDK message either", async () => {
    state.policyFailure = SDK_FAILURE;
    const err = await arrange().then(
      () => "",
      (e: unknown) => String(e),
    );
    expect(err).toContain("PROMOTION_POLICY_CONFIG_TABLE");
    expect(err).toMatch(/Nothing was written/);
    expect(err).not.toMatch(/arn:aws|123456789012/);
    expect(state.specs).toHaveLength(0);
  });

  test("the table name is a required variable of the harness", async () => {
    const { REQUIRED_ENV } =
      await import("../../scripts/smoke/release-path/env");
    expect(REQUIRED_ENV).toContain("ORGANIZATIONS_TABLE");
  });

  test("the reader is read-only and the harness issues no organisation mutation", () => {
    const dir = path.resolve(__dirname, "../../scripts/smoke/release-path");
    const reader = fs
      .readFileSync(path.join(dir, "organisation-ddb.ts"), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "");
    expect(reader).toMatch(/\bGetCommand\b/);
    expect(reader).not.toMatch(
      /\b(PutCommand|UpdateCommand|DeleteCommand|BatchWriteCommand|TransactWriteCommand)\b/,
    );
    for (const f of fs.readdirSync(dir).filter((n) => n.endsWith(".ts"))) {
      const code = fs
        .readFileSync(path.join(dir, f), "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, "");
      expect([f, /mutation\s+\w*Organi[sz]ation/i.test(code)]).toEqual([
        f,
        false,
      ]);
    }
  });
});
