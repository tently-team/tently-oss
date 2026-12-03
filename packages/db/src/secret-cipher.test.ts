import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { AesGcmSecretCipher, createSecretCipher } from './secret-cipher.js';

const KEY_B64 = randomBytes(32).toString('base64');

describe('AesGcmSecretCipher', () => {
  it('round-trips a secret', () => {
    const cipher = createSecretCipher(KEY_B64)!;
    const ct = cipher.encrypt('sk-or-v1-secret');
    expect(ct.startsWith('v1:')).toBe(true);
    expect(ct).not.toContain('sk-or-v1-secret');
    expect(cipher.decrypt(ct)).toBe('sk-or-v1-secret');
  });

  it('uses a fresh IV per encryption', () => {
    const cipher = createSecretCipher(KEY_B64)!;
    expect(cipher.encrypt('same')).not.toBe(cipher.encrypt('same'));
  });

  it('rejects tampered ciphertext', () => {
    const cipher = createSecretCipher(KEY_B64)!;
    const [v, iv, tag, ct] = cipher.encrypt('sk-or-v1-secret').split(':');
    const flipped = Buffer.from(ct!, 'base64');
    flipped[0] = flipped[0]! ^ 0xff;
    expect(() => cipher.decrypt([v, iv, tag, flipped.toString('base64')].join(':'))).toThrow();
  });

  it('rejects decryption under a different key', () => {
    const a = createSecretCipher(KEY_B64)!;
    const b = new AesGcmSecretCipher(randomBytes(32));
    expect(() => b.decrypt(a.encrypt('sk-or-v1-secret'))).toThrow();
  });

  it('rejects unknown formats', () => {
    const cipher = createSecretCipher(KEY_B64)!;
    expect(() => cipher.decrypt('plaintext')).toThrow(/format/);
  });
});

describe('createSecretCipher', () => {
  it('returns null when the key is unset or blank', () => {
    expect(createSecretCipher(undefined)).toBeNull();
    expect(createSecretCipher('  ')).toBeNull();
  });

  it('throws on a key that is not 32 bytes', () => {
    expect(() => createSecretCipher(randomBytes(16).toString('base64'))).toThrow(/32 bytes/);
  });
});
