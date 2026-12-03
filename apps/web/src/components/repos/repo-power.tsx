'use client';

import { RelativeTime } from '@/components/relative-time';
import { needsFirstIndex, useIndexFlow } from '@/components/repos/index-repo-dialog';
import { ReindexDialog } from '@/components/repos/reindex-dialog';
import { RepoStatus, repoStatus } from '@/components/repos/repo-status';
import { SettingSwitchRow, SettingsCard } from '@/components/settings/settings-ui';
import { Button, buttonVariants } from '@/components/ui/button';
import { usePermissions } from '@/lib/permissions';
import { useGithubAccess, useGithubAppInfo } from '@/lib/queries/github';
import { useDataMode } from '@/lib/queries/mode';
import { useReindexRepo, useSetReposEnabled } from '@/lib/queries/repos';
import type { Repo } from '@/lib/types';
import { cn } from '@/lib/utils';
import {
  AlertTriangle,
  ExternalLink,
  Loader2,
  Plug,
  Plus,
  Power,
  PowerOff,
  RotateCw,
} from 'lucide-react';
import { useState } from 'react';

/**
 * Where an owner reconnects a repository Tently lost on GitHub: the settings
 * page of the installation it came through (`GET /v1/github/repos`), else the
 * App's install page. Only looked up while `wanted` (a disconnected repo).
 */
export function useReconnectUrl(repo: Repo, wanted: boolean): string | null {
  const mode = useDataMode();
  const access = useGithubAccess(wanted);
  const app = useGithubAppInfo(wanted);
  if (!wanted || mode !== 'live') return null;
  const installation = access.data?.installations.find((i) => i.id === repo.installationId);
  return installation?.settingsUrl ?? app.data?.installUrl ?? null;
}

/**
 * Indexing one repository from its own pages: its first index (review mode, PR
 * budget — `useIndexFlow`) when it was never indexed, else a re-index or retry
 * (`ReindexDialog`). Render `dialogs` once beside the controls.
 */
export function useRepoIndexAction(repo: Repo) {
  const indexFlow = useIndexFlow();
  const reindex = useReindexRepo();
  const [open, setOpen] = useState(false);
  const firstIndex = needsFirstIndex(repo);
  return {
    firstIndex,
    pending: reindex.isPending || indexFlow.startingId === repo.id,
    start: () => (firstIndex ? indexFlow.start({ repo }) : setOpen(true)),
    dialogs: (
      <>
        {indexFlow.dialog}
        <ReindexDialog
          repo={repo}
          open={open}
          onOpenChange={setOpen}
          pending={reindex.isPending}
          onConfirm={(prMiningLimit) =>
            reindex.mutate({ id: repo.id, prMiningLimit }, { onSuccess: () => setOpen(false) })
          }
        />
      </>
    ),
  };
}

/**
 * Turning one repository on or off from its own pages, and indexing one never
 * indexed — the Repositories list's switch and Index button, one repo at a
 * time. Render `dialogs` once beside the controls.
 */
function useRepoPower(repo: Repo) {
  const canManage = usePermissions().can('repos.manage');
  const setEnabled = useSetReposEnabled();
  const indexing = useRepoIndexAction(repo);
  return {
    canManage,
    firstIndex: indexing.firstIndex,
    toggling: setEnabled.isPending,
    starting: indexing.pending,
    turn: (enabled: boolean) => setEnabled.mutate({ repoIds: [repo.id], enabled }),
    index: indexing.start,
    dialogs: indexing.dialogs,
  };
}

/** A PENDING index queued longer than this says how long it has waited. */
const LONG_PENDING_MS = 10 * 60_000;

/**
 * Why a PENDING index hasn't started: GitHub's rate limit ran out ("resumes
 * 3:40 PM"), or it's been queued a while ("queued 25m ago — indexes run a few
 * at a time"). Nothing for a fresh or non-pending one.
 */
