'use client';

import { Wordmark } from '@/components/brand/logo';
import { NavList } from '@/components/layout/nav-list';
import { useNav } from '@/components/layout/use-nav';
import { RepoAvatar } from '@/components/repos/repo-avatar';
import { RepoStatus } from '@/components/repos/repo-status';
import { ChevronLeft } from 'lucide-react';
import Link from 'next/link';

/**
 * Everything in the side navigation — the desktop sidebar and the phone drawer
 * render this same body, so neither drifts: inside a repo, a back link and the
 * repo's identity (with its status — Off, Failed…) above its nav.
 */
export function SidebarBody({ variant }: { variant: 'sidebar' | 'mobile' }) {
  const { items, counts, activeRepo } = useNav();

  return (
    <>
      <div className="px-2.5 pb-6 pt-1">
        <Link href="/overview" className="inline-flex" aria-label="Tently overview">
          <Wordmark />
        </Link>
      </div>

      {/* Inside a repo, the nav becomes repo-scoped: a back affordance and the
          repo's identity sit above its nav, so the current scope is never a
          guess. The identity is a contained chip so it reads as context, not
          another nav row. */}
      {activeRepo ? (
        <div className="mb-3 flex flex-col gap-2">
          <Link
            href="/repos"
            className="flex items-center gap-1 px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
          >
            <ChevronLeft className="size-3.5" /> All repositories
          </Link>
          <div className="mx-0.5 flex items-center gap-2.5 rounded-lg border border-border bg-surface-2/40 px-2.5 py-2">
            <RepoAvatar fullName={activeRepo.fullName} size={26} />
            <div className="min-w-0">
              <p
                className="truncate text-[13px] font-medium leading-tight text-foreground"
                title={activeRepo.fullName}
              >
                {activeRepo.name}
              </p>
              {/* The shared status: Off, Failed, Indexing… — the same words as
                  the Repositories list and the repo's own pages. */}
              <RepoStatus repo={activeRepo} className="mt-1 text-[11px]" />
            </div>
          </div>
        </div>
      ) : null}

      <NavList items={items} counts={counts} variant={variant} />
    </>
  );
}
