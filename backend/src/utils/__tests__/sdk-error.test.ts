/**
 * Unit tests for backend/src/utils/sdk-error.ts.
 *
 * Class 1 (data-correctness reads): surfaceUnlessNotFound returns normally
 * ONLY for a name on the caller's per-call not-found allowlist; every other
 * error (AccessDenied, Throttling, ...) is logged at warn with its name and
 * rethrown unchanged.
 *
 * Class 2 (best-effort aggregation): reportDegradedRead logs at error with
 * the error name + source and emits one EMF metric. It never throws.
 */
import {
  sdkErrorName,
  surfaceUnlessNotFound,
  reportDegradedRead,
} from "../sdk-error";
import {
  METRIC_BEST_EFFORT_READ_FAILED,
  METRIC_NAMESPACE_BACKEND,
  DIMENSION_SOURCE,
} from "../metrics-constants";

const named = (name: string, message = "boom"): Error =>
  Object.assign(new Error(message), { name });

describe("sdkErrorName", () => {
  it("returns error.name for Error instances", () => {
    expect(sdkErrorName(named("AccessDeniedException"))).toBe(
      "AccessDeniedException",
    );
  });

  it("returns error.name for plain objects carrying a name", () => {
    expect(sdkErrorName({ name: "ThrottlingException" })).toBe(
      "ThrottlingException",
    );
  });

  it("falls back to UnknownError for non-error values", () => {
    expect(sdkErrorName("nope")).toBe("UnknownError");
    expect(sdkErrorName(undefined)).toBe("UnknownError");
    expect(sdkErrorName({ name: "" })).toBe("UnknownError");
  });
});

describe("surfaceUnlessNotFound", () => {
  let warnSpy: jest.SpyInstance;

  beforeEach(() => {
    warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => warnSpy.mockRestore());

  it("returns normally for a name on the allowlist and logs the name", () => {
    expect(() =>
      surfaceUnlessNotFound(
        named("ParameterNotFound"),
        ["ParameterNotFound"],
        "ctx",
      ),
    ).not.toThrow();
    expect(JSON.stringify(warnSpy.mock.calls)).toContain("ParameterNotFound");
  });

  it("rethrows the original error for AccessDeniedException", () => {
    const err = named("AccessDeniedException");
    expect(() =>
      surfaceUnlessNotFound(err, ["ParameterNotFound"], "ctx"),
    ).toThrow(err);
    expect(JSON.stringify(warnSpy.mock.calls)).toContain(
      "AccessDeniedException",
    );
  });

  it("rethrows ThrottlingException", () => {
    const err = named("ThrottlingException");
    expect(() => surfaceUnlessNotFound(err, [], "ctx")).toThrow(err);
  });

  it("does not treat ResourceNotFoundException as not-found unless allowlisted", () => {
    const err = named("ResourceNotFoundException");
    expect(() => surfaceUnlessNotFound(err, [], "ctx")).toThrow(err);
  });

  it("rethrows non-Error throwables unchanged", () => {
    expect(() => surfaceUnlessNotFound("string-thrown", [], "ctx")).toThrow(
      "string-thrown",
    );
  });
});

describe("reportDegradedRead", () => {
  let errorSpy: jest.SpyInstance;
  let logSpy: jest.SpyInstance;

  beforeEach(() => {
    errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    errorSpy.mockRestore();
    logSpy.mockRestore();
  });

  it("logs at error with the error name and the source, without throwing", () => {
    expect(() =>
      reportDegradedRead(
        "recent-activity:projects",
        named("AccessDeniedException"),
        "ctx",
      ),
    ).not.toThrow();
    const logged = JSON.stringify(errorSpy.mock.calls);
    expect(logged).toContain("AccessDeniedException");
    expect(logged).toContain("recent-activity:projects");
  });

  it("emits one EMF metric dimensioned by source", () => {
    reportDegradedRead(
      "recent-activity:projects",
      named("ThrottlingException"),
      "ctx",
    );
    const line = logSpy.mock.calls
      .map((c) => c[0] as string)
      .find((l) => typeof l === "string" && l.includes("_aws"));
    expect(line).toBeDefined();
    const blob = JSON.parse(line as string);
    expect(blob[METRIC_BEST_EFFORT_READ_FAILED]).toBe(1);
    expect(blob[DIMENSION_SOURCE]).toBe("recent-activity:projects");
    expect(blob._aws.CloudWatchMetrics[0].Namespace).toBe(
      METRIC_NAMESPACE_BACKEND,
    );
  });

  it("never throws even when the error value is hostile", () => {
    const hostile = {
      get name(): string {
        throw new Error("getter exploded");
      },
    };
    expect(() => reportDegradedRead("src", hostile, "ctx")).not.toThrow();
  });
});
