import {
  callerMeetsAppRole,
  grantBlockedReason,
  readAppManifest,
  revokeBlockedReason,
  type AppManifestAcl,
  type AppRole,
} from "../app-manifest-access";

const ORG = "org-1";
const CREATOR = "creator-1";
const OTHER = "someone-else";

const ROLES: readonly AppRole[] = ["viewer", "editor", "owner"];

function manifest(
  access: Record<string, { role: string } | null> | undefined,
  overrides: Partial<AppManifestAcl> = {},
): AppManifestAcl {
  return {
    orgId: ORG,
    createdBy: CREATOR,
    ...(access !== undefined && {
      access: access as Record<string, { role: string }>,
    }),
    ...overrides,
  };
}

function meets(m: AppManifestAcl, role: AppRole, caller = CREATOR): boolean {
  return callerMeetsAppRole(m, caller, ORG, role);
}

describe("callerMeetsAppRole — implicit creator-owner fallback", () => {
  describe("while the creator has no explicit access entry (legacy apps)", () => {
    test.each(ROLES)(
      "grants the creator %s on an app with no access map",
      (role) => {
        expect(meets(manifest(undefined), role)).toBe(true);
      },
    );

    test.each(ROLES)("grants the creator %s on an empty access map", (role) => {
      expect(meets(manifest({}), role)).toBe(true);
    });

    test("grants the creator owner when only other users hold non-owner entries", () => {
      const m = manifest({ [OTHER]: { role: "editor" } });
      expect(meets(m, "owner")).toBe(true);
    });

    test("an inherited property name is not an explicit entry", () => {
      const m = manifest({}, { createdBy: "constructor" });
      expect(meets(m, "owner", "constructor")).toBe(true);
    });
  });

  describe("once the creator has an explicit entry", () => {
    test("a creator demoted to editor keeps editor but not owner", () => {
      const m = manifest({ [CREATOR]: { role: "editor" } });
      expect(meets(m, "viewer")).toBe(true);
      expect(meets(m, "editor")).toBe(true);
      expect(meets(m, "owner")).toBe(false);
    });

    test("a creator demoted to viewer keeps viewer only", () => {
      const m = manifest({ [CREATOR]: { role: "viewer" } });
      expect(meets(m, "viewer")).toBe(true);
      expect(meets(m, "editor")).toBe(false);
      expect(meets(m, "owner")).toBe(false);
    });

    test.each(ROLES)(
      "a creator whose entry holds an unrecognised role is refused %s",
      (role) => {
        const m = manifest({ [CREATOR]: { role: "revoked" } });
        expect(meets(m, role)).toBe(false);
      },
    );

    test.each(ROLES)(
      "a creator whose entry is null is refused %s (an entry exists, so no fallback)",
      (role) => {
        const m = manifest({ [CREATOR]: null });
        expect(meets(m, role)).toBe(false);
      },
    );

    test("a creator with an explicit owner entry is still owner", () => {
      const m = manifest({ [CREATOR]: { role: "owner" } });
      expect(meets(m, "owner")).toBe(true);
    });

    test("a demoted creator does not regain owner when another user is owner either", () => {
      const m = manifest({
        [CREATOR]: { role: "viewer" },
        [OTHER]: { role: "owner" },
      });
      expect(meets(m, "owner")).toBe(false);
      expect(meets(m, "viewer")).toBe(true);
    });
  });

  describe("unchanged behaviour", () => {
    test("another owner entry removes the fallback for a creator with no entry", () => {
      const m = manifest({ [OTHER]: { role: "owner" } });
      expect(meets(m, "owner")).toBe(false);
      expect(meets(m, "viewer")).toBe(false);
    });

    test("a user who is not the creator and has no entry is refused", () => {
      expect(meets(manifest({}), "viewer", OTHER)).toBe(false);
    });

    test("an explicit entry grants its role and the roles below it", () => {
      const m = manifest({ [OTHER]: { role: "editor" } });
      expect(meets(m, "viewer", OTHER)).toBe(true);
      expect(meets(m, "editor", OTHER)).toBe(true);
      expect(meets(m, "owner", OTHER)).toBe(false);
    });

    test("a creator in another organisation is refused", () => {
      expect(callerMeetsAppRole(manifest({}), CREATOR, "org-2", "viewer")).toBe(
        false,
      );
    });

    test("a missing org on the caller is refused", () => {
      expect(callerMeetsAppRole(manifest({}), CREATOR, null, "viewer")).toBe(
        false,
      );
    });

    test.each(["", "anonymous"])("the caller id %p is refused", (caller) => {
      expect(
        callerMeetsAppRole(
          manifest({}, { createdBy: caller }),
          caller,
          ORG,
          "viewer",
        ),
      ).toBe(false);
    });

    test("a manifest with no createdBy never yields an implicit owner", () => {
      expect(meets(manifest({}, { createdBy: undefined }), "viewer")).toBe(
        false,
      );
    });
  });
});

