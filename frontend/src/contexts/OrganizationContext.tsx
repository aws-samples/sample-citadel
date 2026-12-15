import { createContext, useContext, useState, useEffect, ReactNode } from 'react';
import { Hub } from 'aws-amplify/utils';
import { fetchAuthSession } from 'aws-amplify/auth';
import { userManagementService, User } from '../services/userManagementService';
import { claimStorageForUser, clearSignedOutUserStorage } from '../utils/userScopedStorage';
import { ORG_ADMIN_ROLE, PLATFORM_ADMIN_ROLE } from '../utils/adminTier';

interface OrganizationContextType {
  selectedOrganization: string | null;
  setSelectedOrganization: (org: string | null) => void;
  organizations: string[];
  currentUser: User | null;
  /** Platform administrator: the `admin` group. Unchanged by the org-admin tier. */
  isAdmin: boolean;
  /**
   * Organisation administrator: the `org-admin` group (CIT-567 slice 2). Acts
   * only inside `currentUser.organization`. Never true together with `isAdmin`,
   * because a user holds one role.
   */
  isOrgAdmin: boolean;
  canApproveExecutions: boolean;
  /**
   * The `custom:organization` claim of the signed-in platform admin's ID token:
   * the organisation the server confines it to. null means the token has none
   * (no membership row; the profile's `organization` is only the Cognito
   * attribute). undefined means not read: not an admin, still loading, or the
   * session could not be read. Read for the platform admin only.
   */
  organizationClaim: string | null | undefined;
  /**
   * The caller's own organisation's STS external id. Admin only: the server
   * refuses everyone else, so this stays null for them (and while it loads or
   * if the request fails). Read-only display; admins issue it in Team.
   */
  organizationExternalId: string | null;
  loading: boolean;
}

// Resolves to null on any failure so the app keeps working without the id. The
// id is never logged, not even on failure: only the error message is.
async function fetchOrganizationExternalId(organization: string): Promise<string | null> {
  try {
    return await userManagementService.issueOrganizationExternalId(organization);
  } catch (error) {
    console.error(
      'OrganizationContext: Failed to load the organization external id:',
      error instanceof Error ? error.message : 'unknown error'
    );
    return null;
  }
}

// null when the ID token has no organisation claim; undefined when the session
// cannot be read (the caller then falls back to the profile's organisation).
async function fetchOrganizationClaim(): Promise<string | null | undefined> {
  try {
    const idToken = (await fetchAuthSession()).tokens?.idToken;
    if (!idToken) return undefined;
    const claim = idToken.payload['custom:organization'];
    return typeof claim === 'string' && claim.length > 0 ? claim : null;
  } catch (error) {
    console.error(
      'OrganizationContext: Failed to read the organization claim:',
      error instanceof Error ? error.message : 'unknown error'
    );
    return undefined;
  }
}

export const OrganizationContext = createContext<OrganizationContextType | undefined>(undefined);

export function OrganizationProvider({ children }: { children: ReactNode }) {
  const [selectedOrganization, setSelectedOrganization] = useState<string | null>(null);
  const [organizations, setOrganizations] = useState<string[]>([]);
  const [currentUser, setCurrentUser] = useState<User | null>(null);
  const [organizationExternalId, setOrganizationExternalId] = useState<string | null>(null);
  const [organizationClaim, setOrganizationClaim] = useState<string | null | undefined>(undefined);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    loadUserAndOrganizations();
  }, []);

  // Session lifecycle (CIT-602). Offline drafts must not outlive the session
  // that wrote them, so clear on expiry (Cognito refresh failure) and on any
  // sign-out, not only the explicit logout button. A new sign-in reloads the
  // profile, which also drops a previous user's drafts (claimStorageForUser).
  useEffect(() => {
    const stop = Hub.listen('auth', ({ payload }) => {
      if (payload.event === 'tokenRefresh_failure' || payload.event === 'signedOut') {
        clearSignedOutUserStorage();
        setCurrentUser(null);
        setOrganizations([]);
        setSelectedOrganization(null);
        setOrganizationExternalId(null);
        setOrganizationClaim(undefined);
      } else if (payload.event === 'signedIn') {
        void loadUserAndOrganizations();
      }
    });
    return stop;
  }, []);

  const loadUserAndOrganizations = async () => {
    try {
      setLoading(true);
      
      console.log('OrganizationContext: Loading user profile...');
      
      // Get current user profile
      const userProfile = await userManagementService.getCurrentUserProfile();
      
      console.log('OrganizationContext: User profile:', userProfile);
      
      if (!userProfile) {
        console.warn('No user profile returned from getCurrentUserProfile');
        setCurrentUser(null);
        setOrganizations([]);
        setSelectedOrganization(null);
        return;
      }

      // A different user than the one the stored drafts belong to: drop them.
      claimStorageForUser(userProfile.userId);
      setCurrentUser(userProfile);

      const isUserAdmin = userProfile.role === PLATFORM_ADMIN_ROLE;
      console.log('OrganizationContext: Is admin?', isUserAdmin);

      setOrganizationClaim(isUserAdmin ? await fetchOrganizationClaim() : undefined);

      if (isUserAdmin && userProfile.organization) {
        // Not awaited: the id is display-only and must not delay the app load.
        void fetchOrganizationExternalId(userProfile.organization).then(setOrganizationExternalId);
      }

      if (isUserAdmin) {
        // Admin: Get all organizations from the organization table
        console.log('OrganizationContext: Loading organizations for admin...');
        const allOrgs = await userManagementService.listOrganizations();
        console.log('OrganizationContext: Loaded organizations:', allOrgs);
        
        const orgNames = allOrgs.map(org => org.name).sort();
        
        // Add "All Organizations" option for admins
        const orgsWithAll = ['All Organizations', ...orgNames];
        setOrganizations(orgsWithAll);
        // Default to "All Organizations". This is an admin-only client-side
        // FILTER SCOPE for the org selector, never a server argument — the
        // caller org for create/import actions must come from
        // currentUser.organization instead.
        setSelectedOrganization('All Organizations'); // tripwire-exempt: filter-scope-literal
        console.log('OrganizationContext: Set organizations:', orgsWithAll);
      } else {
        // Non-admin (an org-admin included): only their own organization, so no
        // organisation selector is offered.
        if (userProfile.organization) {
          setOrganizations([userProfile.organization]);
          setSelectedOrganization(userProfile.organization);
          console.log('OrganizationContext: Set user org:', userProfile.organization);
        } else {
          setOrganizations([]);
          setSelectedOrganization(null);
          console.log('OrganizationContext: User has no organization');
        }
      }
    } catch (error) {
      console.error('OrganizationContext: Failed to load user and organizations:', error);
      setCurrentUser(null);
      setOrganizations([]);
      setSelectedOrganization(null);
    } finally {
      setLoading(false);
    }
  };

  const isAdmin = currentUser?.role === PLATFORM_ADMIN_ROLE;
  const isOrgAdmin = currentUser?.role === ORG_ADMIN_ROLE;
  const canApproveExecutions = isAdmin || currentUser?.role === 'architect';

  return (
    <OrganizationContext.Provider
      value={{
        selectedOrganization,
        setSelectedOrganization,
        organizations,
        currentUser,
        isAdmin,
        isOrgAdmin,
        canApproveExecutions: !!canApproveExecutions,
        organizationClaim,
        organizationExternalId,
        loading,
      }}
    >
      {children}
    </OrganizationContext.Provider>
  );
}

export function useOrganization() {
  const context = useContext(OrganizationContext);
  if (context === undefined) {
    throw new Error('useOrganization must be used within an OrganizationProvider');
  }
  return context;
}
