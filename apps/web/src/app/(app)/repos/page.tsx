'use client';

import { ConceptIcon } from '@/components/concept-icon';
import { EmptyState } from '@/components/empty-state';
import { AddRepoDialog } from '@/components/layout/add-repo-dialog';
import { DocumentTitle } from '@/components/layout/document-title';
import { PageHeader, PageShell } from '@/components/layout/page-header';
import { RelativeTime } from '@/components/relative-time';
import { BulkIndexDialog } from '@/components/repos/bulk-index-dialog';
import { BulkRepoSettingsDialog } from '@/components/repos/bulk-repo-settings-dialog';
import { IndexButton } from '@/components/repos/index-button';
import { needsFirstIndex, useIndexFlow } from '@/components/repos/index-repo-dialog';
import { ReindexDialog } from '@/components/repos/reindex-dialog';
import { RepoAvatar } from '@/components/repos/repo-avatar';
import {
  REPO_SORTS,
  type RepoSort,
  type RepoStage,
  STAGE_FILTERS,
  isRepoSort,
  repoOwner,
  repoStage,
  sortRepos,
} from '@/components/repos/repo-list';
import { RepoStatus, notIndexedHint, shortSha } from '@/components/repos/repo-status';
import { Button, buttonVariants } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { IconTooltip } from '@/components/ui/tooltip';
import {
  type InstallRequest,
  forgetInstallRequest,
  installNotice,
  pendingInstallRequest,
  rememberInstallRequest,
} from '@/lib/install-notice';
import { Can, usePermissions } from '@/lib/permissions';
import { useReindexRepo, useRepos, useSetReposEnabled } from '@/lib/queries/repos';
import type { Repo } from '@/lib/types';
import { cn } from '@/lib/utils';
import { Clock, Plus, Power, PowerOff, RotateCw, Search, Settings, X } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';

type StageFilter = RepoStage | 'all';

const SORT_KEY = 'tently:repos-sort';

