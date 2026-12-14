/**
 * Unit tests for assertProjectOrgAccess (finding 677c1a6c).
 *
 * assertProjectOrgAccess is the shared project-to-organization join used by
 * adr-resolver (pilot) and, in follow-on findings, the other governance
 * modules (execspec, program-review, interrogation-round,
 * agent-design-assessment). It reuses project-resolver.getProject's own
 * "may access this project" semantics — project.owner === callerId OR
 * (callerOrg && project.organization === callerOrg) — rather than inventing
 * a second definition, and preserves the admin-bypass convention used by the
 * sibling helpers (assertRowOrg, assertManifestAccess).
 *
 * Fail-closed matrix under test: absent identity, unresolvable caller org,
 * missing project, and a project whose organization cannot be determined
 * (no organization attribute and caller is not the owner) all THROW rather
 * than defaulting to allow.
 */
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";

process.env.PROJECTS_TABLE = "citadel-projects-test";

const ddbMock = mockClient(DynamoDBDocumentClient);

import {
  assertProjectOrgAccess,
  ProjectOrgAccessError,
} from "../project-org-access";

describe("assertProjectOrgAccess", () => {
  beforeEach(() => {
    ddbMock.reset();
  });

  test("resolves when caller org matches project.organization", async () => {
    ddbMock.on(GetCommand).resolves({
      Item: { id: "proj-1", owner: "owner-1", organization: "org-a" },
    });
    const event = { identity: { sub: "u1", "custom:organization": "org-a" } };
    await expect(
      assertProjectOrgAccess("proj-1", event, "content-read"),
    ).resolves.toBe("org-a");
  });

  test("throws when the project owner's current org differs from the project's org", async () => {
    ddbMock.on(GetCommand).resolves({
      Item: { id: "proj-1", owner: "u1", organization: "org-a" },
    });
    const event = { identity: { sub: "u1", "custom:organization": "org-b" } };
    await expect(
      assertProjectOrgAccess("proj-1", event, "content-read"),
    ).rejects.toThrow(ProjectOrgAccessError);
  });

  test("resolves for the owner of a legacy org-less project", async () => {
    ddbMock.on(GetCommand).resolves({
      Item: { id: "proj-1", owner: "u1" },
    });
    const event = { identity: { sub: "u1", "custom:organization": "org-b" } };
    await expect(
      assertProjectOrgAccess("proj-1", event, "content-read"),
    ).resolves.toBeUndefined();
  });

  test("throws ProjectOrgAccessError when caller org differs from project org and caller is not owner", async () => {
    ddbMock.on(GetCommand).resolves({
      Item: { id: "proj-1", owner: "owner-1", organization: "org-a" },
    });
    const event = { identity: { sub: "u2", "custom:organization": "org-b" } };
    await expect(
      assertProjectOrgAccess("proj-1", event, "content-read"),
    ).rejects.toBeInstanceOf(ProjectOrgAccessError);
  });

  test("fails closed when identity is absent from the event", async () => {
    ddbMock.on(GetCommand).resolves({
      Item: { id: "proj-1", owner: "owner-1", organization: "org-a" },
    });
    await expect(
      assertProjectOrgAccess("proj-1", {}, "content-read"),
    ).rejects.toBeInstanceOf(ProjectOrgAccessError);
    // No accidental fall-through to a bare truthy check — assert no read
    // was ever attempted before we can even resolve identity? Actually a
    // Get IS issued (we need the project to check owner), so instead assert
    // the specific failure mode: rejects, does not resolve.
  });

  test("fails closed when the caller's organization cannot be resolved and caller is not owner", async () => {
    ddbMock.on(GetCommand).resolves({
      Item: { id: "proj-1", owner: "owner-1", organization: "org-a" },
    });
    // No custom:organization claim, no USER_POOL_ID configured -> null org.
    const event = { identity: { sub: "u2" } };
    await expect(
      assertProjectOrgAccess("proj-1", event, "content-read"),
    ).rejects.toBeInstanceOf(ProjectOrgAccessError);
  });

  test("fails closed when the project does not exist", async () => {
    ddbMock.on(GetCommand).resolves({});
    const event = { identity: { sub: "u1", "custom:organization": "org-a" } };
    await expect(
      assertProjectOrgAccess("proj-missing", event, "content-read"),
    ).rejects.toBeInstanceOf(ProjectOrgAccessError);
  });

  test("fails closed when the project has no organization attribute and caller is not the owner", async () => {
    ddbMock.on(GetCommand).resolves({
      Item: { id: "proj-1", owner: "owner-1" }, // no organization field
    });
    const event = { identity: { sub: "u2", "custom:organization": "org-a" } };
    await expect(
      assertProjectOrgAccess("proj-1", event, "content-read"),
    ).rejects.toBeInstanceOf(ProjectOrgAccessError);
  });

  test("an admin of the project's own organisation passes and gets the organisation back", async () => {
    ddbMock.on(GetCommand).resolves({
      Item: { id: "proj-1", owner: "owner-1", organization: "org-a" },
    });
    const event = {
      identity: {
        sub: "admin-1",
        "custom:role": "admin",
        "custom:organization": "org-a",
        "cognito:groups": ["admin"],
      },
    };
    await expect(
      assertProjectOrgAccess("proj-1", event, "content-read"),
    ).resolves.toBe("org-a");
  });

  test("an admin with no organisation claim is refused another organisation's project (CIT-657 PR 8; the mode is unset, so strict)", async () => {
    ddbMock.on(GetCommand).resolves({
      Item: { id: "proj-1", owner: "owner-1", organization: "org-a" },
    });
    const event = {
      identity: { sub: "admin-1", "cognito:groups": ["admin"] },
    };
    await expect(
      assertProjectOrgAccess("proj-1", event, "content-read"),
    ).rejects.toBeInstanceOf(ProjectOrgAccessError);
  });

  test("admin reads the project once (CIT-657), so the organisation is known to the audit", async () => {
    ddbMock.on(GetCommand).resolves({
      Item: { id: "proj-1", owner: "owner-1", organization: "org-a" },
    });
    const event = {
      identity: {
        sub: "admin-1",
        "custom:organization": "org-a",
        "cognito:groups": ["admin"],
      },
    };
    await assertProjectOrgAccess("proj-1", event, "content-read");
    expect(ddbMock.commandCalls(GetCommand)).toHaveLength(1);
  });

  test("a project that does not exist fails for an admin exactly as it does for a member", async () => {
    ddbMock.on(GetCommand).resolves({});
    const admin = { identity: { sub: "admin-1", "cognito:groups": ["admin"] } };
    const member = {
      identity: { sub: "u1", "custom:organization": "org-a" },
    };
    const adminError = await assertProjectOrgAccess(
      "proj-x",
      admin,
      "content-read",
    ).catch((e: unknown) => e);
    const memberError = await assertProjectOrgAccess(
      "proj-x",
      member,
      "content-read",
    ).catch((e: unknown) => e);
    expect(adminError).toBeInstanceOf(ProjectOrgAccessError);
    expect(memberError).toBeInstanceOf(ProjectOrgAccessError);
    expect((adminError as Error).message).toBe((memberError as Error).message);
  });

  test("an admin is refused when the project table is not configured or the id is empty, like a member", async () => {
    const admin = { identity: { sub: "admin-1", "cognito:groups": ["admin"] } };
    await expect(
      assertProjectOrgAccess("", admin, "content-read"),
    ).rejects.toThrow(ProjectOrgAccessError);
    const saved = process.env.PROJECTS_TABLE;
    delete process.env.PROJECTS_TABLE;
    try {
      await expect(
        assertProjectOrgAccess("proj-1", admin, "content-read"),
      ).rejects.toThrow(ProjectOrgAccessError);
    } finally {
      process.env.PROJECTS_TABLE = saved;
    }
  });

  test("ProjectOrgAccessError carries an Access denied message", async () => {
    ddbMock.on(GetCommand).resolves({});
    const event = { identity: { sub: "u1", "custom:organization": "org-a" } };
    await expect(
      assertProjectOrgAccess("proj-x", event, "content-read"),
    ).rejects.toThrow(/Access denied/);
  });

  test("fails closed when projectId is empty", async () => {
    const event = { identity: { sub: "u1", "custom:organization": "org-a" } };
    await expect(
      assertProjectOrgAccess("", event, "content-read"),
    ).rejects.toBeInstanceOf(ProjectOrgAccessError);
    expect(ddbMock.commandCalls(GetCommand)).toHaveLength(0);
  });
});
