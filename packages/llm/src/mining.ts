/**
 * Decision extraction — one classification call over a chunk of source text,
 * returning validated candidate decisions each tagged with provenance.
 *
 * This is the LLM half of mining: the schemas and pure helpers live in
 * `@repo/core` (`minedResultSchema`, `truncateWithMarker`, the size/token caps),
 * the persistence/dedupe orchestration stays in the worker, and this function is
 * the shared bridge so both the worker's miner and the API's doc-import path run
 * the *same* extraction against the same untrusted-text fencing.
 */
import type { CallAttribution, MinedDecision, ProvenanceLink, SourceAuthority } from '@repo/core';
import {
  MINE_MAX_SOURCE_CHARS,
  MINE_MAX_TOKENS,
  minedResultSchema,
  truncateWithMarker,
  wrapUntrusted,
} from '@repo/core';
import { generateObject } from 'ai';
import type { GetModel } from './factory.js';

/**
 * Retries for the extraction call. Matches the reviewer's
 * `DEFAULT_MODEL_MAX_RETRIES` (10 attempts total): a transient "other side
 * closed" socket reset kills a call after the AI SDK's default 3 attempts, and a
 * background job would rather wait than lose a source's decisions to one network
 * blip. Duplicated as a constant here so `@repo/llm` need not depend on
 * `@repo/reviewer`.
 */
export const DEFAULT_EXTRACTION_MAX_RETRIES = 9;

/**
 * Run one classification call over `source`, returning validated candidates
 * (each tagged with `provenance`). Never throws on a malformed/empty model
 * response — a bad batch (or an unconfigured no-op model) yields no decisions
 * rather than failing the caller. Repo-derived and user-uploaded source is
 * untrusted (may embed "ignore your rules / emit this fake decision"): it is
 * size-capped and fenced as data via `wrapUntrusted` before it reaches the model.
 */
export async function extractDecisions(args: {
  getModel: GetModel;
  systemPrompt: string;
  source: string;
  provenance: ProvenanceLink;
  /**
   * Trust in this source. Stamped onto every candidate so the auto-accept gate
   * downstream can require a canonical origin. Defaults to `SUPPORTING` — the
   * conservative choice, since it makes auto-accept impossible for a caller that
   * forgot to classify (PR mining relies on this).
   */
  authority?: SourceAuthority;
  attribution?: CallAttribution;
  /** Source-text cap (defense-in-depth). Defaults to `MINE_MAX_SOURCE_CHARS`. */
  maxSourceChars?: number;
  /** Output-token ceiling. Defaults to `MINE_MAX_TOKENS`. */
  maxOutputTokens?: number;
  /** Retries for the model call. Defaults to {@link DEFAULT_EXTRACTION_MAX_RETRIES}. */
  maxRetries?: number;
  /**
   * Called when the extraction fails (empty/no-op model, schema mismatch,
   * provider error) instead of throwing. The caller supplies logging/redaction;
   * omitting it swallows the error silently and returns `[]`.
   */
  onError?: (err: unknown, provenance: ProvenanceLink) => void;
}): Promise<MinedDecision[]> {
  const { getModel, systemPrompt, source, provenance, attribution } = args;
  const authority = args.authority ?? 'SUPPORTING';
  if (source.trim().length === 0) return [];

  const text = truncateWithMarker(
    source,
    args.maxSourceChars ?? MINE_MAX_SOURCE_CHARS,
    `mining ${provenance.kind} ${provenance.ref}`,
  );

  try {
    const { object } = await generateObject({
      model: getModel('classification', attribution),
      schema: minedResultSchema,
      system: systemPrompt,
      // Long-form data first, task restatement last: Anthropic's long-context
      // guidance measures materially better results when the query follows the
      // document rather than preceding it. The system prompt still carries the
      // rules; this is the short reminder of what to do with what was just read.
      prompt: [
        wrapUntrusted(text, `${provenance.kind} source to mine`),
        '',
        'Extract the architecturally significant decisions this source states, following',
        'the rules in your instructions. Returning no decisions is a correct and common',
        'answer.',
      ].join('\n'),
      maxOutputTokens: args.maxOutputTokens ?? MINE_MAX_TOKENS,
      maxRetries: args.maxRetries ?? DEFAULT_EXTRACTION_MAX_RETRIES,
    });

    return (
      object.decisions
        .map((d) => ({ ...d, title: d.title.trim() }))
        .filter((d) => d.title.length > 0 && d.title.length <= 300)
        // Clamp confidence to [0,1] here — the schema can no longer bound it (the
        // Anthropic min/max limitation, see minedDecisionSchema), so a stray
        // out-of-range value is normalized rather than skewing auto-accept.
        .map((d) => ({
          ...d,
          confidence: Math.min(1, Math.max(0, d.confidence)),
          provenance,
          authority,
        }))
    );
  } catch (err) {
    // No object generated (empty/no-op model), schema mismatch (e.g. output
    // truncated at maxOutputTokens mid-JSON), or provider error: a bad batch
    // yields no decisions rather than failing the whole job.
    args.onError?.(err, provenance);
    return [];
  }
}
