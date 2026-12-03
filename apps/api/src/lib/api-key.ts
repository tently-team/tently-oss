import { createHash, randomBytes } from 'node:crypto';

/**
 * API-key primitives shared by the key-management routes (which mint keys) and
 * the MCP search route (which authenticates them). Keeping generation and
 * hashing in one place is load-bearing: a minted key MUST hash to the exact
 * form the search route looks up, so both sides call `hashApiKey` here.
 */

/** Human-facing prefix on every raw key, so a leaked key is recognisably ours. */
export const API_KEY_PREFIX = 'tently_';

/** Number of trailing characters stored for the (non-secret) list-view display. */
export const API_KEY_LAST_FOUR = 4;

/**
 * Mint a strong random raw key: `tently_` + 32 random bytes as hex (64 chars).
 * The raw key is shown to the caller exactly once and never persisted — only its
 * hash (and a short display suffix) are stored.
 */
export function generateRawApiKey(): string {
  return `${API_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
}

/**
 * SHA-256 hex of the raw key — the exact form stored in `api_keys.hashed_key`
 * and looked up on the auth hot path. Do not change without a migration for the
 * stored hashes.
 */
export function hashApiKey(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

/** The last few characters of a raw key, kept for a non-secret UI identifier. */
export function lastFour(raw: string): string {
  return raw.slice(-API_KEY_LAST_FOUR);
}
