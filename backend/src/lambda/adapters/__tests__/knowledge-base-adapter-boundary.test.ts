/**
 * CIT-557: the Bedrock knowledge-base service role (citadel-ds-kb-svc-<id>) is
 * a datastore-family role, so it is created with the datastore boundary, and
 * is not created at all without one.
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
import { ProvisioningError } from "../errors";
import { BOUNDARY_ARN_ENV_VAR } from "../../../utils/permissions-boundary";

const BOUNDARY = "arn:aws:iam::123456789012:policy/citadel-boundary-ds-unit";

type CreateServiceRole = (
  dataStoreId: string,
  orgId: string,
  collectionArn: string,
) => Promise<string>;

describe("KnowledgeBaseAdapter service role permissions boundary (CIT-557)", () => {
  const adapter = new KnowledgeBaseAdapter();
  const createServiceRole = (
    adapter as unknown as { createServiceRole: CreateServiceRole }
  ).createServiceRole.bind(adapter);
  const collectionArn = "arn:aws:aoss:us-east-1:123456789012:collection/abc";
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

  test("CreateRole carries the datastore boundary", async () => {
    await createServiceRole("ds-1", "org-1", collectionArn);

    const calls = iamMock.commandCalls(CreateRoleCommand);
    expect(calls).toHaveLength(1);
    expect(calls[0].args[0].input.RoleName).toMatch(/^citadel-ds-kb-svc-/);
    expect(calls[0].args[0].input.PermissionsBoundary).toBe(BOUNDARY);
  });

  test("without the datastore boundary the role is not created and no policy is written", async () => {
    delete process.env[BOUNDARY_ARN_ENV_VAR.datastore];

    await expect(
      createServiceRole("ds-1", "org-1", collectionArn),
    ).rejects.toThrow(ProvisioningError);
    expect(iamMock.commandCalls(CreateRoleCommand)).toHaveLength(0);
    expect(iamMock.commandCalls(PutRolePolicyCommand)).toHaveLength(0);
  });

  test("another family's boundary in the datastore variable is refused", async () => {
    process.env[BOUNDARY_ARN_ENV_VAR.datastore] =
      "arn:aws:iam::123456789012:policy/citadel-boundary-agent-unit";

    await expect(
      createServiceRole("ds-1", "org-1", collectionArn),
    ).rejects.toThrow(ProvisioningError);
    expect(iamMock.commandCalls(CreateRoleCommand)).toHaveLength(0);
  });
});
