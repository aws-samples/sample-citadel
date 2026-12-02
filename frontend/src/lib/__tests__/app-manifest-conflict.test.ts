import {
  APP_MANIFEST_CONFLICT_PREFIX,
  isAppManifestConflict,
} from "../app-manifest-conflict";

const SERVER_MESSAGE =
  "app_manifest_conflict: app app-1 was modified concurrently (7 attempts). Please retry.";

describe("isAppManifestConflict", () => {
  describe("recognises the backend conflict error", () => {
    it("uses the prefix the backend puts on the message", () => {
      expect(APP_MANIFEST_CONFLICT_PREFIX).toBe("app_manifest_conflict:");
    });

    it("matches an Error whose message starts with the prefix", () => {
      expect(isAppManifestConflict(new Error(SERVER_MESSAGE))).toBe(true);
    });

    it("matches when server.ts joined it with other GraphQL error messages", () => {
      const joined = new Error(`Something else, ${SERVER_MESSAGE}`);
      expect(isAppManifestConflict(joined)).toBe(true);
    });

    it("matches a plain string and a message-bearing object", () => {
      expect(isAppManifestConflict(SERVER_MESSAGE)).toBe(true);
      expect(isAppManifestConflict({ message: SERVER_MESSAGE })).toBe(true);
    });

    it("matches an error that still carries the backend errorType or code", () => {
      expect(
        isAppManifestConflict({ errorType: "AppManifestConflictError" }),
      ).toBe(true);
      expect(isAppManifestConflict({ code: "APP_MANIFEST_CONFLICT" })).toBe(
        true,
      );
      const named = new Error("opaque");
      named.name = "AppManifestConflictError";
      expect(isAppManifestConflict(named)).toBe(true);
    });
  });

  describe("does not claim other failures", () => {
    it("ignores the generic optimistic-lock Conflict messages, which need a reload and not a retry", () => {
      expect(
        isAppManifestConflict(
          new Error("Conflict: app was modified concurrently. Please retry."),
        ),
      ).toBe(false);
    });

    it("ignores access errors, tag-policy errors and unrelated text", () => {
      expect(
        isAppManifestConflict(
          new Error("Access denied: requires editor role for app app-1"),
        ),
      ).toBe(false);
      expect(
        isAppManifestConflict(
          new Error("tag_policy_violation: missing required keys: env"),
        ),
      ).toBe(false);
      expect(isAppManifestConflict(new Error("network down"))).toBe(false);
    });

    it("ignores a prefix that is only part of a longer word", () => {
      expect(
        isAppManifestConflict(new Error("not_app_manifest_conflict: x")),
      ).toBe(false);
    });

    it("handles null, undefined and non-error values", () => {
      expect(isAppManifestConflict(null)).toBe(false);
      expect(isAppManifestConflict(undefined)).toBe(false);
      expect(isAppManifestConflict(42)).toBe(false);
      expect(isAppManifestConflict({})).toBe(false);
    });
  });
});
