/**
 * CIT-689: the Bedrock knowledge-base service role may invoke only the
 * embedding model its knowledge base was created with, never Resource "*".
 */
import {
  IAMClient,
  CreateRoleCommand,
  PutRolePolicyCommand,
} from "@aws-sdk/client-iam";
import { mockClient } from "aws-sdk-client-mock";

jest.mock("@aws-sdk/client-sts", () => ({
  STSClient: jest.fn().mockImplementation(() => ({
    send: jest.fn().mockResolvedValue({ Account: "123456789012" }),
    config: { region: () => Promise.resolve("us-east-1") },
  })),
  GetCallerIdentityCommand: jest.fn(),
}));

const iamMock = mockClient(IAMClient);

import { KnowledgeBaseAdapter } from "../knowledge-base-adapter";
import { BOUNDARY_ARN_ENV_VAR } from "../../../utils/permissions-boundary";

const BOUNDARY = "arn:aws:iam::123456789012:policy/citadel-boundary-ds-unit";
const COLLECTION = "arn:aws:aoss:us-east-1:123456789012:collection/abc";
const TITAN =
  "arn:aws:bedrock:us-east-1::foundation-model/amazon.titan-embed-text-v2:0";

type CreateServiceRole = (
  dataStoreId: string,
  orgId: string,
  collectionArn: string,
  embeddingModelArn?: string,
) => Promise<string>;

interface Statement {
  Effect: string;
  Action: string[];
  Resource: string[];
}

describe("KnowledgeBaseAdapter service role invoke scope (CIT-689)", () => {
  const adapter = new KnowledgeBaseAdapter();
  const createServiceRole = (
    adapter as unknown as { createServiceRole: CreateServiceRole }
  ).createServiceRole.bind(adapter);
  let saved: string | undefined;

  beforeEach(() => {
    saved = process.env[BOUNDARY_ARN_ENV_VAR.datastore];
    process.env[BOUNDARY_ARN_ENV_VAR.datastore] = BOUNDARY;
    iamMock.reset();
    iamMock.on(CreateRoleCommand).resolves({});
    iamMock.on(PutRolePolicyCommand).resolves({});
  });

  afterEach(() => {
    if (saved === undefined) delete process.env[BOUNDARY_ARN_ENV_VAR.datastore];
    else process.env[BOUNDARY_ARN_ENV_VAR.datastore] = saved;
  });

  function invokeStatement(): Statement {
    const calls = iamMock.commandCalls(PutRolePolicyCommand);
    expect(calls).toHaveLength(1);
    const doc = JSON.parse(calls[0].args[0].input.PolicyDocument as string);
    const st = (doc.Statement as Statement[]).find((s) =>
      s.Action.includes("bedrock:InvokeModel"),
    );
    expect(st).toBeDefined();
    return st as Statement;
  }

  test("invoke is limited to the embedding model the caller passes", async () => {
    const custom =
      "arn:aws:bedrock:us-east-1::foundation-model/cohere.embed-english-v3";
    await createServiceRole("ds-1", "org-1", COLLECTION, custom);
    expect(invokeStatement().Resource).toEqual([custom]);
  });

  test("without an embedding model the default Titan model in the account region is used", async () => {
    await createServiceRole("ds-1", "org-1", COLLECTION);
    expect(invokeStatement().Resource).toEqual([TITAN]);
  });

  test('the invoke statement never names Resource "*"', async () => {
    await createServiceRole("ds-1", "org-1", COLLECTION, TITAN);
    expect(invokeStatement().Resource).not.toContain("*");
  });

  test("the role keeps its OpenSearch Serverless grant on the collection", async () => {
    await createServiceRole("ds-1", "org-1", COLLECTION, TITAN);
    const calls = iamMock.commandCalls(PutRolePolicyCommand);
    const doc = JSON.parse(calls[0].args[0].input.PolicyDocument as string);
    const aoss = (doc.Statement as Statement[]).find((s) =>
      s.Action.includes("aoss:APIAccessAll"),
    );
    expect(aoss?.Resource).toEqual([COLLECTION]);
  });
});
