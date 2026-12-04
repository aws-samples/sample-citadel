/**
 * The publish precondition "a multi-agent app needs a workflow" reads the
 * app's workflow list from the AppsTable #META row. The registry manifest's
 * `workflowIds` is an informational mirror that goes stale (deleteWorkflow
 * clears #META.workflowIds and skips the mirror), so it must never satisfy
 * the check.
 */
process.env.REGISTRY_ID = "test-registry-id";

import { ApiGatewayV2Client } from "@aws-sdk/client-apigatewayv2";
import {
  DynamoDBDocumentClient,
  QueryCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { EventBridgeClient } from "@aws-sdk/client-eventbridge";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { mockClient } from "aws-sdk-client-mock";

import {
  seedMockRegistry,
  resetMockRegistry,
} from "./fixtures/registry-service-mock";

jest.mock("../../services/registry-service", () => {
  const { getMockRegistryService } = jest.requireActual(
    "./fixtures/registry-service-mock",
  );
  const actual = jest.requireActual("../../services/registry-service");
  return {
    RegistryService: jest
      .fn()
      .mockImplementation(() => getMockRegistryService()),
    TypeMismatchError: actual.TypeMismatchError,
    RegistryLifecycleError: actual.RegistryLifecycleError,
  };
});

jest.mock("../../utils/governance-ledger-writer", () => ({
  ...jest.requireActual("../../utils/governance-ledger-writer"),
  writeAuditRow: jest.fn().mockResolvedValue("finding-1"),
}));

import {
  validatePublishPreconditions,
  publishApp,
  AppMetadata,
  ComponentItem,
} from "../app-publish-handler";
import { PolicyManager } from "../../utils/policy-manager";

const APP_ID = "app-wf-source-1";
const OWNER_ID = "user-wf-source";
const APP_ORG = "org-wf-source";
const OWNER_EVENT = {
  identity: {
    sub: OWNER_ID,
    claims: { sub: OWNER_ID, "custom:organization": APP_ORG },
  },
};

const ddbMock = mockClient(DynamoDBDocumentClient);

const TWO_READY_AGENTS: ComponentItem[] = [
  { sortId: "AGENT#agent-a", agentId: "agent-a", status: "READY" },
  { sortId: "AGENT#agent-b", agentId: "agent-b", status: "READY" },
];

function makeMetadata(workflowIds: string[]): AppMetadata {
  return {
    appId: APP_ID,
    name: "Workflow Source App",
    status: "ACTIVE",
    workflowIds,
    orgId: APP_ORG,
    sortId: "METADATA",
    groupId: `APP#${APP_ID}`,
    version: 1,
  };
}

const WORKFLOW_ERROR = "Multi-agent apps require at least one workflow";

describe("validatePublishPreconditions reads workflowIds from the #META row", () => {
  test("a multi-agent app whose #META list is empty is refused", () => {
    const errors = validatePublishPreconditions(
      makeMetadata([]),
      TWO_READY_AGENTS,
    );
    expect(errors).toContainEqual(expect.stringContaining(WORKFLOW_ERROR));
  });

  test("a multi-agent app whose #META list has a workflow passes the check", () => {
    const errors = validatePublishPreconditions(
      makeMetadata(["wf-1"]),
      TWO_READY_AGENTS,
    );
    expect(errors.some((e) => e.includes(WORKFLOW_ERROR))).toBe(false);
  });

  test("a single-agent app needs no workflow", () => {
    const errors = validatePublishPreconditions(makeMetadata([]), [
      TWO_READY_AGENTS[0],
    ]);
    expect(errors.some((e) => e.includes(WORKFLOW_ERROR))).toBe(false);
  });
});

describe("publishApp ignores the registry manifest's workflowIds", () => {
  beforeEach(() => {
    resetMockRegistry();
    ddbMock.reset();
    ddbMock.on(UpdateCommand).resolves({});
  });

  function makeDeps() {
    return {
      docClient: DynamoDBDocumentClient.from(new DynamoDBClient({})),
      apiGwClient: new ApiGatewayV2Client({}),
      eventBridgeClient: new EventBridgeClient({}),
      policyManager: {} as unknown as PolicyManager,
      appsTable: "citadel-apps-test",
      eventBusName: "citadel-agents-test",
      environment: "dev",
      authorizerFnArn: "arn:aws:lambda:us-east-1:123:function:auth",
      region: "us-east-1",
    };
  }

  test("a stale manifest list does not satisfy the workflow precondition", async () => {
    seedMockRegistry("agent", APP_ID, {
      name: "Workflow Source App",
      status: "APPROVED",
      customDescriptorContent: JSON.stringify({
        appId: APP_ID,
        manifest: {
          orgId: APP_ORG,
          createdBy: OWNER_ID,
          access: {},
          workflowIds: ["wf-stale"],
          agentBindings: [
            { agentId: "agent-a", status: "READY" },
            { agentId: "agent-b", status: "READY" },
          ],
        },
      }),
    });
    ddbMock.on(QueryCommand).resolves({ Items: [makeMetadata([])] });

    await expect(
      publishApp(APP_ID, OWNER_ID, OWNER_EVENT, makeDeps()),
    ).rejects.toThrow(WORKFLOW_ERROR);
  });
});
