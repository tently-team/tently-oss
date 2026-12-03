/**
 * `verifyFindings` — the orchestrator's final stage: a per-finding, **clean-context**
 * adversarial verify pass over `synthesize`'s (and the evidence gate's) surviving
 * `Finding[]`.
 *
 * The precision problem this solves: by the time a finding reaches this stage it has
 * already survived a plan → investigate → synthesize pipeline that saw the whole diff,
 * every hypothesis, and every packet's reasoning. A model that has been immersed in
 * that much context tends to rationalize its own prior conclusions rather than
 * re-examine them — the classic "confirmation" failure mode of multi-turn agentic
 * review. The fix is architectural, not a better prompt: give each finding its OWN
 * fresh model call whose input is deliberately narrow — the finding's claim (title +
 * body), its `category`/`severity`, its own evidence quotes, only the diff hunk(s) its
 * `location` actually concerns (`extractConcernedHunks`), and the text of the decision
 * it cites, if any. The verifier never sees investigator trajectories, evidence
 * packets, the plan, or the full diff — it has no memory of how the finding was
 * reached, only whether the finding, read cold, is actually supported by what it
 * cites. This is what "clean-context" means here: a fresh, adversarial second opinion
 * that cannot be talked into agreeing with itself.
 *
 * Each finding is verified independently (`Promise.all`, one `generateObject` call per
 * finding) and the result order mirrors the input order regardless of which call
 * resolves first. A `reject` verdict drops the finding and emits a `verify_rejected`
 * event; an `uphold` verdict keeps the finding but REPLACES its `confidence` with the
 * verifier's own — an independently produced number is worth more than the number the
 * finding arrived with, precisely because it wasn't rationalized alongside the claim.
 *
 * Defensive default: if the model call itself fails (network error, or a malformed
 * response that fails `generateObject`'s schema and throws), the finding is treated as
 * UPHELD with its original confidence rather than dropped. A verifier outage is an
 * infrastructure failure, not evidence the finding is wrong — silently deleting real
 * findings because the verify stage happened to be unavailable would be worse than
 * skipping verification for that one finding.
 */
import type { CallAttribution, Finding, ModelTier, ReviewPreamble } from '@repo/core';
import { findingSchema, truncateToTokens, verifyVerdictSchema } from '@repo/core';
import { generateObject } from 'ai';
import type { GetModel } from './reviewer.js';
import { DEFAULT_MODEL_MAX_RETRIES, wrapUntrusted } from './reviewer.js';

/**
 * Per-call output-token ceiling for the verify stage's single structured call
 * per finding. Doubled from the original 1024 for the same reasoning-vs-output
 * budget headroom as `plan.ts`'s `DEFAULT_PLAN_MAX_TOKENS` — a thrown call is
 * already caught just below and upholds the finding as-is, so this bump only
 * reduces how often that (already-safe) fallback fires and a finding loses its
 * independent re-verification for no reason.
 */
export const DEFAULT_VERIFY_MAX_TOKENS = 2048;

/** Lines of slack on either side of a hunk's new-file line range that still count as "concerns" a line. */
export const HUNK_LINE_SLACK = 3;

/** Cap on the diff text `extractConcernedHunks` returns, in (estimated) tokens. */
export const MAX_HUNK_TOKENS = 3000;

/** One verify-stage event: a finding was rejected by the clean-context verifier. */
export interface VerifyRejectedEvent {
  type: 'verify_rejected';
}

export interface VerifyInput {
  findings: Finding[];
  /** Stage A's deterministic assembly — only `strippedDiff` and `candidateDecisions` are read. */
  preamble: ReviewPreamble;
  /** System prompt text. Source of truth is `prompts/verify-system.md`. */
  systemPrompt: string;
}

export interface VerifyDeps {
  getModel: GetModel;
  attribution?: CallAttribution;
  /** Model tier the verifier runs on. Defaults to `'judge'`. */
  tier?: ModelTier;
  /** Per-call output-token ceiling. Defaults to `DEFAULT_VERIFY_MAX_TOKENS`. */
  maxTokens?: number;
}

export interface VerifyResult {
  /** Upheld findings, in the same order as `VerifyInput.findings`, confidence replaced. */
  findings: Finding[];
  /** One event per rejected finding, in resolution order. */
  events: VerifyRejectedEvent[];
}

