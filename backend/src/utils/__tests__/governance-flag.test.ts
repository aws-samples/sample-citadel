import { mockClient } from "aws-sdk-client-mock";
import { SSMClient, GetParameterCommand } from "@aws-sdk/client-ssm";
import {
  getGovernanceEnforce,
  getGovernanceEffectiveAt,
  __resetGovernanceFlagCacheForTest,
  type GovernanceEnforce,
  DEFAULT_ENFORCEMENT_MODE,
  EFFECTIVE_AT_UNRESOLVED,
  FAILURE_RETRY_TTL_SECONDS,
} from "../governance-flag";
import { isGrandfatheredPure } from "../is-grandfathered";

/** An SSM ParameterNotFound as the SDK raises it (identified by `name`). */
function parameterNotFound(): Error {
  return Object.assign(new Error("Parameter not found"), {
    name: "ParameterNotFound",
  });
}

const ssmMock = mockClient(SSMClient);

describe("governance-flag", () => {
  const ENV = "dev";

  beforeEach(() => {
    ssmMock.reset();
    __resetGovernanceFlagCacheForTest();
  });

  test('returns permissive when parameter value is "permissive"', async () => {
    ssmMock
      .on(GetParameterCommand, { Name: `/citadel/governance/enforce/${ENV}` })
      .resolves({ Parameter: { Value: "permissive" } });
    ssmMock
      .on(GetParameterCommand, {
        Name: `/citadel/governance/effective_at/${ENV}`,
      })
      .resolves({ Parameter: { Value: "" } });
    expect(await getGovernanceEnforce(ENV)).toBe("permissive");
  });

  test("returns shadow with a populated effective_at", async () => {
    ssmMock
      .on(GetParameterCommand, { Name: `/citadel/governance/enforce/${ENV}` })
      .resolves({ Parameter: { Value: "shadow" } });
    ssmMock
      .on(GetParameterCommand, {
        Name: `/citadel/governance/effective_at/${ENV}`,
      })
      .resolves({ Parameter: { Value: "2026-05-15T00:00:00Z" } });
    expect(await getGovernanceEnforce(ENV)).toBe("shadow");
    expect(await getGovernanceEffectiveAt(ENV)).toBe("2026-05-15T00:00:00Z");
  });

  test("returns strict", async () => {
    ssmMock
      .on(GetParameterCommand, { Name: `/citadel/governance/enforce/${ENV}` })
      .resolves({ Parameter: { Value: "strict" } });
    ssmMock
      .on(GetParameterCommand, {
        Name: `/citadel/governance/effective_at/${ENV}`,
      })
      .resolves({ Parameter: { Value: "2026-05-15T00:00:00Z" } });
    expect(await getGovernanceEnforce(ENV)).toBe("strict");
  });

  test("falls back to strict (fail closed) on SSM error", async () => {
    ssmMock.on(GetParameterCommand).rejects(new Error("ParameterNotFound"));
    expect(await getGovernanceEnforce(ENV)).toBe("strict");
  });

  test("falls back to strict for unrecognised value", async () => {
    ssmMock
      .on(GetParameterCommand, { Name: `/citadel/governance/enforce/${ENV}` })
      .resolves({ Parameter: { Value: "anarchy" } });
    ssmMock
      .on(GetParameterCommand, {
        Name: `/citadel/governance/effective_at/${ENV}`,
      })
      .resolves({ Parameter: { Value: "" } });
    expect(await getGovernanceEnforce(ENV)).toBe("strict");
  });

  test("TS fallback literal matches the shared cross-runtime default (strict)", async () => {
    // Cross-runtime contract: this literal must equal Python's
    // _DEFAULT_ENFORCEMENT_MODE ('strict') — see
    // arbiter/governance/__tests__/test_hierarchy_enforcement_mode.py's
    // equivalent assertions and hierarchy.py's _DEFAULT_ENFORCEMENT_MODE.
    // A future edit to either side that lets them diverge must fail here.
    ssmMock.on(GetParameterCommand).rejects(new Error("ParameterNotFound"));
    const PYTHON_DEFAULT: GovernanceEnforce = "strict";
    expect(DEFAULT_ENFORCEMENT_MODE).toBe(PYTHON_DEFAULT);
    expect(FAILURE_RETRY_TTL_SECONDS).toBe(30);
    expect(await getGovernanceEnforce(ENV)).toBe(PYTHON_DEFAULT);
  });

  test("logs a warning on SSM error (visibility parity with Python logger.warning)", async () => {
    const warnSpy = jest
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);
    ssmMock.on(GetParameterCommand).rejects(new Error("ParameterNotFound"));
    await getGovernanceEnforce(ENV);
    expect(warnSpy).toHaveBeenCalled();
    expect(
      warnSpy.mock.calls.some((call) =>
        String(call[0]).toLowerCase().includes("ssm"),
      ),
    ).toBe(true);
    warnSpy.mockRestore();
  });

  test("logs a warning on unrecognised value", async () => {
    const warnSpy = jest
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);
    ssmMock
      .on(GetParameterCommand, { Name: `/citadel/governance/enforce/${ENV}` })
      .resolves({ Parameter: { Value: "anarchy" } });
    ssmMock
      .on(GetParameterCommand, {
        Name: `/citadel/governance/effective_at/${ENV}`,
      })
      .resolves({ Parameter: { Value: "" } });
    await getGovernanceEnforce(ENV);
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  test("emits a GovernanceModeUnresolved EMF signal (Citadel/Workflows, Reason dimension) on SSM error", async () => {
    const logSpy = jest
      .spyOn(console, "log")
      .mockImplementation(() => undefined);
    ssmMock.on(GetParameterCommand).rejects(new Error("ParameterNotFound"));
    await getGovernanceEnforce(ENV);
    const defaultedLine = logSpy.mock.calls
      .map((call) => String(call[0]))
      .find((line) => line.includes("GovernanceModeUnresolved"));
    expect(defaultedLine).toBeDefined();
    const parsed = JSON.parse(defaultedLine as string);
    expect(parsed.GovernanceModeUnresolved).toBe(1);
    expect(parsed.Reason).toBe("ssm_error");
    const directive = parsed._aws.CloudWatchMetrics[0];
    expect(directive.Namespace).toBe("Citadel/Workflows");
    expect(directive.Dimensions).toEqual([["Reason"]]);
    logSpy.mockRestore();
  });

  test("does NOT emit GovernanceModeUnresolved when a valid value is read", async () => {
    const logSpy = jest
      .spyOn(console, "log")
      .mockImplementation(() => undefined);
    ssmMock
      .on(GetParameterCommand, { Name: `/citadel/governance/enforce/${ENV}` })
      .resolves({ Parameter: { Value: "strict" } });
    ssmMock
      .on(GetParameterCommand, {
        Name: `/citadel/governance/effective_at/${ENV}`,
      })
      .resolves({ Parameter: { Value: "" } });
    await getGovernanceEnforce(ENV);
    const defaultedLine = logSpy.mock.calls
      .map((call) => String(call[0]))
      .find((line) => line.includes("GovernanceModeUnresolved"));
    expect(defaultedLine).toBeUndefined();
    logSpy.mockRestore();
  });

  test("effective_at null when empty", async () => {
    ssmMock
      .on(GetParameterCommand, { Name: `/citadel/governance/enforce/${ENV}` })
      .resolves({ Parameter: { Value: "permissive" } });
    ssmMock
      .on(GetParameterCommand, {
        Name: `/citadel/governance/effective_at/${ENV}`,
      })
      .resolves({ Parameter: { Value: "" } });
    expect(await getGovernanceEffectiveAt(ENV)).toBeNull();
  });

  test("effective_at null when the parameter does not exist (ParameterNotFound = no cutoff)", async () => {
    ssmMock
      .on(GetParameterCommand, { Name: `/citadel/governance/enforce/${ENV}` })
      .resolves({ Parameter: { Value: "permissive" } });
    ssmMock
      .on(GetParameterCommand, {
        Name: `/citadel/governance/effective_at/${ENV}`,
      })
      .rejects(parameterNotFound());
    expect(await getGovernanceEffectiveAt(ENV)).toBeNull();
  });

  test('effective_at null for the seeded "__EMPTY__" placeholder', async () => {
    ssmMock
      .on(GetParameterCommand, { Name: `/citadel/governance/enforce/${ENV}` })
      .resolves({ Parameter: { Value: "shadow" } });
    ssmMock
      .on(GetParameterCommand, {
        Name: `/citadel/governance/effective_at/${ENV}`,
      })
      .resolves({ Parameter: { Value: "__EMPTY__" } });
    expect(await getGovernanceEffectiveAt(ENV)).toBeNull();
  });

  describe("unresolved effective_at sentinel", () => {
    const failEffectiveAt = (err: Error) => {
      ssmMock
        .on(GetParameterCommand, { Name: `/citadel/governance/enforce/${ENV}` })
        .resolves({ Parameter: { Value: "strict" } });
      ssmMock
        .on(GetParameterCommand, {
          Name: `/citadel/governance/effective_at/${ENV}`,
        })
        .rejects(err);
    };

    test("transport error with no last-known-good yields the sentinel", async () => {
      failEffectiveAt(new Error("Rate exceeded"));
      expect(await getGovernanceEffectiveAt(ENV)).toBe(EFFECTIVE_AT_UNRESOLVED);
    });

    test("invalid timestamp with no last-known-good yields the sentinel", async () => {
      ssmMock
        .on(GetParameterCommand, { Name: `/citadel/governance/enforce/${ENV}` })
        .resolves({ Parameter: { Value: "strict" } });
      ssmMock
        .on(GetParameterCommand, {
          Name: `/citadel/governance/effective_at/${ENV}`,
        })
        .resolves({ Parameter: { Value: "not-a-date" } });
      expect(await getGovernanceEffectiveAt(ENV)).toBe(EFFECTIVE_AT_UNRESOLVED);
    });

    test("the sentinel is NOT grandfathered, whatever createdAt is", () => {
      expect(
        isGrandfatheredPure("2020-01-01T00:00:00Z", EFFECTIVE_AT_UNRESOLVED),
      ).toBe(false);
      expect(isGrandfatheredPure(undefined, EFFECTIVE_AT_UNRESOLVED)).toBe(
        false,
      );
    });

    test("negative control: null cutoff still grandfathers everyone", () => {
      expect(isGrandfatheredPure("2099-01-01T00:00:00Z", null)).toBe(true);
    });
  });

  test("cache hit within TTL produces only one SSM batch", async () => {
    ssmMock
      .on(GetParameterCommand, { Name: `/citadel/governance/enforce/${ENV}` })
      .resolves({ Parameter: { Value: "shadow" } });
    ssmMock
      .on(GetParameterCommand, {
        Name: `/citadel/governance/effective_at/${ENV}`,
      })
      .resolves({ Parameter: { Value: "2026-05-15T00:00:00Z" } });

    await getGovernanceEnforce(ENV);
    await getGovernanceEnforce(ENV);
    await getGovernanceEffectiveAt(ENV);

    expect(ssmMock.calls().length).toBe(2);
  });

  test("__resetGovernanceFlagCacheForTest forces reload", async () => {
    ssmMock
      .on(GetParameterCommand, { Name: `/citadel/governance/enforce/${ENV}` })
      .resolves({ Parameter: { Value: "permissive" } });
    ssmMock
      .on(GetParameterCommand, {
        Name: `/citadel/governance/effective_at/${ENV}`,
      })
      .resolves({ Parameter: { Value: "" } });

    await getGovernanceEnforce(ENV);
    __resetGovernanceFlagCacheForTest();
    await getGovernanceEnforce(ENV);

    expect(ssmMock.calls().length).toBe(4);
  });

  test("GovernanceEnforce permits three literals", () => {
    const valid: GovernanceEnforce[] = ["permissive", "shadow", "strict"];
    expect(valid).toHaveLength(3);
  });

  describe("cache TTL and error resilience", () => {
    beforeEach(() => {
      jest.useFakeTimers();
      delete process.env.GOVERNANCE_FLAG_CACHE_TTL_SECONDS;
    });

    afterEach(() => {
      jest.useRealTimers();
      delete process.env.GOVERNANCE_FLAG_CACHE_TTL_SECONDS;
    });

    test("second call within TTL does not hit SSM", async () => {
      ssmMock
        .on(GetParameterCommand, {
          Name: `/citadel/governance/enforce/${ENV}`,
        })
        .resolves({ Parameter: { Value: "strict" } });
      ssmMock
        .on(GetParameterCommand, {
          Name: `/citadel/governance/effective_at/${ENV}`,
        })
        .resolves({ Parameter: { Value: "" } });

      await getGovernanceEnforce(ENV);
      const callsAfterFirst = ssmMock.calls().length;
      expect(callsAfterFirst).toBe(2); // enforce + effective_at

      // Advance time but stay within the 60s default TTL
      jest.advanceTimersByTime(30_000);
      await getGovernanceEnforce(ENV);

      // No additional SSM calls — served from cache
      expect(ssmMock.calls().length).toBe(2);
    });

    test("after TTL expires, next call refetches from SSM", async () => {
      ssmMock
        .on(GetParameterCommand, {
          Name: `/citadel/governance/enforce/${ENV}`,
        })
        .resolves({ Parameter: { Value: "permissive" } });
      ssmMock
        .on(GetParameterCommand, {
          Name: `/citadel/governance/effective_at/${ENV}`,
        })
        .resolves({ Parameter: { Value: "" } });

      await getGovernanceEnforce(ENV);
      expect(ssmMock.calls().length).toBe(2);

      // Advance past the 60s TTL
      jest.advanceTimersByTime(61_000);

      await getGovernanceEnforce(ENV);
      // Two more SSM calls for the refetch
      expect(ssmMock.calls().length).toBe(4);
    });

    test("SSM error after a successful read keeps last good value", async () => {
      // First call succeeds with 'strict'
      ssmMock
        .on(GetParameterCommand, {
          Name: `/citadel/governance/enforce/${ENV}`,
        })
        .resolves({ Parameter: { Value: "strict" } });
      ssmMock
        .on(GetParameterCommand, {
          Name: `/citadel/governance/effective_at/${ENV}`,
        })
        .resolves({ Parameter: { Value: "2026-06-01T00:00:00Z" } });

      expect(await getGovernanceEnforce(ENV)).toBe("strict");

      // Expire the cache
      jest.advanceTimersByTime(61_000);

      // Now SSM fails
      ssmMock.reset();
      ssmMock.on(GetParameterCommand).rejects(new Error("Rate exceeded"));

      const warnSpy = jest
        .spyOn(console, "warn")
        .mockImplementation(() => undefined);

      // Should keep the last good value ('strict')
      expect(await getGovernanceEnforce(ENV)).toBe("strict");
      expect(warnSpy).toHaveBeenCalled();
      warnSpy.mockRestore();
    });

    test("transport error after a good read keeps the last-known-good cutoff, not the sentinel", async () => {
      ssmMock
        .on(GetParameterCommand, { Name: `/citadel/governance/enforce/${ENV}` })
        .resolves({ Parameter: { Value: "strict" } });
      ssmMock
        .on(GetParameterCommand, {
          Name: `/citadel/governance/effective_at/${ENV}`,
        })
        .resolves({ Parameter: { Value: "2026-06-01T00:00:00Z" } });
      expect(await getGovernanceEffectiveAt(ENV)).toBe("2026-06-01T00:00:00Z");

      jest.advanceTimersByTime(61_000);
      ssmMock.reset();
      ssmMock.on(GetParameterCommand).rejects(new Error("Rate exceeded"));
      const warnSpy = jest
        .spyOn(console, "warn")
        .mockImplementation(() => undefined);
      expect(await getGovernanceEffectiveAt(ENV)).toBe("2026-06-01T00:00:00Z");
      expect(await getGovernanceEnforce(ENV)).toBe("strict");
      warnSpy.mockRestore();
    });

    test("invalid enforce value after a good 'permissive' read keeps 'permissive' (last-known-good beats the strict default) and emits the metric", async () => {
      ssmMock
        .on(GetParameterCommand, { Name: `/citadel/governance/enforce/${ENV}` })
        .resolves({ Parameter: { Value: "permissive" } });
      ssmMock
        .on(GetParameterCommand, {
          Name: `/citadel/governance/effective_at/${ENV}`,
        })
        .resolves({ Parameter: { Value: "" } });
      expect(await getGovernanceEnforce(ENV)).toBe("permissive");

      jest.advanceTimersByTime(61_000);
      ssmMock.reset();
      ssmMock
        .on(GetParameterCommand, { Name: `/citadel/governance/enforce/${ENV}` })
        .resolves({ Parameter: { Value: "anarchy" } });
      ssmMock
        .on(GetParameterCommand, {
          Name: `/citadel/governance/effective_at/${ENV}`,
        })
        .resolves({ Parameter: { Value: "" } });
      const warnSpy = jest
        .spyOn(console, "warn")
        .mockImplementation(() => undefined);
      const logSpy = jest
        .spyOn(console, "log")
        .mockImplementation(() => undefined);
      expect(await getGovernanceEnforce(ENV)).toBe("permissive");
      const line = logSpy.mock.calls
        .map((c) => String(c[0]))
        .find((l) => l.includes("GovernanceModeUnresolved"));
      expect(JSON.parse(line as string).Reason).toBe("invalid_value");
      warnSpy.mockRestore();
      logSpy.mockRestore();
    });

    test("a failed read is retried after 30s, not cached for the 60s success TTL", async () => {
      ssmMock.on(GetParameterCommand).rejects(new Error("Rate exceeded"));
      const warnSpy = jest
        .spyOn(console, "warn")
        .mockImplementation(() => undefined);
      expect(await getGovernanceEnforce(ENV)).toBe("strict");
      expect(ssmMock.calls().length).toBe(2);

      jest.advanceTimersByTime(29_000);
      await getGovernanceEnforce(ENV);
      expect(ssmMock.calls().length).toBe(2); // still within the failure TTL

      jest.advanceTimersByTime(2_000); // 31s total, well under 60s
      await getGovernanceEnforce(ENV);
      expect(ssmMock.calls().length).toBe(4); // retried

      // Recovery: a good read replaces the fallback.
      ssmMock.reset();
      ssmMock
        .on(GetParameterCommand, { Name: `/citadel/governance/enforce/${ENV}` })
        .resolves({ Parameter: { Value: "shadow" } });
      ssmMock
        .on(GetParameterCommand, {
          Name: `/citadel/governance/effective_at/${ENV}`,
        })
        .resolves({ Parameter: { Value: "" } });
      jest.advanceTimersByTime(31_000);
      expect(await getGovernanceEnforce(ENV)).toBe("shadow");
      warnSpy.mockRestore();
    });

    test("GOVERNANCE_FLAG_CACHE_TTL_SECONDS env overrides default TTL", async () => {
      process.env.GOVERNANCE_FLAG_CACHE_TTL_SECONDS = "10";

      ssmMock
        .on(GetParameterCommand, {
          Name: `/citadel/governance/enforce/${ENV}`,
        })
        .resolves({ Parameter: { Value: "shadow" } });
      ssmMock
        .on(GetParameterCommand, {
          Name: `/citadel/governance/effective_at/${ENV}`,
        })
        .resolves({ Parameter: { Value: "" } });

      await getGovernanceEnforce(ENV);
      expect(ssmMock.calls().length).toBe(2);

      // At 9s: still cached
      jest.advanceTimersByTime(9_000);
      await getGovernanceEnforce(ENV);
      expect(ssmMock.calls().length).toBe(2);

      // At 11s: TTL expired, refetch
      jest.advanceTimersByTime(2_000);
      await getGovernanceEnforce(ENV);
      expect(ssmMock.calls().length).toBe(4);
    });

    test("cold-start error (no prior cache) falls back to DEFAULT_ENFORCEMENT_MODE", async () => {
      ssmMock.on(GetParameterCommand).rejects(new Error("Rate exceeded"));

      const warnSpy = jest
        .spyOn(console, "warn")
        .mockImplementation(() => undefined);

      expect(await getGovernanceEnforce(ENV)).toBe(DEFAULT_ENFORCEMENT_MODE);
      warnSpy.mockRestore();
    });
  });
});
