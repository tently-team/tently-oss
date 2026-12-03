import {
  type OrgLlmKey,
  type OrgLlmKeyRepository,
  type UpsertOrgLlmKeyInput,
  llmKeyProviderSchema,
} from '@repo/core';
import type { DbClient } from '../client.js';
import type { OrgLlmKey as OrgLlmKeyRow } from '../generated/prisma/client.js';

/**
 * Bring-your-own-key storage (`org_llm_keys`, one row per org). Traffics only in
 * ciphertext — encryption/decryption is the caller's `SecretCipher`, so this
 * repository never holds a plaintext key. Every call is org-scoped
 * (`withOrgScope`), and the table's FORCE RLS policy is the backstop.
 */
export class PgOrgLlmKeyRepository implements OrgLlmKeyRepository {
  constructor(private readonly client: DbClient) {}

  async get(orgId: string): Promise<OrgLlmKey | null> {
    return this.client.withOrgScope(orgId, async (tx) => {
      const row = await tx.orgLlmKey.findFirst({ where: { orgId } });
      return row ? mapOrgLlmKey(row) : null;
    });
  }

  async upsert(input: UpsertOrgLlmKeyInput): Promise<OrgLlmKey> {
    return this.client.withOrgScope(input.orgId, async (tx) => {
      const data = {
        provider: input.provider,
        encryptedKey: input.encryptedKey,
        keyLastFour: input.keyLastFour,
        createdByGithubUserId: BigInt(input.createdByGithubUserId),
      };
      const row = await tx.orgLlmKey.upsert({
        where: { orgId: input.orgId },
        create: { orgId: input.orgId, ...data },
        update: { ...data, updatedAt: new Date() },
      });
      return mapOrgLlmKey(row);
    });
  }

  async remove(orgId: string): Promise<void> {
    await this.client.withOrgScope(orgId, async (tx) => {
      await tx.orgLlmKey.deleteMany({ where: { orgId } });
    });
  }
}

export function mapOrgLlmKey(row: OrgLlmKeyRow): OrgLlmKey {
  return {
    orgId: row.orgId,
    provider: llmKeyProviderSchema.parse(row.provider),
    encryptedKey: row.encryptedKey,
    keyLastFour: row.keyLastFour,
    createdByGithubUserId: Number(row.createdByGithubUserId),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}
