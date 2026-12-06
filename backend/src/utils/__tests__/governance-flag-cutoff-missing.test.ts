/**
 * G27: `isGrandfathered` fails closed when the mode is shadow or strict and
 * `effective_at` is absent, "__EMPTY__" or unparseable, and emits
 * `GovernanceModeUnresolved{Reason=cutoff_missing}` once per retry window.
 */
import { mockClient } from "aws-sdk-client-mock";
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import { SSMClient, GetParameterCommand } from "@aws-sdk/client-ssm";
import * as emf from "../emf";
import {
  __resetGovernanceFlagCacheForTest,
  FAILURE_RETRY_TTL_SECONDS,
} from "../governance-flag";
import { isGrandfathered, isGrandfatheredDecision } from "../is-grandfathered";

const ENV = "dev";
const ssmMock = mockClient(SSMClient);
const ddbMock = mockClient(DynamoDBDocumentClient);

function parameterNotFound(): Error {
  return Object.assign(new Error("Parameter not found"), {
    name: "ParameterNotFound",
  });
}

function seed(mode: string, cutoff: string | "ABSENT"): void {
  ssmMock
    .on(GetParameterCommand, { Name: `/citadel/governance/enforce/${ENV}` })
    .resolves({ Parameter: { Value: mode } });
  const at = ssmMock.on(GetParameterCommand, {
    Name: `/citadel/governance/effective_at/${ENV}`,
  });
  if (cutoff === "ABSENT") at.rejects(parameterNotFound());
  else at.resolves({ Parameter: { Value: cutoff } });
}

const MISSING: Array<[string, string | "ABSENT"]> = [
  ["__EMPTY__", "__EMPTY__"],
  ["absent", "ABSENT"],
  ["unparseable", "not-a-date"],
];

let emitSpy: jest.SpyInstance;

function cutoffMissingEmissions(): unknown[] {
  return emitSpy.mock.calls.filter(
    ([arg]) =>
      arg.metrics.some(
        (m: { name: string }) => m.name === "GovernanceModeUnresolved",
      ) && arg.dimensions?.Reason === "cutoff_missing",
  );
}

