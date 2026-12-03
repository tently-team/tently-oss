'use client';

import { IndexButton } from '@/components/repos/index-button';
import { needsFirstIndex, useIndexFlow } from '@/components/repos/index-repo-dialog';
import { RepoAvatar } from '@/components/repos/repo-avatar';
import { RepoStatus, repoStatus } from '@/components/repos/repo-status';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import type { GithubInstallation, GithubRepo } from '@/lib/api';
import { usePermissions } from '@/lib/permissions';
import { useGithubAccess, useGithubAppInfo } from '@/lib/queries/github';
import { useDataMode } from '@/lib/queries/mode';
import { useRepos } from '@/lib/queries/repos';
import type { Repo } from '@/lib/types';
import { ExternalLink, Github, Info, Loader2, Lock, RefreshCw } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';

/**
 * Controlled dialog listing the repos the Tently GitHub App can see
 * (`GET /v1/github/repos`), each with where it stands in Tently: indexed,
 * indexing, or an Index button. Indexing is its own step — `IndexRepoDialog`
 * asks for the review mode and PR budget first (adding the repo to Tently if it
 * isn't yet). Repos granted on GitHub come in off and not indexed, so nothing is
 * indexed behind the owner's back.
 *
 * More repos are granted on GitHub, in a tab of its own: each account the App is
 * installed on links straight to its installation's settings page, and "Install
 * on another account" to GitHub's install page. A new tab because GitHub only
 * sends someone back from an installation's settings page when they save a
 * change (and the App redirects on update) — looking, or changing nothing,
 * would strand this tab there. This one stays put: the list refetches when the
 * tab is back in focus, and the repos granted meanwhile show as new. A first
 * install (no installation yet) opens in this tab instead: GitHub's setup
 * callback lands it on /onboarding, so there's no second tab to come back to.
 * Demo sessions can't list installations, so they get a sign-in hint instead.
 *
 * Owners only add and index; anyone else sees where each repo stands and is
 * told to ask an owner.
 */
