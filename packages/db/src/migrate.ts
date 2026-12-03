/**
 * Applies pending migrations from ./prisma/migrations. Run via
 * `pnpm --filter @repo/db prisma:migrate`.
 *
 * A thin wrapper around `prisma migrate deploy` so the deploy path stays one
 * command in every environment (local, CI, container entrypoint). The CLI reads
 * its datasource from `prisma.config.ts`, which resolves `DATABASE_URL_OWNER`
 * first — migrations create/own objects and roles, so they run as the owner role,
 * never as the RLS-constrained app role.
 *
 * When `APP_DB_PASSWORD` is set, it then sets the `tently_app` login password to it
 * (the migration creates the role with a dev default). Self-hosted deployments use
 * this so the runtime services connect with their own secret, never the owner's.
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const packageRoot = fileURLToPath(new URL('..', import.meta.url));

if (!process.env.DATABASE_URL_OWNER && !process.env.DATABASE_URL) {
  console.error('DATABASE_URL_OWNER (or DATABASE_URL) is not set.');
  process.exit(1);
}

console.log('Running migrations…');
const result = spawnSync('prisma', ['migrate', 'deploy'], {
  cwd: packageRoot,
  stdio: 'inherit',
  // Resolve the CLI from this package's node_modules/.bin without needing a shell.
  env: { ...process.env, PATH: `${packageRoot}node_modules/.bin:${process.env.PATH ?? ''}` },
});

if (result.error) {
  console.error(result.error);
  process.exit(1);
}
if (result.status !== 0) process.exit(result.status ?? 1);
console.log('Migrations complete.');

const appPassword = process.env.APP_DB_PASSWORD;
if (appPassword) {
  const client = new pg.Client({
    connectionString: process.env.DATABASE_URL_OWNER ?? process.env.DATABASE_URL,
  });
  await client.connect();
  try {
    // ALTER ROLE takes no bind parameters; escapeLiteral quotes the value safely.
    await client.query(`ALTER ROLE tently_app PASSWORD ${client.escapeLiteral(appPassword)}`);
    console.log('Set the tently_app password from APP_DB_PASSWORD.');
  } finally {
    await client.end();
  }
}
