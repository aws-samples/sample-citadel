/**
 * OrganizationContext Tests — canApproveExecutions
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

import { OrganizationProvider, useOrganization } from '../OrganizationContext';
import { userManagementService } from '../../services/userManagementService';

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
