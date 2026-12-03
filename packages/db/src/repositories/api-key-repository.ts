import type { ApiKey, ApiKeyRepository, CreateApiKeyInput } from '@repo/core';
import type { DbClient } from '../client.js';
import type { ApiKey as ApiKeyRow } from '../generated/prisma/client.js';

/**
 * API key repository. Scoped CRUD runs inside `withOrgScope`; the auth-path
 * lookup by hash uses the SECURITY DEFINER `api_key_by_hash` function because it
 * happens before any org scope is known. That function also refuses a key whose
 * creator is no longer a member of its workspace, so leaving a workspace retires your keys.
 */
export class PgApiKeyRepository implements ApiKeyRepository {
  constructor(private readonly client: DbClient) {}

  async create(input: CreateApiKeyInput): Promise<ApiKey> {
    return this.client.withOrgScope(input.orgId, async (tx) => {
      const row = await tx.apiKey.create({
        data: {
          orgId: input.orgId,
          name: input.name,
          prefix: input.prefix,
          hashedKey: input.hashedKey,
          ...(input.createdBy
            ? {
                createdByGithubUserId: BigInt(input.createdBy.githubUserId),
                createdByLogin: input.createdBy.login,
              }
            : {}),
        },
      });
      return mapApiKey(row);
    });
  }

  async findById(orgId: string, id: string): Promise<ApiKey | null> {
    return this.client.withOrgScope(orgId, async (tx) => {
      const row = await tx.apiKey.findFirst({ where: { orgId, id } });
      return row ? mapApiKey(row) : null;
    });
  }

  async listByOrg(orgId: string): Promise<ApiKey[]> {
    return this.client.withOrgScope(orgId, async (tx) => {
      const rows = await tx.apiKey.findMany({ where: { orgId } });
      return rows.map(mapApiKey);
    });
  }

  async findByHashedKey(hashedKey: string): Promise<ApiKey | null> {
    // `api_key_by_hash` already filters `revoked_at IS NULL` (and keys whose
    // creator left), so a returned row is a live key. Stamp its last-used time so
    // the dashboard's "last used" is real data, not perpetually null —
    // fire-and-forget, never blocking or failing auth.
    const rows = await this.client.db.$queryRaw<RawApiKeyRow[]>`
      select id, org_id, name, prefix, hashed_key, created_at, last_used_at, revoked_at,
        created_by_github_user_id, created_by_login
      from api_key_by_hash(${hashedKey})
    `;
    const key = rows[0] ? mapRawApiKey(rows[0]) : null;
    if (key) void this.touchLastUsed(key.orgId, key.id);
    return key;
  }

  /** Best-effort `last_used_at = now()` on a successful auth. Swallows errors. */
  private async touchLastUsed(orgId: string, id: string): Promise<void> {
    try {
      await this.client.withOrgScope(orgId, async (tx) => {
        await tx.apiKey.updateMany({ where: { orgId, id }, data: { lastUsedAt: new Date() } });
      });
    } catch {
      // A telemetry stamp must never deny a valid key.
    }
  }

  async revoke(orgId: string, id: string): Promise<void> {
    await this.client.withOrgScope(orgId, async (tx) => {
      await tx.apiKey.updateMany({ where: { orgId, id }, data: { revokedAt: new Date() } });
    });
  }
}

export function mapApiKey(row: ApiKeyRow): ApiKey {
  return {
    id: row.id,
    orgId: row.orgId,
    name: row.name,
    prefix: row.prefix,
    hashedKey: row.hashedKey,
    createdAt: row.createdAt,
    lastUsedAt: row.lastUsedAt,
    revokedAt: row.revokedAt,
    createdByGithubUserId:
      row.createdByGithubUserId === null ? null : Number(row.createdByGithubUserId),
    createdByLogin: row.createdByLogin,
  };
}

// Raw-row shape returned by the SECURITY DEFINER function (snake_case columns).
interface RawApiKeyRow {
  id: string;
  org_id: string;
  name: string;
  prefix: string;
  hashed_key: string;
  created_at: Date;
  last_used_at: Date | null;
  revoked_at: Date | null;
  created_by_github_user_id: bigint | number | null;
  created_by_login: string | null;
}

function mapRawApiKey(row: RawApiKeyRow): ApiKey {
  return {
    id: row.id,
    orgId: row.org_id,
    name: row.name,
    prefix: row.prefix,
    hashedKey: row.hashed_key,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
    revokedAt: row.revoked_at,
    createdByGithubUserId:
      row.created_by_github_user_id === null ? null : Number(row.created_by_github_user_id),
    createdByLogin: row.created_by_login,
  };
}
