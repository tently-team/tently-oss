import { describe, expect, it } from 'vitest';
import { DEFAULT_MAX_EVIDENCE_LOG_TOKENS, compactEvidenceLog } from './compaction.js';

describe('compactEvidenceLog', () => {
  it('returns the log unchanged when already under budget', () => {
    const log = ['### grep(a)\nsmall result', '### grep(b)\nanother small result'];
    const result = compactEvidenceLog(log, DEFAULT_MAX_EVIDENCE_LOG_TOKENS);
    expect(result).toEqual({ log, compacted: false, droppedTokens: 0 });
    // Unchanged means the same array contents, not necessarily a fresh copy.
    expect(result.log).toBe(log);
  });

  it('compacts equal-size entries oldest first (tie-break), keeping the newest in full until the total fits', () => {
    const big = 'x'.repeat(4000); // ~1000 tokens of body each
    const log = [
      `### grep(a)\n${big}`,
      `### grep(b)\n${big}`,
      `### grep(c)\n${big}`,
      `### grep(d)\n${big}`,
    ];
    const result = compactEvidenceLog(log, 2500);

    expect(result.compacted).toBe(true);
    expect(result.droppedTokens).toBeGreaterThan(0);
    // Order and count are preserved.
    expect(result.log).toHaveLength(4);
    expect(result.log.map((e) => e.split('\n')[0])).toEqual([
      '### grep(a)',
      '### grep(b)',
      '### grep(c)',
      '### grep(d)',
    ]);
    // Same-size entries tie-break oldest-first when over budget.
    expect(result.log[0]).toMatch(/^### grep\(a\)\n\[compacted: \d+ tokens of tool output\]$/);
    // The newest entry survives in full as long as the budget allows.
    expect(result.log[3]).toBe(log[3]);
    // The final joined log fits the budget that triggered compaction.
    expect(compactEvidenceLog(result.log, 2500).compacted).toBe(false);
  });

  it('compacts the largest entry first even when it is the newest, protecting small targeted reads', () => {
    // Regression test: a live run had a small, targeted `read_file` on the
    // hypothesis's own ADR file (a few hundred tokens) called FIRST, followed
    // by a sprawling `grep` dump (15k+ tokens) called LATER. Oldest-first
    // compaction distilled the ADR read away — the one thing the investigator
    // actually needed to quote from — while leaving the huge, low-value grep
    // dump untouched. Largest-first must protect the small early read and
    // compact the huge later one instead.
    const smallEarlyRead = '### read_file(docs/adr/0001-example.md)\nWe use PostgreSQL now.';
    const hugeLaterGrep = `### grep(sqlite)\n${'x'.repeat(80_000)}`; // ~20k tokens
    const log = [smallEarlyRead, hugeLaterGrep];

    const result = compactEvidenceLog(log, 2000);

    expect(result.compacted).toBe(true);
    // The small, early, targeted read survives untouched...
    expect(result.log[0]).toBe(smallEarlyRead);
    // ...while the huge, later grep dump is what gets compacted.
    expect(result.log[1]).toMatch(/^### grep\(sqlite\)\n\[compacted: \d+ tokens of tool output\]$/);
  });

  it('compacts every entry without looping forever when the budget is smaller than the fully-compacted log', () => {
    const log = ['### a(x)\nbody one', '### b(y)\nbody two', '### c(z)\nbody three'];
    const result = compactEvidenceLog(log, 1);

    expect(result.compacted).toBe(true);
    expect(result.log).toHaveLength(3);
    for (const entry of result.log) {
      expect(entry).toMatch(/\[compacted: \d+ tokens of tool output\]$/);
    }
    expect(result.droppedTokens).toBeGreaterThan(0);
  });
});
