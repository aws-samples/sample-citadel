/**
 * CIT-657 (PR 8): `assertProjectAccess` and `assertProjectOrgAccess` take a
 * required `access: "content-read" | "write"`. Every read caller of the two
 * helpers reaches tenant content (conversations, documents, report links,
 * transcripts, ADRs, execution specifications, interrogation rounds,
 * assessments, program reviews, project event streams), so a platform admin's
 * read of a Project of ANOTHER organisation is confined to the admin's own
 * organisation, staged under the role-gate mode as the writes are (decisions
 * 1bdd694c P2 B and 67cfcecc P7 B), through platform-admin-confinement.ts:
 *
 *   strict      refused before the caller reads any content
 *   shadow      allowed; one PlatformAdminContentReadWouldBlock metric
 *   permissive  allowed; the same would-block record
 *   unreadable  the mode resolves to strict, so refused
 *
 * An admin with no organisation claim belongs to no organisation. A legacy
 * Project without an organisation is not another organisation's. Non-admin
 * callers are judged as before whatever `access` says.
 */
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { mockClient } from "aws-sdk-client-mock";
import {
  assertProjectAccess,
  ProjectAccessDeniedError,
} from "../project-access";
import {
  assertProjectOrgAccess,
  ProjectOrgAccessError,
} from "../project-org-access";
import { __resetRoleGateModeForTest } from "../role-gate-mode";

const ddbMock = mockClient(DynamoDBDocumentClient);
const ssmMock = mockClient(SSMClient);

const PARAM = "/citadel/authz/role-gate/test";

function admin(org?: string) {
  return {
    identity: {
      sub: "u-admin",
      "cognito:groups": ["admin"],
      ...(org ? { "custom:organization": org } : {}),
    },
  };
}

function setMode(mode: string | Error): void {
  ssmMock.reset();
  if (mode instanceof Error) {
    ssmMock.on(GetParameterCommand).rejects(mode);
  } else {
    ssmMock.on(GetParameterCommand).resolves({ Parameter: { Value: mode } });
  }
}

function setProject(item: Record<string, unknown> | undefined): void {
  ddbMock.reset();
  ddbMock.on(GetCommand).resolves({ Item: item });
}

let logSpy: jest.SpyInstance;

