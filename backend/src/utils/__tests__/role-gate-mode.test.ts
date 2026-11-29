import { mockClient } from "aws-sdk-client-mock";
import { SSMClient, GetParameterCommand } from "@aws-sdk/client-ssm";

const emitMetricsMock = jest.fn();
jest.mock("../emf", () => ({
  emitMetrics: (...args: unknown[]) => emitMetricsMock(...args),
}));

import {
  getRoleGateMode,
  __resetRoleGateModeForTest,
  DEFAULT_ROLE_GATE_MODE,
  ROLE_GATE_CACHE_TTL_SECONDS,
} from "../role-gate-mode";

const ssmMock = mockClient(SSMClient);
const PARAM = "/citadel/authz/role-gate/test";

function unresolvedReasons(): string[] {
  return emitMetricsMock.mock.calls
    .map((c) => c[0])
    .filter((o) =>
      o.metrics.some(
        (m: { name: string }) => m.name === "RoleGateModeUnresolved",
      ),
    )
    .map((o) => o.dimensions.Reason);
}

describe("role-gate-mode", () => {
  beforeEach(() => {
    ssmMock.reset();
    emitMetricsMock.mockReset();
    __resetRoleGateModeForTest();
    process.env.ROLE_GATE_PARAMETER = PARAM;
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    delete process.env.ROLE_GATE_PARAMETER;
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  test.each(["permissive", "shadow", "strict"])(
    "returns %s when the parameter holds it",
    async (value) => {
      ssmMock
        .on(GetParameterCommand, { Name: PARAM })
        .resolves({ Parameter: { Value: value } });
      expect(await getRoleGateMode()).toBe(value);
      expect(unresolvedReasons()).toEqual([]);
    },
  );

  test("defaults to shadow (never strict) when SSM errors and nothing is cached", async () => {
    ssmMock.on(GetParameterCommand).rejects(new Error("boom"));
    expect(DEFAULT_ROLE_GATE_MODE).toBe("shadow");
    expect(await getRoleGateMode()).toBe("shadow");
    expect(unresolvedReasons()).toEqual(["ssm_error"]);
  });

  test("an out-of-allowlist value is unresolved and falls back to shadow", async () => {
    ssmMock
      .on(GetParameterCommand)
      .resolves({ Parameter: { Value: "enforce-everything" } });
    expect(await getRoleGateMode()).toBe("shadow");
    expect(unresolvedReasons()).toEqual(["invalid_value"]);
  });

  test("a missing ROLE_GATE_PARAMETER is unresolved without calling SSM", async () => {
    delete process.env.ROLE_GATE_PARAMETER;
    expect(await getRoleGateMode()).toBe("shadow");
    expect(ssmMock.commandCalls(GetParameterCommand)).toHaveLength(0);
    expect(unresolvedReasons()).toEqual(["not_configured"]);
  });

  test("caches a good read for 300 seconds, then re-reads", async () => {
    expect(ROLE_GATE_CACHE_TTL_SECONDS).toBe(300);
    jest.useFakeTimers({ now: new Date("2026-01-01T00:00:00Z") });
    ssmMock
      .on(GetParameterCommand)
      .resolves({ Parameter: { Value: "permissive" } });
    await getRoleGateMode();
    jest.setSystemTime(new Date("2026-01-01T00:04:59Z"));
    await getRoleGateMode();
    expect(ssmMock.commandCalls(GetParameterCommand)).toHaveLength(1);
    jest.setSystemTime(new Date("2026-01-01T00:05:01Z"));
    await getRoleGateMode();
    expect(ssmMock.commandCalls(GetParameterCommand)).toHaveLength(2);
  });

  test("keeps the last-known-good value when a later read fails", async () => {
    jest.useFakeTimers({ now: new Date("2026-01-01T00:00:00Z") });
    ssmMock
      .on(GetParameterCommand)
      .resolvesOnce({ Parameter: { Value: "strict" } })
      .rejects(new Error("throttled"));
    expect(await getRoleGateMode()).toBe("strict");
    jest.setSystemTime(new Date("2026-01-01T00:06:00Z"));
    expect(await getRoleGateMode()).toBe("strict");
    expect(unresolvedReasons()).toEqual(["ssm_error"]);
  });
});
