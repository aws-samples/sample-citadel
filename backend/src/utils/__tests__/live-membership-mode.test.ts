import { mockClient } from "aws-sdk-client-mock";
import { SSMClient, GetParameterCommand } from "@aws-sdk/client-ssm";

const emitMetricsMock = jest.fn();
jest.mock("../emf", () => ({
  emitMetrics: (...args: unknown[]) => emitMetricsMock(...args),
}));

import {
  getLiveMembershipMode,
  __resetLiveMembershipModeForTest,
  DEFAULT_LIVE_MEMBERSHIP_MODE,
  LIVE_MEMBERSHIP_CACHE_TTL_SECONDS,
} from "../live-membership-mode";

const ssmMock = mockClient(SSMClient);
const PARAM = "/citadel/authz/live-membership/test";

function unresolvedReasons(): string[] {
  return emitMetricsMock.mock.calls
    .map((c) => c[0])
    .filter((o) =>
      o.metrics.some(
        (m: { name: string }) => m.name === "LiveMembershipModeUnresolved",
      ),
    )
    .map((o) => o.dimensions.Reason);
}

describe("live-membership-mode", () => {
  beforeEach(() => {
    ssmMock.reset();
    emitMetricsMock.mockReset();
    __resetLiveMembershipModeForTest();
    process.env.LIVE_MEMBERSHIP_PARAMETER = PARAM;
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    delete process.env.LIVE_MEMBERSHIP_PARAMETER;
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  test.each(["permissive", "shadow", "strict"])(
    "returns %s when the parameter holds it",
    async (value) => {
      ssmMock
        .on(GetParameterCommand, { Name: PARAM })
        .resolves({ Parameter: { Value: value } });
      expect(await getLiveMembershipMode()).toBe(value);
      expect(unresolvedReasons()).toEqual([]);
    },
  );

  test("defaults to shadow (never strict) when SSM errors and nothing is cached", async () => {
    ssmMock.on(GetParameterCommand).rejects(new Error("boom"));
    expect(DEFAULT_LIVE_MEMBERSHIP_MODE).toBe("shadow");
    expect(await getLiveMembershipMode()).toBe("shadow");
    expect(unresolvedReasons()).toEqual(["ssm_error"]);
  });

  test("an out-of-allowlist value is unresolved and falls back to shadow", async () => {
    ssmMock.on(GetParameterCommand).resolves({ Parameter: { Value: "on" } });
    expect(await getLiveMembershipMode()).toBe("shadow");
    expect(unresolvedReasons()).toEqual(["invalid_value"]);
  });

  test("a missing LIVE_MEMBERSHIP_PARAMETER is unresolved without calling SSM", async () => {
    delete process.env.LIVE_MEMBERSHIP_PARAMETER;
    expect(await getLiveMembershipMode()).toBe("shadow");
    expect(ssmMock.commandCalls(GetParameterCommand)).toHaveLength(0);
    expect(unresolvedReasons()).toEqual(["not_configured"]);
  });

  test("does not read the role-gate parameter", async () => {
    process.env.ROLE_GATE_PARAMETER = "/citadel/authz/role-gate/test";
    delete process.env.LIVE_MEMBERSHIP_PARAMETER;
    try {
      await getLiveMembershipMode();
      expect(ssmMock.commandCalls(GetParameterCommand)).toHaveLength(0);
    } finally {
      delete process.env.ROLE_GATE_PARAMETER;
    }
  });

  test("caches a good read for 300 seconds, then re-reads", async () => {
    expect(LIVE_MEMBERSHIP_CACHE_TTL_SECONDS).toBe(300);
    jest.useFakeTimers({ now: new Date("2026-01-01T00:00:00Z") });
    ssmMock
      .on(GetParameterCommand)
      .resolves({ Parameter: { Value: "permissive" } });
    await getLiveMembershipMode();
    jest.setSystemTime(new Date("2026-01-01T00:04:59Z"));
    await getLiveMembershipMode();
    expect(ssmMock.commandCalls(GetParameterCommand)).toHaveLength(1);
    jest.setSystemTime(new Date("2026-01-01T00:05:01Z"));
    await getLiveMembershipMode();
    expect(ssmMock.commandCalls(GetParameterCommand)).toHaveLength(2);
  });

  test("keeps the last-known-good value when a later read fails", async () => {
    jest.useFakeTimers({ now: new Date("2026-01-01T00:00:00Z") });
    ssmMock
      .on(GetParameterCommand)
      .resolvesOnce({ Parameter: { Value: "strict" } })
      .rejects(new Error("throttled"));
    expect(await getLiveMembershipMode()).toBe("strict");
    jest.setSystemTime(new Date("2026-01-01T00:06:00Z"));
    expect(await getLiveMembershipMode()).toBe("strict");
    expect(unresolvedReasons()).toEqual(["ssm_error"]);
  });
});
