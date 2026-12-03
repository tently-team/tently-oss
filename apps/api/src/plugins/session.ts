import cookie from '@fastify/cookie';
import session from '@fastify/session';
import connectPgSimple from 'connect-pg-simple';
import type { FastifyInstance } from 'fastify';
import fp from 'fastify-plugin';
import pg from 'pg';
import type { Config } from '../config.js';

/**
 * Cookie + server-side session.
 *
 * The store is Postgres-backed (connect-pg-simple over a `pg` Pool on
 * DATABASE_URL, the app role) so sessions survive api restarts and are shared
 * across instances — the in-memory default lost every session on each `tsx
 * watch` reload and is unusable multi-instance. The `session` table and the
 * app-role grants are owned by migration `0008_session_store`; the store runs
 * with `createTableIfMissing: false` because tently_app cannot CREATE tables.
 *
 * Under NODE_ENV=test (and when DATABASE_URL is unset) we fall back to the
 * in-memory store so `app.inject` tests and credential-less boots need no
 * Postgres.
 */
declare module 'fastify' {
  interface Session {
    /** OAuth CSRF state, set before redirect and checked at the callback. */
    oauthState?: string;
    /** Post-login destination (a sanitized in-app path), preserved across the
     * OAuth round-trip so e.g. an invite accept page resumes after sign-in. */
    oauthNext?: string;
    /** Established after successful login. */
    user?: {
      userId: string;
      /** The user's *active* workspace (org). Changes when they switch workspaces. */
      orgId: string;
      /**
       * The user's role in the active workspace, cached for display. Authorization
       * always re-derives the role from `memberships` per request (see
       * `auth/authorization.ts`) — never trusts this cached value.
       */
      role: import('@repo/core').Role;
      githubUserId: number;
      githubLogin: string;
      /**
       * The user's verified primary email from GitHub, captured at login (null
       * when GitHub exposes none). Used to bind email-invite acceptance to the
       * invited address — never read from a request value.
       */
      email: string | null;
      /**
       * Every verified email on the GitHub account, captured at login. Email
       * invites addressed to any of them can be accepted (see
       * `routes/workspaces.ts`). Absent on sessions that predate it.
       */
      verifiedEmails?: string[];
      /**
       * GitHub account logins the user can access — their personal login plus
       * the orgs they belong to, captured at login. The onboarding picker
       * matches these against App installations so org-owned repos surface, not
       * just the user's personal ones. Always includes `githubLogin`.
       */
      githubLogins: string[];
    };
  }
}

export const sessionPlugin = fp(
  async (app: FastifyInstance, opts: { config: Config }) => {
    const { config } = opts;

    // Persistent store only outside tests and when a database is configured;
    // otherwise use @fastify/session's default in-memory store.
    let store: session.SessionStore | undefined;
    if (config.NODE_ENV !== 'test' && config.DATABASE_URL) {
      const PgStore = connectPgSimple(session as unknown as Parameters<typeof connectPgSimple>[0]);
      // `max: 5` — the store only does short key/value reads and writes, and an
      // unbounded default (10) plus the repository pool, pg-boss and one LISTEN
      // client per SSE stream exhausts a pooled Postgres connection budget.
      const pool = new pg.Pool({ connectionString: config.DATABASE_URL, max: 5 });
      const pgStore = new PgStore({
        pool,
        tableName: 'session',
        // The migration owns the DDL; the app role cannot CREATE tables.
        createTableIfMissing: false,
      });
      store = pgStore as unknown as session.SessionStore;

      app.addHook('onClose', async () => {
        // Clears the (unref'd) prune timer; the pool is ours to end.
        pgStore.close();
        await pool.end();
      });
    }

    await app.register(cookie);
    await app.register(session, {
      secret: config.SESSION_SECRET,
      cookieName: 'tently_session',
      store,
      // Refresh the cookie (and store TTL) on each response so active sessions
      // don't expire mid-use.
      rolling: true,
      cookie: {
        httpOnly: true,
        sameSite: 'lax',
        secure: config.NODE_ENV === 'production',
        maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
      },
      saveUninitialized: false,
    });
  },
  { name: 'session' },
);
