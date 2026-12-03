'use client';

import { EmptyState } from '@/components/empty-state';
import { DocumentTitle } from '@/components/layout/document-title';
import { PageHeader, PageShell } from '@/components/layout/page-header';
import { RepoAvatar } from '@/components/repos/repo-avatar';
import { ReviewModeChoice } from '@/components/repos/review-mode-choice';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { ApiError, type OnboardingSync } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { useOnboardingSync, useStartOnboarding } from '@/lib/queries/onboarding';
import { useSwitchWorkspace, useWorkspaces } from '@/lib/queries/workspaces';
import type { ReviewTriggerMode } from '@/lib/types';
import { AlertTriangle, RotateCw, Search } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useState } from 'react';

/** The page's address: which installation, and the review mode picked before installing. */
function readParams(): { installationId: number | null; state: string | null } {
  const params = new URLSearchParams(window.location.search);
  const id = Number(params.get('installation_id'));
  return {
    installationId: Number.isSafeInteger(id) && id > 0 ? id : null,
    state: params.get('state'),
  };
}

/**
 * After installing the GitHub app: the installation's repos are in, all new ones
 * off. The owner picks which to index and how Tently reviews them — nothing is
 * reviewed or indexed before that. Every picked repo is indexed, whatever the
 * review mode (it only says when Tently reviews). "Decide later" leaves
 * everything off.
 */
export default function OnboardingPage() {
  const router = useRouter();
  // Read after mount (no Suspense boundary, no hydration mismatch).
  const [params, setParams] = useState<ReturnType<typeof readParams> | null>(null);
  useEffect(() => {
    const read = readParams();
    if (read.installationId === null) router.replace('/repos');
    else setParams(read);
  }, [router]);
  const sync = useOnboardingSync(params?.installationId ?? null, params?.state ?? null);

  return (
    <PageShell>
      <DocumentTitle title="Choose repositories · Tently" />
      <PageHeader
        concept="repos"
        title="Choose what Tently reviews"
        description="The Tently app can see these repositories now. Pick the ones Tently should index, review and learn from — the rest stay off and not indexed, and you can index any of them later."
      />
      {sync.isError ? (
        <SyncError error={sync.error} onRetry={() => void sync.refetch()} />
      ) : sync.data ? (
        <Picker data={sync.data} />
      ) : (
        <div className="space-y-4">
          <Skeleton className="h-72 w-full rounded-xl" />
          <Skeleton className="h-56 w-full rounded-xl" />
        </div>
      )}
    </PageShell>
  );
}

function SyncError({ error, onRetry }: { error: Error; onRetry: () => void }) {
  const refused = error instanceof ApiError && error.status === 403;
  return (
    <EmptyState
      icon={<AlertTriangle className="size-7" />}
      title={refused ? 'No repositories you can connect' : 'Couldn’t read the installation'}
      body={
        refused
          ? `${error.message} Connect repositories you can push to, or ask a workspace owner with access to install the app.`
          : error.message
      }
      action={
        <div className="flex gap-2">
          {refused ? null : (
            <Button variant="primary" size="sm" onClick={onRetry}>
              <RotateCw className="size-3.5" /> Try again
            </Button>
          )}
          <Button asChild variant="outline" size="sm">
            <Link href="/repos">Go to repositories</Link>
          </Button>
        </div>
      }
    />
  );
}

/**
 * Which workspace the repositories go into, changeable right here: switching
 * reloads this page in the other workspace (the installation is the same), so
 * nothing is lost — the top bar's switcher would leave for Overview.
 */
