/**
 * Page landmarks of the console shell (CIT-810): one navigation landmark, one
 * main landmark, the skip link first and the header outside the main region.
 */
import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import { MemoryRouter } from 'react-router-dom';
import { AppLayout } from '../AppLayout';

Object.defineProperty(window, 'matchMedia', {
  writable: true,
  value: jest.fn().mockImplementation((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: jest.fn(),
    removeListener: jest.fn(),
    addEventListener: jest.fn(),
    removeEventListener: jest.fn(),
    dispatchEvent: jest.fn(),
  })),
});

jest.mock('../AppHeader', () => ({
  AppHeader: () => <header data-testid="app-header">header</header>,
}));
jest.mock('../../services/approvalsService', () => ({
  approvalsService: { listPendingApprovals: jest.fn().mockResolvedValue({ items: [], nextToken: null }) },
}));
jest.mock('../../contexts/OrganizationContext', () => ({
  useOrganization: () => ({
    selectedOrganization: 'TestOrg',
    setSelectedOrganization: jest.fn(),
    organizations: ['TestOrg'],
    isAdmin: true,
    isOrgAdmin: false,
    loading: false,
  }),
}));

function renderLayout(route: string) {
  return render(
    <MemoryRouter initialEntries={[route]}>
      <AppLayout>
        <h1>Page</h1>
      </AppLayout>
    </MemoryRouter>,
  );
}

describe('AppLayout landmarks', () => {
  it('has exactly one main landmark and it holds the page', () => {
    renderLayout('/dashboard');
    const mains = screen.getAllByRole('main');
    expect(mains).toHaveLength(1);
    expect(mains[0]).toHaveAttribute('id', 'main-content');
    expect(mains[0]).toContainElement(screen.getByRole('heading', { name: 'Page' }));
  });

  it('keeps the header outside the main landmark', () => {
    renderLayout('/dashboard');
    expect(screen.getByTestId('app-header').closest('main')).toBeNull();
  });

  it('has exactly one navigation landmark, named Main navigation', () => {
    renderLayout('/dashboard');
    expect(screen.getAllByRole('navigation')).toHaveLength(1);
    expect(screen.getByRole('navigation', { name: 'Main navigation' })).toBeInTheDocument();
  });

  it('puts the skip link before the navigation, the navigation before the header, the header before the page', () => {
    renderLayout('/dashboard');
    const skip = screen.getByRole('link', { name: 'Skip to main content' });
    const nav = screen.getByRole('navigation', { name: 'Main navigation' });
    const header = screen.getByTestId('app-header');
    const main = screen.getByRole('main');
    const before = (a: Element, b: Element) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    expect(before(skip, nav)).toBe(true);
    expect(before(nav, header)).toBe(true);
    expect(before(header, main)).toBe(true);
    expect(skip).toHaveAttribute('href', '#main-content');
  });

  it('marks Blueprints as the current page on a workflow in the studio', () => {
    renderLayout('/agentic-studio/workflows/wf-1');
    const current = document.querySelectorAll('[aria-current="page"]');
    expect(current).toHaveLength(1);
    expect(current[0]).toHaveAccessibleName('Blueprints');
  });

  it('marks Agent Apps on an app detail page', () => {
    renderLayout('/agent-apps/app-1/api-dashboard');
    const current = document.querySelectorAll('[aria-current="page"]');
    expect(current).toHaveLength(1);
    expect(current[0]).toHaveAccessibleName('Agent Apps');
  });
});