// ---------------------------------------------------------------------------
// extractConcernedHunks — pure, no I/O
// ---------------------------------------------------------------------------

/** `diff --git a/<old> b/<new>` — the section boundary for one file (mirrors `preamble.ts`). */
const DIFF_GIT_RE = /^diff --git a\/(.+?) b\/(.+)$/;
/** Unified-diff hunk header: `@@ -oldStart[,oldLines] +newStart[,newLines] @@ ...`. */
const HUNK_HEADER_RE = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/;

interface DiffSection {
  /** The section's own `diff --git a/... b/...` header line. */
  header: string;
  aPath: string;
  bPath: string;
  /** Every line of the section, including the header. */
  lines: string[];
}

/** Split a unified diff into one section per `diff --git` header, same shape as `preamble.ts`. */
function splitDiffSections(diff: string): DiffSection[] {
  const lines = diff.split('\n');
  const sections: DiffSection[] = [];
  let current: string[] | undefined;
  let aPath = '';
  let bPath = '';
  for (const line of lines) {
    const match = DIFF_GIT_RE.exec(line);
    if (match) {
      if (current) sections.push({ header: current[0]!, aPath, bPath, lines: current });
      current = [line];
      aPath = match[1] ?? '';
      bPath = match[2] ?? '';
    } else if (current) {
      current.push(line);
    }
  }
  if (current) sections.push({ header: current[0]!, aPath, bPath, lines: current });
  return sections;
}

interface ParsedHunk {
  /** Header line + content lines for this hunk only. */
  lines: string[];
  /** Inclusive new-file line range this hunk covers. */
  newStart: number;
  newEnd: number;
}

/** Parse every `@@ ... @@` hunk in a file section's lines into its new-file line range. */
function parseHunks(sectionLines: string[]): ParsedHunk[] {
  const hunks: ParsedHunk[] = [];
  let current: ParsedHunk | undefined;
  for (const line of sectionLines) {
    const match = HUNK_HEADER_RE.exec(line);
    if (match) {
      if (current) hunks.push(current);
      const newStart = Number(match[1]);
      // A hunk header omits the count when it's exactly 1 (`@@ -12 +12 @@`).
      const newLines = match[2] !== undefined ? Number(match[2]) : 1;
      current = { lines: [line], newStart, newEnd: newStart + Math.max(0, newLines - 1) };
    } else if (current) {
      current.lines.push(line);
    }
  }
  if (current) hunks.push(current);
  return hunks;
}

/**
 * Isolate the part of a unified diff the verifier is allowed to see for one
 * finding: the `diff --git a/... b/...` section for `path`, narrowed to just
 * the hunk(s) whose new-file line range covers `line` (with `HUNK_LINE_SLACK`
 * lines of neighborly slack either side — "at/near the line" is still a hit).
 *
 * Falls back to the file's whole diff section when `line` is undefined or no
 * hunk matches it, and to `''` when `path` isn't found in the diff at all
 * (deleted-then-cited files, or a location outside the reviewed diff). Result
 * is capped to `MAX_HUNK_TOKENS` via `truncateToTokens` (`@repo/core`) with an
 * explicit truncation marker — never silently cut.
 *
 * Pure: no I/O, deterministic over its inputs.
 */
export function extractConcernedHunks(unifiedDiff: string, path: string, line?: number): string {
  if (unifiedDiff.length === 0 || path.length === 0) return '';

  const section = splitDiffSections(unifiedDiff).find((s) => s.bPath === path || s.aPath === path);
  if (!section) return '';

  let result: string;
  if (line === undefined) {
    result = section.lines.join('\n');
  } else {
    const matching = parseHunks(section.lines).filter(
      (h) => line >= h.newStart - HUNK_LINE_SLACK && line <= h.newEnd + HUNK_LINE_SLACK,
    );
    result =
      matching.length > 0
        ? [section.header, ...matching.map((h) => h.lines.join('\n'))].join('\n')
        : section.lines.join('\n');
  }

  return truncateToTokens(result, MAX_HUNK_TOKENS, `diff hunks for ${path}`).text;
}

