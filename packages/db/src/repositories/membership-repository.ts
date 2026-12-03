import {
  type CreateMembershipInput,
  type Membership,
  type MembershipRepository,
  type Org,
  type Role,
  type UserWorkspace,
  type WorkspaceMember,
  roleSchema,
} from '@repo/core';
import type { DbClient, OrgScopedTx } from '../client.js';

/**
 * Membership repository — the authorization spine. Org-scoped reads/writes go
 * through `withOrgScope` (RLS applies); the cross-workspace / pre-scope lookups
 * (`listForUser`, `findForUser`) go through the SECURITY DEFINER functions
 * `workspaces_for_user` / `membership_for_user`, because they run *before* a
 * request has a tenant scope (they establish it).
 *
 * Two operations stay hand-written SQL on purpose: the last-owner guard (a
 * subquery inside the UPDATE/DELETE predicate, so the check and the act are one
 * atomic statement — Prisma's query API cannot express that) and `listMembers`
 * (a LEFT JOIN onto `users`, which is not a modeled relation). Both still run
 * inside a scoped transaction, so RLS applies to them like everything else.
 */
export class PgMembershipRepository implements MembershipRepository {
  constructor(private readonly client: DbClient) {}

  async upsert(input: CreateMembershipInput): Promise<Membership> {
    return this.client.withOrgScope(input.orgId, async (tx) => {
      const row = await tx.membership.upsert({
        where: {
          orgId_githubUserId: {
            orgId: input.orgId,
            githubUserId: BigInt(input.githubUserId),
          },
        },
        create: {
          orgId: input.orgId,
          githubUserId: BigInt(input.githubUserId),
          githubLogin: input.githubLogin,
          role: input.role,
        },
        update: { githubLogin: input.githubLogin, role: input.role },
      });
      return {
        id: row.id,
        orgId: row.orgId,
        githubUserId: Number(row.githubUserId),
        githubLogin: row.githubLogin,
        role: roleSchema.parse(row.role),
        createdAt: row.createdAt,
      };
    });
  }

  async listForUser(githubUserId: number): Promise<UserWorkspace[]> {
    const rows = await this.client.db.$queryRaw<WorkspaceForUserRow[]>`
      select org_id, org_name, org_github_login, org_created_at, role
      from workspaces_for_user(${BigInt(githubUserId)}::bigint)
    `;
    return rows.map((r) => ({
      org: {
        id: r.org_id,
        name: r.org_name,
        githubLogin: r.org_github_login,
        createdAt: r.org_created_at,
      } satisfies Org,
      role: roleSchema.parse(r.role),
    }));
  }

  async findForUser(orgId: string, githubUserId: number): Promise<Membership | null> {
    const rows = await this.client.db.$queryRaw<MembershipRow[]>`
      select id, org_id, github_user_id, github_login, role, created_at
      from membership_for_user(${orgId}::uuid, ${BigInt(githubUserId)}::bigint)
    `;
    return rows[0] ? mapMembership(rows[0]) : null;
  }

  async listMembers(orgId: string): Promise<WorkspaceMember[]> {
    return this.client.withOrgScope(orgId, async (tx) => {
      // Left-join the per-org users row for the email, if one exists (an invited
      // member may not have logged into this workspace yet).
      const rows = await tx.$queryRaw<MemberListRow[]>`
        select m.github_user_id, m.github_login, u.email, m.role, m.created_at as joined_at
        from memberships m
        left join users u on u.org_id = m.org_id and u.github_user_id = m.github_user_id
        where m.org_id = ${orgId}::uuid
        order by m.created_at
      `;
      return rows.map((r) => ({
        githubUserId: Number(r.github_user_id),
        githubLogin: r.github_login,
        email: r.email ?? null,
        role: roleSchema.parse(r.role),
        joinedAt: r.joined_at,
      }));
    });
  }

  async updateRole(orgId: string, githubUserId: number, role: Role): Promise<void> {
    await this.client.withOrgScope(orgId, async (tx) => {
      // Atomic last-owner guard (defence-in-depth behind the API check, and it
      // closes the check-then-act race): the WHERE excludes the row when this
      // would demote the workspace's only owner, so the UPDATE affects 0 rows.
      const updated = await tx.$executeRaw`
        update memberships
        set role = ${role}
        where org_id = ${orgId}::uuid
          and github_user_id = ${BigInt(githubUserId)}::bigint
          and not (
            role = 'owner' and ${role} <> 'owner'
            and (select count(*) from memberships where org_id = ${orgId}::uuid and role = 'owner') = 1
          )
      `;
      // 0 rows is either "no such member" (idempotent no-op) or the guard firing.
      // Disambiguate only on that cold path so the error is truthful.
      if (updated === 0) await this.assertNotLastOwnerBlock(tx, orgId, githubUserId, 'demote');
    });
  }

  async remove(orgId: string, githubUserId: number): Promise<void> {
    await this.client.withOrgScope(orgId, async (tx) => {
      const removed = await tx.$executeRaw`
        delete from memberships
        where org_id = ${orgId}::uuid
          and github_user_id = ${BigInt(githubUserId)}::bigint
          and not (
            role = 'owner'
            and (select count(*) from memberships where org_id = ${orgId}::uuid and role = 'owner') = 1
          )
      `;
      if (removed === 0) await this.assertNotLastOwnerBlock(tx, orgId, githubUserId, 'remove');
    });
  }

  /**
   * Cold-path disambiguation for a 0-row update/delete: if the member still
   * exists, the guard blocked a last-owner change (throw); if not, it was a
   * no-op on an absent member (stay idempotent, matching the prior behaviour).
   */
  private async assertNotLastOwnerBlock(
    tx: OrgScopedTx,
    orgId: string,
    githubUserId: number,
    action: 'demote' | 'remove',
  ): Promise<void> {
    const exists = await tx.membership.findFirst({
      where: { orgId, githubUserId: BigInt(githubUserId) },
      select: { id: true },
    });
    if (exists) {
      throw new Error(`Cannot ${action} the last owner of a workspace.`);
    }
  }

  async countByRole(orgId: string, role: Role): Promise<number> {
    return this.client.withOrgScope(orgId, (tx) => tx.membership.count({ where: { orgId, role } }));
  }

  async count(orgId: string): Promise<number> {
    return this.client.withOrgScope(orgId, (tx) => tx.membership.count({ where: { orgId } }));
  }
}

interface MembershipRow {
  id: string;
  org_id: string;
  github_user_id: bigint;
  github_login: string;
  role: string;
  created_at: Date;
}

interface MemberListRow {
  github_user_id: bigint;
  github_login: string;
  email: string | null;
  role: string;
  joined_at: Date;
}

interface WorkspaceForUserRow {
  org_id: string;
  org_name: string;
  org_github_login: string | null;
  org_created_at: Date;
  role: string;
}

function mapMembership(row: MembershipRow): Membership {
  return {
    id: row.id,
    orgId: row.org_id,
    githubUserId: Number(row.github_user_id),
    githubLogin: row.github_login,
    role: roleSchema.parse(row.role),
    createdAt: row.created_at,
  };
}
