'use client';

import { ConceptIcon } from '@/components/concept-icon';
import { DecisionQueueRow } from '@/components/decisions/decision-card';
import { DecisionDetail } from '@/components/decisions/decision-detail';
import { EmptyState } from '@/components/empty-state';
import { AddRepoDialog } from '@/components/layout/add-repo-dialog';
import { ListSkeleton } from '@/components/layout/dashboard-skeleton';
import { DocumentTitle } from '@/components/layout/document-title';
import { PageShell, PageTitle } from '@/components/layout/page-header';
import {
  type SetupStep,
  findingsHref,
  isIndexed,
  queueTargets,
  setupSteps,
  soleRepoHref,
} from '@/components/overview/overview-data';
import {
  RecentFindingRow,
  RepoCard,
  SectionHeading,
  StatTile,
  WeekStrip,
} from '@/components/overview/overview-sections';
import { SetupChecklist, useSetupGuideHidden } from '@/components/overview/setup-checklist';
import { Button } from '@/components/ui/button';
import { useAuth } from '@/lib/auth';
import { usePermissions } from '@/lib/permissions';
import { useApiKeys } from '@/lib/queries/api-keys';
import { useDecisionCounts, useDecisions } from '@/lib/queries/decisions';
import type { DecisionFilterOptions } from '@/lib/queries/decisions';
import { acceptRate, useFindingOutcomes } from '@/lib/queries/finding-outcomes';
import { useFindingCounts, useFindings } from '@/lib/queries/findings';
import { useDataMode } from '@/lib/queries/mode';
import { useRepos } from '@/lib/queries/repos';
import { useUsage, useUsagePrs } from '@/lib/queries/usage';
import { useInvites, useMembers } from '@/lib/queries/workspaces';
import { motion } from 'framer-motion';
import { Plus } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { type ReactNode, useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';

const fade = (delay: number) => ({
  initial: { opacity: 0, y: 4 },
  animate: { opacity: 1, y: 0 },
  transition: { duration: 0.3, delay, ease: [0.16, 1, 0.3, 1] as const },
});

/** The review queue is the proposals, and only them (stable, so the cache key is too). */
const PROPOSED_ONLY: DecisionFilterOptions = { statuses: ['PROPOSED'] };

/** Proposals shown inline before "+N more". */
const QUEUE_PREVIEW = 3;

export default function OverviewPage() {
  const { session } = useAuth();
  const { role, can } = usePermissions();
  const mode = useDataMode();
  const proposedList = useDecisions(PROPOSED_ONLY);
  const loadingDecisions = proposedList.isLoading;
  const { findings, isLoading: loadingFindings } = useFindings();
  const decisionCounts = useDecisionCounts();
  const findingCounts = useFindingCounts();
  const outcomes = useFindingOutcomes().data;
  const week = useFindingOutcomes(7).data;
  const usage = useUsage(7).data;
  const reviewedPrs = useUsagePrs(90);
  const keys = useApiKeys();
  const reposQuery = useRepos();
  const repos = reposQuery.data ?? [];
  const [selected, setSelected] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const router = useRouter();
  const guide = useSetupGuideHidden(session?.orgId);

  // The GitHub setup callback sends a non-owner here: only owners connect repos.
  useEffect(() => {
    if (new URLSearchParams(window.location.search).get('error') !== 'owner_required') return;
    toast.error('Only workspace owners can connect repositories', {
      id: 'owner-required',
      description:
        'Ask an owner of this workspace to install the Tently app or add the repositories.',
    });
    router.replace('/overview');
  }, [router]);

  // The server sends proposals only; a row curated here keeps its place in the
  // cached page until the refetch, so drop it as soon as its status moves.
  const proposals = useMemo(
    () => proposedList.decisions.filter((d) => d.status === 'PROPOSED'),
    [proposedList.decisions],
  );
  const queues = useMemo(() => queueTargets(proposals), [proposals]);
  const findingsLink = findingsHref(findings, repos);
  const queueLink = queues[0]?.href ?? soleRepoHref(repos, 'decisions');
  const rate = outcomes ? acceptRate(outcomes) : null;
  const lastReviewAt = reviewedPrs.isPending
    ? undefined
    : (reviewedPrs.data?.pages[0]?.items[0]?.lastReviewedAt ?? null);
  const prsByRepo = new Map((usage?.byRepo ?? []).map((r) => [r.repoId, r.prsReviewed]));
  const indexedAny = repos.some(isIndexed);

  const recentFindings = [...findings]
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
    .slice(0, 4);

  const stats = [
    {
      label: 'Active decisions',
      value: decisionCounts.ACTIVE,
      icon: 'decisions' as const,
      href: soleRepoHref(repos, 'decisions'),
    },
    {
      label: 'Awaiting review',
      value: decisionCounts.PROPOSED,
      icon: 'proposals' as const,
      href: queueLink,
    },
    {
      label: 'Open findings',
      value: findingCounts.POSTED,
      icon: 'findings' as const,
      href: findingsLink,
    },
    {
      label: 'Accept rate',
      value: rate === null ? '—' : `${rate}%`,
      sub: !outcomes
        ? undefined
        : rate !== null
          ? `${outcomes.helpful} 👍 · ${outcomes.notHelpful} 👎`
          : 'No votes yet — 👍/👎 a finding',
      icon: 'acceptRate' as const,
      href: findingsLink,
    },
  ];

  // Ready once every source the checklist reads has answered, so a step never
  // ticks (or the card never retires) on a loading default.
  const guideReady =
    reposQuery.isSuccess && !loadingDecisions && !reviewedPrs.isPending && !keys.isPending;
  const guideInput = {
    repos,
    proposed: decisionCounts.PROPOSED,
    queueHref: queues[0]?.href ?? null,
    // A finding means a review ran, even one older than the usage window.
    reviewedPr:
      lastReviewAt != null ||
      findingCounts.POSTED + findingCounts.RESOLVED + findingCounts.DISMISSED > 0,
    keys: keys.data ?? [],
    role,
    live: mode === 'live',
  };

  const checklist = (render: (steps: SetupStep[]) => ReactNode) =>
    guide.hidden === false && guideReady ? (
      can('invites.manage') ? (
        <WithTeamInvited>
          {(invited) => render(setupSteps({ ...guideInput, teamInvited: invited }))}
        </WithTeamInvited>
      ) : (
        render(setupSteps({ ...guideInput, teamInvited: null }))
      )
    ) : null;

  const renderGuide = (steps: SetupStep[]) => (
    <GuideCard
      steps={steps}
      onDone={() => guide.hide('done')}
      onDismiss={() => guide.hide('dismissed')}
      onAddRepo={() => setAddOpen(true)}
    />
  );

  // First run: nothing is connected yet — the checklist (or, once dismissed, an
  // empty state) instead of empty grids.
  if (repos.length === 0) {
    return (
      <PageShell>
        <DocumentTitle title="Overview · Tently" />
        <motion.div {...fade(0)}>
          <PageTitle concept="overview">Overview</PageTitle>
          <p className="mt-1 text-sm text-muted-foreground">Let’s get Tently set up.</p>
        </motion.div>
        <motion.div {...fade(0.05)} className="mt-7">
          {/* Unknown until storage is read (after mount): show neither yet. */}
          {guide.hidden === false ? (
            checklist(renderGuide)
          ) : guide.hidden ? (
            <EmptyState
              icon={<ConceptIcon concept="repos" className="size-7 text-current" />}
              title="Connect a repository to get started"
              body="Install the Tently GitHub app, add a repository, then index it. Tently mines the decisions your team already made and reviews every PR against them. Your source is never stored."
              action={
                can('repos.manage') ? (
                  <Button variant="primary" size="sm" onClick={() => setAddOpen(true)}>
                    <Plus className="size-3.5" /> Add your first repository
                  </Button>
                ) : undefined
              }
            />
          ) : null}
        </motion.div>
        <AddRepoDialog open={addOpen} onOpenChange={setAddOpen} />
      </PageShell>
    );
  }

  const more = Math.max(0, decisionCounts.PROPOSED - Math.min(proposals.length, QUEUE_PREVIEW));

  return (
    <PageShell>
      <DocumentTitle title="Overview · Tently" />
      <motion.div {...fade(0)}>
        <PageTitle concept="overview">Overview</PageTitle>
        <p className="mt-1 text-sm text-muted-foreground">
          {decisionCounts.PROPOSED} proposals awaiting review · {findingCounts.POSTED} open findings
          · {repos.length} {repos.length === 1 ? 'repository' : 'repositories'}
        </p>
      </motion.div>

      {checklist((steps) => (
        <motion.div {...fade(0.03)} className="mt-7">
          {renderGuide(steps)}
        </motion.div>
      ))}

      {/* Stats */}
      <motion.div
        {...fade(0.05)}
        className="mt-7 grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-border bg-border sm:grid-cols-4"
      >
        {stats.map((s) => (
          <StatTile key={s.label} {...s} />
        ))}
      </motion.div>

      <motion.div {...fade(0.08)} className="mt-9">
        <WeekStrip
          lastReviewAt={lastReviewAt}
          numbers={{
            reviews: usage?.current.reviews ?? null,
            prsReviewed: usage?.current.prsReviewed ?? null,
            // The Usage page's number: findings the window's reviews posted.
            findingsRaised: usage?.current.issues ?? null,
            resolved: week?.resolved ?? null,
          }}
        />
      </motion.div>

      {/* Curation queue: proposals only, across every repository. */}
      <motion.section {...fade(0.1)} className="mt-9">
        <SectionHeading
          icon="proposals"
          title="Needs your review"
          href={queues.length === 1 ? queues[0]?.href : undefined}
          linkLabel="Review queue"
        />
        {loadingDecisions ? (
          <div className="overflow-hidden rounded-xl border border-border bg-surface">
            <ListSkeleton rows={3} />
          </div>
        ) : proposals.length > 0 ? (
          <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-surface">
            {proposals.slice(0, QUEUE_PREVIEW).map((d) => (
              <DecisionQueueRow key={d.id} decision={d} showEnforcement onReview={setSelected} />
            ))}
            {more > 0 ? (
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5 text-xs text-muted-foreground">
                <span>+{more} more in the review queue</span>
                {queues.slice(0, 3).map((q) => (
                  <Link
                    key={q.repoId}
                    href={q.href}
                    className="font-medium text-foreground underline-offset-2 hover:underline"
                  >
                    {q.repo} →
                  </Link>
                ))}
              </div>
            ) : null}
          </div>
        ) : indexedAny ? (
          <EmptyState
            title="Queue clear"
            body="New proposals appear here as PRs merge."
            className="py-8"
          />
        ) : (
          <EmptyState
            title="Nothing to review yet"
            body="Index a repository and the decisions Tently proposes from its history land here."
            className="py-8"
          />
        )}
      </motion.section>

      {/* Recent findings, with where each one stands. */}
      <motion.section {...fade(0.15)} className="mt-9">
        <SectionHeading
          icon="findings"
          title="Recent findings"
          href={findingsLink}
          linkLabel="All findings"
        />
        {loadingFindings ? (
          <div className="overflow-hidden rounded-xl border border-border bg-surface">
            <ListSkeleton rows={4} />
          </div>
        ) : recentFindings.length > 0 ? (
          <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-surface">
            {recentFindings.map((f) => (
              <RecentFindingRow key={f.id} finding={f} />
            ))}
          </div>
        ) : (
          <EmptyState
            title="No findings yet"
            body="Tently posts regression and drift findings on your PRs — they’ll show up here."
            className="py-8"
          />
        )}
      </motion.section>

      {/* Repositories */}
      <motion.section {...fade(0.2)} className="mt-9">
        <SectionHeading icon="repos" title="Repositories" href="/repos" linkLabel="Manage" />
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {repos.map((r) => (
            <RepoCard key={r.id} repo={r} prsThisWeek={prsByRepo.get(r.id) ?? 0} />
          ))}
        </div>
      </motion.section>

      <DecisionDetail decisionId={selected} onClose={() => setSelected(null)} />
      <AddRepoDialog open={addOpen} onOpenChange={setAddOpen} />
    </PageShell>
  );
}

/** The checklist card; retires itself for good the first time every step is done. */
function GuideCard({
  steps,
  onDone,
  onDismiss,
  onAddRepo,
}: {
  steps: SetupStep[];
  onDone: () => void;
  onDismiss: () => void;
  onAddRepo: () => void;
}) {
  const complete = steps.every((s) => s.done);
  useEffect(() => {
    if (complete) onDone();
  }, [complete, onDone]);
  if (complete) return null;
  return <SetupChecklist steps={steps} onDismiss={onDismiss} onAddRepo={onAddRepo} />;
}

/**
 * Owners only (invites are owner-gated): whether teammates joined or were
 * invited, for the checklist's last step. Null while either list loads.
 */
function WithTeamInvited({ children }: { children: (invited: boolean) => ReactNode }) {
  const members = useMembers();
  const invites = useInvites();
  if (!members.data || !invites.data) return null;
  const pending = invites.data.filter((i) => i.status === 'pending').length;
  return <>{children(members.data.length > 1 || pending > 0)}</>;
}
