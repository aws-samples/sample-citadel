/**
 * OrgEnforcementModeControl — admin control for one organisation's governance
 * enforcement mode.
 *
 * Shows the deployment mode, the organisation's override and the effective
 * mode (the stricter of the two). The admin can set a stricter mode after a
 * confirm step. The control only offers modes stricter than the effective
 * mode, so it is disabled when the mode cannot be tightened (already strict,
 * deployment strict, or deployment mode unknown).
 *
 * The backend is authoritative: it validates the mode, requires an admin and
 * stamps the grandfathering cutoff. The effective mode shown here is a
 * display copy of that rule (see lib/governance/effective-mode.ts).
 */
import { useId, useState } from 'react';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '../ui/alert-dialog';
import { userManagementService } from '../../services/userManagementService';
import type { Organization } from '../../services/userManagementService';
import {
  effectiveEnforcementMode,
  isEnforcementMode,
  stricterEnforcementModes,
} from '../../lib/governance/effective-mode';
import type { EnforcementMode } from '../../lib/governance/effective-mode';
import { cn } from '../ui/utils';

export interface OrgEnforcementModeControlProps {
  org: Pick<Organization, 'orgId' | 'name' | 'enforcementMode' | 'enforcementEffectiveAt'>;
  /** Deployment-wide mode (GovernanceMode.enforce); null/unknown while it loads or fails. */
  deploymentMode: string | null | undefined;
  isAdmin: boolean;
  /** Called with the organisation the backend returned after a successful change. */
  onChanged?: (updated: Organization) => void;
}

const MODE_BADGE_CLASS: Record<EnforcementMode, string> = {
  permissive: 'bg-muted text-muted-foreground border-border',
  shadow: 'bg-chart-4/20 text-chart-4 border-chart-4/40',
  strict: 'bg-chart-2/20 text-chart-2 border-chart-2/40',
};

const MODE_EFFECT: Record<Exclude<EnforcementMode, 'permissive'>, string> = {
  shadow:
    'Shadow evaluates the governance gate for this organisation but does not block dispatches. Mismatches are logged.',
  strict: 'Strict blocks dispatches in this organisation that fail the governance gate.',
};

