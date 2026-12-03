/**
 * Prisma client + org-scoped transaction helper.
 *
 * The application never issues an un-scoped query against tenant tables. Every
 * read/write runs inside `withOrgScope`, which opens an interactive transaction,
 * sets the `app.current_org_id` GUC with `set_config(..., true)` — the `true`
 * makes it transaction-local — and hands the transactional Prisma handle to the
 * callback. RLS policies filter on that GUC, so a missing application-level
 * `WHERE org_id` still fails closed.
 *
 * Prisma 7 talks to Postgres through a driver adapter (`@prisma/adapter-pg`, i.e.
 * node-postgres), so the pool lives here and we control its size. node-postgres
 * uses unnamed prepared statements, which is what makes this safe behind a
 * transaction-mode pooler (Supabase :6543) — see the pooling note in README.md.
 */
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from './generated/prisma/client.js';
import type { Prisma } from './generated/prisma/client.js';

/**
 * Name of the GUC the application sets per transaction to declare its tenant
 * scope. RLS policies read it via `app_current_org_id()`. Kept here as the single
 * source of truth shared by the client and the migrations.
 */
export const ORG_SCOPE_GUC = 'app.current_org_id';

/**
 * How long a scoped transaction may run before Prisma rolls it back, and how long
 * a caller may wait for a pool connection. Prisma's defaults (5s / 2s) are too
 * tight for the reviewer's batch persistence, which writes a whole PR's findings
 * plus feedback inside one scope.
 */
const TRANSACTION_TIMEOUT_MS = 20_000;
const TRANSACTION_MAX_WAIT_MS = 5_000;

export type Database = PrismaClient;
/**
 * The transactional handle handed to a `withOrgScope` callback: the full model API
 * plus `$queryRaw`/`$executeRaw`, minus the connection-lifecycle methods a
 * transaction may not call.
 */
export type OrgScopedTx = Prisma.TransactionClient;

export interface CreateClientOptions {
  /** Postgres connection string. Defaults to `DATABASE_URL`. */
  connectionString?: string;
  /** Max pool size. Small by default; the worker can raise it. */
  max?: number;
}

export function createClient(options: CreateClientOptions = {}) {
  const connectionString = options.connectionString ?? process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('DATABASE_URL is not set and no connectionString was provided.');
  }

  const adapter = new PrismaPg({ connectionString, max: options.max ?? 10 });
  const db = new PrismaClient({
    adapter,
    transactionOptions: {
      timeout: TRANSACTION_TIMEOUT_MS,
      maxWait: TRANSACTION_MAX_WAIT_MS,
    },
  });

  /**
   * Run `fn` inside a transaction scoped to `orgId`. Everything the callback does
   * — including `$queryRaw` — runs on that one connection with the GUC set, so RLS
   * applies and is discarded when the transaction ends.
   */
  async function withOrgScope<T>(orgId: string, fn: (tx: OrgScopedTx) => Promise<T>): Promise<T> {
    return db.$transaction(async (tx) => {
      await tx.$queryRaw`select set_config(${ORG_SCOPE_GUC}, ${orgId}, true)`;
      return fn(tx);
    });
  }

  async function close() {
    await db.$disconnect();
  }

  return { db, withOrgScope, close };
}

export type DbClient = ReturnType<typeof createClient>;
