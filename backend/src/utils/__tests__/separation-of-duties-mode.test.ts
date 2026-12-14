import { mockClient } from "aws-sdk-client-mock";
import { SSMClient, GetParameterCommand } from "@aws-sdk/client-ssm";

const emitMetricsMock = jest.fn();
jest.mock("../emf", () => ({
  emitMetrics: (...args: unknown[]) => emitMetricsMock(...args),
}));

import {
  getSeparationOfDutiesMode,
  __resetSeparationOfDutiesModeForTest,
  UNRESOLVED_SEPARATION_OF_DUTIES_MODE,
  SEPARATION_OF_DUTIES_CACHE_TTL_SECONDS,
} from "../separation-of-duties-mode";

const ssmMock = mockClient(SSMClient);
const PARAM = "/citadel/governance/separation-of-duties/test";

function unresolvedReasons(): string[] {
  return emitMetricsMock.mock.calls
    .map((c) => c[0])
    .filter((o) =>
      o.metrics.some(
        (m: { name: string }) => m.name === "SeparationOfDutiesModeUnresolved",
      ),
    )
    .map((o) => o.dimensions.Reason);
}

describe("separation-of-duties-mode", () => {
  beforeEach(() => {
    ssmMock.reset();
    emitMetricsMock.mockReset();
    __resetSeparationOfDutiesModeForTest();
    process.env.SEPARATION_OF_DUTIES_PARAMETER = PARAM;
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    delete process.env.SEPARATION_OF_DUTIES_PARAMETER;
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  test.each(["permissive", "shadow", "strict"])(
    "returns %s when the parameter holds it",
    async (value) => {
      ssmMock
        .on(GetParameterCommand, { Name: PARAM })
        .resolves({ Parameter: { Value: value } });
      expect(await getSeparationOfDutiesMode()).toBe(value);
      expect(unresolvedReasons()).toEqual([]);
    },
  );

  function unresolvedLogs(
    warn: jest.SpyInstance,
  ): Array<Record<string, unknown>> {
    return warn.mock.calls
      .map((c) => c[0])
      .filter(
        (s) =>
          typeof s === "string" &&
          s.includes("separation_of_duties_mode_unresolved"),
      )
      .map((s) => JSON.parse(s as string));
  }

  test("an unresolved read fails closed to strict, never shadow", async () => {
    expect(UNRESOLVED_SEPARATION_OF_DUTIES_MODE).toBe("strict");
    ssmMock.on(GetParameterCommand).rejects(new Error("boom"));
    expect(await getSeparationOfDutiesMode()).toBe("strict");
    expect(unresolvedReasons()).toEqual(["ssm_error"]);
  });

  test("an out-of-allowlist value is malformed and resolves to strict", async () => {
    ssmMock
      .on(GetParameterCommand)
      .resolves({ Parameter: { Value: "enforce-everything" } });
    expect(await getSeparationOfDutiesMode()).toBe("strict");
    expect(unresolvedReasons()).toEqual(["invalid_value"]);
  });

  test("a missing parameter value is malformed and resolves to strict", async () => {
    ssmMock.on(GetParameterCommand).resolves({ Parameter: {} });
    expect(await getSeparationOfDutiesMode()).toBe("strict");
    expect(unresolvedReasons()).toEqual(["invalid_value"]);
  });

  test("a ParameterNotFound error resolves to strict with the metric", async () => {
    const err = Object.assign(new Error("not found"), {
      name: "ParameterNotFound",
    });
    ssmMock.on(GetParameterCommand).rejects(err);
    expect(await getSeparationOfDutiesMode()).toBe("strict");
    expect(unresolvedReasons()).toEqual(["ssm_error"]);
  });

  test("a missing SEPARATION_OF_DUTIES_PARAMETER is unresolved to strict without calling SSM", async () => {
    delete process.env.SEPARATION_OF_DUTIES_PARAMETER;
    expect(await getSeparationOfDutiesMode()).toBe("strict");
    expect(ssmMock.commandCalls(GetParameterCommand)).toHaveLength(0);
    expect(unresolvedReasons()).toEqual(["not_configured"]);
  });

  test("an unresolved read writes exactly one structured log line", async () => {
    const warn = jest
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);
    ssmMock.on(GetParameterCommand).rejects(new Error("throttled"));
    await getSeparationOfDutiesMode();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(unresolvedLogs(warn)).toEqual([
      expect.objectContaining({
        event: "separation_of_duties_mode_unresolved",
        reason: "ssm_error",
        parameter: PARAM,
        mode: "strict",
      }),
    ]);
  });

  test("an unresolved read is not retried per call within the 30 second window", async () => {
    jest.useFakeTimers({ now: new Date("2026-01-01T00:00:00Z") });
    ssmMock.on(GetParameterCommand).rejects(new Error("boom"));
    await getSeparationOfDutiesMode();
    await getSeparationOfDutiesMode();
    jest.setSystemTime(new Date("2026-01-01T00:00:29Z"));
    await getSeparationOfDutiesMode();
    expect(ssmMock.commandCalls(GetParameterCommand)).toHaveLength(1);
    expect(unresolvedReasons()).toEqual(["ssm_error"]);
    jest.setSystemTime(new Date("2026-01-01T00:00:31Z"));
    await getSeparationOfDutiesMode();
    expect(ssmMock.commandCalls(GetParameterCommand)).toHaveLength(2);
  });

  test("recovers to the parameter value once a later read succeeds", async () => {
    jest.useFakeTimers({ now: new Date("2026-01-01T00:00:00Z") });
    ssmMock
      .on(GetParameterCommand)
      .rejectsOnce(new Error("blip"))
      .resolves({ Parameter: { Value: "shadow" } });
    expect(await getSeparationOfDutiesMode()).toBe("strict");
    jest.setSystemTime(new Date("2026-01-01T00:00:31Z"));
    expect(await getSeparationOfDutiesMode()).toBe("shadow");
  });

  test("caches a good read for 300 seconds, then re-reads", async () => {
    expect(SEPARATION_OF_DUTIES_CACHE_TTL_SECONDS).toBe(300);
    jest.useFakeTimers({ now: new Date("2026-01-01T00:00:00Z") });
    ssmMock
      .on(GetParameterCommand)
      .resolves({ Parameter: { Value: "permissive" } });
    await getSeparationOfDutiesMode();
    jest.setSystemTime(new Date("2026-01-01T00:04:59Z"));
    await getSeparationOfDutiesMode();
    expect(ssmMock.commandCalls(GetParameterCommand)).toHaveLength(1);
    jest.setSystemTime(new Date("2026-01-01T00:05:01Z"));
    await getSeparationOfDutiesMode();
    expect(ssmMock.commandCalls(GetParameterCommand)).toHaveLength(2);
  });

  test("a failed refresh after a good shadow read fails closed to strict", async () => {
    jest.useFakeTimers({ now: new Date("2026-01-01T00:00:00Z") });
    ssmMock
      .on(GetParameterCommand)
      .resolvesOnce({ Parameter: { Value: "shadow" } })
      .rejects(new Error("throttled"));
    expect(await getSeparationOfDutiesMode()).toBe("shadow");
    jest.setSystemTime(new Date("2026-01-01T00:06:00Z"));
    expect(await getSeparationOfDutiesMode()).toBe("strict");
    expect(unresolvedReasons()).toEqual(["ssm_error"]);
  });
});
