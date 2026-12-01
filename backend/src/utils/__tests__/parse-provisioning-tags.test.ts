/**
 * Tests for parseProvisioningTags — CIT-216: datastore/integration create
 * inputs carry `tags` as AWSJSON (a JSON string over the wire, an object in
 * unit tests). Same format limits as records (normaliseTags).
 */
import { parseProvisioningTags, TagFormatError } from "../../utils/tag-policy";

describe("parseProvisioningTags", () => {
  it("returns undefined for undefined (tags omitted)", () => {
    expect(parseProvisioningTags(undefined)).toBeUndefined();
  });

  it("returns undefined for null (tags explicitly null)", () => {
    expect(parseProvisioningTags(null)).toBeUndefined();
  });

  it("passes a valid object through", () => {
    expect(parseProvisioningTags({ team: "data" })).toEqual({ team: "data" });
  });

  it("parses an AWSJSON string into an object", () => {
    expect(parseProvisioningTags('{"team":"data","env":"dev"}')).toEqual({
      team: "data",
      env: "dev",
    });
  });

  it("returns an empty object for an empty tags object (policy still applies)", () => {
    expect(parseProvisioningTags({})).toEqual({});
  });

  it("rejects an unparseable JSON string with INVALID_TYPE", () => {
    expect.assertions(2);
    try {
      parseProvisioningTags("{not json");
    } catch (e) {
      expect(e).toBeInstanceOf(TagFormatError);
      expect((e as TagFormatError).code).toBe("INVALID_TYPE");
    }
  });

  it("rejects a JSON string that is not an object (array)", () => {
    expect(() => parseProvisioningTags("[1,2]")).toThrow(TagFormatError);
  });

  it("rejects a non-string value inside the object", () => {
    expect(() => parseProvisioningTags({ team: 1 })).toThrow(
      /must be a string/,
    );
  });

  it("rejects more than 10 keys", () => {
    const many = Object.fromEntries(
      Array.from({ length: 11 }, (_, i) => [`k${i}`, "v"]),
    );
    expect(() => parseProvisioningTags(many)).toThrow(/at most 10 keys/);
  });

  it("rejects a bare number", () => {
    expect(() => parseProvisioningTags(5)).toThrow(TagFormatError);
  });
});