function emitted(metric: string): Record<string, unknown>[] {
  return logSpy.mock.calls
    .map((c) => String(c[0]))
    .filter((l) => l.startsWith("{") && l.includes(`"${metric}"`))
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

const modeReads = (): number =>
  ssmMock.commandCalls(GetParameterCommand).length;

type Helper = {
  name: string;
  site: string;
  denied: new () => Error;
  call: (
    projectId: string,
    event: unknown,
    access: "content-read" | "write",
  ) => Promise<unknown>;
};

const HELPERS: Helper[] = [
  {
    name: "assertProjectAccess",
    site: "project-access#assertProjectAccess",
    denied: ProjectAccessDeniedError,
    call: (projectId, event, access) =>
      assertProjectAccess(projectId, "u-admin", event, access),
  },
  {
    name: "assertProjectOrgAccess",
    site: "project-org-access#assertProjectOrgAccess",
    denied: ProjectOrgAccessError,
    call: (projectId, event, access) =>
      assertProjectOrgAccess(projectId, event, access),
  },
];

beforeEach(() => {
  process.env.ROLE_GATE_PARAMETER = PARAM;
  process.env.PROJECTS_TABLE = "test-projects";
  __resetRoleGateModeForTest();
  setMode("strict");
  setProject({ id: "proj-b", owner: "u-owner", organization: "org-b" });
  logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
  jest.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
  delete process.env.ROLE_GATE_PARAMETER;
  delete process.env.PROJECTS_TABLE;
});

describe.each(HELPERS)(
  "$name: platform-admin content-read confinement",
  (h) => {
    describe("strict", () => {
      test("refuses an admin of org-a reading the content of a project of org-b", async () => {
        await expect(
          h.call("proj-b", admin("org-a"), "content-read"),
        ).rejects.toBeInstanceOf(h.denied);
      });

      test("the refusal says only Access denied (no organisation named)", async () => {
        await expect(
          h.call("proj-b", admin("org-a"), "content-read"),
        ).rejects.toThrow(/^Access denied$/);
      });

      test("a refused read is not reported as an allowed cross-organisation use", async () => {
        await h
          .call("proj-b", admin("org-a"), "content-read")
          .catch(() => undefined);
        expect(emitted("PlatformAdminCrossOrgAccess")).toHaveLength(0);
        expect(emitted("PlatformAdminContentReadWouldBlock")).toHaveLength(0);
      });

      test("refuses an admin with no organisation claim on an organisation-owned project", async () => {
        await expect(
          h.call("proj-b", admin(), "content-read"),
        ).rejects.toBeInstanceOf(h.denied);
      });

      test("passes an admin reading the content of its own organisation's project", async () => {
        setProject({ id: "proj-a", owner: "u-owner", organization: "org-a" });
        await expect(
          h.call("proj-a", admin("org-a"), "content-read"),
        ).resolves.not.toThrow();
      });

      test("an own-organisation read does not read the mode and is not reported", async () => {
        setProject({ id: "proj-a", owner: "u-owner", organization: "org-a" });
        await h.call("proj-a", admin("org-a"), "content-read");
        expect(modeReads()).toBe(0);
        expect(emitted("PlatformAdminCrossOrgAccess")).toHaveLength(0);
      });

      test("passes an admin reading a legacy project that no organisation owns", async () => {
        setProject({ id: "proj-legacy", owner: "u-owner" });
        await expect(
          h.call("proj-legacy", admin("org-a"), "content-read"),
        ).resolves.not.toThrow();
      });

      test("a project that does not exist is refused for an admin before the mode is read", async () => {
        setProject(undefined);
        await expect(
          h.call("proj-x", admin("org-a"), "content-read"),
        ).rejects.toBeInstanceOf(h.denied);
        expect(modeReads()).toBe(0);
      });

      test("an unreadable mode reads strict and refuses the read", async () => {
        setMode(new Error("ssm down"));
        await expect(
          h.call("proj-b", admin("org-a"), "content-read"),
        ).rejects.toBeInstanceOf(h.denied);
      });

      test("an invalid mode value reads strict and refuses the read", async () => {
        setMode("bogus");
        await expect(
          h.call("proj-b", admin("org-a"), "content-read"),
        ).rejects.toBeInstanceOf(h.denied);
      });

      test("an unset ROLE_GATE_PARAMETER reads strict and refuses the read", async () => {
        delete process.env.ROLE_GATE_PARAMETER;
        __resetRoleGateModeForTest();
        await expect(
          h.call("proj-b", admin("org-a"), "content-read"),
        ).rejects.toBeInstanceOf(h.denied);
      });

      test("a caller that passes the retired access value read is judged as a content read, not waved through", async () => {
        await expect(
          h.call("proj-b", admin("org-a"), "read" as unknown as "write"),
        ).rejects.toBeInstanceOf(h.denied);
      });
    });

    describe.each(["shadow", "permissive"])("%s", (mode) => {
      beforeEach(() => setMode(mode));

      test("the cross-organisation content read proceeds", async () => {
        await expect(
          h.call("proj-b", admin("org-a"), "content-read"),
        ).resolves.not.toThrow();
      });

      test("one content-read would-block metric names the site", async () => {
        await h.call("proj-b", admin("org-a"), "content-read");
        const hits = emitted("PlatformAdminContentReadWouldBlock");
        expect(hits).toHaveLength(1);
        expect(hits[0].Site).toBe(h.site);
      });

      test("the write would-block series is not touched", async () => {
        await h.call("proj-b", admin("org-a"), "content-read");
        expect(emitted("PlatformAdminWriteWouldBlock")).toHaveLength(0);
      });

      test("the use is audited as Access=content-read, never as read", async () => {
        await h.call("proj-b", admin("org-a"), "content-read");
        const hits = emitted("PlatformAdminCrossOrgAccess");
        expect(hits).toHaveLength(1);
        expect(hits[0].Access).toBe("content-read");
        expect(hits[0].Site).toBe(h.site);
      });

      test("an admin with no claim counts as would-block", async () => {
        await h.call("proj-b", admin(), "content-read");
        expect(emitted("PlatformAdminContentReadWouldBlock")).toHaveLength(1);
      });

      test("an own-organisation read records no would-block", async () => {
        setProject({ id: "proj-a", owner: "u-owner", organization: "org-a" });
        await h.call("proj-a", admin("org-a"), "content-read");
        expect(emitted("PlatformAdminContentReadWouldBlock")).toHaveLength(0);
      });
    });

    test("a write keeps its own would-block metric", async () => {
      setMode("shadow");
      await h.call("proj-b", admin("org-a"), "write");
      expect(emitted("PlatformAdminWriteWouldBlock")).toHaveLength(1);
      expect(emitted("PlatformAdminContentReadWouldBlock")).toHaveLength(0);
    });
  },
);

describe("non-admin callers are judged the same whatever access says", () => {
  const member = (org: string) => ({
    identity: {
      sub: "u-owner",
      "cognito:groups": ["developer"],
      "custom:organization": org,
    },
  });

  test.each(["content-read", "write"] as const)(
    "assertProjectAccess: a member of the project's organisation passes (%s)",
    async (access) => {
      await expect(
        assertProjectAccess("proj-b", "u-owner", member("org-b"), access),
      ).resolves.toBeUndefined();
    },
  );

  test.each(["content-read", "write"] as const)(
    "assertProjectAccess: a member of another organisation is refused (%s)",
    async (access) => {
      await expect(
        assertProjectAccess("proj-b", "u-owner", member("org-a"), access),
      ).rejects.toBeInstanceOf(ProjectAccessDeniedError);
    },
  );

  test.each(["content-read", "write"] as const)(
    "assertProjectOrgAccess: a member of the project's organisation passes (%s)",
    async (access) => {
      await expect(
        assertProjectOrgAccess("proj-b", member("org-b"), access),
      ).resolves.toBe("org-b");
    },
  );

  test.each(["content-read", "write"] as const)(
    "assertProjectOrgAccess: a member of another organisation is refused (%s)",
    async (access) => {
      await expect(
        assertProjectOrgAccess("proj-b", member("org-a"), access),
      ).rejects.toBeInstanceOf(ProjectOrgAccessError);
    },
  );

  test("a non-admin content read never reads the mode", async () => {
    await assertProjectAccess(
      "proj-b",
      "u-owner",
      member("org-b"),
      "content-read",
    );
    await assertProjectOrgAccess("proj-b", member("org-b"), "content-read");
    expect(modeReads()).toBe(0);
  });
});

describe("assertProjectOrgAccess still returns the project's organisation to an admin", () => {
  test("a permitted content read of its own organisation's project returns the organisation", async () => {
    setProject({ id: "proj-a", owner: "u-owner", organization: "org-a" });
    await expect(
      assertProjectOrgAccess("proj-a", admin("org-a"), "content-read"),
    ).resolves.toBe("org-a");
  });

  test("a content read under shadow of another organisation's project returns its organisation", async () => {
    setMode("shadow");
    await expect(
      assertProjectOrgAccess("proj-b", admin("org-a"), "content-read"),
    ).resolves.toBe("org-b");
  });
});
