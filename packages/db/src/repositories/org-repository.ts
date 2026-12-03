import type {
  CreateOrgInput,
  CreateWorkspaceInput,
  Org,
  OrgRepository,
  UpdateOrgInput,
} from '@repo/core';
import { type DbClient, ORG_SCOPE_GUC } from '../client.js';
import type { Prisma } from '../generated/prisma/client.js';

/**
 * Org repository — the low-level accessor for the tenant table (`orgs`). The
 * `org` IS the "workspace": we keep the physical name `org`/`org_id` (avoiding a
 * churny rename + RLS-policy rewrite) while "workspace" is the product term. The
 * multi-user layer on top lives in `MembershipRepository` / `InviteRepository`;
 * this stays the org create / lookup / settings / delete surface.
 *
 * Org creation and lookups run *before* a tenant scope exists, so they go through
 * SECURITY DEFINER SQL functions (defined in the RLS migration) rather than scoped
 * Prisma queries — `$queryRaw` on the unscoped client, with the row shape stated
 * explicitly because those functions return `SETOF orgs` (snake_case columns).
 */
export class PgOrgRepository implements OrgRepository {
  constructor(private readonly client: DbClient) {}

  async create(input: CreateOrgInput): Promise<Org> {
    // `create_org` inserts (name, github_login, creator). Returns SETOF orgs.
    const createdBy =
      input.createdByGithubUserId == null ? null : BigInt(input.createdByGithubUserId);
    const rows = await this.client.db.$queryRaw<RawOrgRow[]>`
      select id, name, github_login, created_at
      from create_org(${input.name}, ${input.githubLogin ?? null}, ${createdBy}::bigint)
    `;
    return mapRawOrg(rows[0]!);
  }

  async createWorkspace(input: CreateWorkspaceInput): Promise<Org> {
    // One transaction: the org (pre-scope, via SECURITY DEFINER `create_org`), then
    // the creator's owner membership under the new org's scope, so a workspace
    // never exists without its owner.
    return this.client.db.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<RawOrgRow[]>`
        select id, name, github_login, created_at
        from create_org(${input.name}, null, ${BigInt(input.githubUserId)}::bigint)
      `;
      const org = mapRawOrg(rows[0]!);
      await tx.$queryRaw`select set_config(${ORG_SCOPE_GUC}, ${org.id}, true)`;
      await tx.membership.create({
        data: {
          orgId: org.id,
          githubUserId: BigInt(input.githubUserId),
          githubLogin: input.githubLogin,
          role: 'owner',
        },
      });
      return org;
    });
  }

  async findById(id: string): Promise<Org | null> {
    const rows = await this.client.db.$queryRaw<RawOrgRow[]>`
      select id, name, github_login, created_at from org_by_id(${id}::uuid)
    `;
    return rows[0] ? mapRawOrg(rows[0]) : null;
  }

  async findByGithubLogin(githubLogin: string): Promise<Org | null> {
    const rows = await this.client.db.$queryRaw<RawOrgRow[]>`
      select id, name, github_login, created_at from org_by_github_login(${githubLogin})
    `;
    return rows[0] ? mapRawOrg(rows[0]) : null;
  }

  async update(orgId: string, patch: UpdateOrgInput): Promise<Org> {
    return this.client.withOrgScope(orgId, async (tx) => {
      const data: Prisma.OrgUpdateInput = {};
      if (patch.name !== undefined) data.name = patch.name;
      // An empty patch is a no-op: read the current row instead of issuing an
      // UPDATE with nothing to set.
      if (Object.keys(data).length > 0) {
        // `updateMany` (not `update`) so a row hidden by RLS is a 0-count miss
        // rather than a thrown Prisma record-not-found.
        const { count } = await tx.org.updateMany({ where: { id: orgId }, data });
        if (count === 0) throw new Error(`Workspace ${orgId} not found`);
      }
      const row = await tx.org.findFirst({ where: { id: orgId } });
      if (!row) throw new Error(`Workspace ${orgId} not found`);
      return mapOrg(row);
    });
  }

  async remove(orgId: string): Promise<void> {
    await this.client.withOrgScope(orgId, async (tx) => {
      await tx.org.deleteMany({ where: { id: orgId } });
    });
  }
}

/** Row shape returned by the SECURITY DEFINER functions (snake_case columns). */
interface RawOrgRow {
  id: string;
  name: string;
  github_login: string | null;
  created_at: Date;
}

function mapRawOrg(row: RawOrgRow): Org {
  return {
    id: row.id,
    name: row.name,
    githubLogin: row.github_login,
    createdAt: row.created_at,
  };
}

/** Map a Prisma `Org` model row onto core's `Org`. */
export function mapOrg(row: {
  id: string;
  name: string;
  githubLogin: string | null;
  createdAt: Date;
}): Org {
  return {
    id: row.id,
    name: row.name,
    githubLogin: row.githubLogin,
    createdAt: row.createdAt,
  };
}
