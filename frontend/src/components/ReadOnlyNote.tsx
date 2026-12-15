import { Lock } from 'lucide-react';
import { NO_MEMBERSHIP_NOTICE } from '../utils/otherOrgReadOnly';
import { useOtherOrgReadOnly } from '../hooks/useOtherOrgReadOnly';

/**
 * The reason a row's writes are disabled, as text. A disabled button cannot be
 * focused, so the note is focusable itself and each disabled control points at
 * it with `aria-describedby`: a keyboard user can reach it and a screen reader
 * reads it with the control.
 */
export function ReadOnlyNote({ id, reason }: { id: string; reason: string }) {
  return (
    <p
      id={id}
      tabIndex={0}
      className="flex items-center gap-1 text-xs text-muted-foreground"
    >
      <Lock className="size-3" aria-hidden="true" />
      {reason}
    </p>
  );
}

/** Page notice for a platform admin with no organisation claim. */
export function NoMembershipNotice() {
  const { noMembership } = useOtherOrgReadOnly();
  if (!noMembership) return null;
  return (
    <div role="status" className="mb-3 rounded-md border border-border bg-accent px-3 py-2 text-xs text-muted-foreground">
      {NO_MEMBERSHIP_NOTICE}
    </div>
  );
}
