/**
 * Embedding dimension of the `decisions.embedding` column.
 *
 * Must match the `Unsupported("vector(1536)")` field in prisma/schema.prisma (and
 * the `vector(1536)` DDL in prisma/migrations/0_init) — Postgres rejects an insert
 * whose vector has a different length, so changing the model's output dimension is
 * a migration, not a config change. 1536 is text-embedding-3-small's output.
 */
export const EMBEDDING_DIM = 1536;
