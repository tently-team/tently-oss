'use client';

import { ConceptIcon } from '@/components/concept-icon';
import { DecisionQueueRow } from '@/components/decisions/decision-card';
import { DecisionDetail } from '@/components/decisions/decision-detail';
import { EmptyState } from '@/components/empty-state';
import { ListSkeleton } from '@/components/layout/dashboard-skeleton';
import { DocumentTitle } from '@/components/layout/document-title';
import { PageShell } from '@/components/layout/page-header';
import { PrRow } from '@/components/prs/pr-row';
import { RelativeTime } from '@/components/relative-time';
import { needsFirstIndex } from '@/components/repos/index-repo-dialog';
import { RepoAvatar } from '@/components/repos/repo-avatar';
import { DeferredNote, LastIndexed, useRepoIndexAction } from '@/components/repos/repo-power';
import { RepoStatus, canRetryIndex, repoStatus } from '@/components/repos/repo-status';
import { SeverityIcon } from '@/components/severity-icon';
import { Button, buttonVariants } from '@/components/ui/button';
import { DECISIONS_PAGE, enforcementHref } from '@/lib/decisions';
import { severityMeta } from '@/lib/domain';
import type { IconConcept } from '@/lib/icons';
import { usePermissions } from '@/lib/permissions';
import { useDecisionCounts, useDecisions } from '@/lib/queries/decisions';
import { useFindingCounts, useFindings } from '@/lib/queries/findings';
import { usePrCounts, usePrs } from '@/lib/queries/prs';
import { useRepos } from '@/lib/queries/repos';
import { useScope } from '@/lib/scope';
import type { Repo } from '@/lib/types';
import { cn } from '@/lib/utils';
import { ArrowUpRight, ExternalLink, Plus, RotateCw } from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useMemo, useState } from 'react';

/** Only the proposals: the queue the tile counts, not the first page of every status. */
const QUEUE = { statuses: ['PROPOSED' as const] };
const OPEN = { states: ['POSTED' as const] };

/**
 * A repo's home: health, the review queue, recent pull requests and open
 * findings, all scoped to this repo (the lists read scope from the `[repoId]`
 * route). The tables live one level down under Decisions / Pull requests /
 * Findings; each tile links to its list.
 */