describe("readAppManifest", () => {
  test("returns the manifest from the descriptor content", () => {
    const record = {
      customDescriptorContent: JSON.stringify({ manifest: { orgId: ORG } }),
    };
    expect(readAppManifest(record)).toEqual({ orgId: ORG });
  });
});

describe("revokeBlockedReason — the last owner cannot be revoked", () => {
  const owner = (role = "owner") => ({ role });

  test("refuses to revoke the only owner entry", () => {
    expect(revokeBlockedReason(manifest({ [CREATOR]: owner() }), CREATOR)).toBe(
      "last_owner",
    );
  });

  test("refuses to revoke the only owner when that owner is not the creator", () => {
    expect(revokeBlockedReason(manifest({ [OTHER]: owner() }), OTHER)).toBe(
      "last_owner",
    );
  });

  test("refuses to revoke the only owner even when the creator has an editor entry", () => {
    expect(
      revokeBlockedReason(
        manifest({ [OTHER]: owner(), [CREATOR]: owner("editor") }),
        OTHER,
      ),
    ).toBe("last_owner");
  });

  test("allows revoking one of two owners", () => {
    const m = manifest({ [CREATOR]: owner(), [OTHER]: owner() });
    expect(revokeBlockedReason(m, CREATOR)).toBeNull();
    expect(revokeBlockedReason(m, OTHER)).toBeNull();
  });

  test("allows revoking a non-owner while an owner remains", () => {
    expect(
      revokeBlockedReason(
        manifest({ [CREATOR]: owner(), [OTHER]: owner("editor") }),
        OTHER,
      ),
    ).toBeNull();
  });

  test("refuses to revoke a demoted creator's entry while no owner exists (they would regain owner)", () => {
    const m = manifest({ [CREATOR]: owner("editor") });
    expect(meets(m, "owner")).toBe(false);
    expect(revokeBlockedReason(m, CREATOR)).toBe("creator_would_regain_owner");
  });

  test("allows revoking a demoted creator's entry once another owner exists", () => {
    expect(
      revokeBlockedReason(
        manifest({ [CREATOR]: owner("viewer"), [OTHER]: owner() }),
        CREATOR,
      ),
    ).toBeNull();
  });

  test("allows revoking a non-creator's entry on an app with no owner entry", () => {
    expect(
      revokeBlockedReason(manifest({ [OTHER]: owner("editor") }), OTHER),
    ).toBeNull();
  });

  test("a user with no entry is a no-op revoke, not a last-owner refusal", () => {
    expect(
      revokeBlockedReason(manifest({ [CREATOR]: owner() }), "nobody"),
    ).toBeNull();
    expect(revokeBlockedReason(manifest(undefined), "nobody")).toBeNull();
  });

  test("an inherited property name is not an entry", () => {
    expect(
      revokeBlockedReason(manifest({ [OTHER]: owner() }), "constructor"),
    ).toBeNull();
  });

  test("a manifest with no createdBy never triggers the regain refusal", () => {
    expect(
      revokeBlockedReason(
        manifest({ [OTHER]: owner("editor") }, { createdBy: undefined }),
        OTHER,
      ),
    ).toBeNull();
  });
});

