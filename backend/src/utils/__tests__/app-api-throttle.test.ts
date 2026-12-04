import {
  APP_API_INVOKE_BURST_LIMIT_ENV,
  APP_API_INVOKE_RATE_LIMIT_ENV,
  DEFAULT_INVOKE_BURST_LIMIT,
  DEFAULT_INVOKE_RATE_LIMIT,
  resolveInvokeThrottle,
} from "../app-api-throttle";

describe("resolveInvokeThrottle (CIT-570)", () => {
  test("defaults to 100 requests/second with a burst of 200", () => {
    expect(DEFAULT_INVOKE_RATE_LIMIT).toBe(100);
    expect(DEFAULT_INVOKE_BURST_LIMIT).toBe(200);
    expect(resolveInvokeThrottle({})).toEqual({
      rateLimit: 100,
      burstLimit: 200,
    });
  });

  test("reads both limits from the environment", () => {
    expect(
      resolveInvokeThrottle({
        [APP_API_INVOKE_RATE_LIMIT_ENV]: "25",
        [APP_API_INVOKE_BURST_LIMIT_ENV]: "50",
      }),
    ).toEqual({ rateLimit: 25, burstLimit: 50 });
  });

  test.each(["", "0", "-5", "abc", "1.5", "1e3", " ", "NaN"])(
    "falls back to the default for the unusable rate value %p",
    (value) => {
      expect(
        resolveInvokeThrottle({ [APP_API_INVOKE_RATE_LIMIT_ENV]: value })
          .rateLimit,
      ).toBe(DEFAULT_INVOKE_RATE_LIMIT);
    },
  );

  test("falls back to the default for an unusable burst value", () => {
    expect(
      resolveInvokeThrottle({ [APP_API_INVOKE_BURST_LIMIT_ENV]: "0" })
        .burstLimit,
    ).toBe(DEFAULT_INVOKE_BURST_LIMIT);
  });

  test("raises a burst below the rate to the rate (the bucket cannot be smaller than one second of traffic)", () => {
    expect(
      resolveInvokeThrottle({
        [APP_API_INVOKE_RATE_LIMIT_ENV]: "300",
        [APP_API_INVOKE_BURST_LIMIT_ENV]: "100",
      }),
    ).toEqual({ rateLimit: 300, burstLimit: 300 });
  });

  test("a custom rate above the default burst lifts the default burst to match", () => {
    expect(
      resolveInvokeThrottle({ [APP_API_INVOKE_RATE_LIMIT_ENV]: "500" }),
    ).toEqual({ rateLimit: 500, burstLimit: 500 });
  });
});
