'use client';

import type { NavBadge, NavItem } from '@/components/layout/nav-items';
import { usePermissions } from '@/lib/permissions';
import { useRepos } from '@/lib/queries/repos';
import { cn } from '@/lib/utils';
import Link from 'next/link';
import { usePathname } from 'next/navigation';

/**
 * Navigation list rendered by both the desktop sidebar and the mobile drawer.
 * The caller passes the resolved items (workspace or repo-scoped) and the live
 * count badges; this owns active-route detection, the badges, and
 * `aria-current="page"` on the active link. The two call sites differ only in
 * link density, controlled by `variant`.
 */
export function NavList({
  items,
  counts,
  variant = 'sidebar',
}: {
  items: NavItem[];
  counts: Record<NavBadge, number>;
  variant?: 'sidebar' | 'mobile';
}) {
  const pathname = usePathname();
  const { can } = usePermissions();
  // Hide items the role can't access (server enforces regardless).
  const visible = items.filter((item) => !item.requires || can(item.requires));
  return (
    <nav className="flex flex-col gap-0.5">
      {visible.map((item) => {
        const active = item.exact ? pathname === item.href : pathname.startsWith(item.href);
        const count = item.badge ? counts[item.badge] : 0;
        return (
          <Link
            key={item.href}
            href={item.href}
            aria-current={active ? 'page' : undefined}
            className={cn(
              'flex items-center gap-2.5 rounded-md transition-colors',
              variant === 'mobile' ? 'px-2.5 py-2 text-sm' : 'px-2.5 py-1.5 text-[13px]',
              active
                ? 'bg-surface-2 font-medium text-foreground'
                : 'text-muted-foreground hover:bg-surface-2/60 hover:text-foreground',
            )}
          >
            <item.icon
              className={cn('size-4 shrink-0', active ? 'text-foreground' : 'text-faint')}
            />
            <span className="flex-1">{item.label}</span>
            {item.readout === 'repoCount' ? (
              <RepoCountReadout />
            ) : count > 0 ? (
              <span className="readout text-xs text-muted-foreground">{count}</span>
            ) : null}
          </Link>
        );
      })}
    </nav>
  );
}

/** How many repositories the workspace has. */
function RepoCountReadout() {
  const total = useRepos().data?.length;
  if (!total) return null;
  return (
    <span className="readout text-xs text-muted-foreground" title={`${total} repositories`}>
      {total}
    </span>
  );
}
