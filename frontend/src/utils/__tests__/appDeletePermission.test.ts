import { canDeleteApp } from "../appDeletePermission";

describe("canDeleteApp", () => {
  it("allows an admin whatever the creator", () => {
    expect(canDeleteApp({ createdBy: "u2" }, { userId: "u1" }, true)).toBe(
      true,
    );
    expect(canDeleteApp({ createdBy: "u2" }, null, true)).toBe(true);
  });

  it("allows the creator", () => {
    expect(canDeleteApp({ createdBy: "u1" }, { userId: "u1" }, false)).toBe(
      true,
    );
  });

  it("refuses another member", () => {
    expect(canDeleteApp({ createdBy: "u2" }, { userId: "u1" }, false)).toBe(
      false,
    );
  });

  it("refuses when the user or the creator is unknown", () => {
    expect(canDeleteApp({ createdBy: "u1" }, null, false)).toBe(false);
    expect(canDeleteApp({}, {}, false)).toBe(false);
    expect(
      canDeleteApp({ createdBy: undefined }, { userId: undefined }, undefined),
    ).toBe(false);
  });
});
