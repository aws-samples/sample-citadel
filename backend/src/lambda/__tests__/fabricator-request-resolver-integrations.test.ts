/**
 * requestAgentCreation keeps the integrations the Create Worker wizard ticked
 * (CIT-831).
 *
 * The ids used to reach the Fabricator only as prose in `taskDetails`, so the
 * fabricated agent was stored with `requiredPermissions.integrations: []`.
 * They now also travel as `agent_input.integrationBindings`, which
 * arbiter/fabricator/index.py turns into the agent's `requiredPermissions`
 * (permission_deriver.derive_required_permissions). Each id is checked against
 * the caller's organisation before anything is sent.
 */
import { SQSClient, SendMessageCommand } from "@aws-sdk/client-sqs";
import {
  DynamoDBDocumentClient,
  PutCommand,
  QueryCommand,
} from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";

const sqsMock = mockClient(SQSClient);
const ddbMock = mockClient(DynamoDBDocumentClient);

process.env.FABRICATOR_QUEUE_URL = "https://sqs.test/queue";
process.env.FABRICATION_JOBS_TABLE = "citadel-fabrication-jobs-test";

import { handler } from "../fabricator-request-resolver";
import { ALL_ORGS } from "../../utils/org-constants";

const ID_A = "5dc3b769-4838-46e2-92e1-207bfadd10c4";
const ID_B = "0b9f1c2e-7f34-4d57-9d0e-2f6f1d3a8b11";

const makeEvent = (
  fieldName: string,
  input: Record<string, unknown>,
  identity: Record<string, unknown> = {
    sub: "user-123",
    "custom:organization": "org-caller",
    "cognito:groups": ["architect"],
  },
) => ({
  info: { fieldName },
  arguments: { input },
  identity,
});

function integrationRow(id: string, orgId: string, type = "AWS_LAMBDA") {
  return { integrationId: id, orgId, integrationType: type, status: "TESTED" };
}

function sentBody(): { agent_input: Record<string, unknown> } {
  const call = sqsMock.commandCalls(SendMessageCommand)[0];
  return JSON.parse(call.args[0].input.MessageBody as string);
}

