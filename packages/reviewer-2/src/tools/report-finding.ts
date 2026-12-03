/**
 * ReportFindingTool — how the agent emits findings. Extends the original Python reviewer's
 * `tools/report_finding.py` (which was decision-only) with a `category`:
 *
 *  - **DRIFT** — the diff contradicts a ratified decision. Requires `decision_id`
 *    + `decision_title` (from `search_decisions`), like the Python original.
 *  - **REGRESSION** — the diff changes behaviour existing code relied on, in a
 *    caller/dependent or inside the changed code. No decision needed. It must
 *    carry its evidence: the concrete `input`, the `old_behavior` and the
 *    `new_behavior`, and a `quoted_diff` that actually appears in the diff under
 *    review (checked when the tool is given the diff). This evidence check, not
 *    the model's self-reported confidence, is what admits a REGRESSION.
 *
 * No external side effect — it accumulates a `Finding` on its own state; the loop
 * reads `.findings` after the model stops. Invalid payloads come back as a
 * graceful error for the model to self-correct.
 */

import { type Finding, type Severity, isFindingCategory, isSeverity } from '../models.js';
import { type ReviewContext, symbolIdentifier } from '../review-context.js';
import { type JsonSchema, type Tool, type ToolResult, err, ok } from './base.js';

/** A quoted line shorter than this can match unrelated code, so it proves nothing. */
const MIN_QUOTE_LINE = 12;

/** A diff or quote line without its `+`/`-`/space marker, whitespace collapsed. */
function normalizeLine(line: string): string {
  return line
    .replace(/^[+\- ]/, '')
    .trim()
    .replace(/\s+/g, ' ');
}

/**
 * True when `quote` comes from `diff`: at least one substantive line of the quote
 * matches a line of the diff (either containing the other). A quote made only of
 * short fragments (`}`, `return x`) proves nothing and is refused.
 */
export function quoteInDiff(quote: string, diff: string): boolean {
  const diffLines = diff
    .split('\n')
    .map(normalizeLine)
    .filter((l) => l.length > 0);
  const substantive = quote
    .split('\n')
    .map(normalizeLine)
    .filter((l) => l.length >= MIN_QUOTE_LINE);
  return substantive.some((q) =>
    diffLines.some((d) => d.includes(q) || (d.length >= MIN_QUOTE_LINE && q.includes(d))),
  );
}

export interface ReportFindingOptions {
  /** The diff under review; when given, a REGRESSION's quoted_diff must come from it. */
  diff?: string;
  /**
   * What the review has shown the model. When given, every symbol a REGRESSION
   * names in impacted_symbols must appear in code it was shown (the diff, a file
   * it read) — a caller picked from a list and
   * never opened is a guess, not evidence.
   */
  context?: ReviewContext;
}

export class ReportFindingTool implements Tool {
  readonly name = 'report_finding';
  readonly description =
    'Record one finding; call it once per distinct problem. Set `category`. ' +
    '"REGRESSION": the diff changes behaviour existing code relied on, either in a ' +
    'caller/dependent or inside the changed code itself. Provide input (the concrete ' +
    'input or call), old_behavior and new_behavior (what the old and the new code do ' +
    'with it), quoted_diff (lines copied exactly from the diff that cause it; quotes that ' +
    'are not in the diff are rejected), impacted_symbols (the broken callers, or the ' +
    'changed function when the break is inside it) and a short explanation. No decision ' +
    'is needed; every symbol you name must be code you have read. "DRIFT": the diff ' +
    'contradicts a decision returned by search_decisions. ' +
    'Provide decision_id and decision_title from that result and quoted_decision. A ' +
    'malformed payload is rejected with the reason, and nothing is recorded until it is ' +
    'sent again correctly. The host keeps the highest-confidence few findings.';
  readonly inputSchema: JsonSchema = {
    type: 'object',
    properties: {
      category: {
        type: 'string',
        enum: ['REGRESSION', 'DRIFT'],
        description: 'REGRESSION (broken caller) or DRIFT (violated decision). Defaults to DRIFT.',
      },
      decision_id: {
        type: 'string',
        description: 'DRIFT: the id of the contradicted decision (from search_decisions).',
      },
      input: {
        type: 'string',
        description: 'REGRESSION: the concrete input, call or caller that now behaves differently.',
      },
      old_behavior: {
        type: 'string',
        description: 'REGRESSION: what the old code did with that input.',
      },
      new_behavior: {
        type: 'string',
        description: 'REGRESSION: what the new code does with it instead.',
      },
      decision_title: { type: 'string', description: 'DRIFT: the decision title.' },
      decision_source: { type: 'string', description: 'DRIFT: where the decision is documented.' },
      impacted_symbols: {
        type: 'array',
        items: { type: 'string' },
        description:
          'REGRESSION: the callers the change breaks, or the changed function when the break is inside it.',
      },
      confidence: {
        type: 'number',
        minimum: 0,
        maximum: 1,
        description: 'Your probability, from 0 to 1, that this finding is real.',
      },
      explanation: {
        type: 'string',
        description:
          'Under 150 words. REGRESSION: the input, the old outcome, the new outcome, and who ' +
          'is affected. DRIFT: which decision is contradicted, and how.',
      },
      quoted_diff: {
        type: 'string',
        description:
          'Lines copied exactly from the diff (the surrounding function/branch — not a single ' +
          'line) that show the break or contradiction in context, ~3–15 lines.',
      },
      quoted_decision: {
        type: 'string',
        description: 'DRIFT: the specific sentence(s) from the decision being contradicted.',
      },
      severity: {
        type: 'string',
        enum: ['low', 'medium', 'high'],
        description: 'Severity rating. Default medium.',
      },
    },
    required: ['confidence', 'explanation'],
  };