// ---------------------------------------------------------------------------
// verifyFindings
// ---------------------------------------------------------------------------

/**
 * Build the narrow, adversarial user prompt for one finding: the claim, its
 * evidence quotes, the concerned diff hunk(s), and the cited decision's text
 * if the finding names one that's actually in `preamble.candidateDecisions`.
 * Everything repo-derived is fenced with `wrapUntrusted` — this stage runs
 * over the same untrusted-content threat model as the rest of `@repo/reviewer`.
 *
 * Deliberately excludes: the plan, evidence packets, investigator trajectories,
 * tool logs, and the full `strippedDiff`. If it's not one of the pieces named
 * above, the verifier never sees it.
 *
 * Exported (not just internal) so tests can assert directly on its token size
 * — the <5k-tokens acceptance bar — without spying on the model call.
 */
export function buildVerifyPrompt(finding: Finding, preamble: ReviewPreamble): string {
  const parts: string[] = [];
  parts.push(`Category: ${finding.category}`);
  parts.push(`Severity: ${finding.severity}`);
  parts.push(`Claim title: ${finding.title}`);
  parts.push(`Claim body:\n${wrapUntrusted(finding.body, "the finding's claim body")}`);

  const evidenceText = finding.evidence
    .map((e) => `${e.path}:${e.startLine}: ${e.quote}`)
    .join('\n');
  parts.push(
    `Evidence quotes cited by the finding:\n${wrapUntrusted(evidenceText, 'evidence quotes cited by the finding')}`,
  );

  const hunks = extractConcernedHunks(
    preamble.strippedDiff,
    finding.location.path,
    finding.location.line,
  );
  parts.push(
    hunks.length > 0
      ? `Concerned diff hunk(s) for ${finding.location.path}:\n${wrapUntrusted(hunks, `diff hunks for ${finding.location.path}`)}`
      : `No diff hunks were found for ${finding.location.path} in the reviewed diff.`,
  );

  if (finding.decisionId) {
    const cited = preamble.candidateDecisions.find((d) => d.id === finding.decisionId);
    parts.push(
      cited
        ? `Cited decision [${cited.id}]:\n${wrapUntrusted(`${cited.title}\n\n${cited.rationale}`, `decision ${cited.id}`)}`
        : `The finding cites decisionId ${finding.decisionId}, which is not among the candidate decisions available here.`,
    );
  }

  return parts.join('\n\n');
}

/**
 * Run the clean-context verify pass: one fresh, narrow-context judge-tier call
 * per finding, independently upholding or rejecting it. See the module doc
 * comment for the full rationale (why clean context, why confidence is
 * replaced, why a verifier failure upholds rather than drops).
 */
export async function verifyFindings(input: VerifyInput, deps: VerifyDeps): Promise<VerifyResult> {
  const outcomes = await Promise.all(
    input.findings.map(async (finding): Promise<Finding | 'rejected'> => {
      try {
        const { object } = await generateObject({
          model: deps.getModel(deps.tier ?? 'judge', { ...deps.attribution, stage: 'verify' }),
          schema: verifyVerdictSchema,
          system: input.systemPrompt,
          prompt: buildVerifyPrompt(finding, input.preamble),
          maxOutputTokens: deps.maxTokens ?? DEFAULT_VERIFY_MAX_TOKENS,
          maxRetries: DEFAULT_MODEL_MAX_RETRIES,
        });

        if (object.verdict === 'reject') return 'rejected';

        // The verifier's own independent confidence estimate replaces the
        // finding's — re-validated against the strict schema after clamping.
        const clampedConfidence = Math.min(1, Math.max(0, object.confidence));
        return findingSchema.parse({ ...finding, confidence: clampedConfidence });
      } catch {
        // Defensive: a verifier outage (thrown network error, or a malformed
        // response that fails `generateObject`'s schema) must never silently
        // delete a real finding — uphold with the original confidence.
        return finding;
      }
    }),
  );

  const findings: Finding[] = [];
  const events: VerifyRejectedEvent[] = [];
  for (const outcome of outcomes) {
    if (outcome === 'rejected') {
      events.push({ type: 'verify_rejected' });
    } else {
      findings.push(outcome);
    }
  }
  return { findings, events };
}
