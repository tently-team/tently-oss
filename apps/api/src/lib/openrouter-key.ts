/**
 * Live check of a workspace-supplied OpenRouter key before it's stored (BYOK).
 * `GET /api/v1/key` returns the key's metadata for a valid key and 401 for a bad
 * one — it costs nothing and never touches a model. Injectable (`BuildAppDeps`)
 * so route tests never hit the network.
 */

export type LlmKeyValidationResult =
  | { ok: true }
  /** `invalid`: OpenRouter rejected the key. `unreachable`: we couldn't ask. */
  | { ok: false; reason: 'invalid' | 'unreachable' };

export type LlmKeyValidator = (apiKey: string) => Promise<LlmKeyValidationResult>;

const DEFAULT_BASE_URL = 'https://openrouter.ai/api/v1';
const TIMEOUT_MS = 10_000;

export function createOpenRouterKeyValidator(
  opts: { baseUrl?: string; fetch?: typeof fetch } = {},
): LlmKeyValidator {
  const baseUrl = (opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
  const doFetch = opts.fetch ?? fetch;
  return async (apiKey) => {
    try {
      const res = await doFetch(`${baseUrl}/key`, {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (res.ok) return { ok: true };
      if (res.status === 401 || res.status === 403) return { ok: false, reason: 'invalid' };
      return { ok: false, reason: 'unreachable' };
    } catch {
      return { ok: false, reason: 'unreachable' };
    }
  };
}
