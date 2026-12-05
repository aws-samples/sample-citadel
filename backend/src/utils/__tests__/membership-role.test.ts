import { selectMembershipRole } from "../membership-role";

describe("selectMembershipRole", () => {
  test("returns undefined for no groups", () => {
    expect(selectMembershipRole([])).toBeUndefined();
  });

  test("returns the only group", () => {
    expect(selectMembershipRole(["developer"])).toBe("developer");
  });

  test("prefers admin over any other group, whatever the order", () => {
    expect(selectMembershipRole(["architect", "admin"])).toBe("admin");
    expect(selectMembershipRole(["admin", "architect"])).toBe("admin");
  });

  test("ranks org-admin below admin and above every other group (CIT-567)", () => {
    expect(selectMembershipRole(["developer", "org-admin"])).toBe("org-admin");
    expect(selectMembershipRole(["org-admin", "admin"])).toBe("admin");
    expect(selectMembershipRole(["architect", "org-admin", "admin"])).toBe(
      "admin",
    );
  });

  test("takes the first group when admin is absent", () => {
    expect(selectMembershipRole(["architect", "developer"])).toBe("architect");
  });

  test("ignores empty and non-string entries", () => {
    expect(
      selectMembershipRole([
        "",
        undefined,
        3,
        "developer",
      ] as unknown as string[]),
    ).toBe("developer");
    expect(
      selectMembershipRole(["", null] as unknown as string[]),
    ).toBeUndefined();
  });
});
