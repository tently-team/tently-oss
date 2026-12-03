/**
 * Bring-your-own-key plumbing for the model factory.
 *
 * `getModel(tier, attribution)` is synchronous (callers hand the model straight
 * to `generateText`), but which API key a call should bill to is only known after
 * an async lookup (the org's stored key). `lazyLanguageModel` bridges the two: it
 * is a spec-v4 `LanguageModel` whose `doGenerate`/`doStream` first resolve the
 * real model, then delegate. `cachedOrgKeyResolver` keeps that lookup off the hot
 * path: one resolution per org per TTL, with concurrent lookups deduplicated.
 */
import type { LanguageModel } from 'ai';

/** Looks up an org's own provider API key (plaintext), or null when it has none. */
export type ResolveOrgApiKey = (orgId: string) => Promise<string | null>;

/** The concrete AI SDK spec the rest of this package builds (`wrapLanguageModel` → v4). */
export type LanguageModelV4 = Extract<LanguageModel, { specificationVersion: 'v4' }>;

/** Default freshness of a cached org key: a replaced/removed key takes effect within this. */
export const ORG_KEY_CACHE_TTL_MS = 60_000;

/**
 * Wrap a resolver with a per-org TTL cache that also dedupes concurrent lookups
 * (a review fans out many parallel model calls; they share one DB read). A failed
 * lookup is not cached and propagates, so the model call fails (and the job
 * retries) instead of silently billing the platform key for a BYOK org.
 */
export function cachedOrgKeyResolver(
  resolve: ResolveOrgApiKey,
  opts: { ttlMs?: number; now?: () => number } = {},
): ResolveOrgApiKey {
  const ttlMs = opts.ttlMs ?? ORG_KEY_CACHE_TTL_MS;
  const now = opts.now ?? Date.now;
  const entries = new Map<string, { expiresAt: number; value: Promise<string | null> }>();

  return (orgId) => {
    const hit = entries.get(orgId);
    if (hit && hit.expiresAt > now()) return hit.value;

    const value = resolve(orgId).then(
      (key) => key || null,
      (err: unknown) => {
        // Drop the failed entry (unless a newer lookup already replaced it).
        if (entries.get(orgId)?.value === value) entries.delete(orgId);
        throw err;
      },
    );
    entries.set(orgId, { expiresAt: now() + ttlMs, value });
    return value;
  };
}

/**
 * A `LanguageModel` whose concrete model is decided at call time by `resolve`.
 * `provider`/`modelId` are static (they're read synchronously for telemetry and
 * logging); everything else is delegated to the resolved model.
 */
export function lazyLanguageModel(opts: {
  provider: string;
  modelId: string;
  resolve: () => Promise<LanguageModelV4>;
}): LanguageModel {
  const { resolve } = opts;
  const model: LanguageModelV4 = {
    specificationVersion: 'v4',
    provider: opts.provider,
    modelId: opts.modelId,
    get supportedUrls() {
      return resolve().then((m) => m.supportedUrls);
    },
    async doGenerate(options) {
      return (await resolve()).doGenerate(options);
    },
    async doStream(options) {
      return (await resolve()).doStream(options);
    },
  };
  return model;
}
