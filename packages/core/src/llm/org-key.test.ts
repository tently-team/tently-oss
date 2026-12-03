import { describe, expect, it } from 'vitest';
import {
  type OrgLlmKey,
  type SecretCipher,
  createOrgApiKeyResolver,
  keyLastFour,
  openRouterApiKeySchema,
  toOrgLlmKeyStatus,
} from './org-key.js';

const ORG = '00000000-0000-0000-0000-00000000000a';

/** Reversible fake cipher: prefix-tagged, rejects anything else. */
const fakeCipher: SecretCipher = {
  encrypt: (p) => `enc:${p}`,
  decrypt: (c) => {
    if (!c.startsWith('enc:')) throw new Error('bad ciphertext');
    return c.slice(4);
  },
};

function row(encryptedKey: string): OrgLlmKey {
  return {
    orgId: ORG,
    provider: 'openrouter',
    encryptedKey,
    keyLastFour: 'abcd',
    createdByGithubUserId: 1,
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-02'),
  };
}

describe('openRouterApiKeySchema', () => {
  it('accepts an sk-or- key and trims whitespace', () => {
    expect(openRouterApiKeySchema.parse('  sk-or-v1-0123456789abcdef  ')).toBe(
      'sk-or-v1-0123456789abcdef',
    );
  });

  it('rejects keys without the OpenRouter prefix', () => {
    expect(openRouterApiKeySchema.safeParse('sk-ant-0123456789abcdef').success).toBe(false);
    expect(openRouterApiKeySchema.safeParse('sk-or-').success).toBe(false);
  });
});

describe('toOrgLlmKeyStatus', () => {
  it('reports unconfigured when no key is stored', () => {
    expect(toOrgLlmKeyStatus(null)).toEqual({
      configured: false,
      provider: null,
      lastFour: null,
      updatedAt: null,
    });
  });

  it('exposes only non-secret metadata', () => {
    const status = toOrgLlmKeyStatus(row('enc:sk-or-secret'));
    expect(status).toEqual({
      configured: true,
      provider: 'openrouter',
      lastFour: 'abcd',
      updatedAt: new Date('2026-01-02'),
    });
    expect(JSON.stringify(status)).not.toContain('secret');
  });
});

describe('createOrgApiKeyResolver', () => {
  it('decrypts the stored key', async () => {
    const resolve = createOrgApiKeyResolver({
      repository: { get: async () => row('enc:sk-or-v1-key') },
      cipher: fakeCipher,
    });
    expect(await resolve(ORG)).toBe('sk-or-v1-key');
  });

  it('returns null when the org has no key', async () => {
    const resolve = createOrgApiKeyResolver({
      repository: { get: async () => null },
      cipher: fakeCipher,
    });
    expect(await resolve(ORG)).toBeNull();
  });

  it('falls back to null (and reports) when decryption fails', async () => {
    const errors: string[] = [];
    const resolve = createOrgApiKeyResolver({
      repository: { get: async () => row('garbage') },
      cipher: fakeCipher,
      onError: (_err, orgId) => errors.push(orgId),
    });
    expect(await resolve(ORG)).toBeNull();
    expect(errors).toEqual([ORG]);
  });
});

describe('keyLastFour', () => {
  it('returns the trailing four characters', () => {
    expect(keyLastFour('sk-or-v1-xyz1234')).toBe('1234');
  });
});
