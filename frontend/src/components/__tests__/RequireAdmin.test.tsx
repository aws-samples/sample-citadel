import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { RequireAdmin, RequirePlatformAdmin } from '../RequireAdmin';

// Shared mock state so individual tests can override
let mockIsAdmin = true;
let mockIsOrgAdmin = false;
let mockLoading = false;

jest.mock('../../contexts/OrganizationContext', () => ({
  useOrganization: () => ({
    selectedOrganization: 'TestOrg',
    setSelectedOrganization: jest.fn(),
    organizations: ['TestOrg'],
    currentUser: mockLoading
      ? null
      : { userId: 'u1', role: mockIsAdmin ? 'admin' : 'developer', organization: 'TestOrg' },
    isAdmin: mockIsAdmin,
    isOrgAdmin: mockIsOrgAdmin,
    loading: mockLoading,
  }),
  OrganizationProvider: ({ children }: any) => <>{children}</>,
}));

function renderWithRouter(isAdmin: boolean, loading = false, isOrgAdmin = false) {
  mockIsAdmin = isAdmin;
  mockIsOrgAdmin = isOrgAdmin;
  mockLoading = loading;
  return render(
    <MemoryRouter initialEntries={['/admin-page']}>
      <Routes>
        <Route
          path="/admin-page"
          element={
            <RequireAdmin>
              <div data-testid="admin-content">Secret admin stuff</div>
            </RequireAdmin>
          }
        />
        <Route path="/" element={<div data-testid="home">Home</div>} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('RequireAdmin', () => {
  it('renders children when user is admin', () => {
    renderWithRouter(true);
    expect(screen.getByTestId('admin-content')).toBeInTheDocument();
  });

  it('redirects to / when user is not admin', () => {
    renderWithRouter(false);
    expect(screen.queryByTestId('admin-content')).not.toBeInTheDocument();
    expect(screen.getByTestId('home')).toBeInTheDocument();
  });

  it('shows loading indicator while profile is loading and does not redirect', () => {
    renderWithRouter(false, true);
    expect(screen.getByTestId('admin-loading')).toBeInTheDocument();
    expect(screen.queryByTestId('admin-content')).not.toBeInTheDocument();
    expect(screen.queryByTestId('home')).not.toBeInTheDocument();
  });
});

describe('RequireAdmin — org-admin (CIT-567)', () => {
  it('shows the Not authorized state to an org-admin instead of redirecting or rendering blank', () => {
    renderWithRouter(false, false, true);
    expect(screen.queryByTestId('admin-content')).not.toBeInTheDocument();
    expect(screen.queryByTestId('home')).not.toBeInTheDocument();
    expect(screen.getByTestId('platform-only-unauthorized')).toBeInTheDocument();
    expect(screen.getByText('Not authorized')).toBeInTheDocument();
  });

  it('still renders children for a platform admin', () => {
    renderWithRouter(true, false, false);
    expect(screen.getByTestId('admin-content')).toBeInTheDocument();
    expect(screen.queryByTestId('platform-only-unauthorized')).not.toBeInTheDocument();
  });

  it('keeps redirecting a developer home', () => {
    renderWithRouter(false, false, false);
    expect(screen.getByTestId('home')).toBeInTheDocument();
    expect(screen.queryByTestId('platform-only-unauthorized')).not.toBeInTheDocument();
  });
});

function renderPlatformRoute(isAdmin: boolean, isOrgAdmin: boolean, loading = false) {
  mockIsAdmin = isAdmin;
  mockIsOrgAdmin = isOrgAdmin;
  mockLoading = loading;
  return render(
    <MemoryRouter initialEntries={['/model-config']}>
      <Routes>
        <Route
          path="/model-config"
          element={
            <RequirePlatformAdmin>
              <div data-testid="platform-page">Model configuration</div>
            </RequirePlatformAdmin>
          }
        />
      </Routes>
    </MemoryRouter>,
  );
}

describe('RequirePlatformAdmin — route gating by role (CIT-567)', () => {
  it('renders the page for a platform admin', () => {
    renderPlatformRoute(true, false);
    expect(screen.getByTestId('platform-page')).toBeInTheDocument();
  });

  it('shows the Not authorized state to an org-admin who opens the route directly', () => {
    renderPlatformRoute(false, true);
    expect(screen.queryByTestId('platform-page')).not.toBeInTheDocument();
    expect(screen.getByTestId('platform-only-unauthorized')).toBeInTheDocument();
  });

  it('leaves a developer to the page, which keeps its own admin-only state', () => {
    renderPlatformRoute(false, false);
    expect(screen.getByTestId('platform-page')).toBeInTheDocument();
    expect(screen.queryByTestId('platform-only-unauthorized')).not.toBeInTheDocument();
  });

  it('shows the loading indicator, not the unauthorized state, while the profile loads', () => {
    renderPlatformRoute(false, true, true);
    expect(screen.getByTestId('admin-loading')).toBeInTheDocument();
    expect(screen.queryByTestId('platform-only-unauthorized')).not.toBeInTheDocument();
    expect(screen.queryByTestId('platform-page')).not.toBeInTheDocument();
  });
});
