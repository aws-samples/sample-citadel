/**
 * CIT-816: which pricing sources count as "no confirmed, dated source behind
 * the price". Operator prices and prices the daily sync read from the AWS
 * Price List API do not; everything else, a stale API price included, and a
 * missing source, does.
 */

import {
  AWS_PRICE_LIST_PRICING_SOURCE,
  AWS_PRICE_LIST_STALE_PRICING_SOURCE,
  OPERATOR_PRICING_SOURCE,
  isPlaceholderPricingSource,
} from "../pricing-source";

describe("isPlaceholderPricingSource", () => {
  test.each([["operator"], ["aws_price_list"]])(
    "%s is a sourced price, not a placeholder",
    (source) => {
      expect(isPlaceholderPricingSource(source)).toBe(false);
    },
  );

  test.each([
    ["placeholder"],
    ["seed"],
    ["synced_default"],
    ["aws_price_list_stale"],
    ["table"],
    ["something-new"],
  ])("%s is reported as a placeholder", (source) => {
    expect(isPlaceholderPricingSource(source)).toBe(true);
  });

  test.each([[undefined], [null], [""], [42]])(
    "a missing or malformed source (%p) is reported as a placeholder",
    (source) => {
      expect(isPlaceholderPricingSource(source)).toBe(true);
    },
  );

  test("the source constants are the stored values", () => {
    expect(OPERATOR_PRICING_SOURCE).toBe("operator");
    expect(AWS_PRICE_LIST_PRICING_SOURCE).toBe("aws_price_list");
    expect(AWS_PRICE_LIST_STALE_PRICING_SOURCE).toBe("aws_price_list_stale");
  });
});
