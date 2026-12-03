/**
 * Deterministic, no-LLM structural compaction for an investigator's evidence
 * log (`ctx.log` in `investigate.ts`) — the running audit trail of tool calls
 * and their results that gets stitched into the forced final
 * `generateObject` prompt (`buildFinalPrompt`).
 *
 * This is a *replay-safe* compaction pass: it never calls a model, never
 * makes a judgment call about which evidence "matters," and produces the
 * same output every time for the same input. That property matters here
 * specifically because `bench` replays the exact reviewer pipeline against
 * recorded fixtures — a compaction step that depended on an LLM summarizer
 * would make the forced final call's input (and therefore its output)
 * non-deterministic across replays.
 *
 * The strategy is purely structural: the LARGEST entries are compacted
 * first, regardless of position. A live run showed why position is the wrong
 * signal — investigators front-load their most important reads (the
 * hypothesis's own `materials.files`, e.g. a 300-token ADR read) at the START
 * of the gathering loop, then run broad exploratory greps later (e.g. a
 * 15,000-token `grep sqlite` dump). Oldest-first compaction distilled the
 * small, targeted, case-critical read away first while leaving the sprawling
 * grep dump untouched — so the forced final call had nothing left to quote
 * from the one file the finding actually hinged on, and the model fabricated
 * a plausible-sounding quote instead of an exact one. Largest-first spends
 * the compaction budget on the low-signal-density entries, which are also
 * usually the ones most responsible for pushing the log over budget in the
 * first place. Ties (equal size) break oldest-first for determinism.
 * Distillation never happens silently — a compacted entry always says so in
 * the text itself, the same "truncation is never silent" discipline
 * `@repo/core`'s `truncateToTokens` uses for context assembly.
 */
import { estimateTokens } from '@repo/core';

/** Default token ceiling for one investigator's evidence log before the forced final call. */
export const DEFAULT_MAX_EVIDENCE_LOG_TOKENS = 20_000;

/** Result of compacting an evidence log down to a token budget. */
export interface CompactionResult {
  /** Same length and order as the input log; some entries may have had their body distilled. */
  log: string[];
  /** Whether any entry was distilled to fit `maxTokens`. */
  compacted: boolean;
  /** Total estimated tokens removed by distillation; 0 when `compacted` is false. */
  droppedTokens: number;
}

/**
 * Compact `log` (one entry per tool call, each formatted `### name(args)\n<resultText>`
 * by `investigate.ts`'s `buildTools`) so the joined text fits within `maxTokens`
 * (`estimateTokens`, `@repo/core`'s ~4-chars/token heuristic).
 *
 * Under budget, returns `log` unchanged. Over budget, visits entries
 * LARGEST-body-first and replaces each one's body — everything after its
 * first `\n` (the `### name(args)` header line is always kept, so the audit
 * trail still shows what was called) — with an explicit
 * `[compacted: N tokens of tool output]` marker, re-checking the joined
 * total after each entry. Stops as soon as the log fits, so small, targeted
 * entries survive in full for as long as the budget allows, regardless of
 * age. If every entry is compacted and the log still doesn't fit (a
 * pathologically small `maxTokens`), the loop still terminates: it only ever
 * visits each entry once.
 *
 * Entry order and count are always preserved; only bodies are ever replaced.
 */
export function compactEvidenceLog(log: string[], maxTokens: number): CompactionResult {
  if (estimateTokens(log.join('\n\n')) <= maxTokens) {
    return { log, compacted: false, droppedTokens: 0 };
  }

  const result = [...log];
  let droppedTokens = 0;

  const bodyOf = (entry: string): string => {
    const newlineIndex = entry.indexOf('\n');
    return newlineIndex === -1 ? '' : entry.slice(newlineIndex + 1);
  };

  const visitOrder = result
    .map((entry, index) => ({ index, bodyTokens: estimateTokens(bodyOf(entry)) }))
    .sort((a, b) => b.bodyTokens - a.bodyTokens || a.index - b.index);

  for (const { index } of visitOrder) {
    if (estimateTokens(result.join('\n\n')) <= maxTokens) break;

    const entry = result[index]!;
    const newlineIndex = entry.indexOf('\n');
    const header = newlineIndex === -1 ? entry : entry.slice(0, newlineIndex);
    const bodyTokens = estimateTokens(bodyOf(entry));
    if (bodyTokens === 0) continue; // nothing left in this entry to distill

    result[index] = `${header}\n[compacted: ${bodyTokens} tokens of tool output]`;
    droppedTokens += bodyTokens;
  }

  return { log: result, compacted: true, droppedTokens };
}
