/**
 * CIT-657 (PR 2 of 6): the platform-admin cross-organisation audit helper.
 *
 * One use by a platform admin of another organisation's row or project emits
 * one EMF metric `PlatformAdminCrossOrgAccess` (namespace `Citadel/Authz`,
 * dimensions Site and Access, plus an Access-only set the write alarm reads)
 * and one structured log line. Own-organisation and non-admin calls emit
 * nothing, and a failure to emit never reaches the caller.
 */
import {
  auditCrossOrg,
  auditCrossOrgHttp,
  auditWriteWouldBlock,
  foreignOrgs,
} from "../platform-admin-audit";
import {
  METRIC_NAMESPACE_AUTHZ,
  METRIC_PLATFORM_ADMIN_CROSS_ORG_ACCESS,
} from "../metrics-constants";

const SITE = "example-resolver#getExample";

function adminEvent(org?: string) {
  return {
    identity: {
      sub: "u-admin",
      "cognito:groups": ["admin"],
      ...(org ? { "custom:organization": org } : {}),
    },
  };
}

function memberEvent(org: string) {
  return {
    identity: {
      sub: "u-member",
      "cognito:groups": ["developer"],
      "custom:organization": org,
    },
  };
}

function httpEvent(groups: string[], org?: string) {
  return {
    requestContext: {
      authorizer: {
        jwt: {
          claims: {
            "cognito:groups": groups,
            ...(org ? { "custom:organization": org } : {}),
          },
        },
      },
    },
  } as never;
}