describe("requestAgentCreation keeps the ticked integrations (CIT-831)", () => {
  beforeEach(() => {
    sqsMock.reset();
    ddbMock.reset();
    sqsMock.on(SendMessageCommand).resolves({ MessageId: "m1" });
    ddbMock.on(PutCommand).resolves({});
    process.env.INTEGRATIONS_TABLE = "citadel-integrations-test";
  });

  afterEach(() => {
    delete process.env.INTEGRATIONS_TABLE;
  });

  test("sends each ticked integration of the caller's organisation as an integrationBinding", async () => {
    ddbMock
      .on(QueryCommand, {
        ExpressionAttributeValues: { ":id": ID_A },
      })
      .resolves({ Items: [integrationRow(ID_A, "org-caller")] });

    await handler(
      makeEvent("requestAgentCreation", {
        agentName: "DocAgent",
        taskDescription: "read a document",
        integrations: [ID_A],
      }),
    );

    expect(sentBody().agent_input.integrationBindings).toEqual([
      { integrationId: ID_A, integrationType: "AWS_LAMBDA" },
    ]);
  });

  test("looks each id up on IntegrationIdIndex of the integrations table", async () => {
    ddbMock
      .on(QueryCommand)
      .resolves({ Items: [integrationRow(ID_A, "org-caller")] });

    await handler(
      makeEvent("requestAgentCreation", {
        agentName: "DocAgent",
        taskDescription: "read a document",
        integrations: [ID_A],
      }),
    );

    const query = ddbMock.commandCalls(QueryCommand)[0].args[0].input;
    expect(query.TableName).toBe("citadel-integrations-test");
    expect(query.IndexName).toBe("IntegrationIdIndex");
  });

  test("an integration shared with All Organizations is accepted and sent as a binding", async () => {
    ddbMock
      .on(QueryCommand)
      .resolves({ Items: [integrationRow(ID_A, ALL_ORGS)] });

    await handler(
      makeEvent("requestAgentCreation", {
        agentName: "DocAgent",
        taskDescription: "read a document",
        integrations: [ID_A],
      }),
    );

    expect(sentBody().agent_input.integrationBindings).toEqual([
      { integrationId: ID_A, integrationType: "AWS_LAMBDA" },
    ]);
  });

  test("an id given twice is bound once", async () => {
    ddbMock
      .on(QueryCommand)
      .resolves({ Items: [integrationRow(ID_A, "org-caller")] });

    await handler(
      makeEvent("requestAgentCreation", {
        agentName: "DocAgent",
        taskDescription: "read a document",
        integrations: [ID_A, ID_A],
      }),
    );

    expect(sentBody().agent_input.integrationBindings).toHaveLength(1);
  });

  test("an integration of another organisation is refused before any SQS send", async () => {
    ddbMock
      .on(QueryCommand)
      .resolves({ Items: [integrationRow(ID_A, "org-other")] });

    await expect(
      handler(
        makeEvent("requestAgentCreation", {
          agentName: "DocAgent",
          taskDescription: "read a document",
          integrations: [ID_A],
        }),
      ),
    ).rejects.toThrow("invalid or inaccessible integration");

    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
  });

  test("one foreign id among valid ones refuses the whole request", async () => {
    ddbMock
      .on(QueryCommand, { ExpressionAttributeValues: { ":id": ID_A } })
      .resolves({ Items: [integrationRow(ID_A, "org-caller")] })
      .on(QueryCommand, { ExpressionAttributeValues: { ":id": ID_B } })
      .resolves({ Items: [integrationRow(ID_B, "org-other")] });

    await expect(
      handler(
        makeEvent("requestAgentCreation", {
          agentName: "DocAgent",
          taskDescription: "read a document",
          integrations: [ID_A, ID_B],
        }),
      ),
    ).rejects.toThrow("invalid or inaccessible integration");

    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(0);
  });

  test("an unknown id is refused with the same text as a foreign one", async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [] });

    await expect(
      handler(
        makeEvent("requestAgentCreation", {
          agentName: "DocAgent",
          taskDescription: "read a document",
          integrations: [ID_A],
        }),
      ),
    ).rejects.toThrow("invalid or inaccessible integration");

    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(0);
  });

  test("a row without an organisation is refused", async () => {
    ddbMock.on(QueryCommand).resolves({
      Items: [{ integrationId: ID_A, integrationType: "AWS_LAMBDA" }],
    });

    await expect(
      handler(
        makeEvent("requestAgentCreation", {
          agentName: "DocAgent",
          taskDescription: "read a document",
          integrations: [ID_A],
        }),
      ),
    ).rejects.toThrow("invalid or inaccessible integration");

    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(0);
  });

  test("with integrations ticked and no integrations table configured the request fails closed", async () => {
    delete process.env.INTEGRATIONS_TABLE;

    await expect(
      handler(
        makeEvent("requestAgentCreation", {
          agentName: "DocAgent",
          taskDescription: "read a document",
          integrations: [ID_A],
        }),
      ),
    ).rejects.toThrow("invalid or inaccessible integration");

    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(0);
  });

  test("more than 25 ids are refused before any lookup", async () => {
    const many = Array.from(
      { length: 26 },
      (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
    );

    await expect(
      handler(
        makeEvent("requestAgentCreation", {
          agentName: "DocAgent",
          taskDescription: "read a document",
          integrations: many,
        }),
      ),
    ).rejects.toThrow("at most 25 integrations");

    expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(0);
    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(0);
  });

  test("a request with no integrations sends no integrationBindings and reads no integration", async () => {
    await handler(
      makeEvent("requestAgentCreation", {
        agentName: "PlainAgent",
        taskDescription: "no integrations",
      }),
    );

    expect(sentBody().agent_input).not.toHaveProperty("integrationBindings");
    expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(0);
  });

  test("an integrationBindings key smuggled on the input is not forwarded", async () => {
    await handler(
      makeEvent("requestAgentCreation", {
        agentName: "PlainAgent",
        taskDescription: "no integrations",
        integrationBindings: [{ integrationId: ID_A }],
      }),
    );

    expect(sentBody().agent_input).not.toHaveProperty("integrationBindings");
  });

  test("the organisation is the server-derived one, not a client field", async () => {
    ddbMock
      .on(QueryCommand)
      .resolves({ Items: [integrationRow(ID_A, "attacker-org")] });

    await expect(
      handler(
        makeEvent("requestAgentCreation", {
          agentName: "DocAgent",
          taskDescription: "read a document",
          integrations: [ID_A],
          orgId: "attacker-org",
        }),
      ),
    ).rejects.toThrow("invalid or inaccessible integration");
  });
});
