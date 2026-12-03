'use client';

import { CopyButton } from '@/components/connect/copy-block';
import { DecisionDetail } from '@/components/decisions/decision-detail';
import { EmptyState } from '@/components/empty-state';
import { FindingDetail } from '@/components/findings/finding-detail';
import { FindingRow } from '@/components/findings/finding-row';
import { ListSkeleton } from '@/components/layout/dashboard-skeleton';
import { DocumentTitle } from '@/components/layout/document-title';
import { PageShell } from '@/components/layout/page-header';
import { DecisionsInScope } from '@/components/prs/decisions-in-scope';
import { DiffView } from '@/components/prs/diff-view';
import { PrStatusBadge, prStatus } from '@/components/prs/pr-status';
import { RelativeTime } from '@/components/relative-time';
import { shortSha } from '@/components/repos/repo-status';
import { buttonVariants } from '@/components/ui/button';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { githubFileUrl, githubPrUrl } from '@/lib/provenance';
import { useRepoActiveDecisions } from '@/lib/queries/decisions';
import { usePr, usePrDiff } from '@/lib/queries/prs';
import { useRepos } from '@/lib/queries/repos';
import { useScope } from '@/lib/scope';
import { scopeMatchesPaths } from '@/lib/scope-match';
import type { Decision, Finding, PrSummary } from '@/lib/types';
import { AlertTriangle, ArrowLeft, ExternalLink } from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { Suspense, useState } from 'react';

/** What re-runs a review (there's no API for it: GitHub delivers the comment). */
const RERUN_COMMAND = '@tently review';

export default function PrDetailPage() {
  return (
    <Suspense fallback={null}>
      <PrDetailContent />
    </Suspense>
  );
}

/** Group a PR's findings by file — the fallback when a diff can't be fetched. */
function groupByPath(findings: Finding[]): [string, Finding[]][] {
  const groups = new Map<string, Finding[]>();
  for (const f of findings) {
    const arr = groups.get(f.location.path) ?? [];
    arr.push(f);
    groups.set(f.location.path, arr);
  }
  return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b));
}

type View = 'diff' | 'findings';

