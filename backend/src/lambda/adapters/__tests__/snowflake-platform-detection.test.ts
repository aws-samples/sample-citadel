/**
 * CIT-859: snowflake-sdk 3.5.0 runs platform detection when it is first
 * loaded (`telemetry/platform_detection.js`): it opens sockets to
 * 169.254.169.254 and metadata.google.internal and makes an STS call, none
 * of it through the guarded agent. The SDK's own switch,
 * SNOWFLAKE_DISABLE_PLATFORM_DETECTION, is read at that moment, so the
 * adapter sets it before it loads the SDK.
 *
 * Each test loads the adapter and the SDK double afresh, so the double sees
 * the environment at the moment the adapter first loads the SDK.
 */
import type { SnowflakeAdapter as SnowflakeAdapterType } from "../snowflake-adapter";

const SWITCH = "SNOWFLAKE_DISABLE_PLATFORM_DETECTION";
const PUBLIC_IP = "93.184.216.34";
const config = {
  accountIdentifier: "myaccount",
  warehouse: "WH",
  database: "DB",
};
const creds = { username: "svc", password: "pw-secret" };

let saved: string | undefined;
beforeEach(() => {
  saved = process.env[SWITCH];
  delete process.env[SWITCH];
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
  jest.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(() => {
  if (saved === undefined) delete process.env[SWITCH];
  else process.env[SWITCH] = saved;
  jest.restoreAllMocks();
  jest.dontMock("snowflake-sdk");
  jest.resetModules();
});

/** Load the adapter and an SDK whose module body records the switch. */
function load(useRealSdk: boolean): {
  adapter: SnowflakeAdapterType;
  seenAtLoad: () => string | undefined | "not loaded";
} {
  let seen: string | undefined | "not loaded" = "not loaded";
  jest.resetModules();
  jest.doMock("snowflake-sdk", () => {
    seen = process.env[SWITCH];
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { fakeSnowflakeConnection } = require("./helpers/sdk-mock-shapes");
    const actual = useRealSdk
      ? (jest.requireActual("snowflake-sdk") as Record<string, unknown>)
      : {};
    return {
      ...actual,
      createConnection: (options: unknown) =>
        fakeSnowflakeConnection(
          (cb: () => void) => cb(),
          () => undefined,
          options,
        ),
    };
  });
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { SnowflakeAdapter } = require("../snowflake-adapter") as {
    SnowflakeAdapter: typeof SnowflakeAdapterType;
  };
  const adapter = new SnowflakeAdapter();
  adapter._dnsLookup = async () => [PUBLIC_IP];
  return { adapter, seenAtLoad: () => seen };
}

describe("SnowflakeAdapter: SDK platform detection", () => {
  it("turns the SDK's platform detection off before the SDK is loaded", async () => {
    const { adapter, seenAtLoad } = load(false);

    await adapter.testConnection(config, creds);

    expect(seenAtLoad()).toBe("true");
  });

  it("keeps a value the operator has set", async () => {
    process.env[SWITCH] = "false";
    const { adapter, seenAtLoad } = load(false);

    await adapter.testConnection(config, creds);

    expect(seenAtLoad()).toBe("false");
    expect(process.env[SWITCH]).toBe("false");
  });

  it("does not set it when the connection test is refused before the SDK is needed", async () => {
    const { adapter, seenAtLoad } = load(false);
    adapter._dnsLookup = async () => ["10.0.0.7"];

    await expect(adapter.testConnection(config, creds)).rejects.toMatchObject({
      message: "Could not reach the endpoint",
    });

    expect(seenAtLoad()).toBe("not loaded");
  });

  it("makes the real SDK report platform detection as disabled, so it probes no metadata address", async () => {
    const { adapter } = load(true);

    await adapter.testConnection(config, creds);

    const detection = jest.requireActual(
      "snowflake-sdk/dist/lib/telemetry/platform_detection",
    ) as { getDetectedPlatforms: () => Promise<string[]> };
    await expect(detection.getDetectedPlatforms()).resolves.toEqual([
      "disabled",
    ]);
  });
});
