import { Navigate } from 'react-router-dom';
import { useOrganization } from '../contexts/OrganizationContext';
import { TraceUnauthorizedState } from './trace/TraceStates';

interface RequireAdminProps {
  children: React.ReactNode;
}

export const PLATFORM_ONLY_REASON =
  'This section is for platform administrators. Your organization administrator role covers your own organization only.';

function AdminLoading() {
  return (
    <div className="flex items-center justify-center h-full" data-testid="admin-loading">
      <span>Loading…</span>
    </div>
  );
}

function PlatformOnlyUnauthorized() {
  return (
    <div data-testid="platform-only-unauthorized">
      <TraceUnauthorizedState reason={PLATFORM_ONLY_REASON} />
    </div>
  );
}

/**
 * Route guard that renders children only when the current user is a platform
 * admin. While the organisation profile is still loading the guard shows a
 * loading indicator instead of redirecting — this prevents a flash-redirect on
 * cold start when {@link useOrganization} has not resolved yet.
 *
 * An organisation administrator (`org-admin`, CIT-567) who opens such a route
 * directly gets the explicit "Not authorized" state rather than a redirect or
 * a blank page. Every other non-admin is redirected home, as before.
 */
export function RequireAdmin({ children }: RequireAdminProps) {
  const { isAdmin, isOrgAdmin, loading } = useOrganization();

  if (loading) return <AdminLoading />;

  if (!isAdmin) {
    if (isOrgAdmin) return <PlatformOnlyUnauthorized />;
    return <Navigate to="/" replace />;
  }

  return <>{children}</>;
}

/**
 * Guard for platform-only routes whose page already handles every other
 * non-admin role itself (model configuration, the admin-only governance
 * views). It only intercepts an org-admin, who gets the "Not authorized"
 * state; everyone else reaches the page unchanged.
 */
export function RequirePlatformAdmin({ children }: RequireAdminProps) {
  const { isAdmin, isOrgAdmin, loading } = useOrganization();

  if (loading) return <AdminLoading />;

  if (isOrgAdmin && !isAdmin) return <PlatformOnlyUnauthorized />;

  return <>{children}</>;
}
