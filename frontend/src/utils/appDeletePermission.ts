/**
 * Whether the signed-in person may delete an app: an admin, or the creator
 * (who is always an owner). The server decides; this only decides whether to
 * show the action. An owner who was granted access later is not detected, as
 * the list and detail queries carry no access entries.
 */
export function canDeleteApp(
  app: { createdBy?: string | null },
  user: { userId?: string | null } | null | undefined,
  isAdmin: boolean | undefined,
): boolean {
  if (isAdmin) return true;
  return Boolean(user?.userId) && app.createdBy === user?.userId;
}
