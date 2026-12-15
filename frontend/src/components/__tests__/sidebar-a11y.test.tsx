import React from 'react';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { AppSidebar } from '../AppSidebar';
import { navigationItems } from '../../navigation';
import { SidebarProvider } from '../ui/sidebar';

// jsdom doesn't implement matchMedia — required by useMobile hook in Sidebar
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

// Mock OrganizationContext
jest.mock('../../contexts/OrganizationContext', () => ({
  useOrganization: () => ({
    selectedOrganization: 'TestOrg',
    setSelectedOrganization: jest.fn(),
    organizations: ['TestOrg'],
    loading: false,
  }),
}));

function renderSidebar(props: Partial<React.ComponentProps<typeof AppSidebar>> = {}) {
  return render(
    <MemoryRouter>
      <SidebarProvider defaultOpen={true}>
        <AppSidebar {...props} />
      </SidebarProvider>
    </MemoryRouter>
  );
}

describe('Property 9: Active nav item has aria-current', () => {
  it('active nav link has aria-current=page and data-active=true', () => {
    renderSidebar({ activeItem: 'dashboard' });
    const activeLink = screen.getByRole('link', { name: 'Dashboard' });
    expect(activeLink.getAttribute('aria-current')).toBe('page');
    expect(activeLink.getAttribute('data-active')).toBe('true');
  });

  it('non-active nav links have no aria-current and data-active=false', () => {
    renderSidebar({ activeItem: 'dashboard' });
    const integrationsLink = screen.getByRole('link', { name: 'Integrations' });
    expect(integrationsLink.hasAttribute('aria-current')).toBe(false);
    expect(integrationsLink.getAttribute('data-active')).toBe('false');
  });
});

describe('Accessibility unit tests', () => {
  it('renders all navigation items as links', () => {
    renderSidebar();
    for (const item of navigationItems.filter((i) => !i.adminOnly)) {
      expect(screen.getByRole('link', { name: item.label })).toBeTruthy();
    }
  });

  it('navigation items are within a list structure', () => {
    const { container } = renderSidebar();
    const lists = container.querySelectorAll('[data-slot="sidebar-menu"]');
    expect(lists.length).toBeGreaterThan(0);
    const menuItems = container.querySelectorAll('[data-slot="sidebar-menu-item"]');
    // At least the navigation items + the organisation selector
    expect(menuItems.length).toBeGreaterThanOrEqual(navigationItems.length);
  });

  it('each nav link is clickable and calls onNavigate', () => {
    const onNavigate = jest.fn();
    renderSidebar({ onNavigate });
    screen.getByRole('link', { name: 'Integrations' }).click();
    expect(onNavigate).toHaveBeenCalledWith('integrations');
  });
});