export default function ReposPage() {
  const repos = useRepos().data ?? [];
  const [addOpen, setAddOpen] = useState(false);
  const [settingsFor, setSettingsFor] = useState<'all' | 'selection' | null>(null);
  const [indexOpen, setIndexOpen] = useState(false);
  const [filter, setFilter] = useState<StageFilter>('all');
  const [account, setAccount] = useState<string>('all');
  const [sort, setSort] = useState<RepoSort>('status');
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  // The last row (un)checked: a shift-click (un)checks the rows between.
  const anchor = useRef<string | null>(null);
  const setEnabled = useSetReposEnabled();
  const canManage = usePermissions().can('repos.manage');
  const router = useRouter();

  // An install request waiting for a GitHub owner's approval stays up as a
  // notice until repositories arrive (remembered per browser).
  const repoIds = useMemo(() => repos.map((r) => r.id), [repos]);
  const [installRequest, setInstallRequest] = useState<InstallRequest | null>(null);
  useEffect(() => {
    setInstallRequest(pendingInstallRequest(repoIds));
  }, [repoIds]);

  // Read after mount (no Suspense boundary, no hydration mismatch), then clean the URL.
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, with the repos there are then
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const notice = installNotice(params);
    if (!notice) return;
    if (params.get('install') === 'requested') {
      rememberInstallRequest(repoIds);
      setInstallRequest(pendingInstallRequest(repoIds));
    } else {
      const show = notice.tone === 'info' ? toast : toast[notice.tone];
      // A fixed id: shown once even when the effect runs twice (React dev).
      show(notice.title, { id: 'install-notice', description: notice.description });
    }
    router.replace('/repos');
  }, [router]);

  // The sort is remembered per browser (a convenience: storage may be off).
  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(SORT_KEY);
      if (isRepoSort(saved)) setSort(saved);
    } catch {}
  }, []);
  const changeSort = (next: RepoSort) => {
    setSort(next);
    try {
      window.localStorage.setItem(SORT_KEY, next);
    } catch {}
  };

  const stages = useMemo(() => new Map(repos.map((r) => [r.id, repoStage(r)])), [repos]);
  const counts = useMemo(() => {
    const c: Record<StageFilter, number> = {
      all: repos.length,
      active: 0,
      paused: 0,
      not_indexed: 0,
      attention: 0,
    };
    for (const stage of stages.values()) c[stage]++;
    return c;
  }, [repos, stages]);
  // The GitHub accounts the repos live under, when there's more than one.
  const owners = useMemo(() => {
    const byOwner = new Map<string, number>();
    for (const r of repos) byOwner.set(repoOwner(r), (byOwner.get(repoOwner(r)) ?? 0) + 1);
    return [...byOwner.entries()].sort(([a], [b]) =>
      a.localeCompare(b, undefined, { sensitivity: 'base' }),
    );
  }, [repos]);
  const accountShown = owners.some(([o]) => o === account) ? account : 'all';

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return sortRepos(
      repos.filter(
        (r) =>
          (filter === 'all' || stages.get(r.id) === filter) &&
          (accountShown === 'all' || repoOwner(r) === accountShown) &&
          (q === '' || r.fullName.toLowerCase().includes(q)),
      ),
      sort,
    );
  }, [repos, stages, filter, accountShown, query, sort]);
  const filtered = filter !== 'all' || accountShown !== 'all' || query.trim() !== '';

  // A selection only ever covers repos in view: what a filter hides drops out.
  useEffect(() => {
    setSelected((prev) => {
      const visible = new Set(shown.map((r) => r.id));
      const next = new Set([...prev].filter((id) => visible.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [shown]);
  const selectedRepos = shown.filter((r) => selected.has(r.id));
  const toIndex = selectedRepos.filter((r) => stages.get(r.id) === 'not_indexed');
  const toTurnOn = selectedRepos.filter((r) => !r.enabled && stages.get(r.id) !== 'not_indexed');
  const toTurnOff = selectedRepos.filter((r) => r.enabled);

  const select = (id: string, on: boolean, range: boolean) => {
    const from = range && anchor.current ? shown.findIndex((r) => r.id === anchor.current) : -1;
    const to = shown.findIndex((r) => r.id === id);
    const ids =
      from >= 0 && to >= 0
        ? shown.slice(Math.min(from, to), Math.max(from, to) + 1).map((r) => r.id)
        : [id];
    setSelected((prev) => {
      const next = new Set(prev);
      for (const x of ids) {
        if (on) next.add(x);
        else next.delete(x);
      }
      return next;
    });
    anchor.current = id;
  };
  const clearSelection = () => {
    setSelected(new Set());
    anchor.current = null;
  };
  const turn = (targets: Repo[], enabled: boolean) => {
    if (targets.length === 0) return;
    setEnabled.mutate(
      { repoIds: targets.map((r) => r.id), enabled },
      { onSuccess: clearSelection },
    );
  };
  const clearFilters = () => {
    setFilter('all');
    setAccount('all');
    setQuery('');
  };

  return (
    <PageShell>
      <DocumentTitle title="Repositories · Tently" />
      <PageHeader
        concept="repos"
        title="Repositories"
        description="Every repository the Tently app can see. Index the ones Tently should review and learn from. Turning one off pauses it."
        actions={
          repos.length > 0 ? (
            <Can I="repos.manage">
              <IconTooltip label="Settings for all repositories">
                <Button variant="outline" size="sm" onClick={() => setSettingsFor('all')}>
                  <Settings className="size-3.5" /> Settings
                </Button>
              </IconTooltip>
              <Button variant="primary" size="sm" onClick={() => setAddOpen(true)}>
                <Plus className="size-3.5" /> Add repository
              </Button>
            </Can>
          ) : undefined
        }
      />

      {installRequest ? (
        <div className="mb-4 flex items-start gap-2.5 rounded-lg border border-anchor/30 bg-anchor/[0.06] px-3 py-2.5 text-[13px]">
          <Clock aria-hidden className="mt-0.5 size-4 shrink-0 text-anchor" />
          <p className="min-w-0 flex-1 text-muted-foreground">
            <span className="font-medium text-foreground">Install requested</span>{' '}
            <RelativeTime iso={new Date(installRequest.at).toISOString()} />. An owner of that
            GitHub account needs to approve the Tently app; its repositories show up here once they
            do.
          </p>
          <IconTooltip label="Dismiss">
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Dismiss the install request notice"
              onClick={() => {
                forgetInstallRequest();
                setInstallRequest(null);
              }}
            >
              <X className="size-3.5" />
            </Button>
          </IconTooltip>
        </div>
      ) : null}

      {repos.length > 0 ? (
        <>
          <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
            <Tabs value={filter} onValueChange={(v) => setFilter(v as StageFilter)}>
              <TabsList className="flex-wrap">
                {STAGE_FILTERS.filter(
                  // "Needs attention" only when something does.
                  (f) => f.value !== 'attention' || counts.attention > 0 || filter === 'attention',
                ).map((f) => (
                  <TabsTrigger
                    key={f.value}
                    value={f.value}
                    className={cn(f.value === 'attention' && 'text-drift')}
                  >
                    {f.label} <span className="readout ml-1 text-faint">{counts[f.value]}</span>
                  </TabsTrigger>
                ))}
              </TabsList>
            </Tabs>
          </div>

          <div className="mb-3 flex flex-wrap items-center gap-2">
            <div className="relative min-w-[12rem] flex-1">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-faint" />
              <Input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search repositories"
                aria-label="Search repositories"
                className="h-8 pl-8 pr-8 text-[13px]"
              />
              {query ? (
                <button
                  type="button"
                  onClick={() => setQuery('')}
                  aria-label="Clear the search"
                  className="absolute right-1.5 top-1/2 flex size-5 -translate-y-1/2 items-center justify-center rounded text-faint hover:bg-surface-2 hover:text-foreground"
                >
                  <X className="size-3.5" />
                </button>
              ) : null}
            </div>
            {owners.length > 1 ? (
              <Select
                value={accountShown}
                onChange={setAccount}
                aria-label="Filter by GitHub account"
                prefix="Account:"
                className="h-8 text-[13px]"
                options={[
                  { value: 'all', label: 'All', description: `${repos.length} repositories` },
                  ...owners.map(([owner, n]) => ({
                    value: owner,
                    label: owner,
                    description: `${n} ${n === 1 ? 'repository' : 'repositories'}`,
                  })),
                ]}
              />
            ) : null}
            <Select
              value={sort}
              onChange={changeSort}
              aria-label="Sort repositories"
              prefix="Sort:"
              className="h-8 text-[13px]"
              options={REPO_SORTS}
            />
          </div>

          <div className="overflow-clip rounded-xl border border-border bg-surface">
            {canManage && shown.length > 0 ? (
              <SelectionBar
                shown={shown.length}
                total={repos.length}
                selected={selectedRepos.length}
                toIndex={toIndex.length}
                toTurnOn={toTurnOn.length}
                toTurnOff={toTurnOff.length}
                busy={setEnabled.isPending}
                onSelectAll={(on) => {
                  setSelected(on ? new Set(shown.map((r) => r.id)) : new Set());
                  anchor.current = null;
                }}
                onIndex={() => setIndexOpen(true)}
                onTurnOn={() => turn(toTurnOn, true)}
                onTurnOff={() => turn(toTurnOff, false)}
                onSettings={() => setSettingsFor('selection')}
                onClear={clearSelection}
              />
            ) : null}
            <div className="divide-y divide-border">
              {shown.map((r) => (
                <RepoManageRow
                  key={r.id}
                  repo={r}
                  selectable={canManage}
                  selected={selected.has(r.id)}
                  onSelect={(on, range) => select(r.id, on, range)}
                  onToggle={(on) => setEnabled.mutate({ repoIds: [r.id], enabled: on })}
                  toggling={setEnabled.isPending}
                />
              ))}
            </div>
            {shown.length === 0 ? (
              <div className="flex flex-col items-center gap-2 px-4 py-8 text-center">
                <p className="text-sm text-muted-foreground">No repositories match.</p>
                {filtered ? (
                  <Button variant="outline" size="sm" onClick={clearFilters}>
                    Clear filters
                  </Button>
                ) : null}
              </div>
            ) : null}
          </div>
        </>
      ) : (
        <EmptyState
          icon={<ConceptIcon concept="repos" className="size-7 text-current" />}
          title="No repositories connected"
          body="Connect a repository to start mining decisions and reviewing pull requests. Tently clones with a short-lived token and never stores your source."
          action={
            <Can I="repos.manage">
              <Button variant="primary" size="sm" onClick={() => setAddOpen(true)}>
                <Plus className="size-3.5" /> Add your first repository
              </Button>
            </Can>
          }
        />
      )}

      <AddRepoDialog open={addOpen} onOpenChange={setAddOpen} />
      <BulkIndexDialog
        repos={toIndex}
        open={indexOpen}
        onOpenChange={setIndexOpen}
        onIndexed={clearSelection}
      />
      <BulkRepoSettingsDialog
        repos={settingsFor === 'selection' ? selectedRepos : repos}
        selection={settingsFor === 'selection'}
        open={settingsFor !== null}
        onOpenChange={(open) => !open && setSettingsFor(null)}
      />
    </PageShell>
  );
}

/**
 * The list's header row, sticky while the list scrolls: the select-all box
 * (checked, or "some" when part of the list is) and what's in view; once
 * something is selected, what can be done to it — each action counting the
 * selected repos it applies to, and shown only when there are some.
 */
function SelectionBar({
  shown,
  total,
  selected,
  toIndex,
  toTurnOn,
  toTurnOff,
  busy,
  onSelectAll,
  onIndex,
  onTurnOn,
  onTurnOff,
  onSettings,
  onClear,
}: {
  shown: number;
  total: number;
  selected: number;
  toIndex: number;
  toTurnOn: number;
  toTurnOff: number;
  busy: boolean;
  onSelectAll: (on: boolean) => void;
  onIndex: () => void;
  onTurnOn: () => void;
  onTurnOff: () => void;
  onSettings: () => void;
  onClear: () => void;
}) {
  const all = selected > 0 && selected === shown;
  const plural = (n: number) => (n === 1 ? 'repository' : 'repositories');
  return (
    <div
      className={cn(
        'sticky top-0 z-10 flex min-h-12 flex-wrap items-center gap-x-3 gap-y-2 border-b border-border px-4 py-2',
        selected > 0 ? 'bg-surface-2' : 'bg-surface',
      )}
    >
      <Checkbox
        checked={all}
        indeterminate={selected > 0 && !all}
        onChange={() => onSelectAll(!all)}
        aria-label={all ? 'Clear the selection' : `Select all ${shown} shown`}
      />
      {selected === 0 ? (
        <>
          <span className="text-[12px] text-muted-foreground">
            {shown === total
              ? `${total} ${plural(total)}`
              : `${shown} of ${total} ${plural(total)}`}
          </span>
          <span className="ml-auto hidden text-[11px] text-faint md:inline">
            Select repositories to index, turn on or off, or change their settings together.
            Shift-click selects a range.
          </span>
        </>
      ) : (
        <>
          <span className="text-[13px] font-medium text-foreground">{selected} selected</span>
          {!all ? (
            <button
              type="button"
              onClick={() => onSelectAll(true)}
              className="text-[12px] text-anchor hover:underline"
            >
              Select all {shown}
            </button>
          ) : null}
          <div className="ml-auto flex flex-wrap items-center gap-1.5">
            {toIndex > 0 ? (
              <Button variant="primary" size="sm" onClick={onIndex}>
                <Plus className="size-3.5" /> Index {toIndex}
              </Button>
            ) : null}
            {toTurnOn > 0 ? (
              <Button variant="outline" size="sm" disabled={busy} onClick={onTurnOn}>
                <Power className="size-3.5" /> Turn on {toTurnOn}
              </Button>
            ) : null}
            {toTurnOff > 0 ? (
              <Button variant="outline" size="sm" disabled={busy} onClick={onTurnOff}>
                <PowerOff className="size-3.5" /> Turn off {toTurnOff}
              </Button>
            ) : null}
            <Button
              variant="ghost"
              size="sm"
              onClick={onSettings}
              aria-label={`Settings for the ${selected} selected`}
            >
              <Settings className="size-3.5" /> Settings
            </Button>
            <IconTooltip label="Clear the selection">
              <Button
                variant="ghost"
                size="icon-sm"
                onClick={onClear}
                aria-label="Clear the selection"
              >
                <X className="size-3.5" />
              </Button>
            </IconTooltip>
          </div>
        </>
      )}
    </div>
  );
}

function RepoManageRow({
  repo,
  selectable,
  selected,
  onSelect,
  onToggle,
  toggling,
}: {
  repo: Repo;
  selectable: boolean;
  selected: boolean;
  /** `range`: shift-clicked — (un)check the rows from the last one clicked. */
  onSelect: (selected: boolean, range: boolean) => void;
  onToggle: (enabled: boolean) => void;
  toggling: boolean;
}) {
  const reindexMutation = useReindexRepo();
  const pending = reindexMutation.isPending;
  const failed = repo.indexState === 'FAILED';
  // DISCONNECTED is also retryable: after reconnecting the App on GitHub, a retry
  // clears it; if still gone, the mutation re-marks it and toasts a reconnect hint.
  const retryable = failed || repo.indexState === 'DISCONNECTED';
  const notIndexed = repo.indexState === 'NOT_INDEXED';
  // Never indexed: its first index (review mode, PR budget) replaces the switch.
  const firstIndex = needsFirstIndex(repo);
  const reindexLabel = retryable ? 'Retry indexing' : notIndexed ? 'Index now' : 'Re-index';
  const [reindexOpen, setReindexOpen] = useState(false);
  const indexFlow = useIndexFlow();
  const starting = indexFlow.startingId === repo.id;

  const confirmReindex = (prMiningLimit: number) => {
    if (pending) return;
    reindexMutation.mutate(
      { id: repo.id, prMiningLimit },
      { onSuccess: () => setReindexOpen(false) },
    );
  };

  return (
    <div
      className={cn(
        'flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-center sm:gap-4',
        // Not indexed yet reads as off: nothing runs on it until it is.
        (!repo.enabled || firstIndex) && 'opacity-70',
      )}
    >
      {selectable ? (
        // A click (or Space) carries shiftKey; a change event doesn't.
        <Checkbox
          aria-label={`Select ${repo.fullName}`}
          checked={selected}
          readOnly
          onClick={(e) => onSelect(e.currentTarget.checked, e.shiftKey)}
        />
      ) : null}
      {/* The identity is the way into the repo; the buttons stay separate so a
          click on Re-index/Settings doesn't also navigate. */}
      <Link href={`/repos/${repo.id}`} className="group flex min-w-0 flex-1 items-center gap-3">
        <RepoAvatar fullName={repo.fullName} size={34} />
        <span className="min-w-0">
          <p
            className="truncate text-sm font-medium text-foreground group-hover:text-anchor"
            title={repo.fullName}
          >
            {repo.name}
          </p>
          <p className="mt-0.5 truncate text-xs text-faint">
            <span className="readout">{repo.fullName}</span>
            {repo.lastIndexedSha ? (
              <>
                {' · '}
                <span className="readout" title={repo.lastIndexedSha}>
                  {shortSha(repo.lastIndexedSha)}
                </span>
                {repo.indexState === 'READY' && repo.indexUpdatedAt ? (
                  <>
                    {' · indexed '}
                    <RelativeTime iso={repo.indexUpdatedAt} />
                  </>
                ) : null}
              </>
            ) : notIndexed && repo.enabled ? (
              <>
                {' · '}
                {notIndexedHint(repo.reviewTriggerMode)}
              </>
            ) : null}
          </p>
        </span>
      </Link>

      <div className="flex shrink-0 items-center gap-3 self-start sm:self-auto">
        {/* The shared status: off, failed, disconnected, … */}
        <RepoStatus repo={repo} className="text-xs" />
        <Can I="repos.manage">
          {repo.enabled &&
          !firstIndex &&
          (retryable || notIndexed || repo.indexState === 'READY') ? (
            <IconTooltip label={reindexLabel}>
              <Button
                variant={failed ? 'danger' : 'ghost'}
                size="icon-sm"
                disabled={pending}
                onClick={() => setReindexOpen(true)}
                aria-label={`${reindexLabel} ${repo.fullName}`}
              >
                <RotateCw className={pending ? 'size-3.5 animate-spin' : 'size-3.5'} />
              </Button>
            </IconTooltip>
          ) : null}
          <IconTooltip label="Settings">
            <Link
              href={`/repos/${repo.id}/settings`}
              aria-label={`Settings for ${repo.fullName}`}
              className={buttonVariants({ variant: 'ghost', size: 'icon-sm' })}
            >
              <Settings className="size-3.5" />
            </Link>
          </IconTooltip>
          {firstIndex ? (
            <IconTooltip
              label={
                repo.enabled
                  ? 'Index it now, with its review mode'
                  : 'Index it: choose how Tently reviews it'
              }
            >
              <IndexButton
                starting={starting}
                onClick={() => indexFlow.start({ repo })}
                aria-label={`Index ${repo.fullName}`}
              />
            </IconTooltip>
          ) : null}
          {/* The switch pauses and resumes an indexed repo; until it's indexed it
              stays off and can't be switched (one switched on before indexing
              was its own step can still be switched off). The span carries the
              tooltip: a disabled switch gets no pointer events, and the
              trigger's data-state would clobber the switch's own. */}
          <IconTooltip
            label={
              firstIndex && !repo.enabled
                ? 'Index it first to turn it on'
                : repo.enabled
                  ? 'Turn off: pause reviews (it keeps its index)'
                  : 'Turn on: resume reviews'
            }
          >
            <span
              className={cn('inline-flex', firstIndex && !repo.enabled && 'cursor-not-allowed')}
              // Focusable when the switch isn't, so the reason still shows.
              tabIndex={firstIndex && !repo.enabled ? 0 : undefined}
            >
              <Switch
                checked={repo.enabled}
                disabled={toggling || (firstIndex && !repo.enabled)}
                onCheckedChange={onToggle}
                className={firstIndex && !repo.enabled ? 'pointer-events-none' : undefined}
                aria-label={repo.enabled ? `Turn ${repo.fullName} off` : `Turn ${repo.fullName} on`}
              />
            </span>
          </IconTooltip>
        </Can>
      </div>

      {indexFlow.dialog}
      <ReindexDialog
        repo={repo}
        open={reindexOpen}
        onOpenChange={setReindexOpen}
        onConfirm={confirmReindex}
        pending={pending}
      />
    </div>
  );
}
