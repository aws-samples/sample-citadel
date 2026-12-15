/**
 * OrganizationContext: the organisation claim of the signed-in platform admin.
 *
 * `currentUser.organization` is the Cognito attribute (a display mirror). The
 * claim the server uses is `custom:organization` in the ID token, which the
 * pre-token-generation trigger mints only from a membership row. The seeded
 * admin has the attribute and no row, so the two differ.
 */
import { render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';

jest.mock('../../services/userManagementService', () => ({
  userManagementService: {
    getCurrentUserProfile: jest.fn(),
    listOrganizations: jest.fn().mockResolvedValue([]),
    issueOrganizationExternalId: jest.fn(),
  },
}));

jest.mock('aws-amplify/auth', () => ({ fetchAuthSession: jest.fn() }));

import { fetchAuthSession } from 'aws-amplify/auth';
import { OrganizationProvider, useOrganization } from '../OrganizationContext';
import { userManagementService } from '../../services/userManagementService';

function Probe() {
  const { organizationClaim, loading } = useOrganization();
  if (loading) return <div>loading</div>;
  const shown =
    organizationClaim === undefined ? 'unknown' : organizationClaim ?? 'none';
  return <span data-testid="claim">{shown}</span>;
}

const profile = (role: string) => ({
  userId: 'u1', email: 'a@b.com', name: 'A', givenName: 'A', familyName: 'B',
  role, organization: 'Default', status: 'active', enabled: true, createdAt: '2024-01-01',
});

const session = (payload: Record<string, unknown>) => ({
  tokens: { idToken: { payload, toString: () => 'jwt' } },
});

const renderProbe = () =>
  render(
    <OrganizationProvider>
      <Probe />
    </OrganizationProvider>,
  );

describe('OrganizationContext organisation claim', () => {
  beforeEach(() => jest.clearAllMocks());

  it('reads custom:organization from the ID token for a platform admin', async () => {
    (userManagementService.getCurrentUserProfile as jest.Mock).mockResolvedValue(profile('admin'));
    (fetchAuthSession as jest.Mock).mockResolvedValue(session({ 'custom:organization': 'org-A' }));
    renderProbe();
    await waitFor(() => expect(screen.getByTestId('claim')).toHaveTextContent('org-A'));
  });

  it('reports no claim when the token has none, though the attribute is set', async () => {
    (userManagementService.getCurrentUserProfile as jest.Mock).mockResolvedValue(profile('admin'));
    (fetchAuthSession as jest.Mock).mockResolvedValue(session({}));
    renderProbe();
    await waitFor(() => expect(screen.getByTestId('claim')).toHaveTextContent('none'));
  });

  it('reports the claim as unknown when the session cannot be read', async () => {
    (userManagementService.getCurrentUserProfile as jest.Mock).mockResolvedValue(profile('admin'));
    (fetchAuthSession as jest.Mock).mockRejectedValue(new Error('not configured'));
    renderProbe();
    await waitFor(() => expect(screen.getByTestId('claim')).toHaveTextContent('unknown'));
  });

  it('does not read the session for anyone but a platform admin', async () => {
    (userManagementService.getCurrentUserProfile as jest.Mock).mockResolvedValue(profile('architect'));
    renderProbe();
    await waitFor(() => expect(screen.getByTestId('claim')).toHaveTextContent('unknown'));
    expect(fetchAuthSession).not.toHaveBeenCalled();
  });
});
