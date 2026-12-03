import type { MembershipRepository, OrgRepository, UserRepository } from '@repo/core';
import { describe, expect, it, vi } from 'vitest';
import { provisionUser } from './provisioning.js';

const ORG = { id: 'org-1', name: 'Ada', githubLogin: 'ada', createdAt: new Date() };
const GITHUB_USER = { id: 4242, login: 'ada', name: 'Ada', email: null };

function deps(existing: boolean) {
  const create = vi.fn(async () => ORG);
  const upsert = vi.fn(async () => ({}));
  return {
    create,
    upsert,
    deps: {
      orgs: {
        findByGithubLogin: vi.fn(async () => (existing ? ORG : null)),
        create,
      } as unknown as OrgRepository,
      users: {
        findByGithubUserId: vi.fn(async () => null),
        create: vi.fn(async () => ({ id: 'u-1' })),
      } as unknown as UserRepository,
      memberships: { upsert } as unknown as MembershipRepository,
    },
  };
}

describe('provisionUser', () => {
  it('creates a first sign-up’s personal workspace, recording its creator, and makes them owner', async () => {
    const { deps: d, create, upsert } = deps(false);
    const result = await provisionUser(d, GITHUB_USER as never);
    expect(result).toMatchObject({ orgId: 'org-1', created: true });
    expect(create).toHaveBeenCalledWith({
      name: 'Ada',
      githubLogin: 'ada',
      createdByGithubUserId: 4242,
    });
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({ orgId: 'org-1', githubUserId: 4242, role: 'owner' }),
    );
  });

  it('creates nothing for a returning user', async () => {
    const { deps: d, create } = deps(true);
    expect(await provisionUser(d, GITHUB_USER as never)).toMatchObject({ created: false });
    expect(create).not.toHaveBeenCalled();
  });
});
