/**
 * CIT-657 (PR 5 of 6): `assertProjectAccess` and `assertProjectOrgAccess` take
 * a required `access: "read" | "write"`, and a platform admin's WRITE on a
 * Project of another organisation is confined to the admin's own organisation,
 * staged under the role-gate mode (decision 67cfcecc, P7 B), through
 * platform-admin-confinement.ts:
 *
 *   strict      refused before the caller's first write
 *   shadow      allowed; one PlatformAdminWriteWouldBlock metric
 *   permissive  allowed; the same would-block record
 *   unreadable  the mode resolves to strict, so refused
 *
 * An admin with no organisation claim belongs to no organisation, so it cannot
 * write an organisation-owned Project. Reads stay and are audited. A legacy
 * Project without an organisation is not another organisation's. Non-admin
 * callers are judged as before whatever `access` says.
 */
import * as fs from "fs";
import * as path from "path";
import * as ts from "typescript";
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
    access: "read" | "write",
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

describe.each(HELPERS)("$name: platform-admin write confinement", (h) => {
  describe("strict", () => {
    test("refuses an admin of org-a writing a project of org-b", async () => {
      await expect(
        h.call("proj-b", admin("org-a"), "write"),
      ).rejects.toBeInstanceOf(h.denied);
    });

    test("the refusal says only Access denied (no organisation named)", async () => {
      await expect(h.call("proj-b", admin("org-a"), "write")).rejects.toThrow(
        /^Access denied$/,
      );
    });

    test("a refused write is not reported as a cross-organisation use", async () => {
      await h.call("proj-b", admin("org-a"), "write").catch(() => undefined);
      expect(emitted("PlatformAdminCrossOrgAccess")).toHaveLength(0);
      expect(emitted("PlatformAdminWriteWouldBlock")).toHaveLength(0);
    });

    test("refuses an admin with no organisation claim on an organisation-owned project", async () => {
      await expect(h.call("proj-b", admin(), "write")).rejects.toBeInstanceOf(
        h.denied,
      );
    });

    test("passes an admin writing a project of its own organisation", async () => {
      setProject({ id: "proj-a", owner: "u-owner", organization: "org-a" });
      await expect(
        h.call("proj-a", admin("org-a"), "write"),
      ).resolves.not.toThrow();
    });

    test("an own-organisation write does not read the mode", async () => {
      setProject({ id: "proj-a", owner: "u-owner", organization: "org-a" });
      await h.call("proj-a", admin("org-a"), "write");
      expect(modeReads()).toBe(0);
    });

    test("passes an admin writing a legacy project that no organisation owns", async () => {
      setProject({ id: "proj-legacy", owner: "u-owner" });
      await expect(
        h.call("proj-legacy", admin("org-a"), "write"),
      ).resolves.not.toThrow();
    });

    test("a project that does not exist is refused for an admin before the mode is read", async () => {
      setProject(undefined);
      await expect(
        h.call("proj-x", admin("org-a"), "write"),
      ).rejects.toBeInstanceOf(h.denied);
      expect(modeReads()).toBe(0);
    });

    test("an unreadable mode reads strict and refuses the write", async () => {
      setMode(new Error("ssm down"));
      await expect(
        h.call("proj-b", admin("org-a"), "write"),
      ).rejects.toBeInstanceOf(h.denied);
    });

    test("an invalid mode value reads strict and refuses the write", async () => {
      setMode("bogus");
      await expect(
        h.call("proj-b", admin("org-a"), "write"),
      ).rejects.toBeInstanceOf(h.denied);
    });
  });

  describe("reads stay and are audited", () => {
    test("passes an admin reading a project of another organisation, audited as read", async () => {
      await expect(
        h.call("proj-b", admin("org-a"), "read"),
      ).resolves.not.toThrow();
      const hits = emitted("PlatformAdminCrossOrgAccess");
      expect(hits).toHaveLength(1);
      expect(hits[0].Access).toBe("read");
      expect(hits[0].Site).toBe(h.site);
    });

    test("a read does not read the mode", async () => {
      await h.call("proj-b", admin("org-a"), "read");
      expect(modeReads()).toBe(0);
    });

    test("an admin without an organisation claim may still read another organisation's project", async () => {
      await expect(h.call("proj-b", admin(), "read")).resolves.not.toThrow();
    });

    test("a read does not depend on an unreadable mode", async () => {
      setMode(new Error("ssm down"));
      await expect(
        h.call("proj-b", admin("org-a"), "read"),
      ).resolves.not.toThrow();
    });
  });

  describe.each(["shadow", "permissive"])("%s", (mode) => {
    beforeEach(() => setMode(mode));

    test("the cross-organisation write proceeds", async () => {
      await expect(
        h.call("proj-b", admin("org-a"), "write"),
      ).resolves.not.toThrow();
    });

    test("one would-block metric names the site", async () => {
      await h.call("proj-b", admin("org-a"), "write");
      const hits = emitted("PlatformAdminWriteWouldBlock");
      expect(hits).toHaveLength(1);
      expect(hits[0].Site).toBe(h.site);
    });

    test("the write is also audited as a cross-organisation write", async () => {
      await h.call("proj-b", admin("org-a"), "write");
      const hits = emitted("PlatformAdminCrossOrgAccess");
      expect(hits).toHaveLength(1);
      expect(hits[0].Access).toBe("write");
    });

    test("an admin with no claim counts as would-block", async () => {
      await h.call("proj-b", admin(), "write");
      expect(emitted("PlatformAdminWriteWouldBlock")).toHaveLength(1);
    });

    test("an own-organisation write records no would-block", async () => {
      setProject({ id: "proj-a", owner: "u-owner", organization: "org-a" });
      await h.call("proj-a", admin("org-a"), "write");
      expect(emitted("PlatformAdminWriteWouldBlock")).toHaveLength(0);
    });
  });
});

