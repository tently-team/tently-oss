/**
 * Keyset-pagination cursor shared by the dashboard list endpoints.
 *
 * A cursor names the last row of the previous page by its `(updatedAt, id)`
 * tuple — the same stable ordering the list queries sort on. It is encoded as a
 * base64url string so it survives a query-string round-trip and is opaque to the
 * client (the client only ever echoes back what a `nextCursor` handed it).
 *
 * Pure and I/O-free, so it unit-tests without Postgres.
 */

export interface ListCursor {
  updatedAt: Date;
  id: string;
}

/**
 * Encode a `(updatedAt, id)` tuple to an opaque token. The ISO timestamp and the
 * UUID are joined on `|` (neither contains that character) and base64url'd.
 */
export function encodeCursor(cursor: ListCursor): string {
  const raw = `${cursor.updatedAt.toISOString()}|${cursor.id}`;
  return Buffer.from(raw, 'utf8').toString('base64url');
}

/**
 * Decode a token produced by {@link encodeCursor}. Returns null for anything
 * malformed (bad base64, missing separator, unparseable date) so a tampered or
 * stale cursor degrades to "start from the top" rather than throwing.
 */
export function decodeCursor(token: string): ListCursor | null {
  let raw: string;
  try {
    raw = Buffer.from(token, 'base64url').toString('utf8');
  } catch {
    return null;
  }
  const sep = raw.indexOf('|');
  if (sep === -1) return null;
  const iso = raw.slice(0, sep);
  const id = raw.slice(sep + 1);
  if (!id) return null;
  const updatedAt = new Date(iso);
  if (Number.isNaN(updatedAt.getTime())) return null;
  return { updatedAt, id };
}

/**
 * Cursor for the PR-centric list. A PR row is grouped by `(repoId, prNumber)`, so
 * its keyset tuple is `(latestActivityAt, prNumber, repoId)` — the same
 * descending order the list sorts on. `repoId` is the final tiebreaker so that in
 * an org-wide list two repos sharing a PR number (and the same last-activity
 * instant) still order deterministically and the cursor can't skip or duplicate.
 */
export interface PrListCursor {
  latestActivityAt: Date;
  prNumber: number;
  repoId: string;
}

/** Encode a PR cursor tuple to an opaque token (`iso|prNumber|repoId`, base64url). */
export function encodePrCursor(cursor: PrListCursor): string {
  const raw = `${cursor.latestActivityAt.toISOString()}|${cursor.prNumber}|${cursor.repoId}`;
  return Buffer.from(raw, 'utf8').toString('base64url');
}

/** Decode a token from {@link encodePrCursor}; null for anything malformed. */
export function decodePrCursor(token: string): PrListCursor | null {
  let raw: string;
  try {
    raw = Buffer.from(token, 'base64url').toString('utf8');
  } catch {
    return null;
  }
  const parts = raw.split('|');
  if (parts.length !== 3) return null;
  const [iso, prStr, repoId] = parts;
  if (!repoId) return null;
  const prNumber = Number(prStr);
  if (!Number.isInteger(prNumber)) return null;
  const latestActivityAt = new Date(iso!);
  if (Number.isNaN(latestActivityAt.getTime())) return null;
  return { latestActivityAt, prNumber, repoId };
}