export function AddRepoDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const mode = useDataMode();
  const accessQuery = useGithubAccess(open);
  const appInfo = useGithubAppInfo(open);
  const known = useRepos().data;
  const canManage = usePermissions().can('repos.manage');
  const indexFlow = useIndexFlow({ openRepo: true });
  // The repos listed when GitHub was opened from here — the ones granted there
  // since are new. Null until then (and again each time the dialog closes).
  const [before, setBefore] = useState<Set<number> | null>(null);
  useEffect(() => {
    if (!open) setBefore(null);
  }, [open]);
  // The workspace's repos by name, to show where each GitHub repo stands.
  const byName = useMemo(
    () => new Map((known ?? []).map((r) => [r.fullName.toLowerCase(), r])),
    [known],
  );

  const repos = accessQuery.data?.repos;
  const installations = accessQuery.data?.installations ?? [];
  const installUrl = appInfo.data?.installUrl ?? null;
  const error =
    mode === 'demo'
      ? 'Sign in with GitHub to connect repositories.'
      : accessQuery.isError
        ? accessQuery.error.message
        : null;
  const loading = mode === 'live' && accessQuery.isPending;
  const isEmpty = !loading && !error && (!repos || repos.length === 0);
  const newCount = before ? (repos ?? []).filter((r) => !before.has(r.githubRepoId)).length : 0;

  const toGithub = () => {
    setBefore((prev) => prev ?? new Set((repos ?? []).map((r) => r.githubRepoId)));
  };

  // Hand over to the index flow: this one closes, so it never stacks with the
  // index dialog (a repo already on is indexed straight away).
  const onIndex = (gh: GithubRepo, repo: Repo | undefined) => {
    onOpenChange(false);
    indexFlow.start(repo ? { repo } : { gh });
  };

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="max-w-md" onOpenAutoFocus={(e) => e.preventDefault()}>
          <DialogHeader>
            <DialogTitle>Add a repository</DialogTitle>
            <DialogDescription>
              Repositories the Tently GitHub App can see. Index one to mine its decisions and review
              its pull requests.
            </DialogDescription>
          </DialogHeader>

          {before ? (
            <div className="flex items-start gap-2.5 rounded-md border border-anchor/30 bg-anchor/[0.06] px-3 py-2.5 text-[12px] leading-relaxed text-foreground">
              <ExternalLink aria-hidden className="mt-0.5 size-3.5 shrink-0 text-anchor" />
              {/* A live region: read out when the repos granted on GitHub arrive. */}
              <output className="min-w-0 flex-1">
                {newCount > 0
                  ? `${newCount} new ${newCount === 1 ? 'repository' : 'repositories'} from GitHub — index ${newCount === 1 ? 'it' : 'them'} below.`
                  : 'GitHub opened in a new tab. Pick your repositories there and save, then come back to this tab — they show up here, ready to index.'}
              </output>
              <Button
                variant="ghost"
                size="sm"
                className="-my-1 h-6 shrink-0 px-2 text-[12px]"
                disabled={accessQuery.isFetching}
                onClick={() => void accessQuery.refetch()}
                aria-label="Refresh the repositories from GitHub"
              >
                <RefreshCw className={accessQuery.isFetching ? 'animate-spin' : undefined} />
                Refresh
              </Button>
            </div>
          ) : null}

          <div className="mt-1 max-h-[300px] overflow-y-auto">
            {loading ? (
              <div className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
                <Loader2 className="size-4 animate-spin" /> Loading repositories…
              </div>
            ) : error ? (
              <p className="py-6 text-sm text-muted-foreground">{error}</p>
            ) : repos && repos.length > 0 ? (
              <ul className="space-y-0.5">
                {repos.map((r) => {
                  const repo = byName.get(r.fullName.toLowerCase());
                  const isNew = before !== null && !before.has(r.githubRepoId);
                  return (
                    <li
                      key={r.githubRepoId}
                      className="flex items-center justify-between gap-3 rounded-md px-2 py-1.5 hover:bg-surface-2"
                    >
                      <span className="flex min-w-0 items-center gap-2.5">
                        <RepoAvatar fullName={r.fullName} size={22} />
                        <span className="truncate text-sm text-foreground">{r.fullName}</span>
                        {isNew ? (
                          <span className="shrink-0 rounded-full bg-anchor/10 px-1.5 py-px text-[10px] font-medium text-anchor">
                            New
                          </span>
                        ) : null}
                      </span>
                      {repo && !needsFirstIndex(repo) ? (
                        ['pending', 'indexing'].includes(repoStatus(repo).key) ? (
                          <span className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
                            <Loader2 className="size-3.5 animate-spin" /> Indexing
                          </span>
                        ) : (
                          // Where it stands — ready, off, paused, failed, disconnected —
                          // never a green "Indexed" for one that isn't working.
                          <RepoStatus repo={repo} className="shrink-0 text-xs" />
                        )
                      ) : r.claimedElsewhere ? (
                        <span
                          className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground"
                          title="This repository is already connected to another Tently workspace."
                        >
                          <Lock className="size-3.5" /> Connected elsewhere
                        </span>
                      ) : canManage ? (
                        <IndexButton
                          onClick={() => onIndex(r, repo)}
                          aria-label={`Index ${r.fullName}`}
                        />
                      ) : (
                        <span className="shrink-0 text-xs text-faint">Not indexed</span>
                      )}
                    </li>
                  );
                })}
              </ul>
            ) : (
              <div className="flex flex-col items-center gap-3 py-8 text-center">
                <Github className="size-7 text-faint" />
                <p className="text-sm text-muted-foreground">
                  The Tently App isn’t installed on any repositories yet.
                </p>
              </div>
            )}
          </div>

          {!canManage && mode === 'live' ? (
            <p className="mt-1 flex items-start gap-1.5 border-t border-border pt-3 text-[12px] leading-snug text-muted-foreground">
              <Info aria-hidden className="mt-px size-3.5 shrink-0" />
              Only owners can add or index repositories, or choose which ones the app can see on
              GitHub. Ask an owner of this workspace.
            </p>
          ) : installUrl || installations.length > 0 ? (
            <div className="mt-1 space-y-2 border-t border-border pt-3">
              {installations.length > 0 ? (
                <>
                  <p className="text-[12px] text-muted-foreground">
                    Missing one? Choose which repositories Tently can see on GitHub:
                  </p>
                  <ul className="space-y-0.5">
                    {installations.map((i) => (
                      <InstallationRow
                        key={i.id}
                        installation={i}
                        repoCount={(repos ?? []).filter((r) => r.installationId === i.id).length}
                        onOpen={toGithub}
                      />
                    ))}
                  </ul>
                </>
              ) : null}
              {installUrl ? (
                <Button
                  asChild
                  variant={isEmpty && installations.length === 0 ? 'primary' : 'outline'}
                  size="sm"
                  className="w-full"
                >
                  {installations.length === 0 ? (
                    // A first install: this tab goes to GitHub and comes back on
                    // /onboarding (the setup callback), so nothing is split in two.
                    <a href={installUrl}>
                      <Github className="size-3.5" />
                      Install the Tently app on GitHub
                    </a>
                  ) : (
                    <a
                      href={installUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      onClick={toGithub}
                    >
                      <Github className="size-3.5" />
                      Install on another account
                      <ExternalLink className="size-3 text-faint" />
                    </a>
                  )}
                </Button>
              ) : null}
              {/* GitHub only lets organization owners install an App on org
                repos, or change which repos it sees; anyone else can only send
                the owner an install request. */}
              <p className="flex items-start justify-center gap-1.5 rounded-md bg-surface-2 px-2.5 py-1.5 text-[11px] leading-snug text-muted-foreground">
                <Info aria-hidden className="mt-px size-3 shrink-0" />
                <span>
                  Only an organization’s owners can install the App there or change its
                  repositories. Not an owner? GitHub lets you request it for them to approve.
                </span>
              </p>
            </div>
          ) : null}
        </DialogContent>
      </Dialog>
      {indexFlow.dialog}
    </>
  );
}

/** An account the App is installed on, linking to where its repositories are picked. */
function InstallationRow({
  installation,
  repoCount,
  onOpen,
}: {
  installation: GithubInstallation;
  /** Its repos in the list above. */
  repoCount: number;
  onOpen: () => void;
}) {
  const all = installation.repositorySelection === 'all';
  const account = installation.accountType === 'Organization' ? 'Organization' : 'Personal';
  const label = all ? 'Manage' : 'Choose repositories';
  return (
    <li className="flex items-center justify-between gap-3 rounded-md px-2 py-1">
      <span className="flex min-w-0 items-center gap-2.5">
        <RepoAvatar fullName={installation.login} size={22} />
        <span className="min-w-0">
          <span className="block truncate text-sm text-foreground">{installation.login}</span>
          <span className="block text-[11px] text-faint">
            {account} ·{' '}
            {all
              ? 'All repositories'
              : `${repoCount} ${repoCount === 1 ? 'repository' : 'repositories'} selected`}
          </span>
        </span>
      </span>
      <Button asChild variant="default" size="sm" className="shrink-0">
        <a
          href={installation.settingsUrl}
          target="_blank"
          rel="noopener noreferrer"
          onClick={onOpen}
          aria-label={`${label} for ${installation.login} on GitHub (opens in a new tab)`}
        >
          {label}
          <ExternalLink className="size-3 text-faint" />
        </a>
      </Button>
    </li>
  );
}
