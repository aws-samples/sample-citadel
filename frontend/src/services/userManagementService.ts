import serverService from './server';
import type { EnforcementMode } from '../lib/governance/effective-mode';

const LIST_USERS = `
  query ListUsers {
    listUsers {
      userId
      email
      name
      givenName
      familyName
      role
      organization
      status
      createdAt
      enabled
    }
  }
`;

const GET_USER = `
  query GetUser($userId: String!) {
    getUser(userId: $userId) {
      userId
      email
      name
      givenName
      familyName
      role
      organization
      status
      createdAt
      enabled
    }
  }
`;

const ASSIGN_USER_ROLE = `
  mutation AssignUserRole($input: AssignUserRoleInput!) {
    assignUserRole(input: $input) {
      success
      message
    }
  }
`;

const REMOVE_USER_ROLE = `
  mutation RemoveUserRole($userId: String!, $role: String!) {
    removeUserRole(userId: $userId, role: $role) {
      success
      message
    }
  }
`;

const GET_CURRENT_USER_PROFILE = `
  query GetCurrentUserProfile {
    getCurrentUserProfile {
      userId
      email
      name
      givenName
      familyName
      role
      organization
      status
      createdAt
      enabled
    }
  }
`;

const LIST_AVAILABLE_ROLES = `
  query ListAvailableRoles {
    listAvailableRoles
  }
`;

const LIST_ORGANIZATIONS = `
  query ListOrganizations {
    listOrganizations {
      orgId
      name
      description
      createdAt
      enforcementMode
      enforcementEffectiveAt
      trustedCrossAccountIds
      trustedCrossAccountRoleArns
    }
  }
`;

// Admin-only. Reading the id mints it on first use (write-once, converges on
// one value), so this doubles as the "issue" call. It is a separate query, not
// a selection on LIST_ORGANIZATIONS: that list is also read by non-admins and
// would mint an id for every organisation.
const ORGANIZATION_EXTERNAL_ID = `
  query OrganizationExternalId($orgId: String!) {
    organizationExternalId(orgId: $orgId)
  }
`;

// Admin-only. Returns the trust policy for a customer role Citadel assumes:
// the cross-account hop execution roles as principals plus the organisation's
// external id. Like organizationExternalId it mints the id on first read.
const ORGANIZATION_TRUST_POLICY = `
  query OrganizationTrustPolicy($orgId: ID!) {
    organizationTrustPolicy(orgId: $orgId) {
      orgId
      externalId
      principals {
        hop
        roleArn
      }
      document
    }
  }
`;

const ADMIN_RESET_USER_PASSWORD = `
  mutation AdminResetUserPassword($userId: String!) {
    adminResetUserPassword(userId: $userId) {
      success
      message
    }
  }
`;

const ADMIN_CREATE_USER = `
  mutation AdminCreateUser($input: AdminCreateUserInput!) {
    adminCreateUser(input: $input) {
      success
      message
    }
  }
`;

const ADMIN_RESEND_INVITATION = `
  mutation AdminResendInvitation($userId: String!) {
    adminResendInvitation(userId: $userId) {
      success
      message
    }
  }
`;

const CREATE_ORGANIZATION = `
  mutation CreateOrganization($input: CreateOrganizationInput!) {
    createOrganization(input: $input) {
      orgId
      name
      description
      createdAt
    }
  }
`;

const SET_ORGANIZATION_ENFORCEMENT_MODE = `
  mutation SetOrganizationEnforcementMode($orgId: ID!, $mode: EnforcementMode) {
    setOrganizationEnforcementMode(orgId: $orgId, mode: $mode) {
      orgId
      name
      description
      createdAt
      enforcementMode
      enforcementEffectiveAt
    }
  }
`;

const SET_ORGANIZATION_TRUSTED_ROLE_ARNS = `
  mutation SetOrganizationTrustedRoleArns($orgId: ID!, $roleArns: [String!]!) {
    setOrganizationTrustedRoleArns(orgId: $orgId, roleArns: $roleArns) {
      orgId
      name
      description
      createdAt
      trustedCrossAccountIds
      trustedCrossAccountRoleArns
    }
  }
`;

const DELETE_ORGANIZATION = `
  mutation DeleteOrganization($orgId: String!) {
    deleteOrganization(orgId: $orgId) {
      success
      message
    }
  }
`;

export interface User {
  userId: string;
  email: string;
  name: string;
  givenName: string;
  familyName: string;
  role?: string;
  organization?: string;
  status: string;
  createdAt: string;
  enabled: boolean;
}

export interface AssignUserRoleInput {
  userId: string;
  role: string;
  organization?: string;
}

export interface UserManagementResponse {
  success: boolean;
  message?: string;
}

