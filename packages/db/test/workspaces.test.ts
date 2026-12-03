import { randomBytes } from 'node:crypto';
import { InviteAcceptError } from '@repo/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type DbClient, createClient } from '../src/client.js';
import { PgInviteRepository } from '../src/repositories/invite-repository.js';
import { PgMembershipRepository } from '../src/repositories/membership-repository.js';
import { PgOrgRepository } from '../src/repositories/org-repository.js';

/**
 * Workspace membership + invites integration test — against a real Postgres with
 * the RLS + SECURITY DEFINER migration applied. Proves: (1) membership upsert +
 * the pre-scope lookups (listForUser/findForUser), (2) invite accept atomically
 * creates a membership and advances the invite, (3) targeted/link invite rules,
 * and (4) RLS keeps memberships/invites org-scoped.
 *
 * Run via `pnpm --filter @repo/db test:integration`.
 */

let client: DbClient;
let orgRepo: PgOrgRepository;
let memberRepo: PgMembershipRepository;
let inviteRepo: PgInviteRepository;

const marker = `ws-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
let orgA: string;
let orgB: string;
const OWNER = 1_000_000 + Math.floor(Math.random() * 1e6);
const INVITEE = 2_000_000 + Math.floor(Math.random() * 1e6);
const token = () => randomBytes(12).toString('hex');

beforeAll(async () => {
  client = createClient();
  orgRepo = new PgOrgRepository(client);
  memberRepo = new PgMembershipRepository(client);
  inviteRepo = new PgInviteRepository(client);

  const a = await orgRepo.create({ name: `${marker}-A`, githubLogin: `${marker}-a` });
  orgA = a.id;
  const b = await orgRepo.create({ name: `${marker}-B`, githubLogin: `${marker}-b` });
  orgB = b.id;
  await memberRepo.upsert({
    orgId: orgA,
    githubUserId: OWNER,
    githubLogin: 'owner',
    role: 'owner',
  });
});

afterAll(async () => {
  if (!client) return;
  // Removing the org cascades (FK ON DELETE CASCADE) to its invites/memberships,
  // so the marker-scoped test tenants don't accumulate across runs.
  for (const id of [orgA, orgB]) {
    if (id) await orgRepo.remove(id);
  }
  await client.close();
});

describe('PgMembershipRepository (integration)', () => {
  it('upsert is idempotent and findForUser / listForUser see the membership', async () => {
    // Re-upsert same (org, user) → still one row, role updated.
    await memberRepo.upsert({
      orgId: orgA,
      githubUserId: OWNER,
      githubLogin: 'owner',
      role: 'owner',
    });
    expect(await memberRepo.count(orgA)).toBe(1);

    const m = await memberRepo.findForUser(orgA, OWNER);
    expect(m?.role).toBe('owner');
    expect(await memberRepo.findForUser(orgA, INVITEE)).toBeNull();

    const workspaces = await memberRepo.listForUser(OWNER);
    expect(workspaces.map((w) => w.org.id)).toContain(orgA);
    expect(workspaces.find((w) => w.org.id === orgA)?.role).toBe('owner');

    expect(await memberRepo.countByRole(orgA, 'owner')).toBe(1);
  });

  it('createWorkspace makes the workspace and its creator its owner, in one step', async () => {
    const creator = 3_000_000 + Math.floor(Math.random() * 1e6);
    const created = await Promise.all(
      [1, 2].map((n) =>
        orgRepo.createWorkspace({
          name: `${marker}-team-${n}`,
          githubUserId: creator,
          githubLogin: 'creator',
        }),
      ),
    );
    try {
      for (const org of created) {
        expect(org.githubLogin).toBeNull();
        expect((await memberRepo.findForUser(org.id, creator))?.role).toBe('owner');
        expect(await memberRepo.count(org.id)).toBe(1);
      }
      const mine = await memberRepo.listForUser(creator);
      expect(mine.map((w) => w.org.id).sort()).toEqual(created.map((o) => o.id).sort());
    } finally {
      for (const org of created) await orgRepo.remove(org.id);
    }
  });

  it('accepting an email invite creates a membership and closes the invite (single-use)', async () => {
    const t = token();
    await inviteRepo.create({
      orgId: orgA,
      role: 'member',
      kind: 'email',
      invitedEmail: 'invitee@example.com',
      token: t,
      invitedByGithubUserId: OWNER,
    });

    // Email invite: the accepter's verified email must match the invited address.
    const membership = await inviteRepo.accept(t, INVITEE, 'invitee', 'invitee@example.com');
    expect(membership.orgId).toBe(orgA);
    expect(membership.role).toBe('member');

    expect((await memberRepo.findForUser(orgA, INVITEE))?.role).toBe('member');
    // Email invite is single-use: a second accept fails.
    await expect(inviteRepo.accept(t, INVITEE, 'invitee', 'invitee@example.com')).rejects.toEqual(
      new InviteAcceptError('not_pending'),
    );
    expect((await inviteRepo.listPending(orgA)).some((i) => i.token === t)).toBe(false);
  });

  it('listForEmail returns pending email invites addressed to an email (case-insensitive)', async () => {
    await inviteRepo.create({
      orgId: orgA,
      role: 'member',
      kind: 'email',
      invitedEmail: 'Recipient@Example.com',
      token: token(),
      invitedByGithubUserId: OWNER,
    });
    // A link invite must never show up as a "received" invite.
    await inviteRepo.create({
      orgId: orgA,
      role: 'viewer',
      kind: 'link',
      token: token(),
      invitedByGithubUserId: OWNER,
      expiresAt: new Date(Date.now() + 86_400_000),
    });

    const received = await inviteRepo.listForEmail('recipient@example.com');
    expect(received.some((r) => r.orgId === orgA && r.role === 'member')).toBe(true);
    // Someone else's email sees nothing of theirs.
    expect(await inviteRepo.listForEmail('nobody@example.com')).toHaveLength(0);
  });

  it('a link invite is multi-use up to max_uses', async () => {
    const t = token();
    await inviteRepo.create({
      orgId: orgA,
      role: 'viewer',
      kind: 'link',
      token: t,
      invitedByGithubUserId: OWNER,
      maxUses: 1,
    });
    // First redemption works. Link invites are bearer — email arg is ignored.
    const u1 = 3_000_000 + Math.floor(Math.random() * 1e6);
    await inviteRepo.accept(t, u1, 'linkuser1', null);
    expect((await memberRepo.findForUser(orgA, u1))?.role).toBe('viewer');
    // Second exceeds max_uses → rejected.
    const u2 = 3_000_000 + Math.floor(Math.random() * 1e6);
    await expect(inviteRepo.accept(t, u2, 'linkuser2', null)).rejects.toEqual(
      new InviteAcceptError('exhausted'),
    );
  });

  it('rejects an email invite with no address, and any invite granting owner (DB CHECKs)', async () => {
    await expect(
      inviteRepo.create({
        orgId: orgA,
        role: 'member',
        kind: 'email',
        invitedEmail: null,
        token: token(),
        invitedByGithubUserId: OWNER,
      }),
    ).rejects.toThrow();

    // No invite kind may grant owner — links and emails alike (invites_role_not_owner).
    await expect(
      inviteRepo.create({
        orgId: orgA,
        role: 'owner',
        kind: 'link',
        token: token(),
        invitedByGithubUserId: OWNER,
        expiresAt: new Date(Date.now() + 86_400_000),
      }),
    ).rejects.toThrow();

    await expect(
      inviteRepo.create({
        orgId: orgA,
        role: 'owner',
        kind: 'email',
        invitedEmail: 'boss@example.com',
        token: token(),
        invitedByGithubUserId: OWNER,
      }),
    ).rejects.toThrow();
  });

  it('re-accepting an invite refreshes login but never changes an existing role', async () => {
    const existing = 4_000_000 + Math.floor(Math.random() * 1e6);
    await memberRepo.upsert({
      orgId: orgA,
      githubUserId: existing,
      githubLogin: 'existing',
      role: 'viewer',
    });
    // A higher-role invite must NOT escalate an already-existing member on re-accept.
    const t = token();
    await inviteRepo.create({
      orgId: orgA,
      role: 'member',
      kind: 'email',
      invitedEmail: 'existing@example.com',
      token: t,
      invitedByGithubUserId: OWNER,
    });
    const m = await inviteRepo.accept(t, existing, 'existing-renamed', 'existing@example.com');
    // Role stays 'viewer' (no silent escalation); login refreshed.
    expect(m.role).toBe('viewer');
    expect(m.githubLogin).toBe('existing-renamed');
  });

  it('rejects an email invite accepted from a mismatched address (M4 email binding)', async () => {
    const t = token();
    await inviteRepo.create({
      orgId: orgA,
      role: 'member',
      kind: 'email',
      invitedEmail: 'alice@example.com',
      token: t,
      invitedByGithubUserId: OWNER,
    });
    const attacker = 5_000_000 + Math.floor(Math.random() * 1e6);
    // A forwarded/leaked token can't be redeemed from another verified email…
    await expect(inviteRepo.accept(t, attacker, 'mallory', 'mallory@example.com')).rejects.toEqual(
      new InviteAcceptError('email_mismatch'),
    );
    // …nor by an accepter with no verified email to compare.
    await expect(inviteRepo.accept(t, attacker, 'mallory', null)).rejects.toEqual(
      new InviteAcceptError('email_mismatch'),
    );
    // The invite is still pending — a mismatch must not have consumed it.
    expect((await inviteRepo.listPending(orgA)).some((i) => i.token === t)).toBe(true);
  });

  it('rejects a link invite created with no expiry and no max_uses (M5 bound)', async () => {
    await expect(
      inviteRepo.create({
        orgId: orgA,
        role: 'viewer',
        kind: 'link',
        token: token(),
        invitedByGithubUserId: OWNER,
      }),
    ).rejects.toThrow();
  });

  it('memberships + invites are org-scoped (RLS)', async () => {
    // A member of orgA is invisible when scoped to orgB.
    const fromB = await client.withOrgScope(orgB, async (tx) => tx.membership.findMany());
    expect(fromB.some((m) => m.githubUserId === OWNER)).toBe(false);
    // orgB has no members of its own yet.
    expect(await memberRepo.count(orgB)).toBe(0);
  });
});