export default function RepoOverviewPage() {
  const { repoId } = useParams<{ repoId: string }>();
  const base = `/repos/${repoId}`;
  const repo = (useRepos().data ?? []).find((r) => r.id === repoId);
  const { decisions: proposals, isLoading: loadingDecisions } = useDecisions(QUEUE);
  const { findings, isLoading: loadingFindings } = useFindings(OPEN);
  const { prs, isLoading: loadingPrs } = usePrs();
  const decisionCounts = useDecisionCounts();
  const findingCounts = useFindingCounts();
  const prCounts = usePrCounts();
  const { dataMode } = useScope();
  const [selected, setSelected] = useState<string | null>(null);

  // Demo repos are fictional, so a real github.com link would 404 — only offer
  // it against a live workspace (same guard the PR page uses).
  const githubUrl = dataMode === 'live' && repo ? `https://github.com/${repo.fullName}` : null;
  const decisionsHref = enforcementHref(repoId, DECISIONS_PAGE);

  const recentFindings = useMemo(
    () => [...findings].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)).slice(0, 4),
    [findings],
  );

  if (!repo) return null;

  const status = repoStatus(repo);
  const indexingNow = status.key === 'indexing' || status.key === 'pending';
  const neverIndexed = needsFirstIndex(repo);

  const stats: { label: string; value: number; icon: IconConcept; href: string }[] = [
    {
      label: 'Active decisions',
      value: decisionCounts.ACTIVE,
      icon: 'decisions',
      href: `${decisionsHref}?tab=active`,
    },
    {
      label: 'Awaiting review',
      value: decisionCounts.PROPOSED,
      icon: 'proposals',
      href: `${decisionsHref}?tab=queue`,
    },
    {
      label: 'Open findings',
      value: findingCounts.POSTED,
      icon: 'findings',
      href: `${base}/findings`,
    },
    {
      label: 'PRs needing attention',
      value: prCounts.open,
      icon: 'prs',
      href: `${base}/prs`,
    },
  ];

  return (
    <PageShell>
      <DocumentTitle title={`${repo.name} · Tently`} />

      <div className="flex flex-wrap items-center gap-3.5">
        <RepoAvatar fullName={repo.fullName} size={44} />
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <h1
            className="truncate text-xl font-semibold tracking-tight text-foreground"
            title={repo.fullName}
          >
            {repo.name}
          </h1>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="readout text-xs text-faint">{repo.fullName}</span>
            <RepoStatus repo={repo} showBar className="text-xs" />
            <LastIndexed repo={repo} className="text-xs text-faint" />
            <DeferredNote repo={repo} />
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {githubUrl ? (
            <a
              href={githubUrl}
              target="_blank"
              rel="noreferrer"
              className={buttonVariants({ variant: 'outline', size: 'sm' })}
            >
              <ExternalLink className="size-4" /> View on GitHub
            </a>
          ) : null}
          <ReindexButton repo={repo} />
        </div>
      </div>

      <div className="mt-7 grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-border bg-border sm:grid-cols-4">
        {stats.map((s) => (
          <Link
            key={s.label}
            href={s.href}
            className="group bg-surface px-5 py-4 transition-colors hover:bg-surface-2/60"
          >
            <p className="flex items-center gap-1.5 text-xs text-muted-foreground group-hover:text-foreground">
              <ConceptIcon concept={s.icon} />
              {s.label}
              <ArrowUpRight
                aria-hidden
                className="ml-auto size-3 opacity-0 group-hover:opacity-100"
              />
            </p>
            <p className="readout mt-1 text-2xl font-semibold tracking-tight text-foreground">
              {s.value}
            </p>
          </Link>
        ))}
      </div>

      <section className="mt-9">
        {/* The one combined queue: curation is split across the decisions and
            patterns pages, so this is where both still appear together. Rows
            carry their badge, and the link goes to decisions — the half that can
            fail a PR. Approving happens there, one look at a time: there's no
            "approve all" here for proposals this page doesn't show. */}
        <SectionHeading
          icon="proposals"
          title="Needs your review"
          href={`${decisionsHref}?tab=queue`}
          linkLabel={
            decisionCounts.PROPOSED > 0 ? `Review queue (${decisionCounts.PROPOSED})` : 'Queue'
          }
        />

        {loadingDecisions ? (
          <div className="overflow-hidden rounded-xl border border-border bg-surface">
            <ListSkeleton rows={3} />
          </div>
        ) : proposals.length > 0 ? (
          <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-surface">
            {proposals.slice(0, 3).map((d) => (
              <DecisionQueueRow key={d.id} decision={d} showEnforcement onReview={setSelected} />
            ))}
          </div>
        ) : (
          <EmptyState className="py-8" {...queueEmpty(repo, indexingNow, neverIndexed)} />
        )}
      </section>

      <section className="mt-9">
        <SectionHeading
          icon="prs"
          title="Recent pull requests"
          href={`${base}/prs`}
          linkLabel="All pull requests"
        />
        {loadingPrs ? (
          <div className="overflow-hidden rounded-xl border border-border bg-surface">
            <ListSkeleton rows={3} />
          </div>
        ) : prs.length > 0 ? (
          <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-surface">
            {prs.slice(0, 4).map((pr) => (
              <PrRow key={`${pr.repoId}:${pr.prNumber}`} pr={pr} />
            ))}
          </div>
        ) : (
          <EmptyState className="py-8" {...noPrsEmpty(repo, neverIndexed)} />
        )}
      </section>

      <section className="mt-9">
        <SectionHeading
          icon="findings"
          title="Open findings"
          href={`${base}/findings`}
          linkLabel="All findings"
        />
        {loadingFindings ? (
          <div className="overflow-hidden rounded-xl border border-border bg-surface">
            <ListSkeleton rows={4} />
          </div>
        ) : recentFindings.length > 0 ? (
          <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-surface">
            {recentFindings.map((f) => (
              <Link
                key={f.id}
                href={`${base}/findings?finding=${f.id}`}
                className="flex items-center gap-3 px-4 py-3 transition-colors hover:bg-surface-2/50"
              >
                <SeverityIcon severity={f.severity} />
                <span className="min-w-0 flex-1 truncate text-sm text-foreground" title={f.title}>
                  {f.title}
                </span>
                <span className="shrink-0 text-xs text-muted-foreground">
                  {severityMeta[f.severity].label}
                </span>
                <span className="readout shrink-0 text-xs text-faint">#{f.prNumber}</span>
                <RelativeTime
                  iso={f.createdAt}
                  className="hidden shrink-0 text-xs text-faint sm:inline"
                />
              </Link>
            ))}
          </div>
        ) : (
          <EmptyState
            className="py-8"
            {...(prCounts.all === 0
              ? noPrsEmpty(repo, neverIndexed)
              : {
                  title: 'No open findings',
                  body: 'Every finding on this repository’s pull requests is resolved or dismissed.',
                })}
          />
        )}
      </section>

      <DecisionDetail decisionId={selected} onClose={() => setSelected(null)} />
    </PageShell>
  );
}