  readonly findings: Finding[] = [];

  constructor(private readonly options: ReportFindingOptions = {}) {}

  async invoke(args: Record<string, unknown>): Promise<ToolResult> {
    const category = isFindingCategory(args.category) ? args.category : 'DRIFT';
    const problems: string[] = [];

    const asString = (key: string): string => (typeof args[key] === 'string' ? args[key] : '');
    const explanation = asString('explanation');
    if (!explanation) problems.push('explanation is required');

    const confidence = args.confidence;
    if (typeof confidence !== 'number' || confidence < 0 || confidence > 1) {
      problems.push('confidence must be a number in [0,1]');
    }

    const decisionId = asString('decision_id');
    const decisionTitle = asString('decision_title');
    const quotedDiff = asString('quoted_diff');

    // Category-specific requirements.
    if (category === 'DRIFT') {
      if (!decisionId) problems.push('DRIFT findings require decision_id (from search_decisions)');
      if (!decisionTitle) problems.push('DRIFT findings require decision_title');
    } else {
      if (!quotedDiff)
        problems.push('REGRESSION findings require quoted_diff (the breaking change)');
      else if (this.options.diff !== undefined && !quoteInDiff(quotedDiff, this.options.diff))
        problems.push('quoted_diff must be lines copied exactly from the diff under review');
      for (const field of ['input', 'old_behavior', 'new_behavior']) {
        if (!asString(field).trim()) problems.push(`REGRESSION findings require ${field}`);
      }
    }

    const impactedSymbols = Array.isArray(args.impacted_symbols)
      ? args.impacted_symbols.filter((s): s is string => typeof s === 'string')
      : [];
    const context = this.options.context;
    if (category === 'REGRESSION' && context) {
      const unseen = impactedSymbols.filter((s) => {
        const id = symbolIdentifier(s);
        return id !== undefined && !context.saw(id);
      });
      if (unseen.length > 0)
        problems.push(
          `impacted_symbols names code you have not read: ${unseen.join(', ')}. Read it (read_file_context) and confirm the break, or leave it out`,
        );
    }

    if (problems.length > 0) {
      return err('rejected — invalid finding payload', problems.join('; '));
    }

    const severity: Severity = isSeverity(args.severity) ? args.severity : 'medium';
    const finding: Finding = {
      category,
      severity,
      confidence: confidence as number,
      explanation,
      quotedDiff,
      quotedDecision: asString('quoted_decision'),
      impactedSymbols,
      ...(category === 'REGRESSION'
        ? {
            input: asString('input').trim(),
            oldBehavior: asString('old_behavior').trim(),
            newBehavior: asString('new_behavior').trim(),
          }
        : {}),
      ...(decisionId ? { decisionId } : {}),
      ...(decisionTitle ? { decisionTitle } : {}),
      ...(asString('decision_source') ? { decisionSource: asString('decision_source') } : {}),
    };
    this.findings.push(finding);
    const label =
      category === 'DRIFT' ? decisionTitle : `regression in ${impactedSymbols[0] ?? 'caller'}`;
    return ok(`recorded ${category} finding #${this.findings.length} (${label})`, {
      accepted: true,
      finding_count_so_far: this.findings.length,
    });
  }
}
