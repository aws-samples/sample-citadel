/**
 * Pricing source — shared rule for "this price has no dated source" (CIT-709).
 *
 * The model catalog records where a price came from in `pricingSource`.
 * "operator" marks a price a person set on purpose, and "table" marks a price
 * from the dated table the owner supplies (CIT-779). Every other value
 * (placeholder, seed, synced_default) and a missing source mean the price has
 * no dated source behind it, so cost computed from it is reported as placeholder
 * priced by the cost API.
 */

export const OPERATOR_PRICING_SOURCE = "operator";

/** pricingSource of a price taken from the owner's dated price table. */
export const TABLE_PRICING_SOURCE = "table";

/** True when a priced ledger row's price has no dated source behind it. */
export function isPlaceholderPricingSource(source: unknown): boolean {
  return source !== OPERATOR_PRICING_SOURCE && source !== TABLE_PRICING_SOURCE;
}
