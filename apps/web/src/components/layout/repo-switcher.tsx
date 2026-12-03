'use client';

import { needsFirstIndex, useIndexFlow } from '@/components/repos/index-repo-dialog';
import { ReindexDialog } from '@/components/repos/reindex-dialog';
import { RepoAvatar } from '@/components/repos/repo-avatar';
import { canRetryIndex, repoStatus } from '@/components/repos/repo-status';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { usePermissions } from '@/lib/permissions';
import { useReindexRepo, useRepos } from '@/lib/queries/repos';
import { useScope } from '@/lib/scope';
import type { Repo } from '@/lib/types';
import { cn } from '@/lib/utils';
import { Check, ChevronsUpDown, Plus, RotateCw, Settings } from 'lucide-react';
import { usePathname, useRouter } from 'next/navigation';
import { Fragment, useState } from 'react';
import { AddRepoDialog } from './add-repo-dialog';

/** The status text beside a repo in the menu: said in words, not by the dot alone. */
const STATUS_TEXT: Record<string, string> = {
  critical: 'text-critical',
  warn: 'text-drift',
  default: 'text-muted-foreground',
  muted: 'text-faint',
  success: 'text-faint',
};

export function RepoSwitcher() {
  const repos = useRepos().data ?? [];
  const { activeRepoId } = useScope();
  const reindex = useReindexRepo();
  const router = useRouter();
  const pathname = usePathname();
  const [addOpen, setAddOpen] = useState(false);
  const [retryRepo, setRetryRepo] = useState<Repo | null>(null);
  const indexFlow = useIndexFlow({ openRepo: true });
  const canManage = usePermissions().can('repos.manage');
  const active = repos.find((r) => r.id === activeRepoId);
  // Indexed repos that are on (and the active one); the ones added but never
  // indexed get their own section, each one click from its first index.
  const listed = repos.filter((r) => !needsFirstIndex(r) && (r.enabled || r.id === activeRepoId));
  const toIndex = repos.filter(needsFirstIndex);
  const label = active ? active.name : 'All repositories';

  // The sub-page within a repo (`decisions`, `findings`, …) so switching repos
  // keeps you on the same tab rather than bouncing to the overview.
  const subPage = pathname.match(/^\/repos\/[^/]+\/([^/]+)/)?.[1] ?? '';
  const goToRepo = (id: string) =>
    router.push(subPage ? `/repos/${id}/${subPage}` : `/repos/${id}`);

  // isPending guards the inline Retry against rapid double-clicks.
  const confirmRetry = (prMiningLimit: number) => {
    if (!retryRepo || reindex.isPending) return;
    reindex.mutate({ id: retryRepo.id, prMiningLimit }, { onSuccess: () => setRetryRepo(null) });
  };

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            className="flex h-7 items-center gap-1.5 rounded-md px-2 text-sm font-medium text-foreground transition-colors hover:bg-surface-2"
          >
            {active ? <RepoAvatar fullName={active.fullName} size={18} /> : null}
            <span className="max-w-[180px] truncate" title={active?.fullName ?? label}>
              {label}
            </span>
            <ChevronsUpDown className="size-3.5 text-faint" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          className="w-60"
          // After picking a repo we navigate away, so don't yank focus back to
          // the trigger on close — that leaves a stuck focus ring on the button.
          onCloseAutoFocus={(e) => e.preventDefault()}
        >
          <DropdownMenuItem onClick={() => router.push('/repos')} className="justify-between">
            All repositories
            {activeRepoId === 'all' ? <Check className="size-4 text-anchor" /> : null}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          {listed.length > 0 ? <DropdownMenuLabel>Repositories</DropdownMenuLabel> : null}
          {/* Repositories that are off aren't worked on: the switcher lists the
              ones that are on (and the active one, wherever it is). */}
          {listed.map((r) => {
            const status = repoStatus(r);
            const retry = canManage && canRetryIndex(r) && r.enabled;
            return (
              <Fragment key={r.id}>
                <DropdownMenuItem onClick={() => goToRepo(r.id)} className="justify-between">
                  <span className="flex min-w-0 items-center gap-2">
                    <span className="relative shrink-0">
                      <RepoAvatar fullName={r.fullName} size={18} />
                      {/* Status as a corner dot, so identity + status coexist; the
                          words beside it (or for screen readers) say it too. */}
                      <span
                        aria-hidden
                        className={cn(
                          'absolute -bottom-0.5 -right-0.5 size-1.5 rounded-full ring-1 ring-surface',
                          status.dot,
                        )}
                      />
                    </span>
                    <span className="truncate" title={r.fullName}>
                      {r.name}
                    </span>
                  </span>
                  <span className="flex shrink-0 items-center gap-1.5">
                    {status.key === 'ready' ? (
                      <span className="sr-only">{status.label}</span>
                    ) : (
                      <span className={cn('text-[11px]', STATUS_TEXT[status.tone])}>
                        {status.label}
                      </span>
                    )}
                    {activeRepoId === r.id ? <Check className="size-4 text-anchor" /> : null}
                  </span>
                </DropdownMenuItem>
                {retry ? (
                  // Its own menu item (not a button inside one), right under the repo.
                  <DropdownMenuItem
                    onSelect={() => setRetryRepo(r)}
                    disabled={reindex.isPending}
                    aria-label={`Retry indexing ${r.fullName}`}
                    className={cn(
                      'pl-8 text-[12px]',
                      status.key === 'failed' ? 'text-critical' : 'text-drift',
                    )}
                  >
                    <RotateCw
                      className={cn(
                        'size-3',
                        reindex.isPending && reindex.variables?.id === r.id && 'animate-spin',
                      )}
                    />
                    {status.key === 'failed'
                      ? 'Retry indexing'
                      : 'Retry (after reconnecting on GitHub)'}
                  </DropdownMenuItem>
                ) : null}
              </Fragment>
            );
          })}
          {toIndex.length > 0 ? (
            <>
              {listed.length > 0 ? <DropdownMenuSeparator /> : null}
              <DropdownMenuLabel>Not indexed · {toIndex.length}</DropdownMenuLabel>
              <div className="max-h-56 overflow-y-auto">
                {toIndex.map((r) => (
                  <DropdownMenuItem
                    key={r.id}
                    // An owner indexes it from here; anyone else just opens it.
                    onSelect={() => (canManage ? indexFlow.start({ repo: r }) : goToRepo(r.id))}
                    className="justify-between"
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <RepoAvatar fullName={r.fullName} size={18} />
                      <span className="truncate text-muted-foreground" title={r.fullName}>
                        {r.name}
                      </span>
                    </span>
                    {canManage ? (
                      <span className="flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-anchor">
                        <Plus className="size-3" /> Index
                      </span>
                    ) : null}
                  </DropdownMenuItem>
                ))}
              </div>
            </>
          ) : null}
          <DropdownMenuSeparator />
          {canManage ? (
            <>
              {/* An owner's way in, never a dead end. A specific repo opens its
                  settings directly; "All" goes to the repositories manager. */}
              <DropdownMenuItem
                onSelect={() => router.push(active ? `/repos/${active.id}/settings` : '/repos')}
              >
                <Settings className="size-4 text-faint" />
                {active ? 'Repository settings…' : 'Manage repositories…'}
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => setAddOpen(true)}>
                <Plus className="size-4 text-faint" /> Add repository…
              </DropdownMenuItem>
            </>
          ) : (
            <p className="px-2 py-1.5 text-[11px] leading-snug text-muted-foreground">
              Ask an owner to add, index or change repositories.
            </p>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      {canManage ? <AddRepoDialog open={addOpen} onOpenChange={setAddOpen} /> : null}
      {indexFlow.dialog}
      <ReindexDialog
        repo={retryRepo}
        open={retryRepo !== null}
        onOpenChange={(o) => !o && setRetryRepo(null)}
        onConfirm={confirmRetry}
        pending={reindex.isPending}
      />
    </>
  );
}
