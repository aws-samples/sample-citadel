/**
 * OrganizationContext Tests — canApproveExecutions
 */

import { render, screen, waitFor, act } from '@testing-library/react';
import { Hub } from 'aws-amplify/utils';
import '@testing-library/jest-dom';

jest.mock('../../services/userManagementService', () => ({
  userManagementService: {
    getCurrentUserProfile: jest.fn(),
    listOrganizations: jest.fn().mockResolvedValue([]),
    issueOrganizationExternalId: jest.fn(),
  },
}));

import { OrganizationProvider, useOrganization } from '../OrganizationContext';
import { userManagementService } from '../../services/userManagementService';
import {
  STORAGE_OWNER_KEY,
  workflowOfflineStorageKey,
} from '../../utils/userScopedStorage';

function TestConsumer() {
  const { canApproveExecutions, isAdmin, loading } = useOrganization();
  if (loading) return <div>loading</div>;
  return (
    <div>
      <span data-testid="can-approve">{String(canApproveExecutions)}</span>
      <span data-testid="is-admin">{String(isAdmin)}</span>
    </div>
  );
}

describe('OrganizationContext — canApproveExecutions', () => {
  beforeEach(() => jest.clearAllMocks());

  it('is true for admin users', async () => {
    (userManagementService.getCurrentUserProfile as jest.Mock).mockResolvedValue({
      userId: 'u1', email: 'a@b.com', name: 'Admin', givenName: 'A', familyName: 'B',
      role: 'admin', organization: 'org-1', status: 'active', enabled: true, createdAt: '2024-01-01',
    });

    render(
      <OrganizationProvider><TestConsumer /></OrganizationProvider>
    );

    await waitFor(() => expect(screen.getByTestId('can-approve')).toHaveTextContent('true'));
  });

  it('is true for architect users', async () => {
    (userManagementService.getCurrentUserProfile as jest.Mock).mockResolvedValue({
      userId: 'u2', email: 'arch@b.com', name: 'Arch', givenName: 'A', familyName: 'B',
      role: 'architect', organization: 'org-1', status: 'active', enabled: true, createdAt: '2024-01-01',
    });

    render(
      <OrganizationProvider><TestConsumer /></OrganizationProvider>
    );

    await waitFor(() => expect(screen.getByTestId('can-approve')).toHaveTextContent('true'));
    expect(screen.getByTestId('is-admin')).toHaveTextContent('false');
  });

  it('is false for member users', async () => {
    (userManagementService.getCurrentUserProfile as jest.Mock).mockResolvedValue({
      userId: 'u3', email: 'mem@b.com', name: 'Member', givenName: 'M', familyName: 'B',
      role: 'member', organization: 'org-1', status: 'active', enabled: true, createdAt: '2024-01-01',
    });

    render(
      <OrganizationProvider><TestConsumer /></OrganizationProvider>
    );

    await waitFor(() => expect(screen.getByTestId('can-approve')).toHaveTextContent('false'));
  });

  it('is false while loading', () => {
    (userManagementService.getCurrentUserProfile as jest.Mock).mockReturnValue(new Promise(() => {}));

    render(
      <OrganizationProvider><TestConsumer /></OrganizationProvider>
    );

    expect(screen.getByText('loading')).toBeInTheDocument();
  });
});

