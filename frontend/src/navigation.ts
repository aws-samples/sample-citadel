/**
 * The console's navigation as data: which items exist, how they are grouped and
 * which role sees which (CIT-810). AppSidebar draws it; the route table is in
 * routes.ts. Kept apart from the component so that the component file exports
 * only components.
 */
import type { ComponentType } from 'react';
import {
  LayoutDashboard,
  Inbox,
  Wand2,
  Plug,
  Wrench,
  Database,
  Users,
  Bot,
  AppWindow,
  Shield,
  SlidersHorizontal,
  Waypoints,
  ClipboardCheck,
  CircleDollarSign,
} from 'lucide-react';

export interface NavigationItem {
  id: string;
  label: string;
  icon: ComponentType<{ className?: string }>;
  adminOnly?: boolean;
  /** Hidden from an org-admin (CIT-567): platform configuration, not organisation settings. */
  platformOnly?: boolean;
}

export interface NavigationGroup {
  id: string;
  label: string;
  items: NavigationItem[];
}

/** Dashboard and Intake Requests stay above the groups. */
export const topNavigationItems: NavigationItem[] = [
  { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
  { id: 'intake-requests', label: 'Intake Requests', icon: Inbox },
];

/**
 * The console navigation in three groups (CIT-810, decision D6, option A).
 * Agentic Studio holds everything for building, Operations holds what runs and
 * is governed (Observability, Cost, Governance, Approvals; Cost since CIT-845), Admin holds Team. The order inside a group is the order drawn.
 *
 * Navigation is not access control: an item's visibility flags below are the
 * ones it had before the grouping, the routes are unchanged, and the route
 * guards in App.tsx and the resolvers decide who may open a page.
 */
export const navigationGroups: NavigationGroup[] = [
  {
    id: 'studio',
    label: 'Agentic Studio',
    items: [
      { id: 'agentic-studio', label: 'Blueprints', icon: Wand2 },
      { id: 'agent-apps', label: 'Agent Apps', icon: AppWindow },
      { id: 'agent-catalog', label: 'Agent Catalog', icon: Bot },
      { id: 'tools', label: 'Agent Tools', icon: Wrench },
      { id: 'model-config', label: 'Model Config', icon: SlidersHorizontal, platformOnly: true },
      { id: 'data-stores', label: 'Data Stores', icon: Database },
      { id: 'integrations', label: 'Integrations', icon: Plug },
    ],
  },
  {
    id: 'operations',
    label: 'Operations',
    items: [
      { id: 'observability', label: 'Observability', icon: Waypoints },
      { id: 'cost', label: 'Cost', icon: CircleDollarSign },
      { id: 'governance', label: 'Governance', icon: Shield },
      { id: 'approvals', label: 'Approvals', icon: ClipboardCheck, adminOnly: true },
    ],
  },
  {
    id: 'admin',
    label: 'Admin',
    items: [{ id: 'team', label: 'Team', icon: Users }],
  },
];

/** Every item in drawing order (kept for callers and tests that want the flat list). */
export const navigationItems: NavigationItem[] = [
  ...topNavigationItems,
  ...navigationGroups.flatMap((g) => g.items),
];

export interface NavigationVisibility {
  isAdmin: boolean;
  isOrgAdmin: boolean;
  loading: boolean;
}

/**
 * The one role filter. An adminOnly item is drawn only once the profile has
 * loaded and the caller is a platform admin (CIT-811): while it loads, the role
 * is not known, so the item is left out instead of shown and then removed.
 */
export function isNavigationItemVisible(
  item: NavigationItem,
  { isAdmin, isOrgAdmin, loading }: NavigationVisibility,
): boolean {
  return (!item.adminOnly || (!loading && isAdmin)) && !(item.platformOnly && isOrgAdmin);
}

/** The items a caller sees; a group with no visible item is left out. */
export function getVisibleNavigation(
  visibility: NavigationVisibility,
  groups: NavigationGroup[] = navigationGroups,
  top: NavigationItem[] = topNavigationItems,
): { top: NavigationItem[]; groups: NavigationGroup[] } {
  return {
    top: top.filter((item) => isNavigationItemVisible(item, visibility)),
    groups: groups
      .map((group) => ({ ...group, items: group.items.filter((item) => isNavigationItemVisible(item, visibility)) }))
      .filter((group) => group.items.length > 0),
  };
}
