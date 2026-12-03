import * as fs from "fs";
import * as path from "path";
import {
  ALL_USER_SUB_INVALIDATION_FIELDS,
  INVALIDATION_PART_COUNT,
  MAX_INVALIDATIONS_PER_REQUEST,
  USER_SUB_INVALIDATION_FIELDS,
  invalidationFieldsForPart,
} from "../subscription-invalidation";

const SDL = fs.readFileSync(
  path.resolve(__dirname, "../../schema/schema.graphql"),
  "utf8",
);

function subscriptionFields(): string[] {
  const block = SDL.match(/^type Subscription \{([\s\S]*?)^\}/m);
  if (!block) throw new Error("type Subscription not found in schema");
  // A field starts at two-space indent: `  onName(args): Type`.
  return [...block[1].matchAll(/^ {2}(on[A-Za-z]+)\b/gm)].map((m) => m[1]);
}

describe("subscription invalidation field list", () => {
  test("names every field of type Subscription, so a new field must be added here", () => {
    expect([...ALL_USER_SUB_INVALIDATION_FIELDS].sort()).toEqual(
      subscriptionFields().sort(),
    );
  });

  test("lists no field twice", () => {
    expect(new Set(ALL_USER_SUB_INVALIDATION_FIELDS).size).toBe(
      ALL_USER_SUB_INVALIDATION_FIELDS.length,
    );
  });

  test("the per-stack groups are exactly the flat list", () => {
    expect(Object.values(USER_SUB_INVALIDATION_FIELDS).flat().sort()).toEqual(
      [...ALL_USER_SUB_INVALIDATION_FIELDS].sort(),
    );
  });

  test("the five-call AppSync limit forces more than one part for the current list", () => {
    expect(ALL_USER_SUB_INVALIDATION_FIELDS.length).toBeGreaterThan(
      MAX_INVALIDATIONS_PER_REQUEST,
    );
    expect(INVALIDATION_PART_COUNT).toBeGreaterThan(1);
  });

  test("no part exceeds the per-request limit and the parts cover every field once", () => {
    const parts = Array.from({ length: INVALIDATION_PART_COUNT }, (_, i) =>
      invalidationFieldsForPart(i),
    );
    for (const p of parts) {
      expect(p.length).toBeGreaterThan(0);
      expect(p.length).toBeLessThanOrEqual(MAX_INVALIDATIONS_PER_REQUEST);
    }
    expect(parts.flat()).toEqual([...ALL_USER_SUB_INVALIDATION_FIELDS]);
  });

  test("a part past the end is empty", () => {
    expect(invalidationFieldsForPart(INVALIDATION_PART_COUNT)).toEqual([]);
  });
});
