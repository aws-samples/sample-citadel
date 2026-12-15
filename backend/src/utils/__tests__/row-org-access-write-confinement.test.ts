/**
 * CIT-657 (PR 4 of 6): `assertRowOrg(row, event, access)` confines a platform
 * admin's WRITES to the admin's own organisation, staged under the role-gate
 * mode (decision 67cfcecc, P7 B).
 *
 *   strict      a write on another organisation's row is refused
 *   shadow      the write proceeds; one PlatformAdminWriteWouldBlock metric
 *   permissive  the write proceeds; the same would-block record
 *   unreadable  the mode resolves to strict (role-gate-mode.ts), so refused
 *
 * Reads, own-organisation writes and non-admin callers are unchanged.
 */
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { mockClient } from "aws-sdk-client-mock";
import { CrossOrgAccessError } from "../auth-event";
import { assertRowOrg } from "../row-org-access";
import { __resetRoleGateModeForTest } from "../role-gate-mode";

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

function member(org?: string) {
  return {
    identity: {
      sub: "u-member",
      "cognito:groups": ["developer"],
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

let logSpy: jest.SpyInstance;

function emitted(metric: string): Record<string, unknown>[] {
  return logSpy.mock.calls
    .map((c) => String(c[0]))
    .filter((l) => l.startsWith("{") && l.includes(`"${metric}"`))
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

const modeReads = (): number =>
  ssmMock.commandCalls(GetParameterCommand).length;

beforeEach(() => {
  process.env.ROLE_GATE_PARAMETER = PARAM;
  __resetRoleGateModeForTest();
  setMode("strict");
  logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
  jest.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
  delete process.env.ROLE_GATE_PARAMETER;
});

describe("assertRowOrg write confinement: strict", () => {
  test("refuses an admin of org-a writing an org-b row", async () => {
    await expect(
      assertRowOrg({ orgId: "org-b" }, admin("org-a"), "write"),
    ).rejects.toBeInstanceOf(CrossOrgAccessError);
  });

  test("refusal reports no cross-organisation write (nothing was written)", async () => {
    await assertRowOrg({ orgId: "org-b" }, admin("org-a"), "write").catch(
      () => undefined,
    );
    expect(emitted("PlatformAdminCrossOrgAccess")).toHaveLength(0);
  });

  test("refusal message does not name the other organisation", async () => {
    await expect(
      assertRowOrg({ orgId: "org-b" }, admin("org-a"), "write"),
    ).rejects.toThrow(/^Access denied$/);
  });

  test("refuses an admin with no organisation claim on an organisation-owned row", async () => {
    await expect(
      assertRowOrg({ orgId: "org-b" }, admin(), "write"),
    ).rejects.toBeInstanceOf(CrossOrgAccessError);
  });

  test("passes an admin writing a row of its own organisation", async () => {
    await expect(
      assertRowOrg({ orgId: "org-a" }, admin("org-a"), "write"),
    ).resolves.toBeUndefined();
  });

  test("an own-organisation write does not read the mode", async () => {
    await assertRowOrg({ orgId: "org-a" }, admin("org-a"), "write");
    expect(modeReads()).toBe(0);
  });

  test("passes an admin writing a shared All Organizations row", async () => {
    await expect(
      assertRowOrg({ orgId: "All Organizations" }, admin("org-a"), "write"),
    ).resolves.toBeUndefined();
  });

  test("passes an admin writing a row that no organisation owns", async () => {
    await expect(
      assertRowOrg({}, admin("org-a"), "write"),
    ).resolves.toBeUndefined();
  });

  test("a read of another organisation's row passes and is audited as read", async () => {
    await expect(
      assertRowOrg({ orgId: "org-b" }, admin("org-a"), "read"),
    ).resolves.toBeUndefined();
    const hits = emitted("PlatformAdminCrossOrgAccess");
    expect(hits).toHaveLength(1);
    expect(hits[0].Access).toBe("read");
  });

  test("a read does not read the mode", async () => {
    await assertRowOrg({ orgId: "org-b" }, admin("org-a"), "read");
    expect(modeReads()).toBe(0);
  });

  test("an admin without a claim may still read another organisation's row", async () => {
    await expect(
      assertRowOrg({ orgId: "org-b" }, admin(), "read"),
    ).resolves.toBeUndefined();
  });
});

describe("assertRowOrg write confinement: shadow and permissive", () => {
  test.each(["shadow", "permissive"])(
    "%s: the cross-organisation write proceeds",
    async (mode) => {
      setMode(mode);
      await expect(
        assertRowOrg({ orgId: "org-b" }, admin("org-a"), "write"),
      ).resolves.toBeUndefined();
    },
  );

  test.each(["shadow", "permissive"])(
    "%s: one would-block metric carries the site",
    async (mode) => {
      setMode(mode);
      await assertRowOrg({ orgId: "org-b" }, admin("org-a"), "write");
      const hits = emitted("PlatformAdminWriteWouldBlock");
      expect(hits).toHaveLength(1);
      expect(hits[0].Site).toBe("row-org-access#assertRowOrg");
      expect(hits[0].PlatformAdminWriteWouldBlock).toBe(1);
    },
  );

  test("shadow: the write is still audited as an Access=write use", async () => {
    setMode("shadow");
    await assertRowOrg({ orgId: "org-b" }, admin("org-a"), "write");
    const hits = emitted("PlatformAdminCrossOrgAccess");
    expect(hits).toHaveLength(1);
    expect(hits[0].Access).toBe("write");
  });

  test("shadow: an admin with no claim proceeds and is counted as would-block", async () => {
    setMode("shadow");
    await expect(
      assertRowOrg({ orgId: "org-b" }, admin(), "write"),
    ).resolves.toBeUndefined();
    expect(emitted("PlatformAdminWriteWouldBlock")).toHaveLength(1);
  });

  test("shadow: an own-organisation write emits no would-block metric", async () => {
    setMode("shadow");
    await assertRowOrg({ orgId: "org-a" }, admin("org-a"), "write");
    expect(emitted("PlatformAdminWriteWouldBlock")).toHaveLength(0);
  });

  test("shadow: a read emits no would-block metric", async () => {
    setMode("shadow");
    await assertRowOrg({ orgId: "org-b" }, admin("org-a"), "read");
    expect(emitted("PlatformAdminWriteWouldBlock")).toHaveLength(0);
  });

  test("the would-block log line names the organisations, never row content", async () => {
    setMode("shadow");
    const warn = jest
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);
    await assertRowOrg(
      { orgId: "org-b", secret: "row-content" } as { orgId: string },
      admin("org-a"),
      "write",
    );
    const lines = warn.mock.calls.map((c) => String(c[0]));
    const line = lines.find((l) =>
      l.includes("platform_admin_write_would_block"),
    );
    expect(line).toBeDefined();
    const parsed = JSON.parse(line as string);
    expect(parsed).toMatchObject({
      site: "row-org-access#assertRowOrg",
      mode: "shadow",
      callerOrg: "org-a",
      targetOrg: "org-b",
    });
    expect(line).not.toContain("row-content");
  });
});

describe("assertRowOrg write confinement: unreadable mode", () => {
  test("an SSM read error resolves to strict and refuses the write", async () => {
    setMode(new Error("ssm down"));
    await expect(
      assertRowOrg({ orgId: "org-b" }, admin("org-a"), "write"),
    ).rejects.toBeInstanceOf(CrossOrgAccessError);
  });

  test("an out-of-allowlist value resolves to strict and refuses the write", async () => {
    setMode("lenient");
    await expect(
      assertRowOrg({ orgId: "org-b" }, admin("org-a"), "write"),
    ).rejects.toBeInstanceOf(CrossOrgAccessError);
  });

  test("an unset ROLE_GATE_PARAMETER resolves to strict and refuses the write", async () => {
    delete process.env.ROLE_GATE_PARAMETER;
    __resetRoleGateModeForTest();
    setMode("shadow");
    await expect(
      assertRowOrg({ orgId: "org-b" }, admin("org-a"), "write"),
    ).rejects.toBeInstanceOf(CrossOrgAccessError);
  });
});

describe("assertRowOrg write confinement: non-admin callers are unchanged", () => {
  test.each(["read", "write"] as const)(
    "a member passes on its own organisation (%s)",
    async (access) => {
      await expect(
        assertRowOrg({ orgId: "org-a" }, member("org-a"), access),
      ).resolves.toBeUndefined();
    },
  );

  test.each(["read", "write"] as const)(
    "a member is refused on another organisation (%s), in shadow too",
    async (access) => {
      setMode("shadow");
      await expect(
        assertRowOrg({ orgId: "org-b" }, member("org-a"), access),
      ).rejects.toBeInstanceOf(CrossOrgAccessError);
    },
  );

  test("a member is refused on a row with no organisation", async () => {
    await expect(
      assertRowOrg({}, member("org-a"), "write"),
    ).rejects.toBeInstanceOf(CrossOrgAccessError);
  });

  test("a member never causes a mode read", async () => {
    await assertRowOrg({ orgId: "org-a" }, member("org-a"), "write");
    await assertRowOrg({ orgId: "org-b" }, member("org-a"), "write").catch(
      () => undefined,
    );
    expect(modeReads()).toBe(0);
  });

  test("an org-admin is an ordinary member (no bypass)", async () => {
    const event = {
      identity: {
        sub: "u-oa",
        "cognito:groups": ["org-admin"],
        "custom:organization": "org-a",
      },
    };
    await expect(
      assertRowOrg({ orgId: "org-b" }, event, "write"),
    ).rejects.toBeInstanceOf(CrossOrgAccessError);
  });
});