describe('OrganizationContext — organizationExternalId', () => {
  const EXTERNAL_ID = 'Zk3-example-external-id-0123456789ab';
  const profile = (role: string, organization: string | null = 'Acme') => ({
    userId: 'u1', email: 'a@b.com', name: 'User', givenName: 'A', familyName: 'B',
    role, organization, status: 'active', enabled: true, createdAt: '2024-01-01',
  });
  const issue = userManagementService.issueOrganizationExternalId as jest.Mock;

  function IdConsumer() {
    const { organizationExternalId, loading } = useOrganization();
    if (loading) return <div>loading</div>;
    return <span data-testid="external-id">{organizationExternalId ?? 'none'}</span>;
  }

  beforeEach(() => {
    jest.clearAllMocks();
    issue.mockResolvedValue(EXTERNAL_ID);
  });

  it("exposes the caller's organisation id to an admin", async () => {
    (userManagementService.getCurrentUserProfile as jest.Mock).mockResolvedValue(profile('admin'));

    render(<OrganizationProvider><IdConsumer /></OrganizationProvider>);

    await waitFor(() => expect(screen.getByTestId('external-id')).toHaveTextContent(EXTERNAL_ID));
    expect(issue).toHaveBeenCalledWith('Acme');
  });

  it('never requests the id for a non-admin', async () => {
    (userManagementService.getCurrentUserProfile as jest.Mock).mockResolvedValue(profile('architect'));

    render(<OrganizationProvider><IdConsumer /></OrganizationProvider>);

    await waitFor(() => expect(screen.getByTestId('external-id')).toHaveTextContent('none'));
    expect(issue).not.toHaveBeenCalled();
  });

  it('does not request an id for an admin without an organisation', async () => {
    (userManagementService.getCurrentUserProfile as jest.Mock).mockResolvedValue(profile('admin', null));

    render(<OrganizationProvider><IdConsumer /></OrganizationProvider>);

    await waitFor(() => expect(screen.getByTestId('external-id')).toHaveTextContent('none'));
    expect(issue).not.toHaveBeenCalled();
  });

  it('leaves the id empty and the app usable when the request fails', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    issue.mockRejectedValue(new Error('Not authorized'));
    (userManagementService.getCurrentUserProfile as jest.Mock).mockResolvedValue(profile('admin'));

    render(<OrganizationProvider><IdConsumer /></OrganizationProvider>);

    await waitFor(() => expect(issue).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByTestId('external-id')).toHaveTextContent('none'));
  });

  it('never logs the id', async () => {
    const spies = [
      jest.spyOn(console, 'log').mockImplementation(() => {}),
      jest.spyOn(console, 'warn').mockImplementation(() => {}),
      jest.spyOn(console, 'error').mockImplementation(() => {}),
    ];
    (userManagementService.getCurrentUserProfile as jest.Mock).mockResolvedValue(profile('admin'));

    render(<OrganizationProvider><IdConsumer /></OrganizationProvider>);

    await waitFor(() => expect(screen.getByTestId('external-id')).toHaveTextContent(EXTERNAL_ID));
    const logged = JSON.stringify(spies.flatMap((spy) => spy.mock.calls.map(String)));
    expect(logged).not.toContain(EXTERNAL_ID);
    spies.forEach((spy) => spy.mockRestore());
  });
});

describe('OrganizationContext — draft storage lifecycle (CIT-602)', () => {
  const profile = (userId: string) => ({
    userId, email: 'a@b.com', name: 'User', givenName: 'A', familyName: 'B',
    role: 'member', organization: 'Acme', status: 'active', enabled: true, createdAt: '2024-01-01',
  });
  const getProfile = userManagementService.getCurrentUserProfile as jest.Mock;
  const draftKey = (userId: string) => workflowOfflineStorageKey({ userId, organization: 'Acme' }, 'wf-1');

  function Probe() {
    const { currentUser, loading } = useOrganization();
    if (loading) return <div>loading</div>;
    return <span data-testid="user">{currentUser?.userId ?? 'none'}</span>;
  }

  beforeEach(() => {
    jest.clearAllMocks();
    localStorage.clear();
  });

  it('clears the previous user\'s drafts when a different user\'s profile loads', async () => {
    localStorage.setItem(STORAGE_OWNER_KEY, 'sub-a');
    localStorage.setItem(draftKey('sub-a'), '{"workflowId":"wf-1"}');
    getProfile.mockResolvedValue(profile('sub-b'));

    render(<OrganizationProvider><Probe /></OrganizationProvider>);

    await waitFor(() => expect(screen.getByTestId('user')).toHaveTextContent('sub-b'));
    expect(localStorage.getItem(draftKey('sub-a'))).toBeNull();
    expect(localStorage.getItem(STORAGE_OWNER_KEY)).toBe('sub-b');
  });

  it('keeps the drafts when the same user\'s profile loads again', async () => {
    localStorage.setItem(STORAGE_OWNER_KEY, 'sub-a');
    localStorage.setItem(draftKey('sub-a'), '{"workflowId":"wf-1"}');
    getProfile.mockResolvedValue(profile('sub-a'));

    render(<OrganizationProvider><Probe /></OrganizationProvider>);

    await waitFor(() => expect(screen.getByTestId('user')).toHaveTextContent('sub-a'));
    expect(localStorage.getItem(draftKey('sub-a'))).not.toBeNull();
  });

  it('clears drafts and the signed-in user when the session expires (token refresh failure)', async () => {
    getProfile.mockResolvedValue(profile('sub-a'));
    render(<OrganizationProvider><Probe /></OrganizationProvider>);
    await waitFor(() => expect(screen.getByTestId('user')).toHaveTextContent('sub-a'));
    localStorage.setItem(draftKey('sub-a'), '{"workflowId":"wf-1"}');

    act(() => {
      Hub.dispatch('auth', { event: 'tokenRefresh_failure' });
    });

    await waitFor(() => expect(screen.getByTestId('user')).toHaveTextContent('none'));
    expect(localStorage.getItem(draftKey('sub-a'))).toBeNull();
  });

  it('clears drafts on any sign-out event, not only the logout button', async () => {
    getProfile.mockResolvedValue(profile('sub-a'));
    render(<OrganizationProvider><Probe /></OrganizationProvider>);
    await waitFor(() => expect(screen.getByTestId('user')).toHaveTextContent('sub-a'));
    localStorage.setItem(draftKey('sub-a'), '{"workflowId":"wf-1"}');

    act(() => {
      Hub.dispatch('auth', { event: 'signedOut' });
    });

    await waitFor(() => expect(localStorage.getItem(draftKey('sub-a'))).toBeNull());
  });

  it('reloads the profile on sign-in so a user change is noticed without a page reload', async () => {
    getProfile.mockResolvedValueOnce(profile('sub-a')).mockResolvedValue(profile('sub-b'));
    render(<OrganizationProvider><Probe /></OrganizationProvider>);
    await waitFor(() => expect(screen.getByTestId('user')).toHaveTextContent('sub-a'));
    localStorage.setItem(draftKey('sub-a'), '{"workflowId":"wf-1"}');

    act(() => {
      Hub.dispatch('auth', { event: 'signedIn' });
    });

    await waitFor(() => expect(screen.getByTestId('user')).toHaveTextContent('sub-b'));
    expect(localStorage.getItem(draftKey('sub-a'))).toBeNull();
  });
});

