'use client';

import { CategoryBadge, SeverityBadge } from '@/components/domain-badges';
import { FeedbackButtons } from '@/components/findings/feedback-buttons';
import { findingStateLabel } from '@/components/findings/finding-row';
import { Markdown } from '@/components/markdown';
import { Button, buttonVariants } from '@/components/ui/button';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Sheet, SheetContent, SheetDescription, SheetTitle } from '@/components/ui/sheet';
import { decisionHref, pageFor } from '@/lib/decisions';
import { relativeTime } from '@/lib/format';
import { usePermissions } from '@/lib/permissions';
import { findingGithubUrl } from '@/lib/provenance';
import { useDecision, useDecisions } from '@/lib/queries/decisions';
import { useFinding, useFindingActions, useFindings } from '@/lib/queries/findings';
import { useRepos } from '@/lib/queries/repos';
import { useScope } from '@/lib/scope';
import { CheckCircle2, CircleSlash, ExternalLink, ShieldCheck } from 'lucide-react';
import Link from 'next/link';
import { toast } from 'sonner';

function SectionLabel({ children }: { children: React.ReactNode }) {
  return <p className="text-xs font-medium text-faint">{children}</p>;
}

export function FindingDetail({
  findingId,
  onClose,
}: {
  findingId: string | null;
  onClose: () => void;
}) {
  const { findings } = useFindings();
  const { decisions } = useDecisions();
  const { setState: setFindingState } = useFindingActions();
  const { can } = usePermissions();
  const repos = useRepos().data;
  const { dataMode } = useScope();

  // Deep links can point at a finding outside the loaded pages (old PR link,
  // another scope) — fall back to fetching it by id, same for the cited
  // decision.
  const fromList = findings.find((f) => f.id === findingId) ?? null;
  const fetched = useFinding(findingId, fromList === null);
  const finding = fromList ?? fetched.data ?? null;

  const citedFromList = finding?.decisionId
    ? decisions.find((d) => d.id === finding.decisionId)
    : undefined;
  const fetchedDecision = useDecision(finding?.decisionId, citedFromList === undefined);
  const decision = citedFromList ?? fetchedDecision.data;

  if (!finding) return null;

  // Demo repos are fictional: GitHub links only against a live workspace.
  const fullName = repos?.find((r) => r.id === finding.repoId)?.fullName;
  const githubUrl = dataMode === 'live' && fullName ? findingGithubUrl(finding, fullName) : null;
  const prHref = `/repos/${finding.repoId}/prs/${finding.prNumber}`;
  const stateLabel = findingStateLabel(finding.state);

  // The reviewer cites the decision by id in the body prose; swap the raw UUID
  // for the decision's title so it reads "Decision `Use a repository interface`"
  // instead of a bare UUID. Falls back to the raw body if the decision isn't
  // loaded (e.g. not on the current decisions page).
  const body =
    decision && finding.decisionId
      ? finding.body.split(finding.decisionId).join(decision.title)
      : finding.body;

  return (
    <Sheet open={findingId !== null} onOpenChange={(o) => !o && onClose()}>
      <SheetContent className="flex w-full flex-col gap-0 p-0 sm:max-w-lg">
        <ScrollArea className="flex-1">
          <div className="p-6">
            <div className="flex items-center gap-3 pr-8">
              <SeverityBadge severity={finding.severity} />
              <CategoryBadge category={finding.category} />
              {stateLabel ? (
                <span className="text-xs font-medium text-muted-foreground">{stateLabel}</span>
              ) : null}
              <span className="readout ml-auto text-xs text-faint">
                {Math.round(finding.confidence * 100)}% confidence
              </span>
            </div>

            <SheetTitle
              asChild
              className="mt-3 text-lg font-semibold leading-snug tracking-tight text-foreground"
            >
              <h2>{finding.title}</h2>
            </SheetTitle>
            {/* PR title/author aren't always available; when the title falls back
                to the PR number (see api.ts) we skip it so we don't render
                "#42 · #42". Author is shown only when present. */}
            <SheetDescription asChild>
              <p className="mt-1.5 text-xs text-faint">
                {finding.prTitle && finding.prTitle !== `#${finding.prNumber}` ? (
                  <>{finding.prTitle} · </>
                ) : null}
                <Link href={prHref} className="readout text-anchor hover:underline">
                  #{finding.prNumber}
                </Link>
                {finding.author ? <> · {finding.author}</> : null} ·{' '}
                {relativeTime(finding.createdAt)}
              </p>
            </SheetDescription>
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
              <p className="readout min-w-0 truncate text-xs text-muted-foreground">
                {finding.location.path}
                {finding.location.line ? `:${finding.location.line}` : ''}
              </p>
              {githubUrl ? (
                <a
                  href={githubUrl}
                  target="_blank"
                  rel="noreferrer"
                  className={buttonVariants({ variant: 'outline', size: 'sm' })}
                  title={
                    finding.githubCommentId
                      ? 'The review comment Tently posted'
                      : 'The line on the commit reviewed'
                  }
                >
                  <ExternalLink className="size-3.5" /> Open on GitHub
                </a>
              ) : null}
            </div>

            <section className="mt-6 space-y-2">
              <SectionLabel>Finding</SectionLabel>
              <Markdown>{body}</Markdown>
            </section>

            {finding.impactedSymbolUids.length > 0 ? (
              <section className="mt-6 space-y-2">
                <SectionLabel>Impacted callers · {finding.impactedSymbolUids.length}</SectionLabel>
                <ul className="space-y-1">
                  {finding.impactedSymbolUids.map((uid) => (
                    <li
                      key={uid}
                      className="readout rounded bg-surface-2 px-2 py-1.5 text-xs text-muted-foreground"
                    >
                      {uid}
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}

            {decision ? (
              <section className="mt-6 space-y-2">
                <SectionLabel>Cited {pageFor(decision.enforcement).noun}</SectionLabel>
                <div className="border-l-2 border-border-strong pl-3">
                  <Link
                    href={decisionHref(decision)}
                    className="text-[13px] font-medium text-foreground underline-offset-2 hover:underline"
                  >
                    {decision.title}
                  </Link>
                  <p className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">
                    {decision.rationale}
                  </p>
                </div>
              </section>
            ) : null}

            <p className="mt-6 flex items-start gap-1.5 text-xs leading-relaxed text-faint">
              <ShieldCheck className="mt-px size-3.5 shrink-0" />
              Survived adversarial verification — an independent judge tried to refute this finding
              and could not.
            </p>
          </div>
        </ScrollArea>

        <div className="flex items-center gap-2 border-t border-border px-6 py-4">
          <FeedbackButtons finding={finding} />
          <span className="flex-1" />
          {can('findings.feedback') ? (
            finding.state === 'POSTED' ? (
              <>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setFindingState(finding.id, 'DISMISSED');
                    toast('Dismissed — repeats suppressed');
                  }}
                >
                  <CircleSlash className="size-4" /> Dismiss
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  onClick={() => {
                    setFindingState(finding.id, 'RESOLVED');
                    toast.success('Marked resolved');
                  }}
                >
                  <CheckCircle2 className="size-4" /> Resolve
                </Button>
              </>
            ) : (
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  setFindingState(finding.id, 'POSTED');
                  toast('Reopened');
                }}
              >
                Reopen
              </Button>
            )
          ) : null}
        </div>
      </SheetContent>
    </Sheet>
  );
}
