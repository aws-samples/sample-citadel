const emitMetricsMock = jest.fn();
jest.mock("../emf", () => ({
  emitMetrics: (...args: unknown[]) => emitMetricsMock(...args),
}));

const modeMock = jest.fn();
jest.mock("../live-membership-mode", () => ({
  getLiveMembershipMode: () => modeMock(),
}));

const checkMock = jest.fn();
jest.mock("../live-authz-core", () => ({
  checkLiveAuthority: (...args: unknown[]) => checkMock(...args),
}));

import { assertLiveAuthority, LiveAuthorityError } from "../live-authz";

const event = {
  info: { fieldName: "assignUserRole" },
  identity: { sub: "sub-1", claims: { iat: 1 } },
};

beforeEach(() => {
  emitMetricsMock.mockReset();
  modeMock.mockReset();
  checkMock.mockReset();
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
  jest.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => jest.restoreAllMocks());

describe("assertLiveAuthority", () => {
  test("resolves without logging when the check allows", async () => {
    modeMock.mockResolvedValue("strict");
    checkMock.mockResolvedValue({ allowed: true });
    await expect(assertLiveAuthority(event)).resolves.toBeUndefined();
    expect(console.warn).not.toHaveBeenCalled();
    expect(emitMetricsMock).not.toHaveBeenCalled();
  });

  test("strict: throws LiveAuthorityError on a denial", async () => {
    modeMock.mockResolvedValue("strict");
    checkMock.mockResolvedValue({ allowed: false, reason: "membership_moved" });
    await expect(assertLiveAuthority(event)).rejects.toBeInstanceOf(
      LiveAuthorityError,
    );
  });

  test("the thrown message does not disclose the denial reason", async () => {
    modeMock.mockResolvedValue("strict");
    checkMock.mockResolvedValue({ allowed: false, reason: "session_revoked" });
    await expect(assertLiveAuthority(event)).rejects.not.toThrow(
      /session_revoked|revoked/,
    );
  });

  test("shadow: logs and counts a denial but resolves", async () => {
    modeMock.mockResolvedValue("shadow");
    checkMock.mockResolvedValue({ allowed: false, reason: "session_revoked" });
    await expect(assertLiveAuthority(event)).resolves.toBeUndefined();
    const logged = JSON.parse(
      (console.warn as jest.Mock).mock.calls[0][0] as string,
    );
    expect(logged).toMatchObject({
      event: "live_authz_denied",
      field: "assignUserRole",
      reason: "session_revoked",
      mode: "shadow",
    });
    expect(emitMetricsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        namespace: "Citadel/Authz",
        metrics: [expect.objectContaining({ name: "LiveAuthzDenied" })],
        dimensions: { Reason: "session_revoked", Mode: "shadow" },
      }),
    );
  });

  test("strict: also logs and counts the denial it throws for", async () => {
    modeMock.mockResolvedValue("strict");
    checkMock.mockResolvedValue({ allowed: false, reason: "membership_moved" });
    await expect(assertLiveAuthority(event)).rejects.toThrow();
    expect(emitMetricsMock).toHaveBeenCalledTimes(1);
  });

  test("permissive: skips the check entirely", async () => {
    modeMock.mockResolvedValue("permissive");
    await expect(assertLiveAuthority(event)).resolves.toBeUndefined();
    expect(checkMock).not.toHaveBeenCalled();
  });

  test("an explicit mode override ignores the SSM mode", async () => {
    modeMock.mockResolvedValue("permissive");
    checkMock.mockResolvedValue({ allowed: false, reason: "membership_moved" });
    await expect(
      assertLiveAuthority(event, { mode: "strict" }),
    ).rejects.toBeInstanceOf(LiveAuthorityError);
    expect(modeMock).not.toHaveBeenCalled();
  });

  test("a throwing check is treated as a lookup failure (strict denies)", async () => {
    modeMock.mockResolvedValue("strict");
    checkMock.mockRejectedValue(new Error("boom"));
    await expect(assertLiveAuthority(event)).rejects.toBeInstanceOf(
      LiveAuthorityError,
    );
  });

  test("a throwing check in shadow resolves", async () => {
    modeMock.mockResolvedValue("shadow");
    checkMock.mockRejectedValue(new Error("boom"));
    await expect(assertLiveAuthority(event)).resolves.toBeUndefined();
  });
});
