/**
 * Console navigation in groups (CIT-810, decision D6, option A).
 *
 * Agentic Studio holds everything for building, Operations holds Observability,
 * Cost, Governance and Approvals, Admin holds Team. Dashboard and Intake Requests stay
 * above the groups. Navigation is not access control: these tests pin that every
 * role sees exactly the items it saw before the grouping and that no URL moved.
 */
import React from 'react';
import { render, screen, within, fireEvent, createEvent, waitFor, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom';
import { MemoryRouter } from 'react-router-dom';
import { AppSidebar } from '../AppSidebar';
import {
  navigationGroups,
  navigationItems,
  topNavigationItems,
  getVisibleNavigation,
  type NavigationGroup,
} from '../../navigation';
import { SidebarProvider, SidebarTrigger } from '../ui/sidebar';

// jsdom has no matchMedia (the sidebar's mobile hook needs it)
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

const mockListPendingApprovals = jest.fn();
jest.mock('../../services/approvalsService', () => ({
  approvalsService: {
    listPendingApprovals: (...args: unknown[]) => mockListPendingApprovals(...args),
  },
}));

type Role = 'admin' | 'org-admin' | 'developer' | 'loading';
let mockRole: Role = 'admin';
jest.mock('../../contexts/OrganizationContext', () => ({
  useOrganization: () => ({
    selectedOrganization: 'TestOrg',
    setSelectedOrganization: jest.fn(),
    organizations: ['TestOrg'],
    isAdmin: mockRole === 'admin',
    isOrgAdmin: mockRole === 'org-admin',
    loading: mockRole === 'loading',
  }),
}));

// The fourteen routes, written out, so a URL that moves fails here.
const ALL_PATHS = [
  '/dashboard',
  '/intake-requests',
  '/agentic-studio',
  '/agent-apps',
  '/agent-catalog',
  '/tools',
  '/model-config',
  '/observability',
  '/cost',
  '/governance',
  '/integrations',
  '/data-stores',
  '/team',
  '/approvals',
];

// What each role saw before the grouping (the old flat list and its filter:
// adminOnly shown to a platform admin; platformOnly hidden from org-admin). While the profile
// loads, adminOnly items are not drawn (CIT-811).
const VISIBLE_BEFORE: Record<Role, string[]> = {
  admin: ALL_PATHS,
  'org-admin': ALL_PATHS.filter((p) => p !== '/model-config' && p !== '/approvals'),
  developer: ALL_PATHS.filter((p) => p !== '/approvals'),
  loading: ALL_PATHS.filter((p) => p !== '/approvals'),
};

function tree(route = '/dashboard', defaultOpen = true, props: Partial<React.ComponentProps<typeof AppSidebar>> = {}) {
  return (
    <MemoryRouter initialEntries={[route]}>
      <SidebarProvider defaultOpen={defaultOpen}>
        <SidebarTrigger />
        <AppSidebar {...props} />
      </SidebarProvider>
    </MemoryRouter>
  );
}

function renderSidebar(props: Partial<React.ComponentProps<typeof AppSidebar>> = {}, defaultOpen = true) {
  return render(tree('/dashboard', defaultOpen, props));
}

function mainNav() {
  return screen.getByRole('navigation', { name: 'Main navigation' });
}

function linkHrefs() {
  return within(mainNav())
    .getAllByRole('link')
    .map((a) => a.getAttribute('href'));
}

beforeEach(() => {
  jest.clearAllMocks();
  mockRole = 'admin';
  mockListPendingApprovals.mockResolvedValue({ items: [], nextToken: null });
});

describe('the owner’s three groups and their members', () => {
  it('has the groups Agentic Studio, Operations and Admin, in that order', () => {
    expect(navigationGroups.map((g) => g.label)).toEqual(['Agentic Studio', 'Operations', 'Admin']);
  });

  it('puts Agent Apps, Agent Catalog, Agent Tools, Model Config, Data Stores and Integrations in Agentic Studio', () => {
    const studio = navigationGroups.find((g) => g.label === 'Agentic Studio');
    expect(studio?.items.map((i) => i.label)).toEqual([
      'Blueprints',
      'Agent Apps',
      'Agent Catalog',
      'Agent Tools',
      'Model Config',
      'Data Stores',
      'Integrations',
    ]);
  });

  it('puts Observability, Cost, Governance and Approvals in Operations, Cost directly after Observability', () => {
    const ops = navigationGroups.find((g) => g.label === 'Operations');
    expect(ops?.items.map((i) => i.label)).toEqual(['Observability', 'Cost', 'Governance', 'Approvals']);
  });

  it('puts Team in Admin and drops the Settings entry that did nothing', () => {
    const admin = navigationGroups.find((g) => g.label === 'Admin');
    expect(admin?.items.map((i) => i.label)).toEqual(['Team']);
    renderSidebar();
    expect(screen.queryByText('Settings')).not.toBeInTheDocument();
  });

  it('keeps Dashboard and Intake Requests above the groups', () => {
    expect(topNavigationItems.map((i) => i.label)).toEqual(['Dashboard', 'Intake Requests']);
  });

  it('lists every one of the fourteen items exactly once, and navigationItems is the same list flattened', () => {
    const ids = [...topNavigationItems, ...navigationGroups.flatMap((g) => g.items)].map((i) => i.id);
    expect(new Set(ids).size).toBe(14);
    expect(navigationItems.map((i) => i.id)).toEqual(ids);
  });

  it('keeps each item’s role flag as it was (only Approvals is adminOnly, only Model Config is platformOnly)', () => {
    const flags = Object.fromEntries(
      navigationItems.map((i) => [i.id, { adminOnly: !!i.adminOnly, platformOnly: !!i.platformOnly }]),
    );
    for (const [id, f] of Object.entries(flags)) {
      expect(f).toEqual({ adminOnly: id === 'approvals', platformOnly: id === 'model-config' });
    }
  });
});

describe('what each role sees is what it saw before the grouping', () => {
  it.each<Role>(['admin', 'org-admin', 'developer', 'loading'])('%s sees exactly the items it saw before, at the same URLs', (role) => {
    mockRole = role;
    renderSidebar();
    expect([...linkHrefs()].sort()).toEqual([...VISIBLE_BEFORE[role]].sort());
  });

  it.each<Role>(['admin', 'org-admin', 'developer', 'loading'])('%s has a Cost link at /cost under Operations, reachable by keyboard', (role) => {
    mockRole = role;
    renderSidebar();
    const ops = screen.getByRole('group', { name: 'Operations' });
    const link = within(ops).getByRole('link', { name: 'Cost' });
    expect(link).toHaveAttribute('href', '/cost');
    expect(link).not.toHaveAttribute('tabindex', '-1');
  });

  it('puts no role flag on Cost: every role that saw the cost row on the dashboard sees the page', () => {
    const cost = navigationItems.find((i) => i.id === 'cost');
    expect(cost).toBeDefined();
    expect(!!cost?.adminOnly).toBe(false);
    expect(!!cost?.platformOnly).toBe(false);
  });

  it('leaves an item a role may not see out of the DOM, not hidden by CSS', () => {
    mockRole = 'developer';
    renderSidebar();
    expect(screen.queryByText('Approvals')).not.toBeInTheDocument();
    expect(mockListPendingApprovals).not.toHaveBeenCalled();
    mockRole = 'org-admin';
    cleanup();
    renderSidebar();
    expect(screen.queryByText('Model Config')).not.toBeInTheDocument();
    expect(screen.queryByText('Approvals')).not.toBeInTheDocument();
  });

  it('does not draw Approvals while the profile loads (CIT-811)', () => {
    mockRole = 'loading';
    renderSidebar();
    expect(screen.queryByRole('link', { name: 'Approvals' })).not.toBeInTheDocument();
    expect(screen.queryByText('Approvals')).not.toBeInTheDocument();
  });

  it('shows all three group headers to every role, because every role sees at least one item in each', () => {
    for (const role of ['admin', 'org-admin', 'developer'] as Role[]) {
      mockRole = role;
      cleanup();
      renderSidebar();
      for (const label of ['Agentic Studio', 'Operations', 'Admin']) {
        expect(screen.getByRole('button', { name: label })).toBeInTheDocument();
      }
    }
  });
});

describe('getVisibleNavigation', () => {
  const Icon = () => null;
  const hiddenOnly: NavigationGroup[] = [
    { id: 'hidden', label: 'Hidden', items: [{ id: 'a', label: 'A', icon: Icon, adminOnly: true }] },
    {
      id: 'mixed',
      label: 'Mixed',
      items: [
        { id: 'b', label: 'B', icon: Icon, adminOnly: true },
        { id: 'c', label: 'C', icon: Icon },
      ],
    },
  ];

  it('leaves out a group with no visible item', () => {
    const v = getVisibleNavigation({ isAdmin: false, isOrgAdmin: false, loading: false }, hiddenOnly, []);
    expect(v.groups.map((g) => g.id)).toEqual(['mixed']);
    expect(v.groups[0].items.map((i) => i.id)).toEqual(['c']);
  });

  it('shows the whole group to a platform admin', () => {
    const v = getVisibleNavigation({ isAdmin: true, isOrgAdmin: false, loading: false }, hiddenOnly, []);
    expect(v.groups.map((g) => g.id)).toEqual(['hidden', 'mixed']);
  });

  it('does not show an adminOnly item while loading, even when the caller is flagged admin', () => {
    expect(getVisibleNavigation({ isAdmin: false, isOrgAdmin: false, loading: true }, hiddenOnly, []).groups.map((g) => g.id)).toEqual(['mixed']);
    expect(getVisibleNavigation({ isAdmin: true, isOrgAdmin: false, loading: true }, hiddenOnly, []).groups.map((g) => g.id)).toEqual(['mixed']);
  });

  it('hides a platformOnly item from an org-admin even when it is also adminOnly', () => {
    const g: NavigationGroup[] = [
      { id: 'x', label: 'X', items: [{ id: 'p', label: 'P', icon: Icon, platformOnly: true }] },
    ];
    expect(getVisibleNavigation({ isAdmin: false, isOrgAdmin: true, loading: false }, g, []).groups).toEqual([]);
    expect(getVisibleNavigation({ isAdmin: false, isOrgAdmin: false, loading: false }, g, []).groups).toHaveLength(1);
  });
});

describe('landmarks, labels and expanded state', () => {
  it('renders the navigation as one nav landmark named Main navigation', () => {
    renderSidebar();
    expect(screen.getAllByRole('navigation')).toHaveLength(1);
    expect(mainNav()).toBeInTheDocument();
  });

  it('keeps the organisation selector outside the navigation landmark', () => {
    renderSidebar();
    const selector = screen.getByRole('button', { name: /TestOrg/ });
    expect(mainNav()).not.toContainElement(selector);
  });

  it('gives each group a visible label that is also its accessible name', () => {
    renderSidebar();
    for (const label of ['Agentic Studio', 'Operations', 'Admin']) {
      const group = screen.getByRole('group', { name: label });
      expect(within(group).getByRole('button', { name: label })).toHaveTextContent(label);
    }
  });

  it('makes each group header a button with aria-expanded and aria-controls pointing at its items', () => {
    renderSidebar();
    const header = screen.getByRole('button', { name: 'Agentic Studio' });
    expect(header).toHaveAttribute('aria-expanded', 'true');
    const controls = header.getAttribute('aria-controls');
    expect(controls).toBeTruthy();
    expect(document.getElementById(controls as string)).toContainElement(
      screen.getByRole('link', { name: 'Agent Apps' }),
    );
  });

  it('collapses and expands a group with the mouse and removes its items from the tab order', async () => {
    const user = userEvent.setup();
    renderSidebar();
    const header = screen.getByRole('button', { name: 'Agentic Studio' });
    await user.click(header);
    expect(header).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('link', { name: 'Agent Apps' })).not.toBeInTheDocument();
    // the other groups are untouched
    expect(screen.getByRole('link', { name: 'Governance' })).toBeInTheDocument();
    await user.click(header);
    expect(header).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('link', { name: 'Agent Apps' })).toBeInTheDocument();
  });

  it.each([
    ['Enter', '{Enter}'],
    ['Space', ' '],
  ])('toggles a group with the %s key', async (_name, keys) => {
    const user = userEvent.setup();
    renderSidebar();
    const header = screen.getByRole('button', { name: 'Operations' });
    header.focus();
    await user.keyboard(keys);
    expect(header).toHaveAttribute('aria-expanded', 'false');
    await user.keyboard(keys);
    expect(header).toHaveAttribute('aria-expanded', 'true');
  });

  it('reaches every item by keyboard, in the order they are drawn', async () => {
    const user = userEvent.setup();
    renderSidebar();
    const seen: string[] = [];
    // org selector first, then the navigation top to bottom
    for (let i = 0; i < 40; i += 1) {
      await user.tab();
      const el = document.activeElement as HTMLElement;
      if (el.closest('nav')) seen.push(el.getAttribute('href') ?? `group:${el.textContent}`);
      if (seen.length === 14 + 3) break;
    }
    expect(seen).toEqual([
      '/dashboard',
      '/intake-requests',
      'group:Agentic Studio',
      '/agentic-studio',
      '/agent-apps',
      '/agent-catalog',
      '/tools',
      '/model-config',
      '/data-stores',
      '/integrations',
      'group:Operations',
      '/observability',
      '/cost',
      '/governance',
      '/approvals',
      'group:Admin',
      '/team',
    ]);
  });
});

