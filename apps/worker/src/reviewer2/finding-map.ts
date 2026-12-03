/**
 * finding-map — translate a `@repo/reviewer-2` `Finding` (the Python-shaped
 * design-intent regression) into the host's `@repo/core` `Finding` at the
 * boundary. Every reviewer-2 finding is a DRIFT (it cites a decision it
 * contradicts), so `category` is fixed; the interesting work is deriving a
 * location + evidence the strict `findingSchema` will accept.
 *
 * The location is recovered from the raw unified diff: reviewer-2 quotes a diff
 * snippet but not the file it came from, so we scan `+++ b/<path>` headers and
 * hunks for the quoted line. Anything that still fails validation is dropped
 * (logged) rather than thrown — one malformed finding must not fail the review.
 */
import { type Finding as CoreFinding, findingSchema } from '@repo/core';
import type { Finding } from '@repo/reviewer-2';
import { log } from '../logger.js';

/** A canonical UUID — `decisionId` is only carried through when it is one. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** reviewer-2 severity → core severity ladder. */
const SEVERITY_MAP: Record<Finding['severity'], CoreFinding['severity']> = {
  low: 'LOW',
  medium: 'MEDIUM',
  high: 'HIGH',
};

/** First non-empty, trimmed line of `text` — used to title a REGRESSION finding. */
function firstLine(text: string): string {
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (t) return t;
  }
  return '';
}

export function mapFindingToCore(pf: Finding, opts: { rawDiff: string }): CoreFinding | null {
  const located = locateInDiff(opts.rawDiff, pf.quotedDiff);
  const { path } = located;
  const startLine = located.line ?? 1;

  const evidence: CoreFinding['evidence'] = [
    {
      path,
      startLine,
      // Guaranteed non-empty (schema requires min 1): fall back through the
      // finding's other prose if the quoted diff is somehow empty.
      quote: pf.quotedDiff || pf.explanation || pf.decisionTitle || 'reviewer-2 finding',
    },
  ];
  if (pf.quotedDecision.trim().length > 0) {
    evidence.push({ path: pf.decisionSource || path, startLine: 1, quote: pf.quotedDecision });
  }

  // Title: DRIFT reads from the decision; REGRESSION from the explanation/caller.
  const title = (
    pf.category === 'DRIFT'
      ? pf.decisionTitle?.trim() || 'Design-intent regression'
      : firstLine(pf.explanation) ||
        (pf.impactedSymbols[0] ? `Regression in ${pf.impactedSymbols[0]}` : 'Regression')
  ).slice(0, 300);

  const body =
    pf.explanation.trim() ||
    (pf.category === 'DRIFT'
      ? 'The change contradicts a recorded decision.'
      : 'The change breaks a caller.');
  const candidate = {
    category: pf.category,
    // A possible regression is a note, never an alarm: INFO never blocks a check.
    severity: pf.possible ? 'INFO' : SEVERITY_MAP[pf.severity],
    confidence: pf.confidence,
    title,
    body: pf.possible
      ? `**Possible regression, not confirmed.** Worth a check before merging.\n\n${body}`
      : body,
    location: located.line !== undefined ? { path, line: located.line } : { path },
    impactedSymbolUids: pf.impactedSymbols,
    // Only carry a real UUID decisionId, and only for DRIFT.
    ...(pf.category === 'DRIFT' && pf.decisionId && UUID_RE.test(pf.decisionId)
      ? { decisionId: pf.decisionId }
      : {}),
    evidence,
  };

  const parsed = findingSchema.safeParse(candidate);
  if (!parsed.success) {
    log.warn('reviewer2: dropping finding that failed schema validation', {
      decisionId: pf.decisionId,
      error: parsed.error.message,
    });
    return null;
  }
  return parsed.data;
}

interface DiffLocation {
  path: string;
  /** 1-based new-file line the quote anchors to; omitted when unknown/deletion. */
  line?: number;
}

/** Strip a unified-diff line marker (`+`/`-`/space) and surrounding whitespace. */
function stripMarker(line: string): string {
  return line.replace(/^[+\- ]/, '').trim();
}

/** Extract the file path from a `+++ b/<path>` header (null for `/dev/null`). */
function parsePlusPath(header: string): string | undefined {
  let path = header.slice(4).trim();
  // git diffs put trailing timestamp/mode metadata after a tab.
  const tab = path.indexOf('\t');
  if (tab >= 0) path = path.slice(0, tab);
  if (path === '/dev/null' || path.length === 0) return undefined;
  if (path.startsWith('b/')) path = path.slice(2);
  return path.length > 0 ? path : undefined;
}

/**
 * Shortest quote fragment worth matching on. Anything shorter (`}`, `return`,
 * a bare identifier) collides across unrelated files and mis-anchors the finding.
 */
const MIN_MATCH_LEN = 12;

/**
 * Find the file + line the quoted diff snippet belongs to. Walks `+++ b/` file
 * headers and `@@` hunks tracking the new-file line number, and anchors to the
 * first **added** (`+`) line that substantively matches a line of the quote.
 *
 * Only added lines are considered (the quote is the change the agent flagged),
 * and only on fragments of at least {@link MIN_MATCH_LEN} chars — matching
 * context/deleted lines or trivial fragments is what previously anchored a
 * finding onto an unrelated file that merely shared a common line. Falls back to
 * the first file header, then `'unknown'`.
 */
function locateInDiff(rawDiff: string, quotedDiff: string): DiffLocation {
  const needles = quotedDiff
    .split('\n')
    .map(stripMarker)
    .filter((l) => l.length >= MIN_MATCH_LEN);

  let firstPath: string | undefined;
  let currentPath: string | undefined;
  let newLineNo = 0;

  for (const raw of rawDiff.split('\n')) {
    if (raw.startsWith('+++ ')) {
      currentPath = parsePlusPath(raw);
      if (currentPath !== undefined && firstPath === undefined) firstPath = currentPath;
      continue;
    }
    const hunk = raw.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      newLineNo = Number.parseInt(hunk[1] ?? '0', 10);
      continue;
    }
    if (currentPath === undefined) continue;

    const kind = raw[0];
    if (kind !== '+' && kind !== '-' && kind !== ' ') continue;

    // Only added lines can anchor a finding — that's the change being flagged.
    if (kind === '+') {
      const content = stripMarker(raw);
      if (
        content.length >= MIN_MATCH_LEN &&
        needles.some((n) => content.includes(n) || n.includes(content))
      ) {
        return { path: currentPath, line: newLineNo };
      }
    }
    // Added/context lines advance the new-file counter; deletions don't.
    if (kind === '+' || kind === ' ') newLineNo++;
  }

  return { path: firstPath ?? 'unknown' };
}
