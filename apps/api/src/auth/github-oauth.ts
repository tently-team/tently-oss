import { z } from 'zod';
import type { Config } from '../config.js';

/**
 * Minimal GitHub OAuth (web application flow) for dashboard login. No SDK: the
 * flow is two HTTPS calls, and keeping it dependency-free keeps the trust
 * surface small. This handles human login only — GitHub *App* installation auth
 * (webhooks, Checks API) lives in @repo/github and is a separate concern.
 */

const GITHUB_AUTHORIZE_URL = 'https://github.com/login/oauth/authorize';
const GITHUB_TOKEN_URL = 'https://github.com/login/oauth/access_token';
const GITHUB_USER_URL = 'https://api.github.com/user';
const GITHUB_USER_EMAILS_URL = 'https://api.github.com/user/emails';
const GITHUB_USER_ORGS_URL = 'https://api.github.com/user/orgs';

/** How many pages of org memberships to walk (100/page) before stopping. */
const ORGS_MAX_PAGES = 5;
const ORGS_PER_PAGE = 100;

/** OAuth scopes: read the user's identity, their email addresses, and the orgs
 * they belong to. `user:email` lets us read the primary *verified* email even
 * when the profile email is private (the common case), so the members list and
 * the already-a-member invite guard have a real address to match on. */
const SCOPES = ['read:user', 'user:email', 'read:org'];

const tokenResponseSchema = z.object({
  access_token: z.string(),
  token_type: z.string(),
  scope: z.string(),
});

const githubUserSchema = z.object({
  id: z.number(),
  login: z.string(),
  name: z.string().nullable().optional(),
  email: z.string().nullable().optional(),
  company: z.string().nullable().optional(),
  location: z.string().nullable().optional(),
});

export type GithubUser = z.infer<typeof githubUserSchema>;

const githubOrgSchema = z.object({ login: z.string() });

/** Build the URL to redirect the browser to, starting the OAuth dance. */
export function buildAuthorizeUrl(config: Config, state: string): string {
  const params = new URLSearchParams({
    client_id: config.GITHUB_OAUTH_CLIENT_ID ?? '',
    redirect_uri: config.GITHUB_OAUTH_CALLBACK_URL,
    scope: SCOPES.join(' '),
    state,
    allow_signup: 'true',
  });
  return `${GITHUB_AUTHORIZE_URL}?${params.toString()}`;
}

/** Exchange the authorization `code` for an access token. */
export async function exchangeCodeForToken(config: Config, code: string): Promise<string> {
  const res = await fetch(GITHUB_TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      client_id: config.GITHUB_OAUTH_CLIENT_ID,
      client_secret: config.GITHUB_OAUTH_CLIENT_SECRET,
      code,
      redirect_uri: config.GITHUB_OAUTH_CALLBACK_URL,
    }),
  });
  if (!res.ok) {
    throw new Error(`GitHub token exchange failed: ${res.status} ${res.statusText}`);
  }
  const json: unknown = await res.json();
  const parsed = tokenResponseSchema.safeParse(json);
  if (!parsed.success) {
    // GitHub returns `{ error, error_description }` on failure with a 200 status.
    throw new Error('GitHub token exchange returned an unexpected payload.');
  }
  return parsed.data.access_token;
}

/** Fetch the authenticated user's GitHub profile with an access token. */
export async function fetchGithubUser(accessToken: string): Promise<GithubUser> {
  const res = await fetch(GITHUB_USER_URL, {
    headers: {
      authorization: `Bearer ${accessToken}`,
      accept: 'application/vnd.github+json',
      'user-agent': 'tently-api',
    },
  });
  if (!res.ok) {
    throw new Error(`GitHub user fetch failed: ${res.status} ${res.statusText}`);
  }
  const json: unknown = await res.json();
  return githubUserSchema.parse(json);
}

const githubEmailSchema = z.object({
  email: z.string(),
  primary: z.boolean(),
  verified: z.boolean(),
});

/** All of the user's emails via `GET /user/emails` (needs `user:email`), or null on any error. */
async function fetchGithubEmails(
  accessToken: string,
): Promise<z.infer<typeof githubEmailSchema>[] | null> {
  try {
    const res = await fetch(GITHUB_USER_EMAILS_URL, {
      headers: {
        authorization: `Bearer ${accessToken}`,
        accept: 'application/vnd.github+json',
        'user-agent': 'tently-api',
      },
    });
    if (!res.ok) return null;
    const parsed = z.array(githubEmailSchema).safeParse(await res.json());
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * Resolve the user's primary *verified* email. Prefers the primary+verified
 * address, falls back to any verified one; returns null if none (or on any
 * error) — email is best-effort and must never block login.
 */
export async function fetchGithubPrimaryEmail(accessToken: string): Promise<string | null> {
  const emails = await fetchGithubEmails(accessToken);
  if (!emails) return null;
  const primary = emails.find((e) => e.primary && e.verified);
  if (primary) return primary.email;
  return emails.find((e) => e.verified)?.email ?? null;
}

/** Every verified email on the account, primary first. Empty on any error. */
export async function fetchGithubVerifiedEmails(accessToken: string): Promise<string[]> {
  const verified = (await fetchGithubEmails(accessToken))?.filter((e) => e.verified) ?? [];
  return verified.sort((a, b) => Number(b.primary) - Number(a.primary)).map((e) => e.email);
}

/**
 * Fetch the logins of the organizations the authenticated user belongs to.
 *
 * With the `read:org` scope this includes private memberships, so it captures
 * every account under which the Tently App may be installed for this user. Used
 * at login to record the caller's accessible accounts (personal login + orgs),
 * which the onboarding picker matches against App installations. Best-effort:
 * on any failure we return `[]` rather than blocking login — the picker still
 * works for the personal login.
 */
export async function fetchGithubOrgs(accessToken: string): Promise<string[]> {
  const logins: string[] = [];
  try {
    for (let page = 1; page <= ORGS_MAX_PAGES; page++) {
      const url = `${GITHUB_USER_ORGS_URL}?per_page=${ORGS_PER_PAGE}&page=${page}`;
      const res = await fetch(url, {
        headers: {
          authorization: `Bearer ${accessToken}`,
          accept: 'application/vnd.github+json',
          'user-agent': 'tently-api',
        },
      });
      if (!res.ok) break;
      const json: unknown = await res.json();
      const batch = z.array(githubOrgSchema).safeParse(json);
      if (!batch.success) break;
      for (const org of batch.data) logins.push(org.login);
      if (batch.data.length < ORGS_PER_PAGE) break;
    }
  } catch {
    // Network/parse failure — return what we have; login proceeds regardless.
  }
  return logins;
}
