/**
 * CIT-801: the shared tenancy and admin primitives check the caller's token
 * against the live membership row, staged by the live-membership mode.
 *
 * Before: `extractOrgFromEvent` returned the `custom:organization` claim and
 * the admin branches of `assertProjectAccess`, `assertRowOrg`,
 * `assertProjectOrgAccess`, `canCallerSeeRow` and `resolveScopedOrgFromEvent`
 * trusted the `admin` group claim, for the whole 1 h life of the token, so a
 * user moved, removed or demoted (sessions revoked) kept the old access.
 * After: strict refuses a denial from `checkLiveAuthority` (org no longer the
 * row's, `iat` older than `revokedBefore`, row missing, lookup failed),
 * shadow records it and proceeds, permissive reads nothing. One resolver call
 * reads the row once.
 */
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";

const ddbMock = mockClient(DynamoDBDocumentClient);

const emitMetricsMock = jest.fn();
jest.mock("../emf", () => ({
  emitMetrics: (...args: unknown[]) => emitMetricsMock(...args),
}));

const modeMock = jest.fn();
jest.mock("../live-membership-mode", () => ({
  getLiveMembershipMode: () => modeMock(),
}));

const checkMock = jest.fn();
jest.mock("../live-authz-read", () => ({
  checkLiveAuthority: (...args: unknown[]) => checkMock(...args),
}));

jest.mock("../role-gate-mode", () => ({
  getRoleGateMode: jest.fn().mockResolvedValue("shadow"),
}));

import {
  canCallerSeeRow,
  extractOrgFromEvent,
  requireCallerOrg,
  resolveScopedOrgFromEvent,
} from "../auth-event";
import { LiveAuthorityError } from "../live-authz";
import {
  assertProjectAccess,
  ProjectAccessDeniedError,
} from "../project-access";
import {
  assertProjectOrgAccess,
  ProjectOrgAccessError,
} from "../project-org-access";
import { assertRowOrg } from "../row-org-access";

function eventOf(groups: string[] = []): Record<string, unknown> {
  return {
    info: { fieldName: "getThing" },
    identity: {
      sub: "sub-1",
      username: "user-1",
      claims: {
        sub: "sub-1",
        iat: 1000,
        "custom:organization": "org-a",
        "cognito:groups": groups,
      },
    },
  };
}

const MOVED = { allowed: false, reason: "membership_moved" };
const REVOKED = { allowed: false, reason: "session_revoked" };

beforeEach(() => {
  ddbMock.reset();
  emitMetricsMock.mockReset();
  modeMock.mockReset();
  checkMock.mockReset();
  modeMock.mockResolvedValue("strict");
  checkMock.mockResolvedValue({ allowed: true });
  process.env.PROJECTS_TABLE = "projects";
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
  jest.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  delete process.env.PROJECTS_TABLE;
  jest.restoreAllMocks();
});

