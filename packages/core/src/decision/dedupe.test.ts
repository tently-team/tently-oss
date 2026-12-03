import { describe, expect, it } from 'vitest';
import {
  SEMANTIC_DEDUP_THRESHOLD,
  cosine,
  dedupeByTitle,
  findNearDuplicate,
  normalizeTitle,
  sameNormalizedTitle,
} from './dedupe.js';

describe('normalizeTitle / sameNormalizedTitle', () => {
  it('ignores case, punctuation and repeated whitespace', () => {
    expect(normalizeTitle('  All  data-access GOES through repos! ')).toBe(
      'all data access goes through repos',
    );
    expect(sameNormalizedTitle('Rule one', 'rule  ONE!')).toBe(true);
  });

  it('never matches an empty or punctuation-only title against itself', () => {
    expect(sameNormalizedTitle('', '')).toBe(false);
    expect(sameNormalizedTitle('!!!', '???')).toBe(false);
  });

  it('does not match different rules', () => {
    expect(sameNormalizedTitle('Rule one', 'Rule two')).toBe(false);
  });
});

describe('cosine', () => {
  it('is 1 for identical vectors and 0 for orthogonal ones', () => {
    expect(cosine([1, 0, 0], [1, 0, 0])).toBeCloseTo(1);
    expect(cosine([1, 0, 0], [0, 1, 0])).toBeCloseTo(0);
  });

  it('is 0 when either vector has zero norm — a no-op embedder never dedupes', () => {
    expect(cosine([0, 0, 0], [1, 0, 0])).toBe(0);
    expect(cosine([], [])).toBe(0);
  });
});

describe('dedupeByTitle', () => {
  it('keeps the first of each normalized title and drops untitled rows', () => {
    const kept = dedupeByTitle([
      { title: 'Rule one', id: 'a' },
      { title: 'rule ONE!', id: 'b' },
      { title: '', id: 'c' },
      { title: 'Rule two', id: 'd' },
    ]);
    expect(kept.map((k) => k.id)).toEqual(['a', 'd']);
  });
});

describe('findNearDuplicate', () => {
  const other = (title: string, titleEmbedding: number[] | null) => ({ title, titleEmbedding });

  it('matches an exact normalized title outright, embeddings or not', () => {
    const found = findNearDuplicate({ title: 'rule  one!' }, [other('Rule one', null)]);
    expect(found).toEqual({ match: other('Rule one', null), similarity: 1 });
  });

  it('matches a paraphrase at or above the threshold', () => {
    const found = findNearDuplicate({ title: 'a', titleEmbedding: [1, 0] }, [
      other('b', [0.9, 0.436]), // cosine ≈ 0.9
    ]);
    expect(found?.similarity).toBeGreaterThanOrEqual(SEMANTIC_DEDUP_THRESHOLD);
  });

  it('picks the closest match when several clear the threshold', () => {
    const found = findNearDuplicate({ title: 'a', titleEmbedding: [1, 0] }, [
      other('near', [0.85, 0.527]),
      other('nearer', [0.99, 0.141]),
    ]);
    expect(found?.match.title).toBe('nearer');
  });

  it('returns null below the threshold', () => {
    const found = findNearDuplicate({ title: 'a', titleEmbedding: [1, 0] }, [
      other('b', [0.7, 0.714]), // cosine ≈ 0.7
    ]);
    expect(found).toBeNull();
  });

  it('returns null when the candidate has no usable vector and no title twin', () => {
    expect(
      findNearDuplicate({ title: 'a', titleEmbedding: null }, [other('b', [1, 0])]),
    ).toBeNull();
    expect(findNearDuplicate({ title: 'a', titleEmbedding: [] }, [other('b', [1, 0])])).toBeNull();
  });

  it('ignores zero vectors rather than calling everything a duplicate', () => {
    expect(
      findNearDuplicate({ title: 'a', titleEmbedding: [0, 0] }, [other('b', [0, 0])]),
    ).toBeNull();
  });
});
