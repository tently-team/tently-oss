'use client';

import { ConfirmDialog } from '@/components/confirm-dialog';
import {
  DecisionScopeFields,
  EnforcementChoice,
  cleanExemplars,
  cleanScope,
} from '@/components/decisions/decision-fields-editor';
import { DecisionHistory } from '@/components/decisions/decision-history';
import { DiscardDialog } from '@/components/decisions/discard-dialog';
import { CategoryScopeChips } from '@/components/decisions/scope-chips';
import { EnforcementBadge, StatusBadge } from '@/components/domain-badges';
import { Markdown } from '@/components/markdown';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Sheet, SheetContent, SheetDescription, SheetTitle } from '@/components/ui/sheet';
import { Textarea } from '@/components/ui/textarea';
import { IconTooltip } from '@/components/ui/tooltip';

import { decisionHref, pageFor } from '@/lib/decisions';
import { displayTier, effectiveWeight, restoredStatus, tierMeta } from '@/lib/domain';
import { pct, relativeTime } from '@/lib/format';
import { Can } from '@/lib/permissions';
import { githubPathUrl, provenanceLinkLabel, provenanceUrl } from '@/lib/provenance';
import {
  useCurateDecision,
  useDecision,
  useDecisionImpact,
  useDecisions,
  useDeleteDecision,
} from '@/lib/queries/decisions';
import { useDataMode } from '@/lib/queries/mode';
import { useRepoServices, useRepos } from '@/lib/queries/repos';
import { isRepoWideScope } from '@/lib/services';
import type {
  Decision,
  DecisionEnforcement,
  DecisionScope,
  DecisionSignals,
  DecisionTier,
  Exemplar,
} from '@/lib/types';
import { cn } from '@/lib/utils';
import {
  Archive,
  ArchiveRestore,
  Check,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  Globe,
  History,
  Link2,
  Pencil,
  ScrollText,
  SearchX,
  SkipForward,
  Trash2,
  Undo2,
  X,
} from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';

function SectionLabel({ children }: { children: React.ReactNode }) {
  return <p className="text-xs font-medium text-faint">{children}</p>;
}

/** Absolute, human date for timeline rows and hover titles. */
function absoluteDate(iso: string): string {
  return new Date(iso).toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}

const TIER_UNKNOWN = { label: 'unknown', blurb: '' };

const signalHints = (noun: string): Record<string, string> => ({
  Weight: `Effective importance today — confidence decayed by the ${noun}’s age, lifted by how often it has been upheld. Higher means it should weigh more in review.`,
  Confidence: `How sure extraction was that this is a real, durable ${noun}.`,
  'Accept rate': `Share of related PRs that conformed to this ${noun}.`,
});

const SIGNAL_EMPTY_HINT: Record<string, string> = {
  'Accept rate': 'No PRs have exercised this scope yet, so there’s nothing to measure.',
};

/** Bar tone scales with the value so a strong signal reads as strong, not alarming. */
function barTone(value: number): string {
  if (value >= 0.7) return 'bg-success';
  if (value >= 0.4) return 'bg-anchor';
  return 'bg-drift';
}

/** A one-line, plain-language read of the decision's standing. */
function signalSummary(signals: DecisionSignals, weight: number): string {
  const standing =
    weight >= 0.7 ? 'Strong standing' : weight >= 0.4 ? 'Moderate standing' : 'Weak standing';
  const upheld =
    signals.reinforcement > 0 ? `upheld ${signals.reinforcement}×` : 'not yet challenged in review';
  return `${standing} · ${upheld}`;
}

/** A help trigger that's a real (focusable) button, so the tooltip works by keyboard too. */
const helpTrigger =
  'cursor-help rounded-sm decoration-faint decoration-dotted underline-offset-2 hover:underline focus-visible:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-anchor/40';