export interface Organization {
  orgId: string;
  name: string;
  description?: string;
  createdAt?: string;
  /**
   * Per-organisation override. Can only tighten the deployment mode; null
   * means no override. Returned to admins only.
   */
  enforcementMode?: EnforcementMode | null;
  /**
   * Set once, the first time enforcementMode becomes shadow or strict, and
   * kept when the override is later loosened or cleared.
   */
  enforcementEffectiveAt?: string | null;
  /**
   * The organisation's STS external id. Admin-only on the server and never
   * selected by listOrganizations; present only after issueOrganizationExternalId.
   */
  externalId?: string | null;
  /**
   * Account ids stored by the earlier account-level allowlist (CIT-573). They
   * exempt nothing since CIT-651. Returned to admins only; null for other
   * callers.
   */
  trustedCrossAccountIds?: string[] | null;
  /**
   * Exact role ARNs exempt from the cross-account trust-policy inspection
   * (CIT-651). Returned to admins only; null for other callers.
   */
  trustedCrossAccountRoleArns?: string[] | null;
}

/** A cross-account hop and the execution role that runs it. */
export interface CrossAccountHopPrincipal {
  hop: string;
  roleArn: string;
}

/**
 * The trust policy to attach to a customer role Citadel assumes. `document` is
 * the JSON policy (principals are the hop roles, the condition is the
 * organisation's external id).
 */
export interface OrganizationTrustPolicy {
  orgId: string;
  externalId: string;
  principals: CrossAccountHopPrincipal[];
  document: string;
}

export interface AdminCreateUserInput {
  email: string;
  givenName: string;
  familyName: string;
  organization: string;
}

export interface CreateOrganizationInput {
  name: string;
  description?: string;
}