describe("platform-admin cross-organisation audit", () => {
  let logSpy: jest.SpyInstance;
  let warnSpy: jest.SpyInstance;

  beforeEach(() => {
    logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
    warnSpy = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    jest.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function metricLines(): Record<string, unknown>[] {
    return logSpy.mock.calls
      .map((c) => JSON.parse(String(c[0])) as Record<string, unknown>)
      .filter((l) => l._aws !== undefined);
  }

  function auditLines(): Record<string, unknown>[] {
    return warnSpy.mock.calls
      .map((c) => JSON.parse(String(c[0])) as Record<string, unknown>)
      .filter((l) => l.type === "platform_admin_cross_org_access");
  }

  test("an admin of org-a reading an org-b row emits one read metric", () => {
    auditCrossOrg(adminEvent("org-a"), SITE, "read", "org-b");

    const lines = metricLines();
    expect(lines).toHaveLength(1);
    const line = lines[0] as Record<string, unknown> & {
      _aws: {
        CloudWatchMetrics: Array<{
          Namespace: string;
          Dimensions: string[][];
          Metrics: Array<{ Name: string; Unit: string }>;
        }>;
      };
    };
    const directive = line._aws.CloudWatchMetrics[0];
    expect(directive.Namespace).toBe(METRIC_NAMESPACE_AUTHZ);
    expect(directive.Namespace).toBe("Citadel/Authz");
    expect(directive.Metrics).toEqual([
      { Name: METRIC_PLATFORM_ADMIN_CROSS_ORG_ACCESS, Unit: "Count" },
    ]);
    expect(METRIC_PLATFORM_ADMIN_CROSS_ORG_ACCESS).toBe(
      "PlatformAdminCrossOrgAccess",
    );
    // Site+Access for the per-site view, Access alone for the write alarm.
    expect(directive.Dimensions).toEqual([["Site", "Access"], ["Access"]]);
    expect(line.Site).toBe(SITE);
    expect(line.Access).toBe("read");
    expect(line.PlatformAdminCrossOrgAccess).toBe(1);
  });

  test("a write use carries Access=write", () => {
    auditCrossOrg(adminEvent("org-a"), SITE, "write", "org-b");
    expect(metricLines()[0].Access).toBe("write");
  });

  test("the log line names site, access and both organisations, and no row content", () => {
    auditCrossOrg(adminEvent("org-a"), SITE, "read", "org-b");

    const lines = auditLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      level: "WARN",
      site: SITE,
      access: "read",
      callerOrg: "org-a",
      targetOrgs: ["org-b"],
    });
    expect(Object.keys(lines[0]).sort()).toEqual(
      [
        "access",
        "callerOrg",
        "level",
        "message",
        "site",
        "targetOrgCount",
        "targetOrgs",
        "timestamp",
        "type",
      ].sort(),
    );
  });

  test("an admin acting on a row of their own organisation emits nothing", () => {
    auditCrossOrg(adminEvent("org-a"), SITE, "write", "org-a");
    expect(metricLines()).toHaveLength(0);
    expect(auditLines()).toHaveLength(0);
  });

  test("a non-admin caller emits nothing, even on another organisation's row", () => {
    auditCrossOrg(memberEvent("org-a"), SITE, "read", "org-b");
    expect(metricLines()).toHaveLength(0);
    expect(auditLines()).toHaveLength(0);
  });

  test("an admin with no organisation claim reading an org-b row emits (callerOrg null)", () => {
    auditCrossOrg(adminEvent(), SITE, "read", "org-b");
    expect(metricLines()).toHaveLength(1);
    expect(auditLines()[0].callerOrg).toBeNull();
  });

  test("an un-stamped row (no organisation) is not another organisation's row", () => {
    auditCrossOrg(adminEvent("org-a"), SITE, "read", undefined);
    auditCrossOrg(adminEvent("org-a"), SITE, "read", [undefined, "", 7]);
    expect(metricLines()).toHaveLength(0);
  });

  test("a list spanning own and foreign organisations emits one metric naming only the distinct foreign ones", () => {
    auditCrossOrg(adminEvent("org-a"), SITE, "read", [
      "org-a",
      "org-b",
      "org-b",
      "org-c",
      undefined,
    ]);
    expect(metricLines()).toHaveLength(1);
    expect(auditLines()[0].targetOrgs).toEqual(["org-b", "org-c"]);
    expect(auditLines()[0].targetOrgCount).toBe(2);
  });

  test("the logged organisation list is capped, the count is not", () => {
    const many = Array.from({ length: 40 }, (_, i) => `org-${i}`);
    auditCrossOrg(adminEvent("org-a"), SITE, "read", many);
    expect((auditLines()[0].targetOrgs as string[]).length).toBe(20);
    expect(auditLines()[0].targetOrgCount).toBe(40);
  });

  test("the same call audited again for the same access emits once", () => {
    const event = adminEvent("org-a");
    for (let i = 0; i < 5; i += 1) {
      auditCrossOrg(event, SITE, "read", "org-b");
    }
    expect(metricLines()).toHaveLength(1);
  });

  test("a write after a read in the same call is still reported", () => {
    const event = adminEvent("org-a");
    auditCrossOrg(event, SITE, "read", "org-b");
    auditCrossOrg(event, SITE, "write", "org-b");
    expect(metricLines().map((l) => l.Access)).toEqual(["read", "write"]);
  });

  test("a different site in the same call reports on its own", () => {
    const event = adminEvent("org-a");
    auditCrossOrg(event, SITE, "read", "org-b");
    auditCrossOrg(event, "other-resolver#listOther", "read", "org-b");
    expect(metricLines().map((l) => l.Site)).toEqual([
      SITE,
      "other-resolver#listOther",
    ]);
  });

  test("organisations shared with everyone are not another organisation's data", () => {
    auditCrossOrg(adminEvent("org-a"), SITE, "read", [
      "All Organizations",
      "system",
    ]);
    expect(metricLines()).toHaveLength(0);
  });

  test("a target given as a function is evaluated for an admin only, and a throwing one is contained", () => {
    const target = jest.fn(() => "org-b");
    auditCrossOrg(memberEvent("org-a"), SITE, "read", target);
    expect(target).not.toHaveBeenCalled();
    auditCrossOrg(adminEvent("org-a"), SITE, "read", target);
    expect(target).toHaveBeenCalledTimes(1);
    expect(metricLines()).toHaveLength(1);
    expect(() =>
      auditCrossOrg(adminEvent("org-a"), "x#y", "read", () => {
        throw new Error("boom");
      }),
    ).not.toThrow();
  });

  test("a failure while emitting never reaches the caller", () => {
    logSpy.mockImplementation(() => {
      throw new Error("stdout closed");
    });
    warnSpy.mockImplementation(() => {
      throw new Error("stderr closed");
    });
    const errSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    expect(() =>
      auditCrossOrg(adminEvent("org-a"), SITE, "write", "org-b"),
    ).not.toThrow();
    expect(errSpy).toHaveBeenCalled();
  });

  test("a malformed event or input never throws", () => {
    expect(() => auditCrossOrg(null, SITE, "read", "org-b")).not.toThrow();
    expect(() =>
      auditCrossOrg(adminEvent("org-a"), SITE, undefined as never, "org-b"),
    ).not.toThrow();
    expect(metricLines()).toHaveLength(0);
  });

  describe("HTTP API variant", () => {
    test("an admin of org-a on an org-b target emits one metric", () => {
      auditCrossOrgHttp(
        httpEvent(["admin"], "org-a"),
        "trace-query-handler#handleByExecution",
        "read",
        "org-b",
      );
      expect(metricLines()).toHaveLength(1);
      expect(auditLines()[0]).toMatchObject({
        callerOrg: "org-a",
        targetOrgs: ["org-b"],
      });
    });

    test("own-organisation and non-admin HTTP calls emit nothing", () => {
      auditCrossOrgHttp(httpEvent(["admin"], "org-a"), SITE, "read", "org-a");
      auditCrossOrgHttp(
        httpEvent(["developer"], "org-a"),
        SITE,
        "read",
        "org-b",
      );
      expect(metricLines()).toHaveLength(0);
    });
  });
});

