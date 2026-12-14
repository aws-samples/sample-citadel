/**
 * CIT-779: which pricing sources count as "no dated source behind the price".
 * Operator prices and prices from the owner's dated table do not; everything
 * else, and a missing source, does.
 */

import {
  OPERATOR_PRICING_SOURCE,
  isPlaceholderPricingSource,
} from "../pricing-source";

describe("isPlaceholderPricingSource", () => {
  test.each([["operator"], ["table"]])(
    "%s is a sourced price, not a placeholder",
    (source) => {
      expect(isPlaceholderPricingSource(source)).toBe(false);
    },
  );

  test.each([["placeholder"], ["seed"], ["synced_default"], ["something-new"]])(
    "%s is reported as a placeholder",
    (source) => {
      expect(isPlaceholderPricingSource(source)).toBe(true);
    },
  );

  test.each([[undefined], [null], [""], [42]])(
    "a missing or malformed source (%p) is reported as a placeholder",
    (source) => {
      expect(isPlaceholderPricingSource(source)).toBe(true);
    },
  );

  test("operator constant is unchanged", () => {
    expect(OPERATOR_PRICING_SOURCE).toBe("operator");
  });
});