describe("isGrandfathered: cutoff_missing (G27)", () => {
  beforeEach(() => {
    ssmMock.reset();
    ddbMock.reset();
    __resetGovernanceFlagCacheForTest();
    emitSpy = jest.spyOn(emf, "emitMetrics").mockImplementation(() => {});
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe.each(["shadow", "strict"])("mode %s", (mode) => {
    test.each(MISSING)(
      "cutoff %s: not grandfathered, reason cutoff_missing, metric emitted once",
      async (_label, cutoff) => {
        seed(mode, cutoff);

        const first = await isGrandfatheredDecision(
          { createdAt: "2020-01-01T00:00:00Z" },
          ENV,
        );
        const second = await isGrandfathered(
          { createdAt: "2020-01-01T00:00:00Z" },
          ENV,
        );

        expect(first).toMatchObject({
          grandfathered: false,
          reason: "cutoff_missing",
        });
        expect(second).toBe(false);
        expect(cutoffMissingEmissions()).toHaveLength(1);
        expect(emitSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            namespace: "Citadel/Workflows",
            dimensions: { Reason: "cutoff_missing" },
            properties: { environment: ENV, parameter: "effective_at" },
          }),
        );
      },
    );

    test("a valid cutoff keeps the pure rule and emits nothing", async () => {
      seed(mode, "2026-05-15T00:00:00Z");

      expect(
        await isGrandfatheredDecision(
          { createdAt: "2026-05-10T00:00:00Z" },
          ENV,
        ),
      ).toMatchObject({ grandfathered: true, reason: null });
      expect(
        await isGrandfatheredDecision(
          { createdAt: "2026-05-20T00:00:00Z" },
          ENV,
        ),
      ).toMatchObject({ grandfathered: false, reason: null });
      expect(cutoffMissingEmissions()).toHaveLength(0);
    });
  });

  describe("mode permissive", () => {
    test.each([
      ["__EMPTY__", "__EMPTY__"],
      ["absent", "ABSENT"],
    ] as Array<[string, string | "ABSENT"]>)(
      "cutoff %s: everyone stays grandfathered and nothing is emitted",
      async (_label, cutoff) => {
        seed("permissive", cutoff);

        expect(
          await isGrandfatheredDecision(
            { createdAt: "2030-01-01T00:00:00Z" },
            ENV,
          ),
        ).toMatchObject({ grandfathered: true, reason: null });
        expect(cutoffMissingEmissions()).toHaveLength(0);
      },
    );

    test("a valid cutoff keeps the pure rule", async () => {
      seed("permissive", "2026-05-15T00:00:00Z");
      expect(
        await isGrandfathered({ createdAt: "2026-05-20T00:00:00Z" }, ENV),
      ).toBe(false);
      expect(cutoffMissingEmissions()).toHaveLength(0);
    });
  });

  test("emission repeats after the retry window", async () => {
    seed("strict", "__EMPTY__");
    const now = jest.spyOn(Date, "now");
    now.mockReturnValue(1_000_000);

    await isGrandfathered({ createdAt: "2020-01-01T00:00:00Z" }, ENV);
    now.mockReturnValue(1_000_000 + (FAILURE_RETRY_TTL_SECONDS - 1) * 1000);
    await isGrandfathered({ createdAt: "2020-01-01T00:00:00Z" }, ENV);
    expect(cutoffMissingEmissions()).toHaveLength(1);

    now.mockReturnValue(1_000_000 + (FAILURE_RETRY_TTL_SECONDS + 1) * 1000);
    await isGrandfathered({ createdAt: "2020-01-01T00:00:00Z" }, ENV);
    expect(cutoffMissingEmissions()).toHaveLength(2);
  });

  test("an unreadable mode fails closed to strict, so a missing cutoff is not grandfathered", async () => {
    ssmMock
      .on(GetParameterCommand, { Name: `/citadel/governance/enforce/${ENV}` })
      .rejects(new Error("boom"));
    ssmMock
      .on(GetParameterCommand, {
        Name: `/citadel/governance/effective_at/${ENV}`,
      })
      .resolves({ Parameter: { Value: "__EMPTY__" } });

    expect(
      (
        await isGrandfatheredDecision(
          { createdAt: "2020-01-01T00:00:00Z" },
          ENV,
        )
      ).reason,
    ).toBe("cutoff_missing");
  });

  test("with orgName the mode and cutoff come from the org override and the result carries them", async () => {
    process.env.ORGANIZATIONS_TABLE = "test-orgs";
    const orgId = "11111111-1111-4111-8111-111111111111";
    seed("shadow", "2026-05-15T00:00:00Z");
    ddbMock.on(GetCommand, { Key: { orgId: "NAME#acme" } }).resolves({
      Item: {
        orgId: "NAME#acme",
        itemType: "name_reservation",
        reservedOrgId: orgId,
      },
    });
    ddbMock.on(GetCommand, { Key: { orgId } }).resolves({
      Item: {
        orgId,
        name: "acme",
        enforcementMode: "strict",
        enforcementEffectiveAt: "2026-05-01T00:00:00Z",
      },
    });

    const project = { createdAt: "2026-05-10T00:00:00Z" };
    expect(await isGrandfatheredDecision(project, ENV)).toEqual({
      grandfathered: true,
      reason: null,
      mode: "shadow",
      effectiveAt: "2026-05-15T00:00:00Z",
    });
    expect(
      await isGrandfatheredDecision(project, ENV, { orgName: "acme" }),
    ).toEqual({
      grandfathered: false,
      reason: null,
      mode: "strict",
      effectiveAt: "2026-05-01T00:00:00Z",
    });
  });

  test("throws when no env can be resolved (unchanged contract)", async () => {
    const saved = process.env.ENVIRONMENT;
    delete process.env.ENVIRONMENT;
    try {
      await expect(
        isGrandfathered({ createdAt: "2020-01-01T00:00:00Z" }),
      ).rejects.toThrow(/ENVIRONMENT must be set/);
    } finally {
      if (saved !== undefined) process.env.ENVIRONMENT = saved;
    }
  });
});
