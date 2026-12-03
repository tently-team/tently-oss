/**
 * Near-duplicate detection for decisions — the one definition of "these are the
 * same rule", shared by every write path.
 *
 * Two decisions are the same when their **titles** say the same thing. Rationale
 * prose is deliberately excluded: it varies with the source that produced the rule
 * and dilutes the signal. Comparison is therefore two-stage — exact match on a
 * normalized title (cheap, exact, works with no embedder at all), then cosine over
 * title-only embeddings for paraphrases.
 *
 * Pure (CLAUDE.md §1): callers supply the vectors. The worker uses this while
 * mining; the API uses it on the create paths, so a doc imported twice can't land
 * twice.
 */

/**
 * Cosine over title embeddings above which two decisions are the same rule.
 * Calibrated on `bge-small-en-v1.5`: the same rule reworded scores ≈0.85–0.88,
 * distinct-but-related rules ≈0.75. Raising it lets paraphrases through; lowering
 * it starts merging genuinely different rules about the same subsystem.
 */
export const SEMANTIC_DEDUP_THRESHOLD = 0.8;

/** Normalize a title for dedupe (case/whitespace/punctuation-insensitive). */
export function normalizeTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** Same rule by title text alone — no embedder needed. Empty titles never match. */
export function sameNormalizedTitle(a: string, b: string): boolean {
  const key = normalizeTitle(a);
  return key.length > 0 && key === normalizeTitle(b);
}

/**
 * Cosine similarity of two vectors, 0 when either has zero norm — so a no-op
 * embedder (all-zero vectors) never reports a duplicate. Compares over the shorter
 * length defensively; production embeddings are equal-length.
 */
export function cosine(a: number[], b: number[]): number {
  const n = Math.min(a.length, b.length);
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < n; i++) {
    const x = a[i] as number;
    const y = b[i] as number;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / Math.sqrt(na * nb);
}

/** Keep the first occurrence of each normalized title. Untitled rows are dropped. */
export function dedupeByTitle<T extends { title: string }>(items: T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of items) {
    const key = normalizeTitle(item.title);
    if (key.length === 0 || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

/**
 * The first entry in `others` that is the same rule as the candidate, or `null`.
 * An exact normalized-title match wins outright (similarity 1); otherwise the
 * best title-embedding cosine at or above `threshold`. A missing candidate vector
 * falls back to the title check alone rather than reporting no duplicate.
 */
export function findNearDuplicate<T extends { title: string; titleEmbedding?: number[] | null }>(
  candidate: { title: string; titleEmbedding?: number[] | null },
  others: T[],
  threshold = SEMANTIC_DEDUP_THRESHOLD,
): { match: T; similarity: number } | null {
  for (const other of others) {
    if (sameNormalizedTitle(candidate.title, other.title)) return { match: other, similarity: 1 };
  }
  const vec = candidate.titleEmbedding;
  if (!vec || vec.length === 0) return null;

  let best: { match: T; similarity: number } | null = null;
  for (const other of others) {
    const otherVec = other.titleEmbedding;
    if (!otherVec || otherVec.length === 0) continue;
    const similarity = cosine(vec, otherVec);
    if (similarity >= threshold && (best === null || similarity > best.similarity)) {
      best = { match: other, similarity };
    }
  }
  return best;
}