function PrDetailContent() {
  const { repoId, prNumber: prNumberParam } = useParams<{ repoId: string; prNumber: string }>();
  const prNumber = Number(prNumberParam);
  const { data, isLoading, isError, error } = usePr(repoId, prNumber);
  const diff = usePrDiff(repoId, prNumber);
  const activeDecisions = useRepoActiveDecisions(repoId);
  const repos = useRepos().data ?? [];
  const fullName = repos.find((r) => r.id === repoId)?.fullName;
  const { dataMode } = useScope();

  const [view, setView] = useState<View>('diff');
  const [selected, setSelected] = useState<string | null>(null);
  const [selectedDecision, setSelectedDecision] = useState<string | null>(null);

  const backLink = `/repos/${repoId}/prs`;

  if (isLoading) {
    return (
      <PageShell>
        <div className="overflow-hidden rounded-xl border border-border bg-surface">
          <ListSkeleton rows={5} />
        </div>
      </PageShell>
    );
  }

  if (isError || !data) {
    return (
      <PageShell>
        <EmptyState
          title={isError ? 'Couldn’t load this pull request' : 'Pull request not found'}
          body={
            isError
              ? error instanceof Error
                ? error.message
                : 'Request failed.'
              : 'Tently hasn’t reviewed this pull request in this workspace.'
          }
          action={
            <Link href={backLink} className={buttonVariants({ variant: 'outline', size: 'sm' })}>
              <ArrowLeft className="size-3.5" /> Back to pull requests
            </Link>
          }
        />
      </PageShell>
    );
  }

  const { summary, findings } = data;
  const title = summary.prTitle ?? `Pull request #${summary.prNumber}`;
  // Demo repos are fictional, so a real github.com link would 404 — only offer
  // GitHub links against a live workspace.
  const live = dataMode === 'live' && Boolean(fullName);
  const githubUrl = live && fullName ? githubPrUrl(fullName, summary.prNumber) : null;
  const headSha = summary.lastReview?.headSha ?? summary.headSha;
  const fileUrl =
    live && fullName && headSha
      ? (path: string, line?: number) => githubFileUrl(fullName, headSha, path, line)
      : undefined;

  const diffFiles = diff.data?.files ?? [];
  const diffReady = diffFiles.length > 0;

  // Decisions in scope: match active decisions against the PR's changed paths
  // with the same glob logic the reviewer enforces. Prefer the diff's file list;
  // fall back to the findings' paths when the diff can't be fetched.
  const changedPaths =
    diffFiles.length > 0 ? diffFiles.map((f) => f.path) : findings.map((f) => f.location.path);
  const decisionsById = new Map<string, Decision>(activeDecisions.map((d) => [d.id, d]));
  const inScope = activeDecisions.filter((d) => scopeMatchesPaths(d.scope, changedPaths));
  const violatedIds = new Set(
    findings.map((f) => f.decisionId).filter((id): id is string => Boolean(id)),
  );

  return (
    <PageShell>
      <DocumentTitle title={`#${summary.prNumber} · Tently`} />

      <Link
        href={backLink}
        className="mb-5 inline-flex items-center gap-1.5 text-xs text-muted-foreground transition-colors hover:text-foreground"
      >
        <ArrowLeft className="size-3.5" /> Pull requests
      </Link>

      <div className="mb-5 flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="readout text-sm text-faint">#{summary.prNumber}</span>
            <h1 className="truncate text-xl font-semibold tracking-tight text-foreground">
              {githubUrl ? (
                <a
                  href={githubUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="hover:underline"
                  title="Open on GitHub"
                >
                  {title}
                </a>
              ) : (
                title
              )}
            </h1>
          </div>
          <p className="mt-1.5 text-xs text-faint">
            {summary.author ? <>{summary.author} · </> : null}
            <ReviewLine summary={summary} />
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-3">
          <PrStatusBadge pr={summary} />
          {githubUrl ? (
            <a
              href={githubUrl}
              target="_blank"
              rel="noreferrer"
              className={buttonVariants({ variant: 'outline', size: 'sm' })}
            >
              <ExternalLink className="size-3.5" /> Open on GitHub
            </a>
          ) : null}
        </div>
      </div>

      <RerunHint summary={summary} />

      <DecisionsInScope
        decisions={inScope}
        violatedIds={violatedIds}
        onSelect={setSelectedDecision}
      />

      <div className="mb-5 flex items-center justify-between gap-3">
        <div className="flex items-center gap-4 text-xs text-muted-foreground">
          <span>
            <span className="readout text-critical">{summary.counts.POSTED}</span> open
          </span>
          <span>
            <span className="readout text-success">{summary.counts.RESOLVED}</span> resolved
          </span>
          <span>
            <span className="readout">{summary.counts.DISMISSED}</span> dismissed
          </span>
        </div>
        <Tabs value={view} onValueChange={(v) => setView(v as View)}>
          <TabsList>
            <TabsTrigger value="diff">Diff</TabsTrigger>
            <TabsTrigger value="findings">Findings</TabsTrigger>
          </TabsList>
        </Tabs>
      </div>

      {view === 'diff' ? (
        diff.isLoading ? (
          <div className="overflow-hidden rounded-xl border border-border bg-surface">
            <ListSkeleton rows={6} />
          </div>
        ) : diffReady ? (
          <DiffView
            files={diffFiles}
            findings={findings}
            truncated={diff.data?.truncated ?? false}
            maxFiles={diff.data?.maxFiles}
            fileUrl={fileUrl}
            onSelectFinding={setSelected}
            decisionsById={decisionsById}
            onSelectDecision={setSelectedDecision}
          />
        ) : (
          <>
            <EmptyState
              className="mb-4"
              title="Diff unavailable"
              body={
                diff.isError
                  ? 'Couldn’t fetch the diff from GitHub — showing the findings instead.'
                  : 'No diff was returned for this PR — showing the findings instead.'
              }
              action={
                githubUrl ? (
                  <a
                    href={githubUrl}
                    target="_blank"
                    rel="noreferrer"
                    className={buttonVariants({ variant: 'outline', size: 'sm' })}
                  >
                    <ExternalLink className="size-3.5" /> Open on GitHub
                  </a>
                ) : undefined
              }
            />
            <FindingsList summary={summary} findings={findings} onSelect={setSelected} />
          </>
        )
      ) : (
        <FindingsList summary={summary} findings={findings} onSelect={setSelected} />
      )}

      <FindingDetail findingId={selected} onClose={() => setSelected(null)} />
      <DecisionDetail decisionId={selectedDecision} onClose={() => setSelectedDecision(null)} />
    </PageShell>
  );
}

/** "Last reviewed 2h ago at abc1234 · Reviewed clean" — the PR's last review attempt. */
function ReviewLine({ summary }: { summary: PrSummary }) {
  const review = summary.lastReview;
  if (!review) {
    // Findings from before the review ledger: only the latest activity is known.
    return (
      <>
        <span className="readout" title={summary.headSha}>
          {shortSha(summary.headSha)}
        </span>{' '}
        · updated <RelativeTime iso={summary.latestActivityAt} />
      </>
    );
  }
  const outcome =
    review.status === 'failed'
      ? 'Review failed'
      : review.status === 'interrupted'
        ? 'Interrupted, retrying'
        : review.findingsCount === 0
          ? 'Clean'
          : `${review.findingsCount ?? summary.total} finding${(review.findingsCount ?? summary.total) === 1 ? '' : 's'} posted`;
  return (
    <>
      Last reviewed <RelativeTime iso={review.finishedAt} /> at{' '}
      <span className="readout" title={review.headSha}>
        {shortSha(review.headSha)}
      </span>{' '}
      · {outcome}
    </>
  );
}

/**
 * How to re-run the review: comment `@tently review` on the PR (there's no
 * re-run button — GitHub delivers the comment to Tently). Prominent when the
 * last review failed, a quiet hint otherwise.
 */
function RerunHint({ summary }: { summary: PrSummary }) {
  const failed = summary.lastReview?.status === 'failed';
  return (
    <div
      className={
        failed
          ? 'mb-6 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-critical/30 bg-critical/[0.06] px-3 py-2.5 text-[13px]'
          : 'mb-6 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground'
      }
    >
      {failed ? (
        <span className="flex items-center gap-2 font-medium text-foreground">
          <AlertTriangle aria-hidden className="size-4 text-critical" />
          The last review failed.
        </span>
      ) : null}
      <span className={failed ? 'text-muted-foreground' : undefined}>
        Comment <span className="readout text-foreground">{RERUN_COMMAND}</span> on the pull request
        to {failed ? 'retry it' : 're-run the review'}.
      </span>
      <CopyButton
        value={RERUN_COMMAND}
        label={`Copy “${RERUN_COMMAND}”`}
        size="icon-sm"
        variant="ghost"
      />
    </div>
  );
}

/** The findings-grouped-by-file view (the Findings tab + diff fallback). */
function FindingsList({
  summary,
  findings,
  onSelect,
}: {
  summary: PrSummary;
  findings: Finding[];
  onSelect: (id: string) => void;
}) {
  if (findings.length === 0) {
    const status = prStatus(summary);
    const sha = summary.lastReview?.headSha ?? summary.headSha;
    return status.key === 'failed' ? (
      <EmptyState
        title="Review failed"
        body={`Tently couldn’t finish reviewing this pull request. Comment ${RERUN_COMMAND} on it to retry.`}
      />
    ) : (
      <EmptyState
        title={sha ? `Reviewed clean at ${shortSha(sha)}` : 'No findings'}
        body="Tently posted nothing on this pull request."
      />
    );
  }
  return (
    <div className="space-y-6">
      {groupByPath(findings).map(([path, group]) => (
        <section key={path}>
          <p className="readout mb-1.5 px-1 text-xs text-muted-foreground">{path}</p>
          <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-surface">
            {group.map((f) => (
              <FindingRow key={f.id} finding={f} onSelect={onSelect} />
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}
