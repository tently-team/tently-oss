/**
 * Failover to a backup OpenRouter key (`OPENROUTER_API_KEY_FALLBACK`) when ours
 * stops working — out of credits or rejected. Platform calls only: a
 * workspace's own key (BYOK) never falls back to ours, so we never quietly bill
 * ourselves for a BYOK workspace.
 *
 * `failoverLanguageModel` sits *under* the cost middleware, so the caller sees
 * one model (same slug, same cost tracking, same `keySource: 'platform'`). On a
 * key failure from our key it:
 *
 * - retries the same call on the backup key, at once;
 * - opens a breaker so the next calls go straight to the backup for
 *   {@link KEY_FAILURE_COOLDOWN_MS}, then tries our key again — and while it is
 *   open, a backup that fails its own key check sends the call back to ours
 *   first (the backup may be the broken one);
 * - reports the closed → open transition (`onFailover`), once per trip, so
 *   someone tops up or replaces the key.
 *
 * A **429 is not a key failure**. OpenRouter's 429s are mostly the upstream
 * provider congested, which the backup account would hit too; the AI SDK's own
 * retries ride them out. Failing over on them would spend the backup's credit
 * (and start its prompt cache cold) during normal traffic — and if the backup is
 * unhealthy, turn a blip into an outage.
 *
 * Anything else — a 400 (our request), a 5xx or network error (shared
 * OpenRouter infrastructure), a moderation refusal (the backup would refuse the
 * same content) — is rethrown untouched. A stream fails over only if it fails to
 * start.
 *
 * The backup should be a separate OpenRouter account with its own billing (a
 * second key on the same account runs out of credit at the same moment) and the
 * same account settings as ours — data policy, provider allow-list, BYOK — or it
 * can't route our models (`checkFallbackKey` catches that at start).
 */
import { classifyFailure } from '@repo/core';
import type { LanguageModelV4 } from './org-key.js';

/** How long our key is skipped after it was rejected or ran out of credits. */
export const KEY_FAILURE_COOLDOWN_MS = 5 * 60_000;

export type FailoverReason = 'auth' | 'credits';

export interface KeyFailoverEvent {
  reason: FailoverReason;
  /** Our key's HTTP status. */
  status: number;
  /** The model slug the call was for. */
  model: string;
}

/**
 * Marker the failover model puts on a result the backup key served (read by the
 * cost middleware). Generate results only: the middleware records cost events
 * for generate calls alone — a stream records none, whichever key served it —
 * and nothing streams today. Wire both together if a caller ever does.
 */
export const BACKUP_SERVED_METADATA = { tently: { keyAccount: 'backup' } } as const;

/** When `err` from a key means that key is unusable, why — else null. */
export function failoverReason(err: unknown): FailoverReason | null {
  if (err === null || typeof err !== 'object') return null;
  const e = err as { name?: unknown; statusCode?: unknown };
  if (e.name !== 'AI_APICallError' || typeof e.statusCode !== 'number') return null;
  // A moderation refusal is a 403 too, but the backup would refuse the same content.
  if (classifyFailure(err).kind === 'llm_refused') return null;
  if (e.statusCode === 402) return 'credits';
  if (e.statusCode === 401 || e.statusCode === 403) return 'auth';
  return null;
}

/** Skips our key for a while after it failed. One per process, shared by every model. */
export class PrimaryKeyBreaker {
  private openUntil = 0;

  constructor(private readonly now: () => number = Date.now) {}

  /** Our key is known bad right now: go straight to the backup. */
  isOpen(): boolean {
    return this.now() < this.openUntil;
  }

  /** Open (or extend) the breaker. True when it was closed — a new trip to report. */
  trip(): boolean {
    const wasClosed = !this.isOpen();
    this.openUntil = Math.max(this.openUntil, this.now() + KEY_FAILURE_COOLDOWN_MS);
    return wasClosed;
  }

  /** Our key answered again: stop skipping it. */
  reset(): void {
    this.openUntil = 0;
  }
}

