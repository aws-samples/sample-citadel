/**
 * Tests for the shared project-access gate (finding 60a5a6ae, CRE item 1).
 */
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";

const ddbMock = mockClient(DynamoDBDocumentClient);

const isAdminFromEventMock = jest.fn();
const extractOrgFromEventMock = jest.fn();
const callerOrgClaimMock = jest.fn();
jest.mock("../auth-event", () => ({
  isAdminFromEvent: (...args: unknown[]) => isAdminFromEventMock(...args),
  extractOrgFromEvent: (...args: unknown[]) => extractOrgFromEventMock(...args),
  callerOrgClaim: (...args: unknown[]) => callerOrgClaimMock(...args),
}));

import {
  assertProjectAccess,
  ProjectAccessDeniedError,
} from "../project-access";

describe("assertProjectAccess", () => {
  beforeEach(() => {
    ddbMock.reset();
    isAdminFromEventMock.mockReset();
    extractOrgFromEventMock.mockReset();
    callerOrgClaimMock.mockReset();
    isAdminFromEventMock.mockReturnValue(false);
    extractOrgFromEventMock.mockResolvedValue(null);
    process.env.PROJECTS_TABLE = "test-projects";
  });

  afterEach(() => {
    delete process.env.PROJECTS_TABLE;
  });

  test("admin is allowed for an existing project of its own organisation (a foreign organisation's is confined: project-access-content-read-confinement.test.ts)", async () => {
    isAdminFromEventMock.mockReturnValue(true);
    callerOrgClaimMock.mockReturnValue("org-foreign");
    ddbMock
      .on(GetCommand)
      .resolves({ Item: { owner: "other-user", organization: "org-foreign" } });

    await expect(
      assertProjectAccess("foreign-proj", "user-1", {}, "content-read"),
    ).resolves.toBeUndefined();
    // Project existence IS verified — GetCommand must have been called.
    expect(ddbMock.commandCalls(GetCommand)).toHaveLength(1);
  });

  test("admin is denied for a non-existent project (identical error to non-admin)", async () => {
    isAdminFromEventMock.mockReturnValue(true);
    ddbMock.on(GetCommand).resolves({ Item: undefined });

    await expect(
      assertProjectAccess("missing-proj", "user-1", {}, "content-read"),
    ).rejects.toThrow(ProjectAccessDeniedError);
  });

  test("admin is denied when DynamoDB lookup fails", async () => {
    isAdminFromEventMock.mockReturnValue(true);
    ddbMock.on(GetCommand).rejects(new Error("DDB unavailable"));

    await expect(
      assertProjectAccess("some-proj", "user-1", {}, "content-read"),
    ).rejects.toThrow(ProjectAccessDeniedError);
  });

  test("allows the project owner who still belongs to the project's org", async () => {
    ddbMock
      .on(GetCommand)
      .resolves({ Item: { owner: "user-1", organization: "org-a" } });
    extractOrgFromEventMock.mockResolvedValue("org-a");

    await expect(
      assertProjectAccess("proj-1", "user-1", {}, "content-read"),
    ).resolves.toBeUndefined();
  });

  test("denies an owner whose current org differs from the project's org", async () => {
    ddbMock
      .on(GetCommand)
      .resolves({ Item: { owner: "user-1", organization: "org-a" } });
    extractOrgFromEventMock.mockResolvedValue("org-b");

    await expect(
      assertProjectAccess("proj-1", "user-1", {}, "content-read"),
    ).rejects.toThrow(ProjectAccessDeniedError);
  });

  test("denies an owner with no resolvable org on an org-scoped project", async () => {
    ddbMock
      .on(GetCommand)
      .resolves({ Item: { owner: "user-1", organization: "org-a" } });
    extractOrgFromEventMock.mockResolvedValue(null);

    await expect(
      assertProjectAccess("proj-1", "user-1", {}, "content-read"),
    ).rejects.toThrow(ProjectAccessDeniedError);
  });

  test("allows the owner of a legacy org-less project", async () => {
    ddbMock.on(GetCommand).resolves({ Item: { owner: "user-1" } });
    extractOrgFromEventMock.mockResolvedValue("org-b");

    await expect(
      assertProjectAccess("proj-1", "user-1", {}, "content-read"),
    ).resolves.toBeUndefined();
  });

  test("denies a non-owner on a legacy org-less project", async () => {
    ddbMock.on(GetCommand).resolves({ Item: { owner: "someone-else" } });
    extractOrgFromEventMock.mockResolvedValue("org-b");

    await expect(
      assertProjectAccess("proj-1", "user-1", {}, "content-read"),
    ).rejects.toThrow(ProjectAccessDeniedError);
  });

  test("allows a caller in the same organization", async () => {
    ddbMock
      .on(GetCommand)
      .resolves({ Item: { owner: "someone-else", organization: "org-a" } });
    extractOrgFromEventMock.mockResolvedValue("org-a");

    await expect(
      assertProjectAccess("proj-1", "user-1", {}, "content-read"),
    ).resolves.toBeUndefined();
  });

  test("denies a cross-tenant caller (different owner, different org)", async () => {
    ddbMock
      .on(GetCommand)
      .resolves({ Item: { owner: "victim-user", organization: "org-victim" } });
    extractOrgFromEventMock.mockResolvedValue("org-attacker");

    await expect(
      assertProjectAccess("victim-proj", "attacker", {}, "content-read"),
    ).rejects.toThrow(ProjectAccessDeniedError);
  });

  test("fails closed when the project does not exist", async () => {
    ddbMock.on(GetCommand).resolves({ Item: undefined });

    await expect(
      assertProjectAccess("missing-proj", "user-1", {}, "content-read"),
    ).rejects.toThrow(ProjectAccessDeniedError);
  });

  test("fails closed when the org lookup throws", async () => {
    ddbMock
      .on(GetCommand)
      .resolves({ Item: { owner: "someone-else", organization: "org-a" } });
    extractOrgFromEventMock.mockRejectedValue(new Error("Cognito unavailable"));

    await expect(
      assertProjectAccess("proj-1", "user-1", {}, "content-read"),
    ).rejects.toThrow(ProjectAccessDeniedError);
  });

  test("fails closed when the DynamoDB lookup throws", async () => {
    ddbMock.on(GetCommand).rejects(new Error("DDB unavailable"));

    await expect(
      assertProjectAccess("proj-1", "user-1", {}, "content-read"),
    ).rejects.toThrow(ProjectAccessDeniedError);
  });

  test("fails closed when PROJECTS_TABLE is not configured", async () => {
    delete process.env.PROJECTS_TABLE;

    await expect(
      assertProjectAccess("proj-1", "user-1", {}, "content-read"),
    ).rejects.toThrow(ProjectAccessDeniedError);
    expect(ddbMock.commandCalls(GetCommand)).toHaveLength(0);
  });

  test("fails closed on an empty projectId", async () => {
    await expect(
      assertProjectAccess("", "user-1", {}, "content-read"),
    ).rejects.toThrow(ProjectAccessDeniedError);
    expect(ddbMock.commandCalls(GetCommand)).toHaveLength(0);
  });
});
