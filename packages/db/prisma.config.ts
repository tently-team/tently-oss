/**
 * Prisma CLI configuration (Prisma 7 no longer reads `.env` or a `url` from the
 * schema — both are declared here).
 *
 * Everything the CLI does is schema/DDL work: `db pull`, `migrate deploy`,
 * `migrate dev`, `studio`. Those run as the **owner** role, so the datasource
 * points at `DATABASE_URL_OWNER` and only falls back to `DATABASE_URL` when no
 * separate owner URL is configured. The application itself never uses this file;
 * it builds its client from `DATABASE_URL` in `src/client.ts`.
 */
import { config as loadEnv } from 'dotenv';
import { defineConfig } from 'prisma/config';

// The env file lives at the repo root, two levels up from this package.
loadEnv({ path: new URL('../../.env', import.meta.url).pathname, quiet: true });

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
    // `prisma db seed` → the repo's seed script.
    seed: 'tsx src/seed.ts',
  },
  datasource: {
    url: process.env.DATABASE_URL_OWNER ?? process.env.DATABASE_URL,
    // `prisma migrate dev` and `prisma migrate diff --from-migrations` replay the
    // migration history into a throwaway database. Against hosted Postgres
    // (Supabase) the CLI cannot CREATE DATABASE, so point this at a scratch
    // database — the local Docker Postgres is ideal:
    //   SHADOW_DATABASE_URL=postgresql://tently:tently@localhost:5432/prisma_shadow
    shadowDatabaseUrl: process.env.SHADOW_DATABASE_URL,
  },
});
