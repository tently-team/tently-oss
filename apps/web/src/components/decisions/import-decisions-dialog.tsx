'use client';

import {
  DecisionFieldsEditor,
  cleanDecisionInput,
} from '@/components/decisions/decision-fields-editor';
import { DiscardDialog } from '@/components/decisions/discard-dialog';
import { EnforcementBadge } from '@/components/domain-badges';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { IconTooltip } from '@/components/ui/tooltip';
import type { CreateDecisionInput, DuplicateRef } from '@/lib/api';
import {
  DECISIONS_PAGE,
  type EnforcementPage,
  PATTERNS_PAGE,
  decisionHref,
  enforcementHref,
  pageFor,
  sharedPage,
} from '@/lib/decisions';
import { useImportDecisions, useSaveImportedDecisions } from '@/lib/queries/decisions';
import { useDataMode } from '@/lib/queries/mode';
import { useRepoServices } from '@/lib/queries/repos';
import { isRepoWideScope, serviceKeyForPaths } from '@/lib/services';
import type { DecisionEnforcement, RepoService } from '@/lib/types';
import { cn } from '@/lib/utils';
import {
  Boxes,
  ChevronDown,
  CopyCheck,
  FileText,
  FileUp,
  Globe,
  Loader2,
  Quote,
} from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useEffect, useId, useState } from 'react';

/** Button labels stepped through while the single extract request runs. */
const EXTRACT_PHASES = ['Reading document…', 'Extracting rules…', 'Almost done…'];

/** What the import accepts — the extensions the server can read. */
const ACCEPT = '.pdf,.txt,.md,.markdown,.docx';

/** A candidate in review: the (editable) decision, the excerpt it came from, and UI state. */
interface Row {
  decision: CreateDecisionInput;
  /** Verbatim excerpt from the uploaded doc this decision was extracted from. */
  sourceQuote: string;
  /** The stored decision this one repeats — the server found it; null when new. */
  duplicateOf: DuplicateRef | null;
  selected: boolean;
  expanded: boolean;
}

/**
 * "3 decisions", "2 patterns", or "2 decisions and 1 pattern" — the words for a
 * set of rows, so a patterns import never says "decisions". Pure — exported
 * for tests.
 */
export function countLabel(enforcements: DecisionEnforcement[]): string {
  const words = (n: number, page: EnforcementPage) =>
    `${n} ${n === 1 ? page.noun : page.plural.toLowerCase()}`;
  const shared = sharedPage(enforcements);
  if (shared || enforcements.length === 0) {
    return words(enforcements.length, shared ?? DECISIONS_PAGE);
  }
  const rules = enforcements.filter((e) => e === 'BLOCKING').length;
  return `${words(rules, DECISIONS_PAGE)} and ${words(enforcements.length - rules, PATTERNS_PAGE)}`;
}

/** Marks a candidate the store already states — the reviewer decides, not us. */
function DuplicateChip({ duplicateOf }: { duplicateOf: DuplicateRef }) {
  return (
    <IconTooltip label={`Already saved as “${duplicateOf.title}”`}>
      <span
        // Focusable so the tooltip (what it duplicates) is reachable by keyboard.
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a tooltip trigger
        tabIndex={0}
        className="flex cursor-help items-center gap-1 rounded-md bg-surface-2 px-1.5 py-0.5 text-[11px] text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-anchor/40"
      >
        <CopyCheck className="size-3 shrink-0 text-faint" />
        Already saved
      </span>
    </IconTooltip>
  );
}

/**
 * Where this candidate will land once saved — the same answer the Decisions tree
 * gives. Shown on the collapsed row because a reviewer scanning a dozen candidates
 * needs to see "all of these are repo-wide" without expanding every one.
 */
function ScopeChip({
  includePaths,
  services,
}: {
  includePaths: string[];
  services: RepoService[];
}) {
  const repoWide = isRepoWideScope(includePaths);
  const serviceKey = repoWide ? null : serviceKeyForPaths(includePaths, services);
  const service = serviceKey === null ? null : services.find((s) => s.key === serviceKey);
  const label = repoWide ? 'Whole repository' : (service?.label ?? includePaths.join(', '));
  return (
    <span className="flex items-center gap-1 rounded-md bg-surface-2 px-1.5 py-0.5 text-[11px] text-muted-foreground">
      {repoWide ? (
        <Globe className="size-3 shrink-0 text-faint" />
      ) : (
        <Boxes className="size-3 shrink-0 text-faint" />
      )}
      <span className="max-w-[16rem] truncate">{label}</span>
    </span>
  );
}

