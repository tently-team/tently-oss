import { ICONS } from '@/lib/icons';
import type { Capability } from '@/lib/permissions';
import type { LucideIcon } from 'lucide-react';

/**
 * `proposedDecisions` / `proposedPatterns` are separate because the store is
 * curated on two pages now — one badge would hide half the queue.
 */
export type NavBadge = 'proposedDecisions' | 'proposedPatterns' | 'open' | 'attention';

export interface NavItem {
  href: string;
  label: string;
  icon: LucideIcon;
  /** Match the pathname exactly instead of by prefix. */
  exact?: boolean;
  /** Which live count to show next to the label. */
  badge?: NavBadge;
  /** A readout instead: `repoCount` = how many repositories the workspace has. */
  readout?: 'repoCount';
  /** Capability required to see this item — hidden when the role lacks it. */
  requires?: Capability;
}

/**
 * Workspace-level navigation — the account-wide surface, independent of any one
 * repository. Rendered when you're not inside a repo. `requires` hides owner-only
 * tabs from members/viewers (the server enforces regardless).
 */
export const workspaceNav: NavItem[] = [
  { href: '/overview', label: 'Overview', icon: ICONS.overview, exact: true },
  {
    href: '/repos',
    label: 'Repositories',
    icon: ICONS.repos,
    exact: true,
    readout: 'repoCount',
  },
  { href: '/usage', label: 'Usage', icon: ICONS.usage },
  // Everyone: members mint their own key here, viewers still get the setup.
  { href: '/connect', label: 'Connect', icon: ICONS.connect },
  { href: '/settings', label: 'Settings', icon: ICONS.members },
];

/** One repo-scoped nav entry, relative to `/repos/<id>`. */
interface RepoNavItem {
  /** Path segment after the repo id ('' is the repo overview). */
  segment: '' | 'prs' | 'decisions' | 'patterns' | 'findings' | 'usage' | 'settings';
  label: string;
  icon: LucideIcon;
  badge?: NavBadge;
  requires?: Capability;
}

const repoNav: RepoNavItem[] = [
  { segment: '', label: 'Overview', icon: ICONS.overview },
  { segment: 'prs', label: 'Pull requests', icon: ICONS.prs, badge: 'attention' },
  // The store, split on what a violation costs. Decisions lead: they are the
  // half that can fail a pull request.
  { segment: 'decisions', label: 'Decisions', icon: ICONS.decisions, badge: 'proposedDecisions' },
  { segment: 'patterns', label: 'Patterns', icon: ICONS.patterns, badge: 'proposedPatterns' },
  { segment: 'findings', label: 'Findings', icon: ICONS.findings, badge: 'open' },
  { segment: 'usage', label: 'Usage', icon: ICONS.usage },
  { segment: 'settings', label: 'Settings', icon: ICONS.repoSettings, requires: 'repos.manage' },
];

/**
 * Resolve the repo-scoped nav to concrete hrefs for one repo. The overview
 * entry matches exactly so it isn't highlighted on `/decisions` etc.
 */
export function repoNavItems(repoId: string): NavItem[] {
  const base = `/repos/${repoId}`;
  return repoNav.map((item) => ({
    href: item.segment ? `${base}/${item.segment}` : base,
    label: item.label,
    icon: item.icon,
    badge: item.badge,
    exact: item.segment === '',
    requires: item.requires,
  }));
}
