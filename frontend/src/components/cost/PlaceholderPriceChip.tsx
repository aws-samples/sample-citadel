/**
 * PlaceholderPriceChip
 *
 * Honest-state indicator showing how many priced ledger rows in the current
 * dataset were costed with a placeholder price: a model price that has no
 * dated source (see the cost API's `placeholderPricedRows` and
 * `placeholderPricedCount`). Rendered whenever `count > 0`, so a total built
 * from placeholder prices is never shown as if it were a billed amount;
 * hidden when there are none or the API did not report the count.
 */
import { Badge } from '../ui/badge';

export interface PlaceholderPriceChipProps {
  count?: number;
}

export function PlaceholderPriceChip({ count }: PlaceholderPriceChipProps) {
  if (count === undefined || count <= 0) return null;
  return (
    <Badge
      variant="warning"
      title="These calls were costed with a placeholder model price that has no dated source. The cost shown is an estimate, not a billed amount."
    >
      {count} placeholder-priced
    </Badge>
  );
}

export default PlaceholderPriceChip;