describe("extractOrgFromEvent", () => {
  test("strict: a claim org that is no longer the row's is refused", async () => {
    checkMock.mockResolvedValue(MOVED);
    await expect(extractOrgFromEvent(eventOf())).rejects.toBeInstanceOf(
      LiveAuthorityError,
    );
  });

  test("strict: a token issued before revokedBefore is refused", async () => {
    checkMock.mockResolvedValue(REVOKED);
    await expect(extractOrgFromEvent(eventOf())).rejects.toBeInstanceOf(
      LiveAuthorityError,
    );
  });

  test("strict: a lookup failure or a missing row is refused", async () => {
    checkMock.mockResolvedValue({
      allowed: false,
      reason: "liveauthz_lookup_failed",
    });
    await expect(extractOrgFromEvent(eventOf())).rejects.toBeInstanceOf(
      LiveAuthorityError,
    );
    checkMock.mockResolvedValue({
      allowed: false,
      reason: "membership_missing",
    });
    await expect(extractOrgFromEvent(eventOf())).rejects.toBeInstanceOf(
      LiveAuthorityError,
    );
  });

  test("strict: a check that throws is refused", async () => {
    checkMock.mockRejectedValue(new Error("boom"));
    await expect(extractOrgFromEvent(eventOf())).rejects.toBeInstanceOf(
      LiveAuthorityError,
    );
  });

  test("shadow: the denial is logged and counted, the claim is returned", async () => {
    modeMock.mockResolvedValue("shadow");
    checkMock.mockResolvedValue(MOVED);
    await expect(extractOrgFromEvent(eventOf())).resolves.toBe("org-a");
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining("live_authz_denied"),
    );
    expect(emitMetricsMock).toHaveBeenCalledTimes(1);
  });

  test("permissive: nothing is read and the claim is returned", async () => {
    modeMock.mockResolvedValue("permissive");
    await expect(extractOrgFromEvent(eventOf())).resolves.toBe("org-a");
    expect(checkMock).not.toHaveBeenCalled();
  });

  test("an allowed check returns the claim", async () => {
    await expect(extractOrgFromEvent(eventOf())).resolves.toBe("org-a");
    expect(checkMock).toHaveBeenCalledTimes(1);
  });

  test("one event reads the row once, however many primitives it passes", async () => {
    const event = eventOf();
    await extractOrgFromEvent(event);
    await extractOrgFromEvent(event);
    await requireCallerOrg(event);
    await canCallerSeeRow({ orgId: "org-a" }, event);
    expect(checkMock).toHaveBeenCalledTimes(1);
  });

  test("a second event reads the row again", async () => {
    await extractOrgFromEvent(eventOf());
    await extractOrgFromEvent(eventOf());
    expect(checkMock).toHaveBeenCalledTimes(2);
  });

  test("a refused check stays refused for the same event", async () => {
    checkMock.mockResolvedValue(MOVED);
    const event = eventOf();
    await expect(extractOrgFromEvent(event)).rejects.toBeInstanceOf(
      LiveAuthorityError,
    );
    await expect(extractOrgFromEvent(event)).rejects.toBeInstanceOf(
      LiveAuthorityError,
    );
    expect(checkMock).toHaveBeenCalledTimes(1);
  });

  test("requireCallerOrg is refused in strict", async () => {
    checkMock.mockResolvedValue(MOVED);
    await expect(requireCallerOrg(eventOf())).rejects.toBeInstanceOf(
      LiveAuthorityError,
    );
  });
});

describe("callers that are not a user's token", () => {
  const iam = {
    info: { fieldName: "publishWorkflow" },
    identity: {
      userArn: "arn:aws:sts::123456789012:assumed-role/intake/session",
      "custom:organization": "org-a",
    },
  };

  test("an IAM caller with a server-derived organisation is not checked, even in strict", async () => {
    checkMock.mockResolvedValue(MOVED);
    await expect(extractOrgFromEvent(iam)).resolves.toBe("org-a");
    await expect(
      assertRowOrg({ orgId: "org-a" }, iam, "write"),
    ).resolves.toBeUndefined();
    expect(checkMock).not.toHaveBeenCalled();
  });

  test("an event with no identity is not checked", async () => {
    await expect(extractOrgFromEvent({})).resolves.toBeNull();
    expect(checkMock).not.toHaveBeenCalled();
  });

  test("a Cognito identity that has claims but no sub is checked and refused", async () => {
    checkMock.mockResolvedValue({ allowed: false, reason: "sub_missing" });
    await expect(
      extractOrgFromEvent({ identity: { claims: { iat: 1 } } }),
    ).rejects.toBeInstanceOf(LiveAuthorityError);
  });
});