function WorkspaceTarget() {
  const session = useAuth().session;
  const owned = (useWorkspaces().data ?? []).filter((w) => w.role === 'owner');
  const switchTo = useSwitchWorkspace({ stay: true });
  if (!session) return null;
  if (owned.length < 2) {
    return (
      <>
        Into the <span className="font-medium text-foreground">{session.orgName}</span> workspace ·{' '}
      </>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5">
      Into
      <Select
        aria-label="Workspace to add the repositories to"
        value={session.orgId}
        onChange={(id) => {
          if (id !== session.orgId) switchTo.mutate(id);
        }}
        options={owned.map((w) => ({ value: w.id, label: w.name }))}
        disabled={switchTo.isPending}
        className="h-7 max-w-[200px] text-[13px]"
      />
      ·{' '}
    </span>
  );
}

function Picker({ data }: { data: OnboardingSync }) {
  const router = useRouter();
  const start = useStartOnboarding();
  const offRepos = useMemo(() => data.repos.filter((r) => !r.enabled), [data.repos]);
  const alreadyOn = data.repos.length - offRepos.length;
  const [selected, setSelected] = useState<Set<string>>(
    () => new Set(offRepos.filter((r) => r.isNew).map((r) => r.id)),
  );
  const [mode, setMode] = useState<ReviewTriggerMode>(data.suggestion.reviewTriggerMode);
  const [newRepoEnabled, setNewRepoEnabled] = useState(data.newRepoEnabled);
  const [query, setQuery] = useState('');

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q === '' ? offRepos : offRepos.filter((r) => r.fullName.toLowerCase().includes(q));
  }, [offRepos, query]);
  const allShownSelected = shown.length > 0 && shown.every((r) => selected.has(r.id));
  const toggle = (id: string, on: boolean) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  const selectShown = (on: boolean) =>
    setSelected((prev) => {
      const next = new Set(prev);
      for (const r of shown) {
        if (on) next.add(r.id);
        else next.delete(r.id);
      }
      return next;
    });

  const plural = (n: number) => (n === 1 ? 'repository' : 'repositories');

  const submit = () =>
    start.mutate(
      {
        installationId: data.installationId,
        // In the list's order: the order they're indexed in.
        repoIds: offRepos.filter((r) => selected.has(r.id)).map((r) => r.id),
        reviewTriggerMode: mode,
        newRepoEnabled,
      },
      { onSuccess: () => router.replace('/repos') },
    );

  return (
    <div className="space-y-6">
      <section className="overflow-hidden rounded-xl border border-border bg-surface">
        <header className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-4">
          <div>
            <h2 className="text-sm font-semibold text-foreground">Repositories</h2>
            <p className="mt-0.5 text-[13px] text-muted-foreground">
              <WorkspaceTarget />
              {selected.size} of {offRepos.length} selected
              {alreadyOn > 0 ? ` · ${alreadyOn} already on` : ''}
              {data.inaccessible > 0
                ? ` · ${data.inaccessible} left out (you can't push to them)`
                : ''}
              {(data.claimedElsewhere ?? 0) > 0 && offRepos.length > 0
                ? ` · ${data.claimedElsewhere} in another workspace`
                : ''}
            </p>
          </div>
          {offRepos.length > 8 ? (
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-faint" />
              <Input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search repositories"
                aria-label="Search repositories"
                className="h-8 w-56 pl-8 text-[13px]"
              />
            </div>
          ) : null}
        </header>
        {offRepos.length === 0 ? (
          <p className="px-5 py-8 text-center text-sm text-muted-foreground">
            {data.repos.length > 0
              ? 'Every repository this installation covers is already on.'
              : (data.claimedElsewhere ?? 0) > 0
                ? `${data.claimedElsewhere} ${plural(data.claimedElsewhere ?? 0)} on this installation ${(data.claimedElsewhere ?? 0) === 1 ? 'is' : 'are'} already connected to another workspace, and stay there. Switch to that workspace to manage ${(data.claimedElsewhere ?? 0) === 1 ? 'it' : 'them'}.`
                : 'This installation doesn’t give the app access to any repository you can push to yet.'}
          </p>
        ) : (
          <div className="max-h-[420px] divide-y divide-border overflow-y-auto">
            <label className="flex cursor-pointer items-center gap-3 bg-surface-2/50 px-5 py-2 text-xs text-muted-foreground">
              <input
                type="checkbox"
                className="size-3.5 accent-[var(--color-anchor)]"
                checked={allShownSelected}
                onChange={(e) => selectShown(e.target.checked)}
              />
              Select all {shown.length} shown
            </label>
            {shown.map((r) => (
              <label key={r.id} className="flex cursor-pointer items-center gap-3 px-5 py-2.5">
                <input
                  type="checkbox"
                  aria-label={`Index ${r.fullName}`}
                  className="size-3.5 shrink-0 accent-[var(--color-anchor)]"
                  checked={selected.has(r.id)}
                  onChange={(e) => toggle(r.id, e.target.checked)}
                />
                <RepoAvatar fullName={r.fullName} size={26} />
                <span className="min-w-0 flex-1 truncate text-[13px] text-foreground">
                  <span className="readout">{r.fullName}</span>
                </span>
                {r.isNew ? (
                  <span className="rounded border border-anchor/30 px-1.5 py-px text-[11px] text-anchor">
                    New
                  </span>
                ) : null}
              </label>
            ))}
            {shown.length === 0 ? (
              <p className="px-5 py-6 text-center text-sm text-muted-foreground">
                No repositories match.
              </p>
            ) : null}
          </div>
        )}
      </section>

      <section className="overflow-hidden rounded-xl border border-border bg-surface">
        <header className="border-b border-border px-5 py-4">
          <h2 className="text-sm font-semibold text-foreground">How Tently reviews them</h2>
          <p className="mt-0.5 text-[13px] text-muted-foreground">
            You can change this per repository, or for all of them, any time.
          </p>
        </header>
        <div className="space-y-4 px-5 py-4">
          <ReviewModeChoice value={mode} onChange={setMode} />
          <p className="text-[12px] text-muted-foreground">
            Each repository is indexed now, a few at a time.
            {mode === 'manual' ? ' It’s reviewed only when someone comments @tently review.' : ''}
          </p>
          <div className="flex items-start gap-2.5 text-[13px] text-foreground">
            <Switch
              checked={newRepoEnabled}
              onCheckedChange={setNewRepoEnabled}
              aria-label="Turn on repositories granted on GitHub later"
              className="mt-px"
            />
            <span>
              Turn on repositories you give the app access to later
              <span className="block text-[12px] text-muted-foreground">
                On: with an automatic review mode each is indexed right away. Off: they wait on the
                Repositories page, not indexed, until an owner indexes them.
              </span>
            </span>
          </div>
        </div>
      </section>

      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button
          variant="ghost"
          size="sm"
          disabled={start.isPending}
          onClick={() => router.replace('/repos')}
        >
          Decide later
        </Button>
        <Button variant="primary" size="sm" disabled={start.isPending} onClick={submit}>
          {start.isPending
            ? 'Starting…'
            : selected.size === 0
              ? 'Continue without indexing any'
              : `Index ${selected.size} ${plural(selected.size)}`}
        </Button>
      </div>
    </div>
  );
}
