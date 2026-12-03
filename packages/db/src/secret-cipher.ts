/**
 * AES-256-GCM encryption for small secrets stored at rest (today: a workspace's
 * bring-your-own model API key in `org_llm_keys.encrypted_key`).
 *
 * Format: `v1:<iv b64>:<auth tag b64>:<ciphertext b64>` — a fresh 12-byte IV per
 * encryption, a 16-byte GCM tag so tampering or a wrong key fails loudly on
 * decrypt. The version prefix leaves room for key rotation (a `v2` under a new
 * key) without a flag day.
 *
 * The server secret is `LLM_KEY_ENCRYPTION_KEY`: base64 of exactly 32 random
 * bytes (`openssl rand -base64 32`). It is held only by the api and worker; the
 * database never sees it, so a DB dump alone does not reveal any customer key.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { SecretCipher } from '@repo/core';

const VERSION = 'v1';
const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;

export class AesGcmSecretCipher implements SecretCipher {
  private readonly key: Buffer;

  /** `key` must be exactly 32 bytes. Prefer `createSecretCipher(env)` for env input. */
  constructor(key: Buffer) {
    if (key.length !== KEY_BYTES) {
      throw new Error(`Secret cipher key must be ${KEY_BYTES} bytes (got ${key.length}).`);
    }
    this.key = key;
  }

  encrypt(plaintext: string): string {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv(ALGORITHM, this.key, iv, { authTagLength: TAG_BYTES });
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return [
      VERSION,
      iv.toString('base64'),
      tag.toString('base64'),
      ciphertext.toString('base64'),
    ].join(':');
  }

  decrypt(payload: string): string {
    const parts = payload.split(':');
    if (parts.length !== 4 || parts[0] !== VERSION) {
      throw new Error('Unsupported secret ciphertext format.');
    }
    const iv = Buffer.from(parts[1]!, 'base64');
    const tag = Buffer.from(parts[2]!, 'base64');
    const ciphertext = Buffer.from(parts[3]!, 'base64');
    if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
      throw new Error('Malformed secret ciphertext.');
    }
    const decipher = createDecipheriv(ALGORITHM, this.key, iv, { authTagLength: TAG_BYTES });
    decipher.setAuthTag(tag);
    // `final()` throws if the tag doesn't verify (tampered data or wrong key).
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  }
}

/**
 * Build the cipher from a base64 `LLM_KEY_ENCRYPTION_KEY`. Returns null when the
 * value is absent/blank (BYOK is then disabled: the API answers 503 and every
 * org uses the platform key). Throws on a present-but-malformed value so a
 * misconfigured deploy fails at boot instead of silently disabling BYOK.
 */
export function createSecretCipher(base64Key: string | undefined): AesGcmSecretCipher | null {
  const trimmed = base64Key?.trim();
  if (!trimmed) return null;
  const key = Buffer.from(trimmed, 'base64');
  if (key.length !== KEY_BYTES) {
    throw new Error(
      `LLM_KEY_ENCRYPTION_KEY must be base64 of ${KEY_BYTES} bytes (got ${key.length}). Generate one with: openssl rand -base64 32`,
    );
  }
  return new AesGcmSecretCipher(key);
}