/** `primary` (our key), falling back to `backup` (the same model on the backup key) on key failures. */
export function failoverLanguageModel(opts: {
  primary: LanguageModelV4;
  backup: LanguageModelV4;
  breaker: PrimaryKeyBreaker;
  onFailover?: (event: KeyFailoverEvent) => void;
}): LanguageModelV4 {
  const { primary, backup, breaker, onFailover } = opts;

  /** Mark a generate result as served by the backup key, so its spend is traceable. */
  const markBackup = <T>(result: T): T => {
    if (result && typeof result === 'object' && 'content' in result) {
      const r = result as { providerMetadata?: Record<string, unknown> };
      r.providerMetadata = { ...r.providerMetadata, ...BACKUP_SERVED_METADATA };
    }
    return result;
  };

  async function onBackup<T>(call: (model: LanguageModelV4) => PromiseLike<T>): Promise<T> {
    return markBackup(await call(backup));
  }

  async function run<T>(call: (model: LanguageModelV4) => PromiseLike<T>): Promise<T> {
    if (breaker.isOpen()) {
      try {
        return await onBackup(call);
      } catch (backupErr) {
        // The backup's own key is bad: ours may have recovered (or never been
        // the problem). Try it before failing the call.
        if (!failoverReason(backupErr)) throw backupErr;
        const result = await call(primary);
        breaker.reset();
        return result;
      }
    }
    try {
      return await call(primary);
    } catch (err) {
      const reason = failoverReason(err);
      if (!reason) throw err;
      if (breaker.trip()) {
        try {
          onFailover?.({
            reason,
            status: (err as { statusCode: number }).statusCode,
            model: primary.modelId,
          });
        } catch {
          // Reporting must never break the call it reports on.
        }
      }
      return onBackup(call);
    }
  }

  return {
    specificationVersion: 'v4',
    provider: primary.provider,
    modelId: primary.modelId,
    get supportedUrls() {
      return primary.supportedUrls;
    },
    doGenerate: (options) => run((model) => model.doGenerate(options)),
    doStream: (options) => run((model) => model.doStream(options)),
  };
}

/** What `checkFallbackKey` found wrong with the backup key; null when it's usable. */
export interface FallbackKeyProblem {
  problem: 'invalid' | 'no_credits' | 'model_unavailable' | 'unreachable';
  /** Which model or request, for the log — never the key. */
  detail: string;
}

/**
 * Check, at start, that the backup key would work in an emergency — not find
 * out during one. `GET /key` (free) says whether the key is valid and whether
 * its own spend cap is used up; then one 1-token call per model slug proves the
 * backup *account* has credit (402) and can route each model under its settings
 * (404 "No endpoints found" when its data policy or provider list differs from
 * ours). A fraction of a cent per worker start. The account balance itself
 * needs a management key, so it isn't read.
 */
export async function checkFallbackKey(opts: {
  apiKey: string;
  baseUrl: string;
  models: readonly string[];
  fetch?: typeof globalThis.fetch;
}): Promise<FallbackKeyProblem | null> {
  const fetchImpl = opts.fetch ?? globalThis.fetch;
  const headers = { Authorization: `Bearer ${opts.apiKey}`, 'Content-Type': 'application/json' };
  try {
    const key = await fetchImpl(`${opts.baseUrl}/key`, { headers });
    if (key.status === 401 || key.status === 403) return { problem: 'invalid', detail: 'GET /key' };
    if (!key.ok) return { problem: 'unreachable', detail: `GET /key → ${key.status}` };
    const body = (await key.json()) as { data?: { limit_remaining?: number | null } };
    const left = body.data?.limit_remaining;
    if (typeof left === 'number' && left <= 0) {
      return { problem: 'no_credits', detail: "the key's own spend limit is used up" };
    }
    for (const model of new Set(opts.models)) {
      const res = await fetchImpl(`${opts.baseUrl}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ model, max_tokens: 1, messages: [{ role: 'user', content: 'ok' }] }),
      });
      if (res.ok) continue;
      if (res.status === 402) return { problem: 'no_credits', detail: model };
      if (res.status === 401 || res.status === 403) return { problem: 'invalid', detail: model };
      if (res.status === 404) return { problem: 'model_unavailable', detail: model };
      return { problem: 'unreachable', detail: `${model} → ${res.status}` };
    }
    return null;
  } catch {
    return { problem: 'unreachable', detail: 'network error' };
  }
}
