/**
 * The mechanical evidence gate's pure primitives.
 *
 * A `Finding` (`finding/schema.ts`) must cite at least one literal code quote,
 * but `findingSchema.min(1)` only checks the *shape* — it can't tell a real
 * quote from a fabricated one. This module is the mechanical check: does the
 * cited text literally occur in the reviewed file, tolerating formatting
 * noise? It never judges whether a quote is *relevant* to the finding, only
 * whether the model quoted something that actually exists. The stateful half
 * (reading the file window via `WorkspaceReader` and deciding which findings
 * survive) lives in `@repo/reviewer`'s `evidence-gate.ts`, since it needs I/O.
 */

/**
 * Collapse all runs of whitespace (spaces, tabs, newlines) to a single space
 * and trim the ends. Used to compare a model's quote against a file's actual
 * text without indentation, line-wrap, or trailing-whitespace differences
 * causing a false mismatch.
 */
export function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * True when `quote` occurs verbatim inside `text` once both are
 * whitespace-normalized — a literal, formatting-tolerant substring match. This
 * is deliberately mechanical, not semantic: it does not judge whether the
 * quote is relevant to any finding, only that the model didn't fabricate the
 * snippet. An empty quote never matches (nothing to substantiate).
 */
export function quoteMatchesText(quote: string, text: string): boolean {
  const normalizedQuote = normalizeWhitespace(quote);
  if (normalizedQuote.length === 0) return false;
  return normalizeWhitespace(text).includes(normalizedQuote);
}