describe("callerMeetsAppRole — callerOrgMatches", () => {
  const m = manifest({ [OTHER]: { role: "editor" } }, { orgId: "default" });

  it("refuses a case-only organisation difference by default (exact equality)", () => {
    expect(callerMeetsAppRole(m, OTHER, "Default", "editor")).toBe(false);
  });

  it("accepts it once the caller has proven the two names are one organisation", () => {
    expect(callerMeetsAppRole(m, OTHER, "Default", "editor", true)).toBe(true);
  });

  it("still applies the role: a proven organisation does not lift the role", () => {
    expect(callerMeetsAppRole(m, OTHER, "Default", "owner", true)).toBe(false);
  });

  it("still refuses a caller with no organisation", () => {
    expect(callerMeetsAppRole(m, OTHER, undefined, "editor", true)).toBe(false);
    expect(callerMeetsAppRole(m, OTHER, "", "editor", true)).toBe(false);
  });
});

describe("grantBlockedReason — the last owner cannot be demoted", () => {
  it("refuses a lower role for the only owner entry", () => {
    const m = manifest({ [OTHER]: { role: "owner" } });
    expect(grantBlockedReason(m, OTHER, "editor")).toBe("last_owner");
    expect(grantBlockedReason(m, OTHER, "viewer")).toBe("last_owner");
  });

  it("refuses an unrecognised role for the only owner entry", () => {
    const m = manifest({ [OTHER]: { role: "owner" } });
    expect(grantBlockedReason(m, OTHER, "admin")).toBe("last_owner");
  });

  it("allows owner for the only owner (a no-op re-grant)", () => {
    const m = manifest({ [OTHER]: { role: "owner" } });
    expect(grantBlockedReason(m, OTHER, "owner")).toBeNull();
  });

  it("allows demoting one of two owners", () => {
    const m = manifest({
      [OTHER]: { role: "owner" },
      [CREATOR]: { role: "owner" },
    });
    expect(grantBlockedReason(m, OTHER, "editor")).toBeNull();
  });

  it("allows changing a non-owner entry while an owner exists", () => {
    const m = manifest({
      [CREATOR]: { role: "owner" },
      [OTHER]: { role: "editor" },
    });
    expect(grantBlockedReason(m, OTHER, "viewer")).toBeNull();
  });

  it("refuses a lower role for the creator with no entry while no owner entry exists", () => {
    const m = manifest({ [OTHER]: { role: "editor" } });
    expect(grantBlockedReason(m, CREATOR, "viewer")).toBe(
      "creator_implicit_owner_ends",
    );
  });

  it("refuses it when the manifest has no access map at all", () => {
    expect(grantBlockedReason(manifest(undefined), CREATOR, "editor")).toBe(
      "creator_implicit_owner_ends",
    );
  });

  it("allows a lower role for the creator when another owner exists", () => {
    const m = manifest({ [OTHER]: { role: "owner" } });
    expect(grantBlockedReason(m, CREATOR, "viewer")).toBeNull();
  });

  it("allows a lower role for a non-creator with no entry while no owner exists", () => {
    const m = manifest({ [CREATOR]: { role: "editor" } });
    expect(grantBlockedReason(m, OTHER, "viewer")).toBeNull();
  });

  it("allows a creator who already holds a non-owner entry to change role", () => {
    const m = manifest({ [CREATOR]: { role: "editor" } });
    expect(grantBlockedReason(m, CREATOR, "viewer")).toBeNull();
  });

  it("does not treat an inherited property name as an entry", () => {
    const m = manifest({ [OTHER]: { role: "owner" } });
    expect(grantBlockedReason(m, "constructor", "viewer")).toBeNull();
  });
});
