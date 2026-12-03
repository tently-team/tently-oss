import type { MembershipRepository, OrgRepository, User, UserRepository } from '@repo/core';
import type { GithubUser } from './github-oauth.js';

/**
 * Find-or-create the tenant + user + owner membership for a freshly authenticated
 * GitHub identity, and return the workspace to make active.
 *
 * Every GitHub user gets a **personal workspace** (org keyed to their login) they
 * own, so the product works solo before anyone is invited. Membership is the
 * authorization spine: this guarantees the user is an owner of that personal
 * workspace. Other workspaces are joined via invites, not here.
 */
export interface ProvisionResult {
  orgId: string;
  user: User;
  /** The personal workspace was made by this sign-in. */
  created: boolean;
}

export async function provisionUser(
  deps: { orgs: OrgRepository; users: UserRepository; memberships: MembershipRepository },
  githubUser: GithubUser,
): Promise<ProvisionResult> {
  const { orgs, users, memberships } = deps;

  // Reuse the org keyed to this login if the user has logged in before.
  let org = await orgs.findByGithubLogin(githubUser.login);
  const created = !org;
  if (!org) {
    org = await orgs.create({
      name: githubUser.name ?? githubUser.login,
      githubLogin: githubUser.login,
      createdByGithubUserId: githubUser.id,
    });
  }

  let user = await users.findByGithubUserId(org.id, githubUser.id);
  if (!user) {
    user = await users.create({
      orgId: org.id,
      githubUserId: githubUser.id,
      githubLogin: githubUser.login,
      email: githubUser.email ?? null,
      name: githubUser.name ?? null,
      company: githubUser.company ?? null,
      location: githubUser.location ?? null,
    });
  } else {
    // Returning user: refresh mutable profile fields so a login/email/name/
    // company/location that changed on GitHub (or fields we couldn't read
    // before) stay current.
    const profile = {
      githubLogin: githubUser.login,
      email: githubUser.email ?? null,
      name: githubUser.name ?? null,
      company: githubUser.company ?? null,
      location: githubUser.location ?? null,
    };
    await users.updateProfile(org.id, githubUser.id, profile);
    user = { ...user, ...profile };
  }

  // Guarantee an owner membership of the personal workspace (idempotent). This is
  // what authorization checks against — never re-derived from "it's your login".
  await memberships.upsert({
    orgId: org.id,
    githubUserId: githubUser.id,
    githubLogin: githubUser.login,
    role: 'owner',
  });

  return { orgId: org.id, user, created };
}