describe("non-admin callers are judged the same whatever access says", () => {
  const member = (org: string) => ({
    identity: {
      sub: "u-owner",
      "cognito:groups": ["developer"],
      "custom:organization": org,
    },
  });

  test.each(["read", "write"] as const)(
    "assertProjectAccess: a member of the project's organisation passes (%s)",
    async (access) => {
      await expect(
        assertProjectAccess("proj-b", "u-owner", member("org-b"), access),
      ).resolves.toBeUndefined();
    },
  );

  test.each(["read", "write"] as const)(
    "assertProjectAccess: a member of another organisation is refused (%s)",
    async (access) => {
      await expect(
        assertProjectAccess("proj-b", "u-owner", member("org-a"), access),
      ).rejects.toBeInstanceOf(ProjectAccessDeniedError);
    },
  );

  test.each(["read", "write"] as const)(
    "assertProjectOrgAccess: a member of the project's organisation passes (%s)",
    async (access) => {
      await expect(
        assertProjectOrgAccess("proj-b", member("org-b"), access),
      ).resolves.toBe("org-b");
    },
  );

  test.each(["read", "write"] as const)(
    "assertProjectOrgAccess: a member of another organisation is refused (%s)",
    async (access) => {
      await expect(
        assertProjectOrgAccess("proj-b", member("org-a"), access),
      ).rejects.toBeInstanceOf(ProjectOrgAccessError);
    },
  );

  test("a non-admin call never reads the mode", async () => {
    await assertProjectAccess("proj-b", "u-owner", member("org-b"), "write");
    await assertProjectOrgAccess("proj-b", member("org-b"), "write");
    expect(modeReads()).toBe(0);
  });
});

describe("assertProjectOrgAccess still returns the project's organisation to an admin", () => {
  test("a permitted write returns the project's organisation", async () => {
    setProject({ id: "proj-a", owner: "u-owner", organization: "org-a" });
    await expect(
      assertProjectOrgAccess("proj-a", admin("org-a"), "write"),
    ).resolves.toBe("org-a");
  });

  test("a read of another organisation's project returns its organisation", async () => {
    await expect(
      assertProjectOrgAccess("proj-b", admin("org-a"), "read"),
    ).resolves.toBe("org-b");
  });
});

describe("access is a required argument (the compiler lists every caller)", () => {
  function paramOf(file: string, fn: string, index: number) {
    const source = fs.readFileSync(path.join(__dirname, "..", file), "utf8");
    const sf = ts.createSourceFile(file, source, ts.ScriptTarget.ES2022, true);
    let found: ts.ParameterDeclaration | undefined;
    sf.forEachChild((node) => {
      if (ts.isFunctionDeclaration(node) && node.name?.text === fn) {
        found = node.parameters[index];
      }
    });
    return found;
  }

  test.each([
    ["project-access.ts", "assertProjectAccess", 3],
    ["project-org-access.ts", "assertProjectOrgAccess", 2],
  ])("%s %s takes a required access parameter", (file, fn, index) => {
    const p = paramOf(file, fn, index);
    expect(p).toBeDefined();
    expect(p?.name.getText()).toBe("access");
    expect(p?.questionToken).toBeUndefined();
    expect(p?.initializer).toBeUndefined();
    expect(p?.type?.getText()).toBe("PlatformAdminAccess");
  });
});
