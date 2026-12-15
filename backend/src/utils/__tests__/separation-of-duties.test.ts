/**
 * Separation of duties (CIT-697, decision 34441a33 option B, staged by the
 * mode parameter of consensus option C): the requester of an execution
 * specification, and the author of a release promoted under strict
 * governance, may not approve it.
 *
 *   - permissive / shadow: a self-approval proceeds and is counted
 *     (SeparationOfDutiesWouldBlock) and logged.
 *   - strict: it is refused (SeparationOfDutiesError) and counted
 *     (SeparationOfDutiesRefused).
 *   - an unreadable mode reads strict (utils/separation-of-duties-mode.ts).
 *   - a different approver, or no known requester, is never touched.
 */
const emitMetricsMock = jest.fn();
jest.mock("../emf", () => ({
  emitMetrics: (...args: unknown[]) => emitMetricsMock(...args),
}));

const modeMock = jest.fn();
jest.mock("../separation-of-duties-mode", () => ({
  getSeparationOfDutiesMode: () => modeMock(),
}));

import {
  enforceSeparationOfDuties,
  SeparationOfDutiesError,
} from "../separation-of-duties";

function metricCalls(name: string): Array<Record<string, unknown>> {
  return emitMetricsMock.mock.calls
    .map((c) => c[0])
    .filter((o) => o.metrics.some((m: { name: string }) => m.name === name));
}

const SELF = {
  path: "execution_spec" as const,
  requesterId: "user-a",
  approverId: "user-a",
  resourceId: "spec-1",
};

describe("enforceSeparationOfDuties", () => {
  beforeEach(() => {
    emitMetricsMock.mockReset();
    modeMock.mockReset();
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  test("strict refuses an approver who is the requester", async () => {
    modeMock.mockResolvedValue("strict");
    await expect(enforceSeparationOfDuties(SELF)).rejects.toThrow(
      SeparationOfDutiesError,
    );
    await expect(enforceSeparationOfDuties(SELF)).rejects.toThrow(
      /SeparationOfDutiesError/,
    );
  });

  test("strict counts the refusal per path and does not count a would-block", async () => {
    modeMock.mockResolvedValue("strict");
    await expect(enforceSeparationOfDuties(SELF)).rejects.toThrow();
    expect(metricCalls("SeparationOfDutiesRefused")).toEqual([
      expect.objectContaining({
        namespace: "Citadel/Authz",
        dimensions: { Path: "execution_spec" },
      }),
    ]);
    expect(metricCalls("SeparationOfDutiesWouldBlock")).toEqual([]);
  });

  test.each(["shadow", "permissive"])(
    "%s allows the self-approval and counts it on the per-path and the dimension-less series",
    async (mode) => {
      modeMock.mockResolvedValue(mode);
      await expect(enforceSeparationOfDuties(SELF)).resolves.toBeUndefined();
      const calls = metricCalls("SeparationOfDutiesWouldBlock");
      expect(calls.map((c) => c.dimensions)).toEqual([
        { Path: "execution_spec" },
        {},
      ]);
      for (const c of calls) expect(c.namespace).toBe("Citadel/Authz");
      expect(metricCalls("SeparationOfDutiesRefused")).toEqual([]);
    },
  );

  test("shadow writes one structured log line naming the path and the resource", async () => {
    modeMock.mockResolvedValue("shadow");
    const warn = jest
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);
    await enforceSeparationOfDuties({
      ...SELF,
      path: "release_promotion",
      resourceId: "rel-9",
    });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.parse(warn.mock.calls[0][0] as string)).toMatchObject({
      event: "separation_of_duties_would_block",
      path: "release_promotion",
      resourceId: "rel-9",
      mode: "shadow",
    });
  });

  test.each(["permissive", "shadow", "strict"])(
    "%s leaves a different approver alone, with no metric and no mode read",
    async (mode) => {
      modeMock.mockResolvedValue(mode);
      await expect(
        enforceSeparationOfDuties({ ...SELF, approverId: "user-b" }),
      ).resolves.toBeUndefined();
      expect(emitMetricsMock).not.toHaveBeenCalled();
      expect(modeMock).not.toHaveBeenCalled();
    },
  );

  test.each([undefined, null, "", 42])(
    "an unknown requester (%p) is not a self-approval, even in strict",
    async (requesterId) => {
      modeMock.mockResolvedValue("strict");
      await expect(
        enforceSeparationOfDuties({ ...SELF, requesterId }),
      ).resolves.toBeUndefined();
      expect(emitMetricsMock).not.toHaveBeenCalled();
    },
  );

  test("an empty approver id is never equal to a requester", async () => {
    modeMock.mockResolvedValue("strict");
    await expect(
      enforceSeparationOfDuties({ ...SELF, requesterId: "", approverId: "" }),
    ).resolves.toBeUndefined();
  });

  test("the error message names the path and no user id", async () => {
    modeMock.mockResolvedValue("strict");
    const err = await enforceSeparationOfDuties({
      ...SELF,
      path: "release_promotion",
    }).catch((e) => e as Error);
    expect(err.message).toMatch(/release promotion/i);
    expect(err.message).not.toContain("user-a");
  });
  describe("contributors (CIT-818): revisers and the submitter", () => {
    test("strict refuses an approver who is a contributor but not the requester", async () => {
      modeMock.mockResolvedValue("strict");
      await expect(
        enforceSeparationOfDuties({
          ...SELF,
          approverId: "user-b",
          contributorIds: ["user-c", "user-b"],
        }),
      ).rejects.toThrow(SeparationOfDutiesError);
      expect(metricCalls("SeparationOfDutiesRefused")).toHaveLength(1);
    });

    test("shadow lets a contributor through and counts a would-block", async () => {
      modeMock.mockResolvedValue("shadow");
      jest.spyOn(console, "warn").mockImplementation(() => undefined);
      await expect(
        enforceSeparationOfDuties({
          ...SELF,
          approverId: "user-b",
          contributorIds: ["user-b"],
        }),
      ).resolves.toBeUndefined();
      expect(
        metricCalls("SeparationOfDutiesWouldBlock").length,
      ).toBeGreaterThan(0);
    });

    test("a contributor is checked even when the requester is unknown", async () => {
      modeMock.mockResolvedValue("strict");
      await expect(
        enforceSeparationOfDuties({
          ...SELF,
          requesterId: undefined,
          approverId: "user-b",
          contributorIds: ["user-b"],
        }),
      ).rejects.toThrow(SeparationOfDutiesError);
    });

    test.each([
      ["undefined", undefined],
      ["not an array", "user-b"],
      ["empty", []],
      ["entries that are not non-empty strings", [undefined, null, "", 7]],
      ["other people", ["user-c", "user-d"]],
    ])(
      "contributors that are %s leave a different approver alone, with no mode read",
      async (_label, contributorIds) => {
        modeMock.mockResolvedValue("strict");
        await expect(
          enforceSeparationOfDuties({
            ...SELF,
            approverId: "user-b",
            contributorIds,
          }),
        ).resolves.toBeUndefined();
        expect(modeMock).not.toHaveBeenCalled();
        expect(emitMetricsMock).not.toHaveBeenCalled();
      },
    );

    test("the execution-specification message names revising and submitting, and no user id", async () => {
      modeMock.mockResolvedValue("strict");
      const err = await enforceSeparationOfDuties({
        ...SELF,
        approverId: "user-b",
        contributorIds: ["user-b"],
      }).catch((e) => e as Error);
      expect(err.message).toMatch(/requested, revised or submitted/);
      expect(err.message).not.toContain("user-b");
    });
  });
});
