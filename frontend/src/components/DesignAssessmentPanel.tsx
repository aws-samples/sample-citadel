/**
 * DesignAssessmentPanel (CIT-735, PR 3 of 3): a status chip and an action on
 * the Project page that opens DesignAssessmentForm in a dialog.
 *
 * The chip reads the Project's assessment once (get only; it never starts a
 * row). The form starts a row only when the user opens it. Submitting needs
 * the assessment:submit role (utils/designAssessmentRoleGate.ts); other roles
 * see the action disabled with a message, and can still open a completed
 * assessment read-only. The server checks the role and organisation again.
 */
import { useEffect, useState } from 'react';
import { Badge } from './ui/badge';
import { Button } from './ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from './ui/dialog';
import { DesignAssessmentForm } from './DesignAssessmentForm';
import { useOrganization } from '../contexts/OrganizationContext';
import { getDesignAssessment, type DesignAssessment } from '../services/designAssessmentService';
import {
  DESIGN_ASSESSMENT_DISABLED_MESSAGE,
  canSubmitDesignAssessment,
} from '../utils/designAssessmentRoleGate';

export interface DesignAssessmentPanelProps {
  projectId: string;
}

type Status = 'loading' | 'none' | 'in_progress' | 'completed' | 'unavailable';

function statusOf(assessment: DesignAssessment | null): Status {
  if (!assessment) return 'none';
  return assessment.completedAt ? 'completed' : 'in_progress';
}

const CHIP: Record<Exclude<Status, 'loading'>, { label: string; variant: 'outline' | 'info' | 'success' | 'warning' }> = {
  none: { label: 'No assessment', variant: 'outline' },
  in_progress: { label: 'In progress', variant: 'info' },
  completed: { label: 'Completed', variant: 'success' },
  unavailable: { label: 'Status unavailable', variant: 'warning' },
};

const ACTION_LABEL: Record<'none' | 'in_progress' | 'completed', string> = {
  none: 'Complete design assessment',
  in_progress: 'Continue design assessment',
  completed: 'View design assessment',
};

export function DesignAssessmentPanel({ projectId }: DesignAssessmentPanelProps) {
  const { currentUser } = useOrganization();
  const [status, setStatus] = useState<Status>('loading');
  const [open, setOpen] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setStatus('loading');
    getDesignAssessment(projectId).then(
      (assessment) => {
        if (!cancelled) setStatus(statusOf(assessment));
      },
      () => {
        if (!cancelled) setStatus('unavailable');
      },
    );
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  if (status === 'loading') return null;

  const chip = CHIP[status];
  const canSubmit = canSubmitDesignAssessment(currentUser?.role ? [currentUser.role] : []);
  // A completed assessment is read-only for everyone; only starting or
  // finishing one needs the submit role.
  const blocked = status !== 'completed' && !canSubmit;
  const hintId = `da-panel-hint-${projectId}`;

  return (
    <div className="flex flex-wrap items-center gap-2 px-4 py-2 border-b border-border/50 bg-card">
      <span className="text-xs text-muted-foreground">Design assessment</span>
      <Badge variant={chip.variant}>{chip.label}</Badge>
      {status !== 'unavailable' && (
        <>
          <Button
            variant="outline"
            size="sm"
            className="h-7 text-xs"
            aria-disabled={blocked ? true : undefined}
            aria-describedby={blocked ? hintId : undefined}
            onClick={() => {
              if (!blocked) setOpen(true);
            }}
          >
            {ACTION_LABEL[status]}
          </Button>
          {blocked && (
            <span id={hintId} className="text-xs text-muted-foreground">
              {DESIGN_ASSESSMENT_DISABLED_MESSAGE}
            </span>
          )}
        </>
      )}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>Design assessment</DialogTitle>
            <DialogDescription>
              Rank the four dimensions and list the data sources and risk areas. A submitted assessment cannot be changed.
            </DialogDescription>
          </DialogHeader>
          <DesignAssessmentForm
            projectId={projectId}
            onSubmitted={(assessment) => setStatus(statusOf(assessment))}
          />
        </DialogContent>
      </Dialog>
    </div>
  );
}
