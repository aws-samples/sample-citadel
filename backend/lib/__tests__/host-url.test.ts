import { HostUrlPlaceholderError, resolveHostUrl } from "../host-url";

describe("resolveHostUrl", () => {
  test("returns undefined when HOST_URL is unset", () => {
    expect(resolveHostUrl({})).toBeUndefined();
  });

  test("returns undefined when HOST_URL is empty or blank", () => {
    expect(resolveHostUrl({ HOST_URL: "" })).toBeUndefined();
    expect(resolveHostUrl({ HOST_URL: "   " })).toBeUndefined();
  });

  test("returns a real https origin unchanged", () => {
    expect(resolveHostUrl({ HOST_URL: "https://citadel.acme.io" })).toBe(
      "https://citadel.acme.io",
    );
  });

  test("returns the CloudFront domain form unchanged", () => {
    expect(
      resolveHostUrl({ HOST_URL: "https://d111111abcdef8.cloudfront.net" }),
    ).toBe("https://d111111abcdef8.cloudfront.net");
  });

  test("strips a trailing slash", () => {
    expect(resolveHostUrl({ HOST_URL: "https://citadel.acme.io/" })).toBe(
      "https://citadel.acme.io",
    );
  });

  test("defaults to process.env", () => {
    const saved = process.env.HOST_URL;
    process.env.HOST_URL = "https://citadel.acme.io";
    try {
      expect(resolveHostUrl()).toBe("https://citadel.acme.io");
    } finally {
      if (saved === undefined) delete process.env.HOST_URL;
      else process.env.HOST_URL = saved;
    }
  });

  describe.each([
    "https://your-domain.com",
    "https://www.your-domain.com",
    "https://example.com",
    "https://app.example.com",
    "https://example.org",
    "https://citadel.example.org",
    "https://example.net",
    "https://x.example.net",
    "https://citadel.invalid",
    "https://frontend-origin-not-configured.invalid",
    "https://citadel.test",
    "https://app.citadel.localhost",
    "https://EXAMPLE.COM",
  ])("placeholder %s", (value) => {
    test("is refused with a message naming the variable, the value and both remedies", () => {
      let thrown: unknown;
      try {
        resolveHostUrl({ HOST_URL: value });
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeInstanceOf(HostUrlPlaceholderError);
      const message = (thrown as Error).message;
      expect(message).toContain("HOST_URL");
      expect(message).toContain(value);
      expect(message).toMatch(/unset HOST_URL/);
      expect(message).toMatch(/CloudFront/);
      expect(message).toMatch(/real https origin/);
    });
  });

  test.each([
    "https://notexample.com",
    "https://example.com.acme.io",
    "https://my-your-domain.com",
    "https://contest.io",
    "https://invalid.acme.io",
  ])("near miss %s is accepted", (value) => {
    expect(resolveHostUrl({ HOST_URL: value })).toBe(value);
  });

  test("refuses http:", () => {
    expect(() =>
      resolveHostUrl({ HOST_URL: "http://citadel.acme.io" }),
    ).toThrow(/https/);
  });

  test("refuses a value that is not a URL", () => {
    expect(() => resolveHostUrl({ HOST_URL: "not a url" })).toThrow(
      HostUrlPlaceholderError,
    );
    expect(() => resolveHostUrl({ HOST_URL: "citadel.acme.io" })).toThrow(
      /HOST_URL/,
    );
  });
});