function SignalRow({
  label,
  value,
  noun,
}: {
  label: string;
  value: number | null;
  noun: string;
}) {
  return (
    <div className="flex items-center gap-3">
      <IconTooltip label={signalHints(noun)[label] ?? label}>
        <button
          type="button"
          className={cn('w-28 shrink-0 text-left text-[13px] text-muted-foreground', helpTrigger)}
        >
          {label}
        </button>
      </IconTooltip>
      <div className="h-1 flex-1 overflow-hidden rounded-full bg-surface-3">
        {value !== null ? (
          <div
            className={cn('h-full rounded-full', barTone(value))}
            style={{ width: `${Math.round(value * 100)}%` }}
          />
        ) : null}
      </div>
      <span className="readout w-10 shrink-0 text-right text-xs text-foreground">
        {value === null ? (
          <IconTooltip label={SIGNAL_EMPTY_HINT[label] ?? 'No signal yet.'}>
            <button type="button" className={cn('text-faint', helpTrigger)}>
              —
            </button>
          </IconTooltip>
        ) : (
          pct(value)
        )}
      </span>
    </div>
  );
}

/** The decision's tier as a badge, with its meaning on hover/focus. */
function TierBadge({ tier }: { tier: DecisionTier }) {
  const meta = tierMeta[tier] ?? TIER_UNKNOWN;
  return (
    <IconTooltip label={meta.blurb || meta.label}>
      <button
        type="button"
        className="cursor-help rounded border border-border px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-anchor/40"
      >
        {meta.label}
      </button>
    </IconTooltip>
  );
}

/** The editable fields, as the sheet holds them while editing. */
interface Draft {
  title: string;
  rationale: string;
  enforcement: DecisionEnforcement;
  scope: DecisionScope;
  exemplars: Exemplar[];
}

const draftOf = (d: Decision): Draft => ({
  title: d.title,
  rationale: d.rationale,
  enforcement: d.enforcement,
  scope: d.scope,
  exemplars: d.exemplars,
});

/**
 * Whether a draft differs from the decision it edits — what makes closing or
 * stepping away ask first. Compares what would be saved (trimmed title, blank
 * path rows dropped), so an untouched "Add path" row isn't a change. Pure —
 * exported for tests.
 */
export function isDraftDirty(d: Decision, draft: Draft): boolean {
  const saved = JSON.stringify([
    d.title,
    d.rationale,
    d.enforcement,
    cleanScope(d.scope),
    cleanExemplars(d.exemplars),
  ]);
  const next = JSON.stringify([
    draft.title.trim(),
    draft.rationale,
    draft.enforcement,
    cleanScope(draft.scope),
    cleanExemplars(draft.exemplars),
  ]);
  return saved !== next;
}

/** Where a guarded leave was headed: closing the sheet, or another decision. */
type Leave = { kind: 'close' } | { kind: 'navigate'; id: string };

/**
 * The detail sheet for one decision: what it says, where it applies, its
 * signals, impact, provenance and history — and the curation verbs for its
 * status. Shared by the Decisions/Patterns pages, the overviews and the PR
 * page; open it with a `?d=` id.
 *
 * Unsaved edits are never lost silently: while editing, stepping to another
 * decision is off, and closing (Esc, the overlay, the X) or following a
 * lineage link asks first.
 */
