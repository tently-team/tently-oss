import type {
  ApiKeyRepository,
  AuditEventRepository,
  DecisionRepository,
  FindingRepository,
  IndexStateRepository,
  InviteRepository,
  MembershipRepository,
  OrgLlmKeyRepository,
  OrgRepoDefaultsRepository,
  OrgRepository,
  RepoRepository,
  UsageRepository,
  UserRepository,
} from '@repo/core';
import {
  type DbClient,
  PgApiKeyRepository,
  PgAuditEventRepository,
  PgDecisionRepository,
  PgFindingRepository,
  PgIndexStateRepository,
  PgInviteRepository,
  PgMembershipRepository,
  PgOrgLlmKeyRepository,
  PgOrgRepoDefaultsRepository,
  PgOrgRepository,
  PgRepoRepository,
  PgUsageRepository,
  PgUserRepository,
  createClient,
} from '@repo/db';
import type { FastifyInstance } from 'fastify';
import fp from 'fastify-plugin';
import type { Config } from '../config.js';

export interface Repositories {
  orgs: OrgRepository;
  users: UserRepository;
  memberships: MembershipRepository;
  invites: InviteRepository;
  repos: RepoRepository;
  apiKeys: ApiKeyRepository;
  /** BYOK: the workspace's encrypted model-provider key (ciphertext only). */
  llmKeys: OrgLlmKeyRepository;
  decisions: DecisionRepository;
  findings: FindingRepository;
  indexState: IndexStateRepository;
  /** Review usage (read side for the Usage page). */
  usage: UsageRepository;
  /**
   * The workspace's defaults for new repositories. Optional so test fakes can
   * omit it: without it new repos take the built-in defaults and the
   * repo-defaults routes report 503.
   */
  repoDefaults?: OrgRepoDefaultsRepository;
  /**
   * The workspace audit log. Optional so test fakes can omit it: without it
   * nothing is recorded (`lib/audit.ts` no-ops) and `GET /v1/audit` reports 503.
   */
  audit?: AuditEventRepository;
}

declare module 'fastify' {
  interface FastifyInstance {
    /** Repositories, present only when DATABASE_URL is configured. */
    repositories: Repositories | null;
    dbClient: DbClient | null;
  }
}

/**
 * Wires @repo/db repositories onto the app when DATABASE_URL is set. When it is
 * absent the decorators are null, so the server still boots for health/OpenAPI
 * work and DB-dependent routes report a clear 503.
 *
 * Tests bypass Postgres by passing `override` — a set of fake repositories —
 * through the buildApp seam.
 */
export const dbPlugin = fp(
  async (app: FastifyInstance, opts: { config: Config; override?: Repositories | null }) => {
    if (opts.override !== undefined) {
      app.decorate('dbClient', null);
      app.decorate('repositories', opts.override);
      return;
    }

    if (!opts.config.DATABASE_URL) {
      app.decorate('repositories', null);
      app.decorate('dbClient', null);
      app.log.warn('DATABASE_URL not set — DB-backed routes will return 503.');
      return;
    }

    const client = createClient({ connectionString: opts.config.DATABASE_URL });
    const repositories: Repositories = {
      orgs: new PgOrgRepository(client),
      users: new PgUserRepository(client),
      memberships: new PgMembershipRepository(client),
      invites: new PgInviteRepository(client),
      repos: new PgRepoRepository(client),
      apiKeys: new PgApiKeyRepository(client),
      llmKeys: new PgOrgLlmKeyRepository(client),
      decisions: new PgDecisionRepository(client),
      findings: new PgFindingRepository(client),
      indexState: new PgIndexStateRepository(client),
      usage: new PgUsageRepository(client),
      repoDefaults: new PgOrgRepoDefaultsRepository(client),
      audit: new PgAuditEventRepository(client),
    };

    app.decorate('dbClient', client);
    app.decorate('repositories', repositories);

    app.addHook('onClose', async () => {
      await client.close();
    });
  },
  { name: 'db' },
);
