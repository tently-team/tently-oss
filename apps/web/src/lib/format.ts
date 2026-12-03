/** Presentation helpers. */

/**
 * Frozen "now" for the dated demo seed, so demo relative times stay
 * deterministic (and SSR/CSR agree). Live data must NOT use this — pass nothing
 * and `relativeTime` observes the real clock. Demo call sites pass this
 * explicitly: `relativeTime(iso, REFERENCE_NOW)`.
 */
export const REFERENCE_NOW = new Date('2026-07-12T18:00:00.000Z');

/**
 * Human "n ago" for an ISO timestamp. Defaults to the real current time so LIVE
 * rows read correctly and keep drifting; demo call sites pass `REFERENCE_NOW`
 * for determinism. Negative diffs (a server clock slightly ahead of ours, or a
 * just-written row) clamp to "just now" rather than rendering nonsense.
 */
export function relativeTime(iso: string, now: Date = new Date()): string {
  const diff = now.getTime() - new Date(iso).getTime();
  const mins = Math.round(diff / 60_000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days}d ago`;
  const months = Math.round(days / 30);
  return `${months}mo ago`;
}

export function initials(name: string): string {
  const parts = name.replace(/[-_]/g, ' ').split(' ').filter(Boolean);
  if (parts.length === 0) return '??';
  if (parts.length === 1) return (parts[0] ?? '').slice(0, 2).toUpperCase();
  return `${parts[0]?.[0] ?? ''}${parts[1]?.[0] ?? ''}`.toUpperCase();
}

export function pct(value: number): string {
  return `${Math.round(value * 100)}%`;
}
