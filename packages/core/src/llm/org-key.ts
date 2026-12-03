/**
 * Bring-your-own-key (BYOK): a workspace's own model-provider API key.
 *
 * When an org stores a key, every chat-model call made on its behalf (PR review,
 * indexing/mining, mentions, decision extraction, doc import) is billed to that
 * key instead of the platform's. The key is encrypted at rest (a `SecretCipher`
 * implemented outside `core`) and only ever decrypted inside the model factory's
 * key resolver — never returned by the API.
 *
 * Everything here is pure: the zod schemas (API validation + OpenAPI), the
 * repository and cipher ports, and `createOrgApiKeyResolver`, which composes the
 * two into the `(orgId) => key | null` function `@repo/llm` consumes.
 */
import { z } from 'zod';

/** Which provider the stored key is for. OpenRouter is the only upstream today. */
export const llmKeyProviderSchema = z.enum(['openrouter']);
export type LlmKeyProvider = z.infer<typeof llmKeyProviderSchema>;

/**
 * Shape check for an OpenRouter API key (`sk-or-…`). A syntactic gate only — the
 * API additionally validates it live against OpenRouter before storing it.
 */
export const openRouterApiKeySchema = z
  .string()
  .trim()
  .min(16, 'API key is too short.')
  .max(512, 'API key is too long.')
  .regex(/^sk-or-[A-Za-z0-9_-]+$/, 'Expected an OpenRouter API key (starts with "sk-or-").');

/** `PUT /v1/workspaces/active/llm-key` body. */
export const setOrgLlmKeyBodySchema = z.object({ apiKey: openRouterApiKeySchema });
export type SetOrgLlmKeyBody = z.infer<typeof setOrgLlmKeyBodySchema>;

/** Public, secret-free status of a workspace's key (what the dashboard shows). */
export const orgLlmKeyStatusSchema = z.object({
  /** True when the workspace uses its own key; false → the platform key. */
  configured: z.boolean(),
  provider: llmKeyProviderSchema.nullable(),
  /** Last four characters of the key, for recognising it in the UI. */
  lastFour: z.string().nullable(),
  updatedAt: z.coerce.date().nullable(),
});
export type OrgLlmKeyStatus = z.infer<typeof orgLlmKeyStatusSchema>;

/** A stored key row. `encryptedKey` is ciphertext from a `SecretCipher`, never plaintext. */
export interface OrgLlmKey {
  orgId: string;
  provider: LlmKeyProvider;
  encryptedKey: string;
  keyLastFour: string;
  createdByGithubUserId: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface UpsertOrgLlmKeyInput {
  orgId: string;
  provider: LlmKeyProvider;
  encryptedKey: string;
  keyLastFour: string;
  createdByGithubUserId: number;
}

/** One key per org (the org id is the primary key). Every method is org-scoped. */
export interface OrgLlmKeyRepository {
  get(orgId: string): Promise<OrgLlmKey | null>;
  /** Insert or replace the org's key. */
  upsert(input: UpsertOrgLlmKeyInput): Promise<OrgLlmKey>;
  /** Remove the org's key; no-op if none is stored. */
  remove(orgId: string): Promise<void>;
}

/** Symmetric encryption of small secrets at rest. Implemented in `@repo/db`. */
export interface SecretCipher {
  encrypt(plaintext: string): string;
  /** Throws when the ciphertext is malformed or fails authentication. */
  decrypt(ciphertext: string): string;
}

/** The last four characters of a key, for display. */
export function keyLastFour(apiKey: string): string {
  return apiKey.slice(-4);
}

/** Map a stored row (or its absence) to the public status. */
export function toOrgLlmKeyStatus(key: OrgLlmKey | null): OrgLlmKeyStatus {
  if (!key) return { configured: false, provider: null, lastFour: null, updatedAt: null };
  return {
    configured: true,
    provider: key.provider,
    lastFour: key.keyLastFour,
    updatedAt: key.updatedAt,
  };
}

/**
 * Compose the repository and cipher into the resolver `@repo/llm` calls at model
 * call time. Returns the org's plaintext key, or null when none is stored — and
 * also null when the stored key can't be decrypted (e.g. the encryption key was
 * rotated), so a broken BYOK row degrades to the platform key rather than failing
 * every review. `onError` is told (without the secret) so the host can log it.
 */
export function createOrgApiKeyResolver(deps: {
  repository: Pick<OrgLlmKeyRepository, 'get'>;
  cipher: SecretCipher;
  onError?: (err: unknown, orgId: string) => void;
}): (orgId: string) => Promise<string | null> {
  return async (orgId) => {
    const row = await deps.repository.get(orgId);
    if (!row) return null;
    try {
      return deps.cipher.decrypt(row.encryptedKey);
    } catch (err) {
      deps.onError?.(err, orgId);
      return null;
    }
  };
}