export const userManagementService = {
  async listUsers(): Promise<User[]> {
    try {
      const response = await serverService.query<{ listUsers: User[] }>(
        LIST_USERS
      );

      return response.listUsers;
    } catch (error) {
      console.error('Error listing users:', error);
      throw error;
    }
  },

  async getUser(userId: string): Promise<User> {
    try {
      const response = await serverService.query<{ getUser: User }>(
        GET_USER,
        { userId }
      );

      return response.getUser;
    } catch (error) {
      console.error('Error getting user:', error);
      throw error;
    }
  },

  async assignUserRole(input: AssignUserRoleInput): Promise<UserManagementResponse> {
    try {
      const response = await serverService.mutate<{ assignUserRole: UserManagementResponse }>(
        ASSIGN_USER_ROLE,
        { input }
      );

      return response.assignUserRole;
    } catch (error) {
      console.error('Error assigning user role:', error);
      throw error;
    }
  },

  async removeUserRole(userId: string, role: string): Promise<UserManagementResponse> {
    try {
      const response = await serverService.mutate<{ removeUserRole: UserManagementResponse }>(
        REMOVE_USER_ROLE,
        { userId, role }
      );

      return response.removeUserRole;
    } catch (error) {
      console.error('Error removing user role:', error);
      throw error;
    }
  },

  async getCurrentUserProfile(): Promise<User> {
    try {
      const response = await serverService.query<{ getCurrentUserProfile: User }>(
        GET_CURRENT_USER_PROFILE
      );

      return response.getCurrentUserProfile;
    } catch (error) {
      console.error('Error getting current user profile:', error);
      throw error;
    }
  },

  async listAvailableRoles(): Promise<string[]> {
    try {
      const response = await serverService.query<{ listAvailableRoles: string[] }>(
        LIST_AVAILABLE_ROLES
      );

      return response.listAvailableRoles;
    } catch (error) {
      console.error('Error listing available roles:', error);
      throw error;
    }
  },

  async listOrganizations(): Promise<Organization[]> {
    try {
      const response = await serverService.query<{ listOrganizations: Organization[] }>(
        LIST_ORGANIZATIONS
      );

      return response.listOrganizations;
    } catch (error) {
      console.error('Error listing organizations:', error);
      throw error;
    }
  },

  async adminResetUserPassword(userId: string): Promise<UserManagementResponse> {
    try {
      const response = await serverService.mutate<{ adminResetUserPassword: UserManagementResponse }>(
        ADMIN_RESET_USER_PASSWORD,
        { userId }
      );

      console.log('Reset password response:', response);
      
      if (!response.adminResetUserPassword) {
        console.error('Invalid response structure:', response);
        throw new Error('Invalid response from server');
      }

      return response.adminResetUserPassword;
    } catch (error: any) {
      console.error('Error resetting user password:', error);
      console.error('Error details:', error.errors);
      throw error;
    }
  },

  async adminCreateUser(input: AdminCreateUserInput): Promise<UserManagementResponse> {
    try {
      const response = await serverService.mutate<{ adminCreateUser: UserManagementResponse }>(
        ADMIN_CREATE_USER,
        { input }
      );

      console.log('GraphQL response for adminCreateUser:', response);

      if (!response.adminCreateUser) {
        console.error('Invalid response structure:', response);
        return {
          success: false,
          message: 'Invalid response from server',
        };
      }

      return response.adminCreateUser;
    } catch (error: any) {
      console.error('Error creating user:', error);
      console.error('Error details:', error.errors);
      
      // Return a structured error response instead of throwing
      return {
        success: false,
        message: error.errors?.[0]?.message || error.message || 'Failed to create user',
      };
    }
  },

  async adminResendInvitation(userId: string): Promise<UserManagementResponse> {
    try {
      const response = await serverService.mutate<{ adminResendInvitation: UserManagementResponse }>(
        ADMIN_RESEND_INVITATION,
        { userId }
      );

      return response.adminResendInvitation;
    } catch (error: any) {
      console.error('Error resending invitation:', error);
      throw error;
    }
  },

  async createOrganization(input: CreateOrganizationInput): Promise<Organization> {
    try {
      const response = await serverService.mutate<{ createOrganization: Organization }>(
        CREATE_ORGANIZATION,
        { input }
      );

      return response.createOrganization;
    } catch (error: any) {
      console.error('Error creating organization:', error);
      throw error;
    }
  },

  /**
   * Admin-only. Set the organisation's enforcement mode override; a null mode
   * clears it. The backend refuses a non-admin caller.
   */
  async setOrganizationEnforcementMode(
    orgId: string,
    mode: EnforcementMode | null
  ): Promise<Organization> {
    try {
      const response = await serverService.mutate<{
        setOrganizationEnforcementMode: Organization;
      }>(SET_ORGANIZATION_ENFORCEMENT_MODE, { orgId, mode });

      return response.setOrganizationEnforcementMode;
    } catch (error: unknown) {
      console.error('Error setting organization enforcement mode:', error);
      throw error;
    }
  },

  /**
   * Admin-only. Replace the organisation's registered cross-account role ARNs;
   * an empty list clears them. The backend validates the ARNs (full IAM role
   * ARNs, no wildcard, at most 50) and refuses a non-admin caller.
   */
  async setOrganizationTrustedRoleArns(
    orgId: string,
    roleArns: string[]
  ): Promise<Organization> {
    try {
      const response = await serverService.mutate<{
        setOrganizationTrustedRoleArns: Organization;
      }>(SET_ORGANIZATION_TRUSTED_ROLE_ARNS, { orgId, roleArns });

      return response.setOrganizationTrustedRoleArns;
    } catch (error: unknown) {
      console.error('Error setting organization trusted role ARNs:', error);
      throw error;
    }
  },

  /**
   * Issue (or read back) the organisation's STS external id. Admin only. The
   * server mints the id on first read and returns the same value afterwards, so
   * calling this twice is safe. The id is never logged.
   */
  async issueOrganizationExternalId(orgId: string): Promise<string> {
    try {
      const response = await serverService.query<{ organizationExternalId: string | null }>(
        ORGANIZATION_EXTERNAL_ID,
        { orgId }
      );
      const externalId = response.organizationExternalId;
      if (!externalId) {
        throw new Error('No external id was returned');
      }
      return externalId;
    } catch (error: unknown) {
      console.error('Error issuing organization external id:', error);
      throw error;
    }
  },

  /**
   * The organisation's trust policy for a customer role. Admin only. Reads, and
   * on first use mints, the organisation's external id, so calling it twice is
   * safe. The server refuses when a hop's role ARN is not published; a policy
   * with no principals or no document is treated as a failure here too. The id
   * is never logged.
   */
  async getOrganizationTrustPolicy(orgId: string): Promise<OrganizationTrustPolicy> {
    try {
      const response = await serverService.query<{
        organizationTrustPolicy: OrganizationTrustPolicy | null;
      }>(ORGANIZATION_TRUST_POLICY, { orgId });
      const policy = response.organizationTrustPolicy;
      if (!policy || !policy.document || !policy.principals || policy.principals.length === 0) {
        throw new Error('No trust policy was returned');
      }
      return policy;
    } catch (error: unknown) {
      console.error('Error loading organization trust policy:', error);
      throw error;
    }
  },

  async deleteOrganization(orgId: string): Promise<UserManagementResponse> {
    try {
      const response = await serverService.mutate<{ deleteOrganization: UserManagementResponse }>(
        DELETE_ORGANIZATION,
        { orgId }
      );

      return response.deleteOrganization;
    } catch (error: any) {
      console.error('Error deleting organization:', error);
      throw error;
    }
  },
};
