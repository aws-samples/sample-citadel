import { useState, useEffect, type MouseEvent } from 'react';
import { useHref, useLocation } from 'react-router-dom';
import { Building2, ChevronDown } from 'lucide-react';
import { useOrganization } from '../contexts/OrganizationContext';
import { Badge } from './ui/badge';
import { approvalsService } from '../services/approvalsService';
import { navIdToPath } from '../routes';
import { getVisibleNavigation, navigationGroups, type NavigationGroup, type NavigationItem } from '../navigation';
import { cn } from './ui/utils';
import {
  Sidebar,
  SidebarContent,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from './ui/sidebar';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from './ui/collapsible';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from './ui/dropdown-menu';

export type { NavigationItem, NavigationGroup } from '../navigation';

export interface AppSidebarProps {
  activeItem?: string;
  onNavigate?: (item: string) => void;
}

/** A plain left click stays in the app; a modified or middle click is left to the browser. */
function isPlainLeftClick(e: MouseEvent<HTMLAnchorElement>): boolean {
  return !e.defaultPrevented && e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;
}

function NavLinkItem({
  item,
  active,
  onNavigate,
  pendingCount = 0,
}: {
  item: NavigationItem;
  active: boolean;
  onNavigate?: (item: string) => void;
  pendingCount?: number;
}) {
  const href = useHref(navIdToPath(item.id));
  const Icon = item.icon;
  return (
    <SidebarMenuItem>
      <SidebarMenuButton asChild isActive={active} tooltip={item.label}>
        <a
          href={href}
          aria-current={active ? 'page' : undefined}
          onClick={(e) => {
            if (!isPlainLeftClick(e)) return;
            e.preventDefault();
            onNavigate?.(item.id);
          }}
        >
          <Icon />
          <span>{item.label}</span>
          {item.id === 'approvals' && pendingCount > 0 && (
            <>
              <Badge variant="destructive" aria-hidden="true" className="ml-auto text-[10px] px-1.5 py-0">
                {pendingCount}
              </Badge>
              <span className="sr-only">{`, ${pendingCount} pending ${pendingCount === 1 ? 'approval' : 'approvals'}`}</span>
            </>
          )}
        </a>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}

function NavGroup({
  group,
  activeItem,
  collapsed,
  rail,
  onToggle,
  onNavigate,
  pendingCount,
}: {
  group: NavigationGroup;
  activeItem: string;
  collapsed: boolean;
  /** The sidebar is an icon rail: the group label is hidden, so the items always show. */
  rail: boolean;
  onToggle: (groupId: string, collapse: boolean) => void;
  onNavigate?: (item: string) => void;
  pendingCount: number;
}) {
  const labelId = `nav-group-${group.id}`;
  const open = rail || !collapsed;
  return (
    <SidebarGroup role="group" aria-labelledby={labelId}>
      <Collapsible open={open} onOpenChange={(next) => onToggle(group.id, !next)}>
        {rail ? (
          <SidebarGroupLabel id={labelId}>{group.label}</SidebarGroupLabel>
        ) : (
          <SidebarGroupLabel asChild>
            <CollapsibleTrigger
              id={labelId}
              className="w-full cursor-pointer justify-between hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
            >
              <span>{group.label}</span>
              <ChevronDown
                className={cn('size-4 transition-transform motion-reduce:transition-none', !open && '-rotate-90')}
              />
            </CollapsibleTrigger>
          </SidebarGroupLabel>
        )}
        <CollapsibleContent>
          <SidebarGroupContent>
            <SidebarMenu>
              {group.items.map((item) => (
                <NavLinkItem
                  key={item.id}
                  item={item}
                  active={activeItem === item.id}
                  onNavigate={onNavigate}
                  pendingCount={pendingCount}
                />
              ))}
            </SidebarMenu>
          </SidebarGroupContent>
        </CollapsibleContent>
      </Collapsible>
    </SidebarGroup>
  );
}

export function AppSidebar({ activeItem = 'dashboard', onNavigate }: AppSidebarProps) {
  const { selectedOrganization, setSelectedOrganization, organizations, loading, isAdmin, isOrgAdmin } = useOrganization();
  const location = useLocation();
  const { state, isMobile } = useSidebar();
  const rail = state === 'collapsed' && !isMobile;
  const [pendingCount, setPendingCount] = useState(0);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});

  // The group that holds the current page is expanded on load and after each navigation.
  const activeGroupId = navigationGroups.find((g) => g.items.some((i) => i.id === activeItem))?.id;
  useEffect(() => {
    if (!activeGroupId) return;
    setCollapsedGroups((c) => (c[activeGroupId] ? { ...c, [activeGroupId]: false } : c));
  }, [activeItem, activeGroupId]);

  const visible = getVisibleNavigation({ isAdmin: !!isAdmin, isOrgAdmin: !!isOrgAdmin, loading: !!loading });

  useEffect(() => {
    if (loading || !isAdmin) return;
    let cancelled = false;
    approvalsService.listPendingApprovals({ limit: 50 }).then((data) => {
      if (!cancelled) setPendingCount(data.items.length);
    }).catch(() => {
      /* best-effort badge */
    });
    return () => { cancelled = true; };
  }, [isAdmin, loading, location.pathname]);

  return (
    <Sidebar collapsible="icon">
      <SidebarHeader>
        <SidebarMenu>
          <SidebarMenuItem>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <SidebarMenuButton
                  size="lg"
                  className="data-[state=open]:bg-sidebar-accent data-[state=open]:text-sidebar-accent-foreground"
                  disabled={loading}
                >
                  <div className="flex items-center gap-2">
                    <div className="size-7 bg-sidebar-accent rounded flex items-center justify-center shrink-0">
                      <Building2 className="size-4" />
                    </div>
                    <div className="flex flex-col items-start">
                      <span className="text-xs font-medium truncate">
                        {loading ? 'Loading...' : selectedOrganization || 'No Org'}
                      </span>
                    </div>
                  </div>
                  {!loading && organizations.length > 1 && (
                    <ChevronDown className="ml-auto size-3" />
                  )}
                </SidebarMenuButton>
              </DropdownMenuTrigger>
              <DropdownMenuContent className="w-[--radix-dropdown-menu-trigger-width]" align="start">
                <DropdownMenuRadioGroup value={selectedOrganization || ''} onValueChange={setSelectedOrganization}>
                  {organizations.map((org) => (
                    <DropdownMenuRadioItem key={org} value={org}>
                      {org}
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuContent>
            </DropdownMenu>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarHeader>

      <SidebarContent>
        <nav aria-label="Main navigation" className="flex flex-col gap-2">
          <SidebarGroup>
            <SidebarGroupContent>
              <SidebarMenu>
                {visible.top.map((item) => (
                  <NavLinkItem key={item.id} item={item} active={activeItem === item.id} onNavigate={onNavigate} />
                ))}
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>
          {visible.groups.map((group) => (
            <NavGroup
              key={group.id}
              group={group}
              activeItem={activeItem}
              collapsed={!!collapsedGroups[group.id]}
              rail={rail}
              onToggle={(id, collapse) => setCollapsedGroups((c) => ({ ...c, [id]: collapse }))}
              onNavigate={onNavigate}
              pendingCount={pendingCount}
            />
          ))}
        </nav>
      </SidebarContent>
    </Sidebar>
  );
}