export function DecisionDetail({
  decisionId,
  siblings,
  onNavigate,
  onClose,
}: {
  decisionId: string | null;
  /** The list currently on screen, in its on-screen order, for previous/next. */
  siblings?: Decision[];
  /** Open another decision in place (prev/next, lineage links). */
  onNavigate?: (id: string) => void;
  onClose: () => void;
}) {
  const mode = useDataMode();
  const all = useDecisions();
  const curate = useCurateDecision();
  const remove = useDeleteDecision();
  const router = useRouter();
  const { data: repos } = useRepos();
  // Prefer what's on screen, then the loaded list (instant), then a direct fetch
  // when the decision isn't loaded — a link from elsewhere, or a search result
  // beyond the first page — so the sheet always opens.
  const fromList =
    siblings?.find((d) => d.id === decisionId) ??
    all.decisions.find((d) => d.id === decisionId) ??
    null;
  const fetched = useDecision(decisionId, !fromList);
  const found = fromList ?? fetched.data ?? null;
  // Keep showing the last decision while the sheet closes (or after it's
  // deleted out of every list), instead of flashing "not found".
  const lastShown = useRef<Decision | null>(null);
  if (found) lastShown.current = found;
  const decision =
    found ??
    (lastShown.current && (decisionId === null || lastShown.current.id === decisionId)
      ? lastShown.current
      : null);
  const notFound =
    decisionId !== null &&
    decision === null &&
    (mode === 'demo' ? !all.isLoading : fetched.isError);

  // The owning repo supplies `fullName`/`defaultBranch` so relative provenance
  // refs (PR numbers, SHAs, file paths) and exemplar paths resolve to GitHub URLs.
  const repo = repos?.find((r) => r.id === decision?.repoId);
  const services = useRepoServices(decision?.repoId ?? '');
  const impact = useDecisionImpact(decisionId);

  const contentRef = useRef<HTMLDivElement>(null);
  const [editing, setEditing] = useState(false);
  // A save in flight: the draft stays until the server takes it.
  const [saving, setSaving] = useState(false);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [leave, setLeave] = useState<Leave | null>(null);

  // Reset the edit form when a *different* decision opens — keyed on the id,
  // not the object, so a background refetch mid-edit can't wipe unsaved input.
  const loadedDecisionId = decision?.id;
  // biome-ignore lint/correctness/useExhaustiveDependencies: intentionally keyed on id only
  useEffect(() => {
    setEditing(false);
    setDraft(null);
    setLeave(null);
  }, [loadedDecisionId]);

  const dirty = editing && decision !== null && draft !== null && isDraftDirty(decision, draft);

  // A reload or tab close mid-edit gets the browser's own "leave site?" prompt.
  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [dirty]);

  // Prev/next within the on-screen list (in its visible order).
  const index = siblings?.findIndex((d) => d.id === decisionId) ?? -1;
  const prev = index > 0 ? (siblings?.[index - 1] ?? null) : null;
  const next =
    index >= 0 && siblings && index < siblings.length - 1 ? (siblings[index + 1] ?? null) : null;
  const canStep = !!onNavigate && !editing;

  const go = (to: Leave) => {
    setLeave(null);
    setEditing(false);
    setDraft(null);
    if (to.kind === 'close') onClose();
    else onNavigate?.(to.id);
  };
  /** Leave now, or ask first when there are unsaved edits. */
  const guard = (to: Leave) => (dirty ? setLeave(to) : go(to));

  // Arrow keys step through the list — never while editing (or typing).
  useEffect(() => {
    if (!onNavigate || decisionId === null || editing) return;
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable))
        return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === 'ArrowLeft' && prev) onNavigate(prev.id);
      else if (e.key === 'ArrowRight' && next) onNavigate(next.id);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onNavigate, decisionId, prev, next, editing]);

  if (notFound) {
    return (
      <Sheet open onOpenChange={(o) => !o && onClose()}>
        <SheetContent className="flex w-full flex-col items-center justify-center gap-3 p-6 text-center sm:max-w-lg">
          <SearchX className="size-7 text-faint" />
          <SheetTitle>Decision not found</SheetTitle>
          <SheetDescription className="max-w-xs">
            It may have been deleted, or the link points to another workspace.
          </SheetDescription>
          <Button variant="outline" size="sm" onClick={onClose}>
            Close
          </Button>
        </SheetContent>
      </Sheet>
    );
  }
  if (!decision) return null;

  const isProposal = decision.status === 'PROPOSED';
  // "Decision" and "pattern" are the same row with a different enforcement — the
  // sheet must use the word for the half it is showing.
  const page = pageFor(decision.enforcement);
  const citedBy = impact?.findings ?? 0;
  const weight = effectiveWeight(decision.signals, decision.createdAt);
  const tier = displayTier(decision);
  const restoreTo = restoredStatus(decision.status);
  const repoWide = isRepoWideScope(decision.scope.includePaths);
  const titleMissing = draft !== null && draft.title.trim() === '';

  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(`${window.location.origin}${decisionHref(decision)}`);
      toast.success('Link copied');
    } catch {
      toast.error('Couldn’t copy link');
    }
  };

  const startEditing = () => {
    setDraft(draftOf(decision));
    setEditing(true);
  };

  const save = () => {
    if (!draft || titleMissing || saving) return;
    const moved = draft.enforcement !== decision.enforcement;
    const dest = pageFor(draft.enforcement);
    curate.edit(
      decision,
      {
        title: draft.title.trim(),
        rationale: draft.rationale,
        enforcement: draft.enforcement,
        scope: cleanScope(draft.scope),
        exemplars: cleanExemplars(draft.exemplars),
      },
      {
        // Re-classifying moves the decision to the other page, where it will
        // silently vanish from the list behind this sheet. Name the destination
        // and offer the jump, so the disappearance reads as a move.
        ...(moved
          ? {
              toast: {
                title: `Now a ${dest.noun}`,
                description: `Moved to ${dest.plural} — ${dest.hint.toLowerCase()}.`,
                action: {
                  label: dest.plural,
                  onClick: () =>
                    router.push(decisionHref({ ...decision, enforcement: dest.enforcement })),
                },
              },
            }
          : {}),
        // Close the editor only once the save holds; a failure keeps the draft
        // (the view rolls back and says why) so nothing typed is lost.
        onSuccess: () => {
          setSaving(false);
          setEditing(false);
          setDraft(null);
          if (moved) onClose();
        },
        onError: () => setSaving(false),
      },
    );
    setSaving(true);
  };

  const approveAndNext = () => {
    // The approved row leaves the queue, so pick the next one first.
    const after = next ?? prev;
    curate.approve(decision);
    if (after && onNavigate) onNavigate(after.id);
    else onClose();
  };

  const destroy = () => {
    // The success toast lives in the mutation, so a rejected delete doesn't get
    // announced as done next to its own error.
    remove.mutate({ id: decision.id, title: decision.title, noun: page.Noun });
    onClose();
  };

  const editButton = (label = 'Edit') => (
    <Button variant="outline" size="sm" onClick={startEditing}>
      <Pencil className="size-3.5" /> {label}
    </Button>
  );

  return (
    <Sheet open={decisionId !== null} onOpenChange={(o) => !o && guard({ kind: 'close' })}>
      <SheetContent
        ref={contentRef}
        // Focus the sheet itself, not its first control: that's a tooltip
        // trigger, and focusing it would pop its tooltip on every open.
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          contentRef.current?.focus();
        }}
        className="flex w-full flex-col gap-0 p-0 focus:outline-none sm:max-w-lg"
      >
        <ScrollArea className="flex-1">
          <div className="p-6">
            <div className="flex flex-wrap items-center gap-2 pr-8">
              <StatusBadge status={decision.status} />
              <EnforcementBadge enforcement={decision.enforcement} />
              {tier ? <TierBadge tier={tier} /> : null}
            </div>

            {/* Toolbar sits above the (variable-height) title so its position is
                fixed — the arrows don't move under the cursor between decisions. */}
            <div className="mt-3 flex items-center gap-1">
              {siblings && siblings.length > 1 && onNavigate ? (
                <>
                  <IconTooltip label={editing ? 'Save or cancel your edit first' : 'Previous (←)'}>
                    <span>
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        aria-label={`Previous ${page.noun}`}
                        disabled={!prev || !canStep}
                        onClick={() => prev && onNavigate(prev.id)}
                      >
                        <ChevronLeft className="size-4" />
                      </Button>
                    </span>
                  </IconTooltip>
                  <IconTooltip label={editing ? 'Save or cancel your edit first' : 'Next (→)'}>
                    <span>
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        aria-label={`Next ${page.noun}`}
                        disabled={!next || !canStep}
                        onClick={() => next && onNavigate(next.id)}
                      >
                        <ChevronRight className="size-4" />
                      </Button>
                    </span>
                  </IconTooltip>
                  {index >= 0 ? (
                    <span className="readout ml-1 text-[11px] text-faint">
                      {index + 1} / {siblings.length}
                    </span>
                  ) : null}
                </>
              ) : null}
              <Button
                size="sm"
                variant="ghost"
                className="ml-auto text-muted-foreground"
                onClick={copyLink}
              >
                <Link2 className="size-3.5" /> Copy link
              </Button>
            </div>

            {editing && draft ? (
              <>
                {/* Keep the dialog accessibly named while the visible title is
                    swapped for an edit field. */}
                <SheetTitle className="sr-only">{decision.title}</SheetTitle>
                <label htmlFor="decision-edit-title" className="sr-only">
                  Title
                </label>
                <Input
                  id="decision-edit-title"
                  value={draft.title}
                  maxLength={300}
                  aria-invalid={titleMissing}
                  aria-describedby={titleMissing ? 'decision-edit-title-error' : undefined}
                  onChange={(e) => setDraft({ ...draft, title: e.target.value })}
                  className={cn('mt-3 font-medium', titleMissing && 'border-critical')}
                />
                {titleMissing ? (
                  <p id="decision-edit-title-error" className="mt-1 text-xs text-critical">
                    A title is required.
                  </p>
                ) : null}
              </>
            ) : (
              <SheetTitle
                asChild
                className="mt-3 break-words text-lg font-semibold leading-snug tracking-tight text-foreground"
              >
                <h2>{decision.title}</h2>
              </SheetTitle>
            )}
            <SheetDescription asChild>
              <p className="mt-1.5 text-xs text-faint">
                {decision.repo}
                {tier ? ` · ${(tierMeta[tier] ?? TIER_UNKNOWN).label.toLowerCase()}` : ''} · v
                {decision.version} · updated{' '}
                <span title={absoluteDate(decision.updatedAt)}>
                  {relativeTime(decision.updatedAt)}
                </span>
              </p>
            </SheetDescription>

            {/* Lineage: this version has been replaced. */}
            {decision.supersededById && onNavigate ? (
              <button
                type="button"
                onClick={() => guard({ kind: 'navigate', id: decision.supersededById as string })}
                className="mt-4 flex w-full items-center gap-2 rounded-lg border border-drift/30 bg-drift-soft px-3 py-2 text-left text-[13px] text-drift transition-colors hover:bg-drift-soft/70"
              >
                <History className="size-4 shrink-0" />
                <span>A newer version has superseded this {page.noun}.</span>
                <ChevronRight className="ml-auto size-4 shrink-0" />
              </button>
            ) : null}

            <section className="mt-6 space-y-2">
              <SectionLabel>Enforcement</SectionLabel>
              {editing && draft ? (
                <EnforcementChoice
                  value={draft.enforcement}
                  onChange={(enforcement) => setDraft({ ...draft, enforcement })}
                />
              ) : (
                <p className="text-[13px] text-muted-foreground">{page.blurb}</p>
              )}
            </section>

            <section className="mt-6 space-y-2">
              <SectionLabel>Rationale</SectionLabel>
              {editing && draft ? (
                <Textarea
                  aria-label="Rationale"
                  value={draft.rationale}
                  onChange={(e) => setDraft({ ...draft, rationale: e.target.value })}
                  className="min-h-[120px]"
                />
              ) : decision.rationale.trim() ? (
                <Markdown>{decision.rationale}</Markdown>
              ) : (
                <p className="text-[13px] text-faint">No rationale recorded.</p>
              )}
            </section>

            <section className="mt-6 space-y-2">
              <SectionLabel>Scope</SectionLabel>
              {editing && draft ? (
                <DecisionScopeFields
                  scope={draft.scope}
                  exemplars={draft.exemplars}
                  onChange={(next) => setDraft({ ...draft, ...next })}
                  services={services}
                  noun={pageFor(draft.enforcement).noun}
                  idPrefix="decision-edit"
                />
              ) : (
                <>
                  {repoWide ? (
                    <p className="flex items-center gap-1.5 text-[13px] text-muted-foreground">
                      <Globe className="size-3.5 shrink-0 text-faint" /> Whole repository
                    </p>
                  ) : (
                    <CategoryScopeChips scope={decision.scope} limit={12} />
                  )}
                  {decision.scope.excludePaths.length > 0 ? (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-[11px] text-faint">Excludes</span>
                      {decision.scope.excludePaths.map((glob) => (
                        <span
                          key={glob}
                          className="readout max-w-full break-all rounded bg-surface-2 px-1.5 py-0.5 text-[11px] text-muted-foreground line-through decoration-faint"
                        >
                          {glob}
                        </span>
                      ))}
                    </div>
                  ) : null}
                  {decision.scope.modules.length > 0 ? (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-[11px] text-faint">Modules</span>
                      {decision.scope.modules.map((m) => (
                        <span
                          key={m}
                          className="readout max-w-full break-all rounded bg-surface-2 px-1.5 py-0.5 text-[11px] text-muted-foreground"
                        >
                          {m}
                        </span>
                      ))}
                    </div>
                  ) : null}
                </>
              )}
            </section>

            <section className="mt-6 space-y-2">
              <SectionLabel>Signals</SectionLabel>
              <div className="space-y-2.5 rounded-lg bg-surface-2 p-3.5">
                <p className="text-[13px] font-medium text-foreground">
                  {signalSummary(decision.signals, weight)}
                </p>
                <SignalRow label="Weight" value={weight} noun={page.noun} />
                <SignalRow
                  label="Confidence"
                  value={decision.signals.confidence}
                  noun={page.noun}
                />
                <SignalRow
                  label="Accept rate"
                  value={decision.signals.acceptRate}
                  noun={page.noun}
                />
                <p className="pt-0.5 text-xs text-faint">
                  Upheld {decision.signals.reinforcement}× · half-life{' '}
                  {decision.signals.halfLifeDays}d
                </p>
              </div>
            </section>

            <section className="mt-6 space-y-2">
              <SectionLabel>Impact</SectionLabel>
              {impact === undefined ? (
                <p className="text-[13px] text-faint">Checking enforcement…</p>
              ) : impact.findings === 0 ? (
                <p className="text-[13px] text-muted-foreground">
                  Not cited in any review yet — it hasn’t needed to fire.
                </p>
              ) : (
                <div className="flex items-center justify-between gap-3 rounded-lg bg-surface-2 p-3.5">
                  <div className="min-w-0 text-[13px]">
                    <p className="font-medium text-foreground">
                      Cited in {impact.findings} finding{impact.findings === 1 ? '' : 's'}
                    </p>
                    {impact.lastCitedAt ? (
                      <p className="mt-0.5 text-xs text-faint">
                        last {relativeTime(impact.lastCitedAt)}
                      </p>
                    ) : null}
                  </div>
                  <Link
                    href={`/repos/${decision.repoId}/findings?decision=${decision.id}`}
                    className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-surface hover:text-foreground"
                  >
                    <ScrollText className="size-3.5" /> View findings
                  </Link>
                </div>
              )}
            </section>

            {decision.provenance.length > 0 ? (
              <section className="mt-6 space-y-3">
                <SectionLabel>Provenance</SectionLabel>
                <ul className="space-y-3">
                  {decision.provenance.map((p, i) => {
                    const href = provenanceUrl(p, repo);
                    return (
                      <li key={`${p.kind}-${p.ref ?? i}`} className="text-[13px]">
                        <div className="flex items-start justify-between gap-3">
                          <div className="min-w-0">
                            <p className="break-words font-medium text-foreground">
                              {p.label ?? p.kind}
                            </p>
                            <p className="mt-0.5 break-all text-xs text-faint">
                              {p.ref ? <span className="readout">{p.ref}</span> : null}
                              {p.statistic ? (
                                <>
                                  {p.ref ? ' · ' : ''}
                                  <span className="readout text-success">
                                    {p.statistic.conforming}/{p.statistic.total}
                                  </span>{' '}
                                  conforming
                                  {p.statistic.note ? ` — ${p.statistic.note}` : ''}
                                </>
                              ) : null}
                            </p>
                          </div>
                          {href ? (
                            <IconTooltip label={`Open ${provenanceLinkLabel(p.kind)} on GitHub`}>
                              <a
                                href={href}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-surface-2 hover:text-foreground"
                              >
                                <ExternalLink className="size-3.5" />
                                <span className="hidden sm:inline">
                                  {provenanceLinkLabel(p.kind)}
                                </span>
                              </a>
                            </IconTooltip>
                          ) : null}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </section>
            ) : null}

            {!editing && decision.exemplars.length > 0 ? (
              <section className="mt-6 space-y-2">
                <SectionLabel>Exemplars</SectionLabel>
                <ul className="space-y-2">
                  {decision.exemplars.map((ex) => (
                    <li key={ex.path} className="text-[13px]">
                      <p className="readout break-all text-xs text-foreground">
                        {repo ? (
                          <a
                            href={githubPathUrl(repo, ex.path)}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 text-anchor hover:underline"
                          >
                            {ex.path}
                            <ExternalLink className="size-3 shrink-0" aria-hidden />
                          </a>
                        ) : (
                          ex.path
                        )}
                        {ex.symbol ? <span className="text-faint"> · {ex.symbol}</span> : null}
                      </p>
                      {ex.note ? (
                        <p className="mt-0.5 text-xs text-muted-foreground">{ex.note}</p>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}

            <section className="mt-6 space-y-3">
              <SectionLabel>History</SectionLabel>
              <DecisionHistory decision={decision} />
              <dl className="space-y-1 border-t border-border pt-3 text-[13px]">
                <div className="flex items-center justify-between gap-3">
                  <dt className="text-muted-foreground">Created</dt>
                  <dd
                    className="text-foreground"
                    title={new Date(decision.createdAt).toISOString()}
                  >
                    {absoluteDate(decision.createdAt)}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-3">
                  <dt className="text-muted-foreground">Last updated</dt>
                  <dd
                    className="text-foreground"
                    title={new Date(decision.updatedAt).toISOString()}
                  >
                    {absoluteDate(decision.updatedAt)}
                  </dd>
                </div>
                {decision.supersedesId && onNavigate ? (
                  <div className="flex items-center justify-between gap-3">
                    <dt className="text-muted-foreground">Lineage</dt>
                    <dd>
                      <button
                        type="button"
                        onClick={() =>
                          guard({ kind: 'navigate', id: decision.supersedesId as string })
                        }
                        className="inline-flex items-center gap-1 text-anchor hover:underline"
                      >
                        View the version it replaced <ChevronRight className="size-3.5" />
                      </button>
                    </dd>
                  </div>
                ) : null}
              </dl>
            </section>
          </div>
        </ScrollArea>

        <Can I="decisions.curate">
          <div className="flex flex-wrap items-center gap-2 border-t border-border px-6 py-4">
            {editing ? (
              <>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={titleMissing || saving}
                  onClick={save}
                >
                  <Check className="size-4" /> {saving ? 'Saving…' : 'Save changes'}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setEditing(false);
                    setDraft(null);
                  }}
                >
                  Cancel
                </Button>
              </>
            ) : isProposal ? (
              <>
                <Button
                  variant="primary"
                  size="sm"
                  onClick={() => {
                    curate.approve(decision);
                    onClose();
                  }}
                >
                  <Check className="size-4" /> Approve
                </Button>
                {onNavigate && (next ?? prev) ? (
                  <Button variant="outline" size="sm" onClick={approveAndNext}>
                    <SkipForward className="size-3.5" /> Approve & next
                  </Button>
                ) : null}
                {editButton()}
                <Button
                  variant="danger"
                  size="sm"
                  className="ml-auto"
                  onClick={() => {
                    curate.reject(decision);
                    onClose();
                  }}
                >
                  <X className="size-4" /> Reject
                </Button>
              </>
            ) : restoreTo ? (
              // Rejected or archived: both are reversible.
              <>
                <Button
                  variant="primary"
                  size="sm"
                  onClick={() => {
                    curate.restore(decision);
                    onClose();
                  }}
                >
                  {restoreTo === 'PROPOSED' ? (
                    <Undo2 className="size-3.5" />
                  ) : (
                    <ArchiveRestore className="size-3.5" />
                  )}
                  {restoreTo === 'PROPOSED' ? 'Restore to the queue' : 'Restore'}
                </Button>
                {decision.status === 'REJECTED' ? (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      curate.approve(decision);
                      onClose();
                    }}
                  >
                    <Check className="size-3.5" /> Approve
                  </Button>
                ) : null}
                {editButton()}
              </>
            ) : decision.status === 'ACTIVE' ? (
              <>
                {editButton(`Edit ${page.noun}`)}
                <Button
                  variant="ghost"
                  size="sm"
                  className="ml-auto text-faint hover:text-foreground"
                  onClick={() => {
                    curate.archive(decision);
                    onClose();
                  }}
                >
                  <Archive className="size-3.5" /> Archive
                </Button>
              </>
            ) : (
              editButton(`Edit ${page.noun}`)
            )}

            {editing ? null : (
              <Can I="decisions.delete">
                <ConfirmDialog
                  title={`Delete this ${page.noun}?`}
                  description={
                    <>
                      This can’t be undone — “{decision.title}” is removed permanently, along with
                      its version history.
                      {citedBy > 0
                        ? ` ${citedBy} review ${citedBy === 1 ? 'finding' : 'findings'} will lose the citation.`
                        : ''}{' '}
                      Archive instead to retire it while keeping the record.
                    </>
                  }
                  confirmLabel="Delete permanently"
                  onConfirm={destroy}
                  trigger={
                    <Button
                      variant="ghost"
                      size="sm"
                      className="ml-auto text-faint hover:text-critical"
                    >
                      <Trash2 className="size-3.5" /> Delete
                    </Button>
                  }
                />
              </Can>
            )}
          </div>
        </Can>
      </SheetContent>

      <DiscardDialog
        open={leave !== null}
        title="Discard your changes?"
        description={`Your edits to this ${page.noun} aren’t saved.`}
        onKeep={() => setLeave(null)}
        onDiscard={() => leave && go(leave)}
      />
    </Sheet>
  );
}
