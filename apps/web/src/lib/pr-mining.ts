/**
 * Shared bounds for the per-repo "PRs to mine" budget. Mirrors the server's
 * `prMiningLimit` validation (`@repo/core`'s MAX_PR_MINING_LIMIT); kept here so
 * the web bundle stays free of server imports.
 */
export const PR_MINING_MIN = 1;
export const PR_MINING_MAX = 1000;
export const PR_MINING_DEFAULT = 100;

/** Clamp a (possibly NaN/out-of-range) input to a valid PR mine count. */
export function clampPrMiningLimit(n: number): number {
  if (!Number.isFinite(n)) return PR_MINING_DEFAULT;
  return Math.min(PR_MINING_MAX, Math.max(PR_MINING_MIN, Math.round(n)));
}
