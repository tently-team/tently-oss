import type { CreateUserInput, UpdateUserProfileInput, User, UserRepository } from '@repo/core';
import type { DbClient } from '../client.js';
import type { Prisma, User as UserRow } from '../generated/prisma/client.js';

/**
 * User repository. Every method runs inside `withOrgScope`, so RLS applies and
 * the application-level `where: { orgId }` is defence-in-depth, not the only guard.
 *
 * `github_user_id` is a Postgres bigint, which Prisma surfaces as a JS `bigint`;
 * core's `User` models it as `number` (GitHub ids sit well inside 2^53), so the
 * conversion happens at this boundary — here and in every other repository that
 * touches a GitHub id.
 */
export class PgUserRepository implements UserRepository {
  constructor(private readonly client: DbClient) {}

  async create(input: CreateUserInput): Promise<User> {
    return this.client.withOrgScope(input.orgId, async (tx) => {
      const row = await tx.user.create({
        data: {
          orgId: input.orgId,
          githubUserId: BigInt(input.githubUserId),
          githubLogin: input.githubLogin,
          email: input.email ?? null,
          name: input.name ?? null,
          company: input.company ?? null,
          location: input.location ?? null,
        },
      });
      return mapUser(row);
    });
  }

  async findById(orgId: string, id: string): Promise<User | null> {
    return this.client.withOrgScope(orgId, async (tx) => {
      const row = await tx.user.findFirst({ where: { orgId, id } });
      return row ? mapUser(row) : null;
    });
  }

  async findByGithubUserId(orgId: string, githubUserId: number): Promise<User | null> {
    return this.client.withOrgScope(orgId, async (tx) => {
      const row = await tx.user.findFirst({
        where: { orgId, githubUserId: BigInt(githubUserId) },
      });
      return row ? mapUser(row) : null;
    });
  }

  async listByOrg(orgId: string): Promise<User[]> {
    return this.client.withOrgScope(orgId, async (tx) => {
      const rows = await tx.user.findMany({ where: { orgId } });
      return rows.map(mapUser);
    });
  }

  async updateProfile(
    orgId: string,
    githubUserId: number,
    patch: UpdateUserProfileInput,
  ): Promise<void> {
    const data: Prisma.UserUpdateManyMutationInput = {};
    if (patch.githubLogin !== undefined) data.githubLogin = patch.githubLogin;
    if (patch.email !== undefined) data.email = patch.email;
    if (patch.name !== undefined) data.name = patch.name;
    if (patch.company !== undefined) data.company = patch.company;
    if (patch.location !== undefined) data.location = patch.location;
    if (Object.keys(data).length === 0) return;
    await this.client.withOrgScope(orgId, async (tx) => {
      await tx.user.updateMany({
        where: { orgId, githubUserId: BigInt(githubUserId) },
        data,
      });
    });
  }
}

export function mapUser(row: UserRow): User {
  return {
    id: row.id,
    orgId: row.orgId,
    githubUserId: Number(row.githubUserId),
    githubLogin: row.githubLogin,
    email: row.email,
    name: row.name,
    company: row.company,
    location: row.location,
    createdAt: row.createdAt,
  };
}
