/**
 * invalidateUserSubscriptions — CIT-463. Best-effort SigV4 call, same shape
 * as publishAppStatusEvent; must never throw.
 */
jest.mock("@aws-sdk/credential-provider-node", () => ({
  defaultProvider: () => async () => ({
    accessKeyId: "AKIA",
    secretAccessKey: "secret",
  }),
}));

import { INVALIDATION_PART_COUNT } from "../subscription-invalidation";

const originalFetch = global.fetch;

// APPSYNC_ENDPOINT is read at module load (`const APPSYNC_ENDPOINT =
// process.env.APPSYNC_ENDPOINT` at the top of appsync-publish.ts), so it
// must be set BEFORE the module is imported — setting it in beforeEach is
// too late and the "unset" test needs a separate, un-mocked re-import.
process.env.APPSYNC_ENDPOINT = "https://example.appsync-api.test/graphql";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { invalidateUserSubscriptions } = require("../appsync-publish");

beforeEach(() => {
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
  jest.spyOn(console, "error").mockImplementation(() => undefined);
  jest.spyOn(console, "log").mockImplementation(() => undefined);
});

afterEach(() => {
  global.fetch = originalFetch;
  jest.restoreAllMocks();
});

describe("invalidateUserSubscriptions", () => {
  test("POSTs one signed GraphQL mutation per part, each with the sub and its part as variables", async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValue({ ok: true, text: async () => "" });
    global.fetch = fetchMock as unknown as typeof fetch;

    await invalidateUserSubscriptions("sub-1");

    // AppSync allows 5 invalidateSubscriptions calls per request, so the
    // fields are split across INVALIDATION_PART_COUNT requests.
    expect(fetchMock).toHaveBeenCalledTimes(INVALIDATION_PART_COUNT);
    const variables = fetchMock.mock.calls.map(([url, init]) => {
      expect(url).toBe("https://example.appsync-api.test/graphql");
      const body = JSON.parse(init.body as string);
      expect(body.query).toMatch(
        /invalidateUserSubscriptions\(sub: \$sub, part: \$part\)/,
      );
      expect(body.query).toMatch(/\$part: Int/);
      return body.variables;
    });
    expect(variables).toEqual(
      Array.from({ length: INVALIDATION_PART_COUNT }, (_, part) => ({
        sub: "sub-1",
        part,
      })),
    );
  });

  test("still sends the remaining parts when one part fails", async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 500,
        text: async () => "boom",
      })
      .mockResolvedValue({ ok: true, text: async () => "" });
    global.fetch = fetchMock as unknown as typeof fetch;

    await expect(invalidateUserSubscriptions("sub-1")).resolves.toBeUndefined();

    expect(fetchMock).toHaveBeenCalledTimes(INVALIDATION_PART_COUNT);
    expect(console.error).toHaveBeenCalledTimes(1);
  });

  test("still sends the remaining parts when fetch rejects for one part", async () => {
    const fetchMock = jest
      .fn()
      .mockRejectedValueOnce(new Error("network down"))
      .mockResolvedValue({ ok: true, text: async () => "" });
    global.fetch = fetchMock as unknown as typeof fetch;

    await expect(invalidateUserSubscriptions("sub-1")).resolves.toBeUndefined();

    expect(fetchMock).toHaveBeenCalledTimes(INVALIDATION_PART_COUNT);
  });

  test("logs and does not throw on a non-ok response", async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 403,
      text: async () => "denied",
    }) as unknown as typeof fetch;

    await expect(invalidateUserSubscriptions("sub-1")).resolves.toBeUndefined();
    expect(console.error).toHaveBeenCalled();
  });

  test("logs and does not throw when fetch itself rejects", async () => {
    global.fetch = jest
      .fn()
      .mockRejectedValue(new Error("network down")) as unknown as typeof fetch;

    await expect(invalidateUserSubscriptions("sub-1")).resolves.toBeUndefined();
    expect(console.error).toHaveBeenCalled();
  });

  test("skips the call and warns when APPSYNC_ENDPOINT is unset", async () => {
    const fetchMock = jest.fn();
    global.fetch = fetchMock as unknown as typeof fetch;

    await jest.isolateModulesAsync(async () => {
      const prev = process.env.APPSYNC_ENDPOINT;
      delete process.env.APPSYNC_ENDPOINT;
      try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const fresh = require("../appsync-publish");
        await fresh.invalidateUserSubscriptions("sub-1");
      } finally {
        process.env.APPSYNC_ENDPOINT = prev;
      }
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalled();
  });
});
