import {
  type CreateInviteInput,
  type Invite,
  InviteAcceptError,
  type InviteKind,
  type InviteRefusal,
  type InviteRepository,
  type InviteStatus,
  type Membership,
  type ReceivedInvite,
  type Role,
  inviteKindSchema,
  inviteStatusSchema,
  roleSchema,
} from '@repo/core';
import type { DbClient } from '../client.js';
import type { Invite as InviteModelRow } from '../generated/prisma/client.js';

/**
 * Invite repository. `create`/`listPending`/`revoke` are ordinary org-scoped
 * writes (RLS applies). `findByToken` and `accept` are pre-scope — they read/act
 * across tenants by token alone — so they go through the SECURITY DEFINER
 * functions `invite_by_token` / `accept_invite`. `accept` does the whole
 * validate-and-redeem atomically in one round-trip.
 */
export class PgInviteRepository implements InviteRepository {
  constructor(private readonly client: DbClient) {}

  async create(input: CreateInviteInput): Promise<Invite> {
    return this.client.withOrgScope(input.orgId, async (tx) => {
      const row = await tx.invite.create({
        data: {
          orgId: input.orgId,
          role: input.role,
          kind: input.kind,
          invitedEmail: input.invitedEmail ?? null,
          token: input.token,
          invitedByGithubUserId: BigInt(input.invitedByGithubUserId),
          maxUses: input.maxUses ?? null,
          expiresAt: input.expiresAt ?? null,
        },
      });
      return mapInviteModel(row);
    });
  }

  async findByToken(token: string): Promise<Invite | null> {
    const rows = await this.client.db.$queryRaw<RawInviteRow[]>`
      select id, org_id, role, kind, invited_email, token,
             invited_by_github_user_id, status, max_uses, used_count, expires_at, created_at
      from invite_by_token(${token})
    `;
    return rows[0] ? mapRawInvite(rows[0]) : null;
  }

  /**
   * Pending invites addressed to `email`. Backed by the SECURITY DEFINER
   * `invites_for_email`, which bypasses RLS and returns raw invite tokens — so
   * the caller MUST pass a GitHub-verified email owned by the authenticated user
   * (the API sources it from the stored user record / session, never a request
   * value). Handing this a user-supplied or unverified address would leak other
   * people's invite tokens. See also accept_invite's email binding (M4).
   */
  async listForEmail(email: string): Promise<ReceivedInvite[]> {
    const rows = await this.client.db.$queryRaw<RawReceivedRow[]>`
      select token, role, org_id, org_name, invited_by_github_user_id, expires_at, created_at
      from invites_for_email(${email})
    `;
    return rows.map((r) => ({
      token: r.token,
      role: roleSchema.parse(r.role),
      orgId: r.org_id,
      orgName: r.org_name,
      invitedByGithubUserId: Number(r.invited_by_github_user_id),
      expiresAt: r.expires_at,
      createdAt: r.created_at,
    }));
  }

  /**
   * Decline a pending email invite addressed to `email` (SECURITY DEFINER
   * `decline_invite`, bound like accept: email invites only, pending, the
   * invited address). The same rule as above: `email` MUST be one the session
   * verified, never a request value.
   */
  async decline(token: string, email: string): Promise<string | null> {
    const rows = await this.client.db.$queryRaw<Array<{ org_id: string }>>`
      select org_id from decline_invite(${token}, ${email})
    `;
    return rows[0]?.org_id ?? null;
  }

  async listPending(orgId: string): Promise<Invite[]> {
    return this.client.withOrgScope(orgId, async (tx) => {
      // Pending *and* not past expiry — an expired-but-unswept invite is dead
      // (accept rejects it), so it shouldn't show as actionable. The cutoff is the
      // app clock rather than SQL `now()`; `accept_invite` still compares against
      // the DB clock, so this listing can only ever be a hair optimistic.
      const rows = await tx.invite.findMany({
        where: {
          orgId,
          status: 'pending',
          OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
        },
        orderBy: { createdAt: 'asc' },
      });
      return rows.map(mapInviteModel);
    });
  }