/** The queue's empty state, by where the index stands. */
function queueEmpty(
  repo: Repo,
  indexingNow: boolean,
  neverIndexed: boolean,
): { title: string; body: string } {
  if (indexingNow) {
    return {
      title: 'Indexing…',
      body: 'Proposals mined from its docs and merged pull requests appear here when it finishes.',
    };
  }
  const status = repoStatus(repo);
  if (status.key === 'failed') {
    return {
      title: 'Indexing failed',
      body: repo.indexError ?? 'Retry the index to mine proposals.',
    };
  }
  if (neverIndexed) {
    return {
      title: 'Not indexed yet',
      body: 'Index this repository to mine proposals from its docs and merged pull requests.',
    };
  }
  return { title: 'Queue clear', body: 'New proposals appear here as pull requests merge.' };
}

/** No PR reviewed yet: what has to happen first. */
function noPrsEmpty(repo: Repo, neverIndexed: boolean): { title: string; body: string } {
  return {
    title: 'No pull requests reviewed yet',
    body: neverIndexed
      ? 'Index this repository, and Tently reviews its pull requests against what it learns.'
      : repo.reviewTriggerMode === 'manual'
        ? 'Comment @tently review on a pull request to review it.'
        : 'Tently reviews this repository’s pull requests as they open.',
  };
}

/**
 * Re-index (owners only): the first-index flow when it was never indexed,
 * "Retry" for a failed or disconnected index, and nothing for a repository
 * that's off (the banner says how to resume it).
 */
function ReindexButton({ repo }: { repo: Repo }) {
  const canManage = usePermissions().can('repos.manage');
  const action = useRepoIndexAction(repo);
  const status = repoStatus(repo);
  if (!canManage || status.key === 'off') return null;
  // An off repo's re-index is refused (only its first index turns it on).
  if (!repo.enabled && !action.firstIndex) return null;
  const busy = status.key === 'indexing' || status.key === 'pending' || action.pending;
  const retry = canRetryIndex(repo);
  const first = action.firstIndex && !retry;
  return (
    <>
      <Button
        variant={first ? 'primary' : 'outline'}
        size="sm"
        disabled={busy}
        onClick={action.start}
      >
        {first ? (
          <Plus className="size-4" />
        ) : (
          <RotateCw className={cn('size-4', busy && 'animate-spin')} />
        )}
        {first ? 'Index' : retry ? 'Retry' : 'Re-index'}
      </Button>
      {action.dialogs}
    </>
  );
}

function SectionHeading({
  icon,
  title,
  href,
  linkLabel,
}: {
  icon: IconConcept;
  title: string;
  href: string;
  linkLabel: string;
}) {
  return (
    <div className="mb-3 flex items-center justify-between gap-3">
      <h2 className="flex items-center gap-2 text-sm font-medium text-foreground">
        <ConceptIcon concept={icon} className="size-4 text-muted-foreground" />
        {title}
      </h2>
      <Link
        href={href}
        className="flex items-center gap-0.5 text-xs text-muted-foreground transition-colors hover:text-foreground"
      >
        {linkLabel} <ArrowUpRight className="size-3" />
      </Link>
    </div>
  );
}