export function DeferredNote({ repo, className }: { repo: Repo; className?: string }) {
  if (repo.indexState !== 'PENDING') return null;
  if (repo.indexDeferredUntil) {
    return (
      <span className={cn('text-xs text-muted-foreground', className)}>
        GitHub’s rate limit ran out — the index resumes{' '}
        <time dateTime={repo.indexDeferredUntil}>
          {new Date(repo.indexDeferredUntil).toLocaleTimeString(undefined, {
            hour: 'numeric',
            minute: '2-digit',
          })}
        </time>
        .
      </span>
    );
  }
  const since = repo.indexUpdatedAt ? new Date(repo.indexUpdatedAt).getTime() : null;
  if (since === null || Date.now() - since < LONG_PENDING_MS) return null;
  return (
    <span className={cn('text-xs text-muted-foreground', className)}>
      Queued <RelativeTime iso={repo.indexUpdatedAt as string} /> — indexes run a few at a time.
    </span>
  );
}

/**
 * Repository settings → Status: where the repository stands (the shared
 * status — on and reviewing, off, failed, disconnected, not indexed) with the reason when something's wrong, and the owner's way
 * forward: the on/off switch for an indexed repository, Index for one never
 * indexed, Retry for a failed index.
 */
export function RepoPowerCard({ repo }: { repo: Repo }) {
  const power = useRepoPower(repo);
  const status = repoStatus(repo);
  // A re-index of an off repo is refused: it's turned on first (the switch below).
  const broken =
    (status.key === 'failed' || status.key === 'disconnected') &&
    (repo.enabled || power.firstIndex);
  const reconnectUrl = useReconnectUrl(repo, status.key === 'disconnected' && power.canManage);
  return (
    <SettingsCard concept="power" title="Status">
      <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3 px-5 py-4">
        <div className="min-w-0">
          <RepoStatus repo={repo} className="text-[13px] font-medium" />
          <p className="mt-0.5 text-[12px] text-muted-foreground">
            {(status.key === 'failed' || status.key === 'disconnected') && repo.indexError
              ? repo.indexError
              : status.hint}
          </p>
          <DeferredNote repo={repo} className="mt-0.5 block" />
        </div>
        {power.canManage ? (
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {status.key === 'disconnected' && reconnectUrl ? (
              <a
                href={reconnectUrl}
                target="_blank"
                rel="noopener noreferrer"
                className={buttonVariants({ variant: 'outline', size: 'sm' })}
              >
                <Plug className="size-3.5" /> Reconnect on GitHub
                <ExternalLink className="size-3 text-faint" />
              </a>
            ) : null}
            {broken || (power.firstIndex && !repo.enabled) ? (
              <Button
                variant={broken ? 'outline' : 'primary'}
                size="sm"
                disabled={power.starting}
                onClick={power.index}
              >
                {power.starting ? (
                  <Loader2 className="size-3.5 animate-spin" />
                ) : broken ? (
                  <RotateCw className="size-3.5" />
                ) : (
                  <Plus className="size-3.5" />
                )}
                {broken ? 'Retry' : 'Index'}
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
      {power.firstIndex && !repo.enabled ? null : (
        <SettingSwitchRow
          concept="power"
          title={repo.enabled ? 'On' : 'Off'}
          hint={
            !power.canManage
              ? 'Only owners can turn a repository on or off.'
              : repo.enabled
                ? 'Turning it off pauses everything; the repository keeps its decisions and its index.'
                : 'Paused: nothing is reviewed, answered or mined. Its decisions and index are kept — turn it on to resume.'
          }
          checked={repo.enabled}
          onChange={power.turn}
          disabled={!power.canManage || power.toggling}
          ariaLabel={repo.enabled ? `Turn ${repo.fullName} off` : `Turn ${repo.fullName} on`}
        />
      )}
      {power.dialogs}
    </SettingsCard>
  );
}

/**
 * The strip across every page of a repository Tently isn't working on — off,
 * never indexed, its index failed, or its GitHub access lost — so it's noticed wherever you land, with the reason and the way
 * back for an owner (anyone else is told to ask one).
 */
export function RepoOffBanner({ repo }: { repo: Repo }) {
  const power = useRepoPower(repo);
  const status = repoStatus(repo);
  const reconnectUrl = useReconnectUrl(repo, status.key === 'disconnected' && power.canManage);
  const problem = status.key === 'failed' || status.key === 'disconnected';
  if (!problem && status.key !== 'off' && status.key !== 'not_indexed') return null;

  const copy: Record<typeof status.key, { title: string; body: string; ask: string }> = {
    not_indexed: {
      title: 'This repository isn’t indexed yet',
      body: 'Nothing is reviewed or mined until it’s indexed.',
      ask: 'Ask an owner to index it.',
    },
    off: {
      title: 'Tently is off for this repository',
      body: 'Nothing is reviewed, answered or mined. Its decisions and index are kept.',
      ask: 'Ask an owner to turn it on.',
    },
    failed: {
      title: 'Indexing failed',
      body: repo.indexError ?? 'Its last index failed.',
      ask: 'Ask an owner to retry it.',
    },
    disconnected: {
      title: 'Tently lost access to this repository on GitHub',
      body: 'Reconnect the Tently app to it on GitHub, then retry. Until then nothing is reviewed or mined.',
      ask: 'Ask an owner to reconnect the Tently app on GitHub.',
    },
    // Not shown (returned above).
    indexing: { title: '', body: '', ask: '' },
    pending: { title: '', body: '', ask: '' },
    ready: { title: '', body: '', ask: '' },
  };
  const { title, body, ask } = copy[status.key];
  const Icon = problem ? AlertTriangle : PowerOff;

  return (
    <div
      className={cn(
        'border-b',
        status.key === 'failed'
          ? 'border-critical/25 bg-critical/[0.06]'
          : 'border-drift/25 bg-drift/[0.07]',
      )}
    >
      <div className="mx-auto flex w-full max-w-[960px] flex-wrap items-center justify-between gap-3 px-4 py-2.5 md:px-6">
        <p className="flex min-w-0 items-start gap-2 text-[13px] text-foreground">
          <Icon
            aria-hidden
            className={cn(
              'mt-0.5 size-4 shrink-0',
              status.key === 'failed' ? 'text-critical' : 'text-drift',
            )}
          />
          <span className="min-w-0">
            <span className="font-medium">{title}.</span>{' '}
            <span className="text-muted-foreground">{body}</span>
            {power.canManage ? null : <span className="text-muted-foreground"> {ask}</span>}
          </span>
        </p>
        {power.canManage ? (
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {status.key === 'off' ||
            (status.key === 'disconnected' && !repo.enabled && !power.firstIndex) ? (
              // An off repo is turned on first (a re-index of it is refused);
              // a disconnected one is reconnected on GitHub too.
              <>
                {status.key === 'disconnected' && reconnectUrl ? (
                  <a
                    href={reconnectUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={buttonVariants({ variant: 'outline', size: 'sm' })}
                  >
                    <Plug className="size-3.5" /> Reconnect on GitHub
                  </a>
                ) : null}
                <Button
                  variant="primary"
                  size="sm"
                  disabled={power.toggling}
                  onClick={() => power.turn(true)}
                >
                  <Power className="size-3.5" /> Turn on
                </Button>
              </>
            ) : (
              <>
                {status.key === 'disconnected' && reconnectUrl ? (
                  <a
                    href={reconnectUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={buttonVariants({ variant: 'primary', size: 'sm' })}
                  >
                    <Plug className="size-3.5" /> Reconnect on GitHub
                  </a>
                ) : null}
                <Button
                  variant={status.key === 'not_indexed' ? 'primary' : 'outline'}
                  size="sm"
                  disabled={power.starting}
                  onClick={power.index}
                >
                  {power.starting ? (
                    <Loader2 className="size-3.5 animate-spin" />
                  ) : status.key === 'not_indexed' ? (
                    <Plus className="size-3.5" />
                  ) : (
                    <RotateCw className="size-3.5" />
                  )}
                  {status.key === 'not_indexed' ? 'Index' : 'Retry'}
                </Button>
              </>
            )}
          </div>
        ) : null}
      </div>
      {power.dialogs}
    </div>
  );
}

/** "Indexed 3 days ago" for a READY repo; nothing otherwise. */
export function LastIndexed({ repo, className }: { repo: Repo; className?: string }) {
  if (repo.indexState !== 'READY' || !repo.indexUpdatedAt) return null;
  return (
    <span className={className}>
      Indexed <RelativeTime iso={repo.indexUpdatedAt} />
    </span>
  );
}
