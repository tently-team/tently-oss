/**
 * Dev seed: two orgs with a user and a repo each. Run via
 * `pnpm --filter @repo/db db:seed`. Idempotent-ish: safe to run against an empty
 * DB; re-running will create duplicates, so seed a fresh database.
 */
import { createClient } from './client.js';
import { PgOrgRepository } from './repositories/org-repository.js';
import { PgRepoRepository } from './repositories/repo-repository.js';
import { PgUserRepository } from './repositories/user-repository.js';

async function main() {
  const client = createClient();
  const orgs = new PgOrgRepository(client);
  const users = new PgUserRepository(client);
  const repos = new PgRepoRepository(client);

  const acme = await orgs.create({ name: 'Acme, Inc.', githubLogin: 'acme' });
  await users.create({
    orgId: acme.id,
    githubUserId: 1001,
    githubLogin: 'acme-admin',
    email: 'admin@acme.test',
  });
  await repos.create({
    orgId: acme.id,
    githubRepoId: 5001,
    fullName: 'acme/widgets',
    defaultBranch: 'main',
  });

  const globex = await orgs.create({ name: 'Globex Corp', githubLogin: 'globex' });
  await users.create({
    orgId: globex.id,
    githubUserId: 2001,
    githubLogin: 'globex-admin',
    email: 'admin@globex.test',
  });
  await repos.create({
    orgId: globex.id,
    githubRepoId: 6001,
    fullName: 'globex/platform',
    defaultBranch: 'main',
  });

  console.log(`Seeded orgs: ${acme.name} (${acme.id}), ${globex.name} (${globex.id})`);
  await client.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