describe("admin branches", () => {
  const admin = (): Record<string, unknown> => eventOf(["admin"]);

  test("canCallerSeeRow: a revoked admin is refused in strict", async () => {
    checkMock.mockResolvedValue(REVOKED);
    await expect(
      canCallerSeeRow({ orgId: "org-b" }, admin()),
    ).rejects.toBeInstanceOf(LiveAuthorityError);
  });

  test("canCallerSeeRow: an admin the row still confirms sees the row", async () => {
    await expect(canCallerSeeRow({ orgId: "org-b" }, admin())).resolves.toBe(
      true,
    );
  });

  test("resolveScopedOrgFromEvent: a revoked admin is refused, with or without an explicit org", async () => {
    checkMock.mockResolvedValue(REVOKED);
    await expect(
      resolveScopedOrgFromEvent(admin(), "org-b"),
    ).rejects.toBeInstanceOf(LiveAuthorityError);
    await expect(resolveScopedOrgFromEvent(admin())).rejects.toBeInstanceOf(
      LiveAuthorityError,
    );
  });

  test("assertRowOrg: a revoked admin is refused for read and write", async () => {
    checkMock.mockResolvedValue(REVOKED);
    await expect(
      assertRowOrg({ orgId: "org-b" }, admin(), "read"),
    ).rejects.toBeInstanceOf(LiveAuthorityError);
    await expect(
      assertRowOrg({ orgId: "org-a" }, admin(), "write"),
    ).rejects.toBeInstanceOf(LiveAuthorityError);
  });

  test("assertRowOrg: an admin the row confirms passes", async () => {
    await expect(
      assertRowOrg({ orgId: "org-b" }, admin(), "read"),
    ).resolves.toBeUndefined();
  });

  test("assertRowOrg: a non-admin moved to another organisation is refused", async () => {
    checkMock.mockResolvedValue(MOVED);
    await expect(
      assertRowOrg({ orgId: "org-a" }, eventOf(), "read"),
    ).rejects.toBeInstanceOf(LiveAuthorityError);
  });

  test("assertRowOrg: shadow lets a revoked admin through and records it", async () => {
    modeMock.mockResolvedValue("shadow");
    checkMock.mockResolvedValue(REVOKED);
    await expect(
      assertRowOrg({ orgId: "org-b" }, admin(), "read"),
    ).resolves.toBeUndefined();
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining("live_authz_denied"),
    );
  });
});

describe("assertProjectAccess", () => {
  const project = { owner: "user-1", organization: "org-a" };

  beforeEach(() => {
    ddbMock.on(GetCommand).resolves({ Item: project });
  });

  test("a non-admin moved to another organisation is denied in strict", async () => {
    checkMock.mockResolvedValue(MOVED);
    await expect(
      assertProjectAccess("p1", "user-1", eventOf(), "content-read"),
    ).rejects.toBeInstanceOf(ProjectAccessDeniedError);
  });

  test("a revoked admin is denied for read and write in strict", async () => {
    checkMock.mockResolvedValue(REVOKED);
    await expect(
      assertProjectAccess("p1", "user-1", eventOf(["admin"]), "content-read"),
    ).rejects.toBeInstanceOf(ProjectAccessDeniedError);
    await expect(
      assertProjectAccess("p1", "user-1", eventOf(["admin"]), "write"),
    ).rejects.toBeInstanceOf(ProjectAccessDeniedError);
  });

  test("an admin the row confirms is allowed", async () => {
    await expect(
      assertProjectAccess("p1", "user-1", eventOf(["admin"]), "content-read"),
    ).resolves.toBeUndefined();
  });

  test("shadow: a revoked admin is allowed and the denial is recorded", async () => {
    modeMock.mockResolvedValue("shadow");
    checkMock.mockResolvedValue(REVOKED);
    await expect(
      assertProjectAccess("p1", "user-1", eventOf(["admin"]), "content-read"),
    ).resolves.toBeUndefined();
    expect(emitMetricsMock).toHaveBeenCalledTimes(1);
  });

  test("the row is read once for the admin branch", async () => {
    await assertProjectAccess(
      "p1",
      "user-1",
      eventOf(["admin"]),
      "content-read",
    );
    expect(checkMock).toHaveBeenCalledTimes(1);
  });
});

describe("assertProjectOrgAccess", () => {
  beforeEach(() => {
    ddbMock
      .on(GetCommand)
      .resolves({ Item: { id: "p1", owner: "user-1", organization: "org-a" } });
  });

  test("a revoked admin is refused in strict", async () => {
    checkMock.mockResolvedValue(REVOKED);
    await expect(
      assertProjectOrgAccess("p1", eventOf(["admin"]), "content-read"),
    ).rejects.toBeInstanceOf(ProjectOrgAccessError);
  });

  test("a non-admin moved to another organisation is refused in strict", async () => {
    checkMock.mockResolvedValue(MOVED);
    await expect(
      assertProjectOrgAccess("p1", eventOf(), "content-read"),
    ).rejects.toBeInstanceOf(ProjectOrgAccessError);
  });

  test("an admin the row confirms passes", async () => {
    await expect(
      assertProjectOrgAccess("p1", eventOf(["admin"]), "content-read"),
    ).resolves.toBe("org-a");
  });
});