  async revoke(orgId: string, id: string): Promise<void> {
    await this.client.withOrgScope(orgId, async (tx) => {
      await tx.invite.updateMany({ where: { orgId, id }, data: { status: 'revoked' } });
    });
  }

  async accept(
    token: string,
    githubUserId: number,
    githubLogin: string,
    accepterEmail: string | null,
  ): Promise<Membership> {
    let rows: RawMembershipRow[];
    try {
      rows = await this.client.db.$queryRaw<RawMembershipRow[]>`
        select id, org_id, github_user_id, github_login, role, created_at
        from accept_invite(${token}, ${BigInt(githubUserId)}::bigint, ${githubLogin}, ${accepterEmail ?? null})
      `;
    } catch (err) {
      throw inviteRefusal(err) ?? err;
    }
    const row = rows[0];
    if (!row) throw new InviteAcceptError('not_found');
    return {
      id: row.id,
      orgId: row.org_id,
      githubUserId: Number(row.github_user_id),
      githubLogin: row.github_login,
      role: roleSchema.parse(row.role),
      createdAt: row.created_at,
    };
  }
}

interface RawInviteRow {
  id: string;
  org_id: string;
  role: string;
  kind: string;
  invited_email: string | null;
  token: string;
  invited_by_github_user_id: bigint;
  status: string;
  max_uses: number | null;
  used_count: number;
  expires_at: Date | null;
  created_at: Date;
}

interface RawMembershipRow {
  id: string;
  org_id: string;
  github_user_id: bigint;
  github_login: string;
  role: string;
  created_at: Date;
}

interface RawReceivedRow {
  token: string;
  role: string;
  org_id: string;
  org_name: string;
  invited_by_github_user_id: bigint;
  expires_at: Date | null;
  created_at: Date;
}

/** Map a raw SECURITY-DEFINER row (snake_case). */
function mapRawInvite(row: RawInviteRow): Invite {
  return {
    id: row.id,
    orgId: row.org_id,
    role: roleSchema.parse(row.role) as Role,
    kind: inviteKindSchema.parse(row.kind) as InviteKind,
    invitedEmail: row.invited_email,
    token: row.token,
    invitedByGithubUserId: Number(row.invited_by_github_user_id),
    status: inviteStatusSchema.parse(row.status) as InviteStatus,
    maxUses: row.max_uses,
    usedCount: row.used_count,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
  };
}

/** Map a Prisma `Invite` model row from the org-scoped selects. */
function mapInviteModel(row: InviteModelRow): Invite {
  return {
    id: row.id,
    orgId: row.orgId,
    role: roleSchema.parse(row.role),
    kind: inviteKindSchema.parse(row.kind),
    invitedEmail: row.invitedEmail,
    token: row.token,
    invitedByGithubUserId: Number(row.invitedByGithubUserId),
    status: inviteStatusSchema.parse(row.status),
    maxUses: row.maxUses,
    usedCount: row.usedCount,
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
  };
}

/** The `accept_invite` RAISE messages (`0_init` migration) → why the invite refused. */
const REFUSALS: ReadonlyArray<[string, InviteRefusal]> = [
  ['invite not found', 'not_found'],
  ['invite not pending', 'not_pending'],
  ['invite expired', 'expired'],
  ['invite email mismatch', 'email_mismatch'],
  ['invite exhausted', 'exhausted'],
];

/**
 * The refusal a raw-query failure carries, or null for a real failure. Prisma
 * wraps the RAISE as "Raw query failed. Code: `P0001`. Message: `invite expired`".
 */
function inviteRefusal(err: unknown): InviteAcceptError | null {
  const text = err instanceof Error ? err.message : String(err);
  const hit = REFUSALS.find(([raised]) => text.includes(raised));
  return hit ? new InviteAcceptError(hit[1]) : null;
}
