import { describe, expect, it } from 'vitest';
import {
  INDEX_PHASES,
  LEGACY_INDEX_PHASES,
  indexPhaseSchema,
  indexProgressSchema,
} from './types.js';

describe('index phases', () => {
  it('does not write a retired phase', () => {
    // `INDEX_PHASES` is what the worker stamps and what the UI renders as a
    // sequence — a retired phase must not reappear in it.
    for (const legacy of LEGACY_INDEX_PHASES) {
      expect(INDEX_PHASES as readonly string[]).not.toContain(legacy);
    }
  });

  it('still parses a retired phase on read', () => {
    // The guard this whole split exists for. `progress` is jsonb that outlives
    // the worker that wrote it, and `indexProgressSchema` validates on the
    // /v1/repos response and the index_status SSE payload — so an index running
    // across a deploy must not 500 the repo list. Deleting `cloning` from
    // `LEGACY_INDEX_PHASES` instead of leaving it here is what this catches.
    for (const legacy of LEGACY_INDEX_PHASES) {
      expect(indexPhaseSchema.safeParse(legacy).success).toBe(true);
      expect(
        indexProgressSchema.safeParse({ phase: legacy, current: null, total: null }).success,
      ).toBe(true);
    }
  });

  it('accepts every live phase and rejects an unknown one', () => {
    for (const phase of INDEX_PHASES) {
      expect(indexPhaseSchema.safeParse(phase).success).toBe(true);
    }
    expect(indexPhaseSchema.safeParse('teleporting').success).toBe(false);
  });
});
