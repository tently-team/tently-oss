/**
 * Mining schemas and pure helpers — the structured-output contract the
 * classification model fills in when turning source text into candidate
 * decisions, plus the text-capping helper that guards every extraction call.
 *
 * Pure (no I/O), so both the worker's miner and the API's doc-import path share
 * one definition. The LLM call that consumes these lives in `@repo/llm`
 * (`extractDecisions`); the persistence/dedupe orchestration stays in the worker.
 */
import { z } from 'zod';
import { decisionEnforcementSchema } from './schema.js';
import type { DecisionEnforcement, ProvenanceLink } from './schema.js';
import type { SourceAuthority } from './sources.js';

/** Confidence assigned when the model omits/garbles one — below auto-accept. */
export const DEFAULT_MINED_CONFIDENCE = 0.5;
/**
 * Per-extraction output-token ceiling. Sized to hold the *full* JSON array a
 * large source can yield: with structured output a truncated response fails
 * schema validation and the whole batch is lost, so this must comfortably exceed
 * the worst-case decision count for a `MINE_MAX_SOURCE_CHARS` source (a dense
 * doc like a big CLAUDE.md extracts 20+ decisions — ~1.5k output tokens *each*
 * would truncate; 8k gives ample headroom). Cost is still bounded by the input
 * cap and `MINE_MAX_CANDIDATES_PER_RUN`.
 */
export const MINE_MAX_TOKENS = 8_000;
/** Hard ceiling on source text per extraction call (defense-in-depth). */
export const MINE_MAX_SOURCE_CHARS = 20_000;
/** Ceiling on candidate decisions persisted per run (cost/abuse guard). */
export const MINE_MAX_CANDIDATES_PER_RUN = 200;
/** Cap per-doc text so one huge file can't blow the classification context. */
export const MAX_DOC_CHARS = 16_000;
/** Appended to any text we had to cut, so the truncation is visible + greppable. */
export const TRUNCATION_MARKER = '\n\n[…truncated by tently resource guard]';

/** Cap `text` at `max` chars, appending {@link TRUNCATION_MARKER} and logging when it cuts. */
export function truncateWithMarker(text: string, max: number, label: string): string {
  if (text.length <= max) return text;
  console.warn(`[worker] ${label}: source truncated from ${text.length} to ${max} chars`);
  return text.slice(0, max) + TRUNCATION_MARKER;
}

/** Structured-output schema the classification model fills in. Lenient defaults
 * mean a partial/garbled row degrades to a low-confidence candidate rather than
 * failing the batch. */
export const minedDecisionSchema = z.object({
  title: z.string().default(''),
  // Absent means "the document gave no reason", which is worth recording as
  // such — the prompt explicitly forbids inventing one. A default is honest here.
  rationale: z.string().default(''),
  // `enforcement` is REQUIRED, with no default, because a default here is a
  // fabrication rather than a fallback. zod's `.default()` marks a field optional
  // in the generated JSON Schema, so the model may legitimately omit it —
  // measured at 6 of 20 candidates emitting only a title and a confidence. Those
  // 6 silently became `enforcement: ADVISORY`, which caps a finding's severity at
  // LOW: a rule that breaks something was being quietly downgraded to a nit.
  // Requiring it makes structured output fill it; a genuinely malformed response
  // still degrades to no decisions for that source via the caller's try/catch.
  //
  // This is the *only* classification the miner asks for. A `kind` taxonomy
  // (BOUNDARY/PATTERN/…) used to sit beside it and was removed — nothing branched
  // on it, and it didn't predict consequence (see `decisionEnforcementSchema`).
  // One less field to guess is one less field to guess wrong.
  enforcement: decisionEnforcementSchema,
  includePaths: z.array(z.string()).default([]),
  // The key of the repo service this decision governs, chosen from a manifest the
  // caller lists in the prompt. Optional (default '') so repo mining, whose prompts
  // never mention services, is unaffected. The caller resolves the key back to that
  // service's real globs — a key is a closed choice the model can't hallucinate a
  // path into, unlike asking it to copy globs verbatim.
  serviceKey: z.string().default(''),
  // A short verbatim excerpt from the source that states this decision — the
  // "where did this come from" receipt shown in the doc-import review. Optional
  // (default '') so repo mining, which doesn't ask for it, is unaffected: the
  // model omits it and the field degrades to empty. Never invented — the prompt
  // that wants it (import-doc) requires it be copied, not paraphrased.
  sourceQuote: z.string().default(''),
  // Bare `number` — NOT `.min(0).max(1)`. Those emit JSON-Schema
  // `minimum`/`maximum`, which Anthropic's structured-output backend rejects
  // ("For 'number' type, properties maximum, minimum are not supported"),
  // throwing on *every* call and silently zeroing the whole run. The range is
  // enforced by clamping after parse (see {@link extractDecisions} in @repo/llm).
  confidence: z.number().default(DEFAULT_MINED_CONFIDENCE),
});
export const minedResultSchema = z.object({
  decisions: z.array(minedDecisionSchema).default([]),
});

/** A candidate decision the LLM proposed from one source, plus its provenance. */
export interface MinedDecision {
  title: string;
  rationale: string;
  /** What a violation costs; caps review severity downstream. */
  enforcement: DecisionEnforcement;
  includePaths: string[];
  /** Chosen service key from the manifest the prompt listed ('' when none/not asked). */
  serviceKey: string;
  /** A verbatim excerpt from the source that states the decision ('' when none). */
  sourceQuote: string;
  /** Model confidence in [0,1]. Auto-accept needs this *and* a canonical source. */
  confidence: number;
  provenance: ProvenanceLink;
  /** Trust in the source this came from — the other half of the auto-accept gate. */
  authority: SourceAuthority;
}
