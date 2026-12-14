/**
 * Test double for `utils/import-invoke-role` (CIT-218).
 *
 * The real module mints, assumes and deletes IAM roles. Suites that exercise an
 * import of a platform-account target for other reasons replace the module with
 * this factory so no IAM or STS call is possible: the role calls resolve at
 * once, and `withEphemeralImportInvokeCredentials` runs its callback with fixed
 * fake credentials. Use it as
 * `jest.mock("../../utils/import-invoke-role", () =>
 *    require("./fixtures/import-invoke-role-mock").importInvokeRoleMockFactory())`.
 */
export const FAKE_ROLE_CREDENTIALS = {
  accessKeyId: "AKIAFAKEROLE",
  secretAccessKey: "fake-secret",
  sessionToken: "fake-token",
} as const;

export function importInvokeRoleMockFactory(): Record<string, unknown> {
  const actual = jest.requireActual("../../../utils/import-invoke-role");
  return {
    __esModule: true,
    ...actual,
    mintImportInvokeRole: jest.fn().mockResolvedValue(true),
    syncImportInvokeRole: jest.fn().mockResolvedValue(true),
    removeImportInvokeRole: jest.fn().mockResolvedValue(undefined),
    vendImportInvokeCredentials: jest
      .fn()
      .mockResolvedValue({ ...FAKE_ROLE_CREDENTIALS }),
    withEphemeralImportInvokeCredentials: jest.fn(
      async (
        _policyManager: unknown,
        _input: unknown,
        _ctx: unknown,
        fn: (credentials: typeof FAKE_ROLE_CREDENTIALS) => Promise<unknown>,
      ) => fn({ ...FAKE_ROLE_CREDENTIALS }),
    ),
  };
}