describe('OrganizationContext — isOrgAdmin (CIT-567)', () => {
  const profile = (role: string) => ({
    userId: 'u1', email: 'a@b.com', name: 'User', givenName: 'A', familyName: 'B',
    role, organization: 'Acme', status: 'active', enabled: true, createdAt: '2024-01-01',
  });

  function RoleConsumer() {
    const { isAdmin, isOrgAdmin, organizations, selectedOrganization, organizationExternalId, loading } =
      useOrganization();
    if (loading) return <div>loading</div>;
    return (
      <div>
        <span data-testid="is-admin">{String(isAdmin)}</span>
        <span data-testid="is-org-admin">{String(isOrgAdmin)}</span>
        <span data-testid="orgs">{organizations.join('|')}</span>
        <span data-testid="selected">{selectedOrganization ?? 'none'}</span>
        <span data-testid="external-id">{organizationExternalId ?? 'none'}</span>
      </div>
    );
  }

  beforeEach(() => {
    jest.clearAllMocks();
    (userManagementService.listOrganizations as jest.Mock).mockResolvedValue([
      { name: 'Acme' },
      { name: 'Globex' },
    ]);
  });

  async function renderAs(role: string) {
    (userManagementService.getCurrentUserProfile as jest.Mock).mockResolvedValue(profile(role));
    render(<OrganizationProvider><RoleConsumer /></OrganizationProvider>);
    await waitFor(() => expect(screen.queryByText('loading')).not.toBeInTheDocument());
  }

  it('is true for org-admin and leaves isAdmin false', async () => {
    await renderAs('org-admin');
    expect(screen.getByTestId('is-org-admin')).toHaveTextContent('true');
    expect(screen.getByTestId('is-admin')).toHaveTextContent('false');
  });

  it('is false for the platform admin, who keeps isAdmin', async () => {
    await renderAs('admin');
    expect(screen.getByTestId('is-org-admin')).toHaveTextContent('false');
    expect(screen.getByTestId('is-admin')).toHaveTextContent('true');
  });

  it.each(['developer', 'architect', 'viewer', 'org-administrator', 'Org-Admin'])(
    'is false for %s (exact group match only)',
    async (role) => {
      await renderAs(role);
      expect(screen.getByTestId('is-org-admin')).toHaveTextContent('false');
      expect(screen.getByTestId('is-admin')).toHaveTextContent('false');
    },
  );

  it('is false while there is no profile', async () => {
    (userManagementService.getCurrentUserProfile as jest.Mock).mockResolvedValue(null);
    render(<OrganizationProvider><RoleConsumer /></OrganizationProvider>);
    await waitFor(() => expect(screen.queryByText('loading')).not.toBeInTheDocument());
    expect(screen.getByTestId('is-org-admin')).toHaveTextContent('false');
  });

  it('scopes an org-admin to its own organisation: no cross-organisation list, no "All Organizations", no external id', async () => {
    await renderAs('org-admin');
    expect(screen.getByTestId('orgs')).toHaveTextContent(/^Acme$/);
    expect(screen.getByTestId('selected')).toHaveTextContent(/^Acme$/);
    expect(userManagementService.listOrganizations).not.toHaveBeenCalled();
    expect(userManagementService.issueOrganizationExternalId).not.toHaveBeenCalled();
    expect(screen.getByTestId('external-id')).toHaveTextContent('none');
  });

  it('still lists every organisation for the platform admin', async () => {
    await renderAs('admin');
    expect(screen.getByTestId('orgs')).toHaveTextContent('All Organizations|Acme|Globex');
  });
});
