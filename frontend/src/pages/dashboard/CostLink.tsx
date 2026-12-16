/**
 * Dashboard link to the Cost page (CIT-845). The cost views moved to /cost; the
 * dashboard keeps this one line. Like the cost row it replaces, it is hidden
 * when the cost API is not configured for this deployment.
 */
import { Link } from 'react-router-dom';
import { costService } from '../../services/costService';

export default function CostLink() {
  if (!costService.isAvailable()) {
    return null;
  }
  return (
    <p className="mt-5 text-sm text-muted-foreground">
      Spend by app, model and agent is on the{' '}
      <Link to="/cost" className="text-foreground underline underline-offset-2">
        Cost page
      </Link>
      .
    </p>
  );
}