function formatTimestamp(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function ModeBadge({ mode, testId }: { mode: EnforcementMode | null; testId: string }) {
  return (
    <Badge
      variant="outline"
      data-testid={testId}
      className={cn(
        'uppercase tracking-wide',
        mode ? MODE_BADGE_CLASS[mode] : MODE_BADGE_CLASS.permissive,
      )}
    >
      {mode ?? 'Unknown'}
    </Badge>
  );
}

export function OrgEnforcementModeControl({
  org,
  deploymentMode,
  isAdmin,
  onChanged,
}: OrgEnforcementModeControlProps) {
  const [target, setTarget] = useState<EnforcementMode | ''>('');
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const headingId = useId();

  if (!isAdmin) return null;

  const deployment = isEnforcementMode(deploymentMode) ? deploymentMode : null;
  const override = isEnforcementMode(org.enforcementMode) ? org.enforcementMode : null;
  const effective = effectiveEnforcementMode(deployment, override);
  const options = effective ? stricterEnforcementModes(effective) : [];
  const canTighten = options.length > 0;
  const overrideHasNoEffect = deployment !== null && override !== null && effective !== override;

  const handleOpenConfirm = () => {
    if (!target) return;
    setError(null);
    setConfirmOpen(true);
  };

  const handleCancel = () => {
    setConfirmOpen(false);
    setError(null);
  };

  const handleConfirm = async () => {
    if (!target) return;
    try {
      setSubmitting(true);
      setError(null);
      const updated = await userManagementService.setOrganizationEnforcementMode(org.orgId, target);
      setConfirmOpen(false);
      setTarget('');
      onChanged?.(updated);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : '';
      setError(message || 'Failed to set enforcement mode');
    } finally {
      setSubmitting(false);
    }
  };

  const disabledReason = (() => {
    if (!effective) return null;
    if (canTighten) return null;
    return deployment === 'strict'
      ? 'The deployment mode is strict, so an organisation override cannot tighten it.'
      : 'Already strict. There is nothing stricter to set.';
  })();

  return (
    <div
      className="flex flex-col gap-3 mt-3"
      role="group"
      aria-labelledby={headingId}
      data-testid="org-enforcement-mode-control"
    >
      <span id={headingId} className="text-foreground font-medium text-sm">
        Enforcement Mode
      </span>

      <div className="flex items-center gap-4 flex-wrap text-sm">
        <span className="flex items-center gap-2 text-muted-foreground">
          Deployment
          <ModeBadge mode={deployment} testId="org-mode-deployment" />
        </span>
        <span className="flex items-center gap-2 text-muted-foreground">
          Organisation
          {override ? (
            <ModeBadge mode={override} testId="org-mode-override" />
          ) : (
            <span className="text-foreground" data-testid="org-mode-override">
              No override
            </span>
          )}
        </span>
        <span className="flex items-center gap-2 text-muted-foreground">
          Effective
          <ModeBadge mode={effective} testId="org-mode-effective" />
        </span>
      </div>

      {overrideHasNoEffect && (
        <p className="text-muted-foreground text-xs" data-testid="org-mode-override-note">
          No effect while the deployment mode is {deployment}.
        </p>
      )}

      {org.enforcementEffectiveAt && (
        <p className="text-muted-foreground text-xs" data-testid="org-mode-cutoff">
          Grandfathering cutoff {formatTimestamp(org.enforcementEffectiveAt)}. Set once, when this
          organisation first entered shadow or strict. It never moves, even if the mode is loosened
          or cleared.
        </p>
      )}

      {!effective && (
        <p className="text-muted-foreground text-sm" data-testid="org-mode-unavailable">
          Deployment mode unavailable. The effective mode cannot be shown and the mode cannot be
          changed until it loads.
        </p>
      )}

      {disabledReason && (
        <p className="text-muted-foreground text-sm" data-testid="org-mode-at-max">
          {disabledReason}
        </p>
      )}

      <div className="flex items-center gap-2">
        <Select
          value={target}
          onValueChange={(value) => setTarget(isEnforcementMode(value) ? value : '')}
          disabled={!canTighten}
        >
          <SelectTrigger
            className="w-56 bg-card border-border text-foreground text-sm"
            aria-label={`Stricter enforcement mode for ${org.name}`}
          >
            <SelectValue placeholder="Choose a stricter mode" />
          </SelectTrigger>
          <SelectContent>
            {options.map((mode) => (
              <SelectItem key={mode} value={mode}>
                {mode}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button
          size="sm"
          aria-label={`Set Mode for ${org.name}`}
          onClick={handleOpenConfirm}
          disabled={!canTighten || !target}
        >
          Set Mode
        </Button>
      </div>

      {canTighten && (
        <p className="text-muted-foreground text-xs">You can only set a stricter mode here.</p>
      )}

      <AlertDialog
        open={confirmOpen}
        onOpenChange={(open) => {
          if (!open && !submitting) handleCancel();
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Set {org.name} to {target}?
            </AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="flex flex-col gap-2">
                {target && target !== 'permissive' && <p>{MODE_EFFECT[target]}</p>}
                {org.enforcementEffectiveAt ? (
                  <p>
                    The existing grandfathering cutoff (
                    {formatTimestamp(org.enforcementEffectiveAt)}) stays as it is.
                  </p>
                ) : (
                  <p>
                    This stamps a grandfathering cutoff of now on the organisation. The cutoff is
                    set once and never moves, even if the mode is later loosened or cleared.
                  </p>
                )}
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          {error && (
            <p className="text-destructive text-sm" role="alert" data-testid="org-mode-error">
              {error}
            </p>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={submitting} onClick={handleCancel}>
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              disabled={submitting}
              onClick={(e) => {
                e.preventDefault();
                void handleConfirm();
              }}
            >
              {submitting ? 'Setting…' : `Set to ${target}`}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