describe('current page', () => {
  it.each(ALL_PATHS)('marks exactly one item, %s, with aria-current=page', (path) => {
    // every route id is its path without the leading slash
    renderSidebar({ activeItem: path.slice(1) });
    const current = document.querySelectorAll('[aria-current="page"]');
    expect(current).toHaveLength(1);
    expect(current[0].getAttribute('href')).toBe(path);
  });

  it('marks Blueprints for the studio page', () => {
    renderSidebar({ activeItem: 'agentic-studio' });
    expect(screen.getByRole('link', { name: 'Blueprints' })).toHaveAttribute('aria-current', 'page');
  });

  it('expands the group that holds the current page again after each navigation', async () => {
    const user = userEvent.setup();
    const { rerender } = renderSidebar({ activeItem: 'agent-apps' });
    const ops = screen.getByRole('button', { name: 'Operations' });
    await user.click(ops);
    expect(ops).toHaveAttribute('aria-expanded', 'false');
    rerender(tree('/dashboard', true, { activeItem: 'governance' }));
    expect(screen.getByRole('button', { name: 'Operations' })).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('link', { name: 'Governance' })).toHaveAttribute('aria-current', 'page');
  });
});

describe('items are links', () => {
  it('has an href on every item so open-in-new-tab and copy-link work', () => {
    renderSidebar();
    for (const a of within(mainNav()).getAllByRole('link')) {
      expect(a.getAttribute('href')).toMatch(/^\//);
    }
  });

  it('a plain click navigates through onNavigate and cancels the browser’s own navigation', () => {
    const onNavigate = jest.fn();
    renderSidebar({ onNavigate });
    const link = screen.getByRole('link', { name: 'Integrations' });
    const ev = createEvent.click(link);
    fireEvent(link, ev);
    expect(onNavigate).toHaveBeenCalledWith('integrations');
    expect(ev.defaultPrevented).toBe(true);
  });

  it.each([
    ['ctrl', { ctrlKey: true }],
    ['meta', { metaKey: true }],
    ['shift', { shiftKey: true }],
    ['alt', { altKey: true }],
    ['middle button', { button: 1 }],
  ])('a %s click is left to the browser (new tab or window)', (_n, init) => {
    const onNavigate = jest.fn();
    renderSidebar({ onNavigate });
    const link = screen.getByRole('link', { name: 'Integrations' });
    const ev = createEvent.click(link, init);
    fireEvent(link, ev);
    expect(onNavigate).not.toHaveBeenCalled();
    expect(ev.defaultPrevented).toBe(false);
  });
});

describe('icon rail', () => {
  it('shows every item and no tab stop on a group label when the sidebar is collapsed to icons', () => {
    renderSidebar({}, false);
    expect(linkHrefs()).toHaveLength(14);
    for (const label of ['Agentic Studio', 'Operations', 'Admin']) {
      expect(screen.queryByRole('button', { name: label })).not.toBeInTheDocument();
      expect(screen.getByRole('group', { name: label })).toBeInTheDocument();
    }
  });

  it('still reaches the items of a group that was collapsed before the sidebar went to the rail', async () => {
    const user = userEvent.setup();
    renderSidebar();
    await user.click(screen.getByRole('button', { name: 'Operations' }));
    expect(screen.queryByRole('link', { name: 'Observability' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Toggle Sidebar' }));
    expect(screen.getByRole('link', { name: 'Observability' })).toBeInTheDocument();
  });

  it('keeps an accessible name on every item in the rail', () => {
    renderSidebar({}, false);
    for (const a of within(mainNav()).getAllByRole('link')) {
      expect(a).toHaveAccessibleName();
    }
  });
});

describe('approvals badge', () => {
  it('says how many approvals are pending, in words', async () => {
    mockListPendingApprovals.mockResolvedValue({
      items: [{ recordId: 'a' }, { recordId: 'b' }, { recordId: 'c' }],
      nextToken: null,
    });
    renderSidebar();
    await waitFor(() => {
      expect(screen.getByRole('link', { name: /^Approvals\s*,\s*3 pending approvals$/ })).toBeInTheDocument();
    });
  });

  it('uses the singular for one', async () => {
    mockListPendingApprovals.mockResolvedValue({ items: [{ recordId: 'a' }], nextToken: null });
    renderSidebar();
    await waitFor(() => {
      expect(screen.getByRole('link', { name: /^Approvals\s*,\s*1 pending approval$/ })).toBeInTheDocument();
    });
  });
});

describe('motion and small screens', () => {
  it('switches the sidebar’s width and position transitions off under prefers-reduced-motion', () => {
    const { container } = renderSidebar();
    for (const slot of ['sidebar-gap', 'sidebar-container']) {
      const el = container.querySelector(`[data-slot="${slot}"]`);
      expect(el?.className).toContain('motion-reduce:transition-none');
    }
    const button = screen.getByRole('link', { name: 'Agent Apps' });
    expect(button.className).toContain('motion-reduce:transition-none');
    const header = screen.getByRole('button', { name: 'Operations' });
    expect(header.className).toContain('motion-reduce:transition-none');
  });

  it('opens the navigation as a sheet titled Main navigation on a small screen, with the same groups', async () => {
    const original = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 500 });
    try {
      const user = userEvent.setup();
      renderSidebar();
      await user.click(screen.getByRole('button', { name: 'Toggle Sidebar' }));
      const dialog = await screen.findByRole('dialog', { name: 'Main navigation' });
      expect(dialog.className).toContain('motion-reduce:animate-none');
      const nav = within(dialog).getByRole('navigation', { name: 'Main navigation' });
      for (const label of ['Agentic Studio', 'Operations', 'Admin']) {
        expect(within(nav).getByRole('button', { name: label })).toBeInTheDocument();
      }
      expect(within(nav).getAllByRole('link')).toHaveLength(14);
      // Escape closes the sheet and focus goes back to the control that opened it
      await user.keyboard('{Escape}');
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
      await waitFor(() => expect(screen.getByRole('button', { name: 'Toggle Sidebar' })).toHaveFocus());
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: original });
    }
  });
});
