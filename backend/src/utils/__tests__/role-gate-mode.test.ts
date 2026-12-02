import { mockClient } from "aws-sdk-client-mock";
import { SSMClient, GetParameterCommand } from "@aws-sdk/client-ssm";

const emitMetricsMock = jest.fn();
jest.mock("../emf", () => ({
  emitMetrics: (...args: unknown[]) => emitMetricsMock(...args),
}));

import {
  getRoleGateMode,
  __resetRoleGateModeForTest,
  UNRESOLVED_ROLE_GATE_MODE,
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

  function unresolvedLogs(
    warn: jest.SpyInstance,
  ): Array<Record<string, unknown>> {
    return warn.mock.calls
      .map((c) => c[0])
      .filter(
        (s) => typeof s === "string" && s.includes("role_gate_mode_unresolved"),
      )
      .map((s) => JSON.parse(s as string));
  }

  test("an unresolved read fails closed to strict, never shadow", async () => {
    expect(UNRESOLVED_ROLE_GATE_MODE).toBe("strict");
    ssmMock.on(GetParameterCommand).rejects(new Error("boom"));
    expect(await getRoleGateMode()).toBe("strict");
    expect(unresolvedReasons()).toEqual(["ssm_error"]);
  });

  test("an out-of-allowlist value is malformed and resolves to strict", async () => {
    ssmMock
      .on(GetParameterCommand)
      .resolves({ Parameter: { Value: "enforce-everything" } });
    expect(await getRoleGateMode()).toBe("strict");
    expect(unresolvedReasons()).toEqual(["invalid_value"]);
  });

  test("a missing parameter value is malformed and resolves to strict", async () => {
    ssmMock.on(GetParameterCommand).resolves({ Parameter: {} });
    expect(await getRoleGateMode()).toBe("strict");
    expect(unresolvedReasons()).toEqual(["invalid_value"]);
  });

  test("a ParameterNotFound error resolves to strict with the metric", async () => {
    const err = Object.assign(new Error("not found"), {
      name: "ParameterNotFound",
    });
    ssmMock.on(GetParameterCommand).rejects(err);
    expect(await getRoleGateMode()).toBe("strict");
    expect(unresolvedReasons()).toEqual(["ssm_error"]);
  });

  test("a missing ROLE_GATE_PARAMETER is unresolved to strict without calling SSM", async () => {
    delete process.env.ROLE_GATE_PARAMETER;
    expect(await getRoleGateMode()).toBe("strict");
    expect(ssmMock.commandCalls(GetParameterCommand)).toHaveLength(0);
    expect(unresolvedReasons()).toEqual(["not_configured"]);
  });

  test("an unresolved read writes exactly one structured log line", async () => {
    const warn = jest
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);
    ssmMock.on(GetParameterCommand).rejects(new Error("throttled"));
    await getRoleGateMode();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(unresolvedLogs(warn)).toEqual([
      expect.objectContaining({
        event: "role_gate_mode_unresolved",
        reason: "ssm_error",
        parameter: PARAM,
        mode: "strict",
      }),
    ]);
  });

  test("an unresolved read is not retried per call within the 30 second window", async () => {
    jest.useFakeTimers({ now: new Date("2026-01-01T00:00:00Z") });
    ssmMock.on(GetParameterCommand).rejects(new Error("boom"));
    await getRoleGateMode();
    await getRoleGateMode();
    jest.setSystemTime(new Date("2026-01-01T00:00:29Z"));
    await getRoleGateMode();
    expect(ssmMock.commandCalls(GetParameterCommand)).toHaveLength(1);
    expect(unresolvedReasons()).toEqual(["ssm_error"]);
    jest.setSystemTime(new Date("2026-01-01T00:00:31Z"));
    await getRoleGateMode();
    expect(ssmMock.commandCalls(GetParameterCommand)).toHaveLength(2);
  });

  test("recovers to the parameter value once a later read succeeds", async () => {
    jest.useFakeTimers({ now: new Date("2026-01-01T00:00:00Z") });
    ssmMock
      .on(GetParameterCommand)
      .rejectsOnce(new Error("blip"))
      .resolves({ Parameter: { Value: "shadow" } });
    expect(await getRoleGateMode()).toBe("strict");
    jest.setSystemTime(new Date("2026-01-01T00:00:31Z"));
    expect(await getRoleGateMode()).toBe("shadow");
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

  test("a failed refresh after a good shadow read fails closed to strict", async () => {
    jest.useFakeTimers({ now: new Date("2026-01-01T00:00:00Z") });
    ssmMock
      .on(GetParameterCommand)
      .resolvesOnce({ Parameter: { Value: "shadow" } })
      .rejects(new Error("throttled"));
    expect(await getRoleGateMode()).toBe("shadow");
    jest.setSystemTime(new Date("2026-01-01T00:06:00Z"));
    expect(await getRoleGateMode()).toBe("strict");
    expect(unresolvedReasons()).toEqual(["ssm_error"]);
  });
});