/**
 * Two-step import: upload a project doc (PDF/Word/text/Markdown), preview the
 * decisions and patterns the model extracts, edit/deselect any, then save the
 * kept ones. The file is never stored — extraction happens in one request and
 * only the confirmed rows persist. Candidates the store already states arrive
 * unchecked.
 *
 * Extraction is slow and paid, so its result is never dropped silently: closing
 * (Esc, the overlay, the X) or going Back with candidates on screen asks first.
 */
export function ImportDecisionsDialog({
  repoId,
  open,
  onOpenChange,
}: {
  repoId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const mode = useDataMode();
  const router = useRouter();
  const inputId = useId();
  const [file, setFile] = useState<File | null>(null);
  const [rows, setRows] = useState<Row[] | null>(null);
  const [dragging, setDragging] = useState(false);
  /** A pending discard: what to do once the user confirms throwing the rows away. */
  const [confirmDiscard, setConfirmDiscard] = useState<null | 'close' | 'back'>(null);
  const extract = useImportDecisions();
  const save = useSaveImportedDecisions(repoId, {
    // Saved rows land on the Active tab, out of sight — View goes to them.
    onView: (created) => {
      const [first] = created;
      if (!first) return;
      const shared = sharedPage(created.map((d) => d.enforcement));
      router.push(
        created.length === 1
          ? decisionHref(first)
          : `${enforcementHref(repoId, shared ?? pageFor(first.enforcement))}?tab=active`,
      );
    },
  });
  const services = useRepoServices(repoId);

  // Fresh state each open.
  useEffect(() => {
    if (open) {
      setFile(null);
      setRows(null);
      setConfirmDiscard(null);
    }
  }, [open]);

  // The extract is one request that parses the file then runs the model — two
  // phases the client can't observe. Step the button label through them on a timer
  // so it reflects roughly what's happening (no real progress to report).
  const [extractPhase, setExtractPhase] = useState(0);
  useEffect(() => {
    if (!extract.isPending) {
      setExtractPhase(0);
      return;
    }
    const toExtracting = setTimeout(() => setExtractPhase(1), 1500);
    const toAlmost = setTimeout(() => setExtractPhase(2), 6000);
    return () => {
      clearTimeout(toExtracting);
      clearTimeout(toAlmost);
    };
  }, [extract.isPending]);

  const runExtract = () => {
    if (!file) return;
    extract.mutate(
      { repoId, file },
      {
        onSuccess: (candidates) =>
          setRows(
            candidates.map((c) => ({
              decision: c.decision,
              sourceQuote: c.sourceQuote,
              duplicateOf: c.duplicateOf,
              // A rule the store already states arrives unchecked: saving it would
              // be a no-op server-side, and pre-checking it hides the conflict.
              selected: c.duplicateOf === null,
              expanded: false,
            })),
          ),
      },
    );
  };

  const setRow = (i: number, partial: Partial<Row>) =>
    setRows((prev) => prev?.map((r, j) => (j === i ? { ...r, ...partial } : r)) ?? prev);

  const selected = rows?.filter((r) => r.selected) ?? [];
  const selectedCount = selected.length;
  const allSelected = rows !== null && rows.length > 0 && selectedCount === rows.length;
  const duplicateCount = rows?.filter((r) => r.duplicateOf !== null).length ?? 0;
  const inReview = rows !== null && rows.length > 0;

  const runSave = () => {
    if (selectedCount === 0) return;
    save.mutate(
      selected.map((r) => cleanDecisionInput(r.decision)),
      { onSuccess: () => onOpenChange(false) },
    );
  };

  // Leaving the review step throws the extraction away — ask first.
  const requestClose = (next: boolean) => {
    if (next) return onOpenChange(true);
    if (inReview && !save.isPending) setConfirmDiscard('close');
    else onOpenChange(false);
  };
  const requestBack = () => (inReview ? setConfirmDiscard('back') : setRows(null));
  const discard = () => {
    const then = confirmDiscard;
    setConfirmDiscard(null);
    setRows(null);
    if (then === 'close') onOpenChange(false);
  };

  const pickFile = (picked: File | null | undefined) => {
    if (picked) setFile(picked);
  };

  return (
    <Dialog open={open} onOpenChange={requestClose}>
      <DialogContent className="flex max-h-[85vh] w-full max-w-2xl flex-col gap-0 overflow-hidden p-0">
        <DialogHeader className="shrink-0 border-b border-border px-6 py-4 pr-12">
          <DialogTitle>Import from a document</DialogTitle>
          <DialogDescription>
            Upload a PRD, spec, ADR, or rules doc. Tently finds the decisions and patterns in it for
            you to review. Nothing is saved until you confirm, and the file itself is never stored.
          </DialogDescription>
        </DialogHeader>

        <div className="min-h-0 flex-1 overflow-y-auto px-6 py-4">
          {mode === 'demo' ? (
            <p className="py-8 text-center text-sm text-muted-foreground">
              Sign in with a connected workspace to import decisions and patterns from documents.
            </p>
          ) : rows === null ? (
            // ── Step 1: pick (or drop) a file and extract ──────────────────────
            <div className="space-y-3">
              <label
                htmlFor={inputId}
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragging(true);
                }}
                onDragLeave={() => setDragging(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragging(false);
                  pickFile(e.dataTransfer.files?.[0]);
                }}
                className={cn(
                  'flex cursor-pointer flex-col items-center gap-2 rounded-xl border border-dashed px-4 py-10 text-center transition-colors',
                  // The input is visually hidden, not display:none — Tab reaches it
                  // and the drop zone shows its focus.
                  'focus-within:ring-2 focus-within:ring-anchor/40',
                  dragging
                    ? 'border-anchor bg-anchor/[0.06]'
                    : 'border-border bg-surface-2/30 hover:border-border-strong hover:bg-surface-2/50',
                )}
              >
                {file ? (
                  <FileText className="size-7 text-anchor" />
                ) : (
                  <FileUp className="size-7 text-faint" />
                )}
                <span className="max-w-full truncate text-sm font-medium text-foreground">
                  {file
                    ? file.name
                    : dragging
                      ? 'Drop to choose it'
                      : 'Choose a file or drop it here'}
                </span>
                <span className="text-[11px] text-faint">PDF · Word (.docx) · text · Markdown</span>
                <input
                  id={inputId}
                  type="file"
                  accept={ACCEPT}
                  className="sr-only"
                  onChange={(e) => pickFile(e.target.files?.[0])}
                />
              </label>
              <Button
                variant="primary"
                size="md"
                className="w-full"
                disabled={!file || extract.isPending}
                onClick={runExtract}
              >
                {extract.isPending ? <Loader2 className="size-4 animate-spin" /> : null}
                {extract.isPending ? EXTRACT_PHASES[extractPhase] : 'Find decisions and patterns'}
              </Button>
            </div>
          ) : rows.length === 0 ? (
            // ── Extracted nothing ──────────────────────────────────────────────
            <div className="flex flex-col items-center gap-3 py-10 text-center">
              <FileText className="size-7 text-faint" />
              <p className="max-w-sm text-sm text-muted-foreground">
                No architecturally significant decisions or patterns were found in this document.
                Most product docs yield none — try a rules file, ADR, or design doc.
              </p>
              <Button variant="outline" size="sm" onClick={() => setRows(null)}>
                Try another file
              </Button>
            </div>
          ) : (
            // ── Step 2: review, edit, select ───────────────────────────────────
            <div className="space-y-2">
              <div className="flex items-center justify-between px-0.5 pb-1">
                <span className="text-xs font-medium text-muted-foreground">
                  {rows.length} candidate{rows.length === 1 ? '' : 's'} found
                  {duplicateCount > 0 ? (
                    <span className="text-faint"> · {duplicateCount} already saved</span>
                  ) : null}
                </span>
                <button
                  type="button"
                  className="text-xs font-medium text-anchor hover:underline"
                  onClick={() =>
                    setRows((prev) => prev?.map((r) => ({ ...r, selected: !allSelected })) ?? prev)
                  }
                >
                  {allSelected ? 'Deselect all' : 'Select all'}
                </button>
              </div>

              {rows.map((row, i) => {
                const detailsId = `${inputId}-row-${i}`;
                return (
                  <div
                    // biome-ignore lint/suspicious/noArrayIndexKey: positional rows
                    key={i}
                    className={cn(
                      'overflow-hidden rounded-lg border transition-colors',
                      row.selected
                        ? 'border-border-strong bg-surface'
                        : 'border-border bg-surface/50',
                    )}
                  >
                    <div className="flex items-start gap-3 p-3">
                      <Checkbox
                        checked={row.selected}
                        onChange={(e) => setRow(i, { selected: e.target.checked })}
                        className="mt-0.5"
                        aria-label={`Include “${row.decision.title || 'untitled'}”`}
                      />
                      <button
                        type="button"
                        onClick={() => setRow(i, { expanded: !row.expanded })}
                        aria-expanded={row.expanded}
                        aria-controls={detailsId}
                        className="flex min-w-0 flex-1 items-start gap-3 text-left"
                      >
                        <span className="min-w-0 flex-1">
                          <span
                            className={cn(
                              'block text-sm font-medium leading-snug',
                              row.expanded ? '' : 'line-clamp-2',
                              row.selected ? 'text-foreground' : 'text-muted-foreground',
                            )}
                          >
                            {row.decision.title || '(untitled)'}
                          </span>
                          <span className="mt-1.5 flex flex-wrap items-center gap-2">
                            <EnforcementBadge enforcement={row.decision.enforcement} />
                            <ScopeChip
                              includePaths={row.decision.scope.includePaths}
                              services={services}
                            />
                            <span className="text-[11px] text-faint">
                              {Math.round((row.decision.signals?.confidence ?? 0) * 100)}%
                              confidence
                            </span>
                          </span>
                          {row.sourceQuote && !row.expanded ? (
                            <span className="mt-2 flex items-start gap-1.5 text-[11px] italic leading-snug text-muted-foreground">
                              <Quote className="mt-0.5 size-3 shrink-0 text-faint" />
                              <span className="line-clamp-2">{row.sourceQuote}</span>
                            </span>
                          ) : null}
                        </span>
                        <ChevronDown
                          className={cn(
                            'mt-0.5 size-4 shrink-0 text-faint transition-transform',
                            row.expanded && 'rotate-180',
                          )}
                        />
                      </button>
                      {row.duplicateOf ? <DuplicateChip duplicateOf={row.duplicateOf} /> : null}
                    </div>
                    {row.expanded ? (
                      <div
                        id={detailsId}
                        className="space-y-4 border-t border-border bg-surface-2/30 p-4"
                      >
                        {row.sourceQuote ? (
                          <div className="rounded-md border border-border bg-surface/60 p-3">
                            <span className="mb-1 flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wide text-faint">
                              <Quote className="size-3" /> From the document
                            </span>
                            <p className="text-[13px] italic leading-relaxed text-muted-foreground">
                              “{row.sourceQuote}”
                            </p>
                          </div>
                        ) : null}
                        <DecisionFieldsEditor
                          value={row.decision}
                          onChange={(decision) => setRow(i, { decision })}
                          idPrefix={`import-${i}`}
                          services={services}
                        />
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {inReview ? (
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-border px-6 py-4">
            <span className="text-[13px] text-muted-foreground">
              {selectedCount} of {rows.length} selected
            </span>
            <div className="flex gap-2">
              <Button variant="outline" size="sm" onClick={requestBack}>
                Back
              </Button>
              <Button
                variant="primary"
                size="sm"
                disabled={selectedCount === 0 || save.isPending}
                onClick={runSave}
              >
                {save.isPending ? <Loader2 className="size-3.5 animate-spin" /> : null}
                Save {countLabel(selected.map((r) => r.decision.enforcement))}
              </Button>
            </div>
          </div>
        ) : null}
      </DialogContent>

      <DiscardDialog
        open={confirmDiscard !== null}
        title="Discard the extracted candidates?"
        description={
          <>
            {rows?.length ?? 0} candidate{rows?.length === 1 ? '' : 's'}
            {file ? ` from ${file.name}` : ''} {rows?.length === 1 ? 'isn’t' : 'aren’t'} saved.
            Getting them back means extracting the document again.
          </>
        }
        onKeep={() => setConfirmDiscard(null)}
        onDiscard={discard}
      />
    </Dialog>
  );
}
