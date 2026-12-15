/**
 * Pricing source — shared rule for "this price has no dated source" (CIT-709).
 *
 * The model catalog records where a price came from in `pricingSource`.
 * "operator" marks a price a person set on purpose, and "aws_price_list" marks
 * a price the daily catalog sync read from the AWS Price List API (CIT-816).
 * "aws_price_list_stale" marks a price that came from the API earlier and that
 * the latest sync could not confirm (no match, several matches, or a refused
 * item): the last price is kept but is no longer confirmed, so it is reported
 * like a placeholder. Every other value (placeholder, seed, synced_default) and
 * a missing source mean the price has no dated source behind it, so cost
 * computed from it is reported as placeholder priced by the cost API.
 */

export const OPERATOR_PRICING_SOURCE = "operator";

/** pricingSource of a price the daily sync read from the AWS Price List API. */
export const AWS_PRICE_LIST_PRICING_SOURCE = "aws_price_list";

/** pricingSource of an API price the latest sync could not confirm. */
export const AWS_PRICE_LIST_STALE_PRICING_SOURCE = "aws_price_list_stale";

/** True when a priced ledger row's price has no confirmed, dated source behind it. */
export function isPlaceholderPricingSource(source: unknown): boolean {
  return (
    source !== OPERATOR_PRICING_SOURCE &&
    source !== AWS_PRICE_LIST_PRICING_SOURCE
  );
}
