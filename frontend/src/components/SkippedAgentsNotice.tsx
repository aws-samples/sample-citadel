/** The notice text for `count` agents the read could not return. */
function skippedAgentsMessage(count: number): string {
  return count === 1
    ? '1 agent could not be loaded and is not shown.'
    : `${count} agents could not be loaded and are not shown.`;
}

interface SkippedAgentsNoticeProps {
  /** Number of null list elements the agent service skipped. */
  count: number;
  className?: string;
}

/**
 * Tells the user that some agents were left out of a list because the server
 * could not return them. Renders nothing for a count of zero.
 */
export function SkippedAgentsNotice({ count, className }: SkippedAgentsNoticeProps) {
  if (!count || count < 1) return null;
  return (
    <div
      role="status"
      className={
        className ??
        'bg-amber-500/10 border border-amber-500/50 rounded-lg p-3 mb-4 text-sm text-foreground'
      }
    >
      {skippedAgentsMessage(count)}
    </div>
  );
}