describe("write would-block record (CIT-657 PR 4)", () => {
  let logSpy: jest.SpyInstance;
  let warnSpy: jest.SpyInstance;

  beforeEach(() => {
    logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
    warnSpy = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    jest.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const wouldBlockMetrics = (): Record<string, unknown>[] =>
    logSpy.mock.calls
      .map((c) => String(c[0]))
      .filter((l) => l.includes("PlatformAdminWriteWouldBlock"))
      .map((l) => JSON.parse(l) as Record<string, unknown>);

  test("one call emits one Citadel/Authz metric with the Site dimension", () => {
    auditWriteWouldBlock(adminEvent("org-a"), SITE, "shadow", "org-a", [
      "org-b",
    ]);
    const [line] = wouldBlockMetrics();
    expect(wouldBlockMetrics()).toHaveLength(1);
    expect(line.Site).toBe(SITE);
    expect(line.PlatformAdminWriteWouldBlock).toBe(1);
    const metrics = (
      line._aws as { CloudWatchMetrics: { Namespace: string }[] }
    ).CloudWatchMetrics;
    expect(metrics[0].Namespace).toBe(METRIC_NAMESPACE_AUTHZ);
  });

  test("the log line names the mode and organisations, never row content", () => {
    auditWriteWouldBlock(adminEvent("org-a"), SITE, "permissive", "org-a", [
      "org-b",
      "org-c",
    ]);
    const parsed = JSON.parse(String(warnSpy.mock.calls[0][0]));
    expect(parsed).toMatchObject({
      type: "platform_admin_write_would_block",
      site: SITE,
      mode: "permissive",
      callerOrg: "org-a",
      targetOrg: "org-b",
      targetOrgCount: 2,
    });
  });

  test("a second call for the same event and site reports nothing more", () => {
    const event = adminEvent("org-a");
    auditWriteWouldBlock(event, SITE, "shadow", "org-a", ["org-b"]);
    auditWriteWouldBlock(event, SITE, "shadow", "org-a", ["org-b"]);
    expect(wouldBlockMetrics()).toHaveLength(1);
  });

  test("a different site in the same event reports again", () => {
    const event = adminEvent("org-a");
    auditWriteWouldBlock(event, SITE, "shadow", "org-a", ["org-b"]);
    auditWriteWouldBlock(event, `${SITE}-2`, "shadow", "org-a", ["org-b"]);
    expect(wouldBlockMetrics()).toHaveLength(2);
  });

  test("no targets emits nothing", () => {
    auditWriteWouldBlock(adminEvent("org-a"), SITE, "shadow", "org-a", []);
    expect(wouldBlockMetrics()).toHaveLength(0);
  });

  test("a failure to emit never reaches the caller", () => {
    logSpy.mockImplementation(() => {
      throw new Error("stdout closed");
    });
    expect(() =>
      auditWriteWouldBlock(adminEvent("org-a"), SITE, "shadow", "org-a", [
        "org-b",
      ]),
    ).not.toThrow();
  });

  test("foreignOrgs drops the caller's own and the shared organisations", () => {
    expect(
      foreignOrgs("org-a", [
        "org-a",
        "org-b",
        "All Organizations",
        "system",
        "",
        undefined,
      ]),
    ).toEqual(["org-b"]);
    expect(foreignOrgs(null, "org-b")).toEqual(["org-b"]);
  });
});
