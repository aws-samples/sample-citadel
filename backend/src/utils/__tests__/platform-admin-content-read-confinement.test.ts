/**
 * CIT-657 (PR 7): `adminContentReadRefused` and `adminContentReadRefusedHttp`
 * decide a platform admin's read of another organisation's tenant content,
 * staged under the role-gate mode (decisions 1bdd694c P2 B and 67cfcecc P7 B):
 *
 *   strict      refused
 *   shadow      allowed; one PlatformAdminContentReadWouldBlock metric
 *   permissive  allowed; the same would-block record
 *   unreadable  the mode resolves to strict, so refused
 *
 * An admin with no organisation claim belongs to no organisation. A target
 * without an organisation, and the shared records, are not another
 * organisation's. A content-read would-block is a different metric from a
 * write would-block.
 */
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { mockClient } from "aws-sdk-client-mock";
import type { APIGatewayProxyEventV2WithJWTAuthorizer } from "aws-lambda";
import {
  adminContentReadRefused,
  adminContentReadRefusedHttp,
  adminWriteRefused,
} from "../platform-admin-confinement";
import { __resetRoleGateModeForTest } from "../role-gate-mode";

const ssmMock = mockClient(SSMClient);

const SITE = "some-handler#someFunction";

function appSyncEvent(org?: string) {
  return {
    identity: {
      sub: "u-admin",
      "cognito:groups": ["admin"],
      ...(org ? { "custom:organization": org } : {}),
    },
  };
}

function httpEvent(org?: string): APIGatewayProxyEventV2WithJWTAuthorizer {
  return {
    requestContext: {
      authorizer: {
        jwt: {
          claims: {
            "cognito:groups": ["admin"],
            ...(org ? { "custom:organization": org } : {}),
          },
          scopes: null,
        },
      },
    },
  } as unknown as APIGatewayProxyEventV2WithJWTAuthorizer;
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
const emitted = (metric: string): Record<string, unknown>[] =>
  logSpy.mock.calls
    .map((c) => String(c[0]))
    .filter((l) => l.startsWith("{") && l.includes(`"${metric}"`))
    .map((l) => JSON.parse(l) as Record<string, unknown>);
const modeReads = (): number =>
  ssmMock.commandCalls(GetParameterCommand).length;

beforeEach(() => {
  process.env.ROLE_GATE_PARAMETER = "/citadel/authz/role-gate/test";
  __resetRoleGateModeForTest();
  setMode("strict");
  logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
  delete process.env.ROLE_GATE_PARAMETER;
});

const VARIANTS = [
  {
    name: "adminContentReadRefused (AppSync event)",
    decide: (org: string | undefined, target: unknown) =>
      adminContentReadRefused(appSyncEvent(org), SITE, target),
  },
  {
    name: "adminContentReadRefusedHttp (HTTP API event)",
    decide: (org: string | undefined, target: unknown) =>
      adminContentReadRefusedHttp(httpEvent(org), SITE, target),
  },
];

describe.each(VARIANTS)("$name", ({ decide }) => {
  describe("strict", () => {
    test("refuses an admin of org-a reading the content of org-b", async () => {
      await expect(decide("org-a", "org-b")).resolves.toBe(true);
    });

    test("refuses an admin with no organisation claim on organisation-owned content", async () => {
      await expect(decide(undefined, "org-b")).resolves.toBe(true);
    });

    test("refuses when any one of several targets is another organisation's", async () => {
      await expect(decide("org-a", ["org-a", "org-b"])).resolves.toBe(true);
    });

    test("allows an admin reading the content of its own organisation, with no mode read", async () => {
      await expect(decide("org-a", "org-a")).resolves.toBe(false);
      expect(modeReads()).toBe(0);
    });

    test.each([undefined, "", "All Organizations", "system"])(
      "a target of %p is not another organisation's",
      async (target) => {
        await expect(decide("org-a", target)).resolves.toBe(false);
        expect(modeReads()).toBe(0);
      },
    );

    test("a refusal emits no would-block metric and no cross-organisation use", async () => {
      await decide("org-a", "org-b");
      expect(emitted("PlatformAdminContentReadWouldBlock")).toHaveLength(0);
      expect(emitted("PlatformAdminWriteWouldBlock")).toHaveLength(0);
    });

    test("an unreadable mode reads strict and refuses", async () => {
      setMode(new Error("ssm down"));
      await expect(decide("org-a", "org-b")).resolves.toBe(true);
    });

    test("an invalid mode value reads strict and refuses", async () => {
      setMode("bogus");
      await expect(decide("org-a", "org-b")).resolves.toBe(true);
    });
  });

  describe.each(["shadow", "permissive"])("%s", (mode) => {
    beforeEach(() => setMode(mode));

    test("allows the cross-organisation content read", async () => {
      await expect(decide("org-a", "org-b")).resolves.toBe(false);
    });

    test("records one content-read would-block metric naming the site, and no write would-block", async () => {
      await decide("org-a", "org-b");
      const hits = emitted("PlatformAdminContentReadWouldBlock");
      expect(hits).toHaveLength(1);
      expect(hits[0].Site).toBe(SITE);
      expect(emitted("PlatformAdminWriteWouldBlock")).toHaveLength(0);
    });

    test("an admin with no organisation claim counts as would-block", async () => {
      await decide(undefined, "org-b");
      expect(emitted("PlatformAdminContentReadWouldBlock")).toHaveLength(1);
    });

    test("an own-organisation read records nothing", async () => {
      await decide("org-a", "org-a");
      expect(emitted("PlatformAdminContentReadWouldBlock")).toHaveLength(0);
    });
  });
});

describe("a write would-block stays its own metric", () => {
  test("adminWriteRefused under shadow records PlatformAdminWriteWouldBlock, not the content-read one", async () => {
    setMode("shadow");
    await adminWriteRefused(appSyncEvent("org-a"), SITE, "org-b");
    expect(emitted("PlatformAdminWriteWouldBlock")).toHaveLength(1);
    expect(emitted("PlatformAdminContentReadWouldBlock")).toHaveLength(0);
  });
});
