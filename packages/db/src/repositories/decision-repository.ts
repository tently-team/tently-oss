import {
  applyCreateDefaults,
  createDecisionSchema,
  decisionSchema,
  decisionScopeSchema,
  decisionSignalsSchema,
  updateDecisionSchema,
} from '@repo/core';
import type {
  CreateDecisionArgs,
  Decision,
  DecisionCountQuery,
  DecisionEnforcement,
  DecisionFeedback,
  DecisionListQuery,
  DecisionListResult,
  DecisionRepository,
  DecisionScope,
  DecisionSearchHit,
  DecisionSearchQuery,
  DecisionSignals,
  DecisionStatus,
  DecisionStatusCounts,
  DecisionTitleLookup,
  DecisionTitleMatch,
  UpdateDecisionInput,
} from '@repo/core';
import type { DbClient, OrgScopedTx } from '../client.js';
import { Prisma } from '../generated/prisma/client.js';
import type { Decision as DecisionModelRow } from '../generated/prisma/client.js';
import { decodeCursor, encodeCursor } from './cursor.js';

/**
 * Decision repository. Every method runs inside `withOrgScope`, so RLS applies
 * and the application-level `orgId` filter is defence-in-depth, not the only
 * guard. Embeddings are supplied by the caller (the embedding model lives
 * outside `core`/`db`); this layer stores/reads raw vectors and never computes
 * them.
 *
 * Two things push past Prisma's query API and are written as SQL:
 *
 *  - **The embedding.** `decisions.embedding` is `vector(1536)`, which Prisma
 *    models as `Unsupported(...)`: it cannot be written or selected through the
 *    model API. Inserts write the row with Prisma and then stamp the vector with
 *    one `$executeRaw` inside the SAME transaction, so a decision is never
 *    visible without its embedding.
 *  - **Hybrid `search` + the dashboard list/count filters.** Vector ordering
 *    (`embedding <=> $1::vector`) has no Prisma equivalent, and the text filter
 *    matches scope globs via `array_to_string(include_paths, ' ') ILIKE …`, also
 *    inexpressible. Both are built with `Prisma.sql` fragments (parameterized,
 *    never string-interpolated) and run on the scoped transaction, so RLS still
 *    applies.
 *
 * `search` is hybrid retrieval — vector similarity ∩ scope-path match ∩ status —
 * over a single SQL round-trip: Postgres does the vector ranking and status
 * filter (pushed down to the HNSW/cosine index), and the pure `scopeMatchesPaths`
 * helper refines by glob because path globs (`**`, `*`) have no faithful SQL
 * operator. Both halves are kept pure and unit-testable below.
 */
export class PgDecisionRepository implements DecisionRepository {
  constructor(private readonly client: DbClient) {}

  async create(args: CreateDecisionArgs): Promise<Decision> {
    const input = createDecisionSchema.parse(args.input);
    const { status, signals } = applyCreateDefaults(input);
    const scope = decisionScopeSchema.parse(input.scope);

    return this.client.withOrgScope(args.orgId, async (tx) => {
      const row = await tx.decision.create({
        data: {
          orgId: args.orgId,
          repoId: args.repoId,
          title: input.title,
          rationale: input.rationale,
          tier: input.tier,
          status,
          enforcement: input.enforcement,
          scope: scope as unknown as Prisma.InputJsonValue,
          exemplars: input.exemplars as unknown as Prisma.InputJsonValue,
          provenance: input.provenance as unknown as Prisma.InputJsonValue,
          signals: signals as unknown as Prisma.InputJsonValue,
          includePaths: scope.includePaths,
          excludePaths: scope.excludePaths,
          version: 1,
          supersedesId: null,
          supersededById: null,
        },
      });
      await writeEmbedding(tx, row.id, args.embedding ?? null);
      return mapDecisionRow(row);
    });
  }

  async findById(orgId: string, id: string): Promise<Decision | null> {
    return this.client.withOrgScope(orgId, async (tx) => {
      const row = await tx.decision.findFirst({ where: { orgId, id } });
      return row ? mapDecisionRow(row) : null;
    });
  }

  async listByRepo(
    orgId: string,
    repoId: string,
    statuses?: DecisionStatus[],
  ): Promise<Decision[]> {
    return this.client.withOrgScope(orgId, async (tx) => {
      const rows = await tx.decision.findMany({
        where: {
          orgId,
          repoId,
          ...(statuses?.length ? { status: { in: statuses } } : {}),
        },
        orderBy: { updatedAt: 'desc' },
      });
      return rows.map(mapDecisionRow);
    });
  }

  async list(query: DecisionListQuery): Promise<DecisionListResult> {
    const limit = clampLimit(query.limit, MAX_DECISION_LIST_LIMIT);
    const cursor = query.cursor ? decodeCursor(query.cursor) : null;

    return this.client.withOrgScope(query.orgId, async (tx) => {
      const conds = decisionFilterConds(query);
      if (query.statuses?.length) {
        conds.push(Prisma.sql`status in (${Prisma.join(query.statuses)})`);
      }
      if (cursor) {
        // Keyset predicate for descending (updatedAt, id): the next page holds
        // rows strictly "older" than the cursor tuple.
        conds.push(
          Prisma.sql`(updated_at, id) < (${cursor.updatedAt}::timestamptz, ${cursor.id}::uuid)`,
        );
      }

      // The embedding vector is large and never needed by the dashboard list, so
      // the projection names every other column instead of `*`.
      // Fetch one extra row to learn whether another page follows.
      const rows = await tx.$queryRaw<RawDecisionRow[]>`
        select ${DECISION_COLUMNS}
        from decisions
        where ${joinAnd(conds)}
        order by updated_at desc, id desc
        limit ${limit + 1}
      `;

      const page = rows.slice(0, limit);
      const items = page.map(mapRawDecisionRow);
      const last = items[items.length - 1];
      const nextCursor =
        rows.length > limit && last
          ? encodeCursor({ updatedAt: last.updatedAt, id: last.id })
          : undefined;
      return { items, nextCursor };
    });
  }

  async countByStatus(query: DecisionCountQuery): Promise<DecisionStatusCounts> {
    return this.client.withOrgScope(query.orgId, async (tx) => {
      const rows = await tx.$queryRaw<Array<{ status: string; count: number }>>`
        select status, count(*)::int as count
        from decisions
        where ${joinAnd(decisionFilterConds(query))}
        group by status
      `;

      // Every status bucket is present (0 when unmatched) so the UI never has to
      // guess a missing key.
      const counts: DecisionStatusCounts = {
        ACTIVE: 0,
        PROPOSED: 0,
        SUPERSEDED: 0,
        REJECTED: 0,
        ARCHIVED: 0,
      };
      for (const row of rows) counts[row.status as DecisionStatus] = Number(row.count);
      return counts;
    });
  }

  async update(orgId: string, id: string, patch: UpdateDecisionInput): Promise<Decision> {
    const p = updateDecisionSchema.parse(patch);
    return this.client.withOrgScope(orgId, async (tx) => {
      const existing = await tx.decision.findFirst({ where: { orgId, id } });
      if (!existing) throw new Error(`Decision ${id} not found`);

      const data: Prisma.DecisionUpdateManyMutationInput = { updatedAt: new Date() };
      if (p.title !== undefined) data.title = p.title;
      if (p.rationale !== undefined) data.rationale = p.rationale;
      if (p.tier !== undefined) data.tier = p.tier;
      if (p.status !== undefined) data.status = p.status;
      if (p.enforcement !== undefined) data.enforcement = p.enforcement;
      if (p.exemplars !== undefined)
        data.exemplars = p.exemplars as unknown as Prisma.InputJsonValue;
      if (p.provenance !== undefined) {
        data.provenance = p.provenance as unknown as Prisma.InputJsonValue;
      }
      if (p.scope !== undefined) {
        const scope = decisionScopeSchema.parse(p.scope);
        data.scope = scope as unknown as Prisma.InputJsonValue;
        data.includePaths = scope.includePaths;
        data.excludePaths = scope.excludePaths;
      }
      if (p.signals !== undefined) {
        const current = decisionSignalsSchema.parse(existing.signals);
        data.signals = { ...current, ...p.signals } as unknown as Prisma.InputJsonValue;
      }

      await tx.decision.updateMany({ where: { orgId, id }, data });
      const row = await tx.decision.findFirst({ where: { orgId, id } });
      return mapDecisionRow(row!);
    });
  }

  /**
   * `supersedes_id`/`superseded_by_id` are bare uuid columns with no FK, so the
   * delete nulls both directions itself or the surviving ancestor/successor is
   * left pointing at a row that no longer exists. A superseded ancestor stays
   * SUPERSEDED — deleting the newer version must not re-enforce the older rule.
   */
  async remove(orgId: string, id: string): Promise<void> {
    await this.client.withOrgScope(orgId, async (tx) => {
      const now = new Date();
      await tx.decision.updateMany({
        where: { orgId, supersededById: id },
        data: { supersededById: null, updatedAt: now },
      });
      await tx.decision.updateMany({
        where: { orgId, supersedesId: id },
        data: { supersedesId: null, updatedAt: now },
      });
      await tx.decision.deleteMany({ where: { orgId, id } });
    });
  }

  /**
   * Exact-title dedupe recall. The SQL normalization is the literal translation of
   * `normalizeTitle` in `@repo/core` — lowercase, collapse non-alphanumeric runs to
   * one space, trim — so a title that matches in JS matches here. Unlike `search`
   * this needs no embedder, which is the point: it is the half of dedupe that still
   * works when `OPENROUTER_API_KEY` is unset and every vector is zero.
   */
  async findByNormalizedTitles(args: DecisionTitleLookup): Promise<DecisionTitleMatch[]> {
    const keys = [...new Set(args.normalizedTitles.filter((t) => t.length > 0))];
    if (keys.length === 0) return [];
    const statuses = args.statuses?.length
      ? args.statuses
      : (['ACTIVE', 'PROPOSED'] as DecisionStatus[]);

    return this.client.withOrgScope(
      args.orgId,
      async (tx) =>
        tx.$queryRaw<DecisionTitleMatch[]>`
        select id, title
        from decisions
        where org_id = ${args.orgId}::uuid
          and repo_id = ${args.repoId}::uuid
          and status in (${Prisma.join(statuses)})
          and btrim(regexp_replace(lower(title), '[^a-z0-9]+', ' ', 'g')) in (${Prisma.join(keys)})
      `,
    );
  }

  async search(query: DecisionSearchQuery): Promise<DecisionSearchHit[]> {
    const statuses = query.statuses?.length ? query.statuses : (['ACTIVE'] as DecisionStatus[]);
    const limit = query.limit ?? 20;
    const hasPaths = Boolean(query.paths?.length);
    const embStr =
      query.queryEmbedding && query.queryEmbedding.length > 0
        ? `[${query.queryEmbedding.join(',')}]`
        : null;

    return this.client.withOrgScope(query.orgId, async (tx) => {
      // Omit the (large) embedding vector from the projection — nothing downstream
      // needs it, and hits carry only the derived cosine distance.
      const distance = embStr
        ? Prisma.sql`(embedding <=> ${embStr}::vector)`
        : Prisma.sql`null::double precision`;
      const order = embStr
        ? Prisma.sql`(embedding <=> ${embStr}::vector) asc nulls last`
        : Prisma.sql`updated_at desc`;

      // Org scope is always applied; the repo filter is optional — omitting
      // `repoId` searches across every repo in the org (the MCP write-time
      // gate's org-wide search). RLS keeps this org-scoped regardless.
      const conds = [
        Prisma.sql`org_id = ${query.orgId}::uuid`,
        Prisma.sql`status in (${Prisma.join(statuses)})`,
      ];
      if (query.repoId) conds.push(Prisma.sql`repo_id = ${query.repoId}::uuid`);
      const where = joinAnd(conds);

      // One ranked page. Rebuilt per iteration so the path-filtered loop can walk
      // the ranking in bounded chunks instead of holding the whole set.
      const page = (lim: number, off: number) =>
        tx.$queryRaw<Array<RawDecisionRow & { distance: number | null }>>`
          select ${DECISION_COLUMNS}, ${distance} as distance
          from decisions
          where ${where}
          order by ${order}
          limit ${lim} offset ${off}
        `;

      const toHit = (row: RawDecisionRow & { distance: number | null }): DecisionSearchHit => ({
        decision: mapRawDecisionRow(row),
        similarity: row.distance == null ? null : clamp01(1 - Number(row.distance)),
      });

      // No path filter: the top-`limit` ranked rows are the answer directly.
      if (!hasPaths) {
        const rows = await page(limit, 0);
        return rows.map(toHit);
      }

      // Path filter: refine in JS after ranking, but never fetch the whole org.
      // Walk the ranking in bounded pages, collecting scope-matching hits until we
      // have `limit` of them or we hit the hard scan ceiling. This caps memory and
      // latency on the hot MCP write-time gate regardless of how many decisions
      // the org has — the old code fetched every ACTIVE row (a self-DoS cliff).
      const paths = query.paths as string[];
      const PATH_SCAN_HARD_CAP = 2000;
      const pageSize = Math.min(Math.max(limit * 4, 200), PATH_SCAN_HARD_CAP);
      const hits: DecisionSearchHit[] = [];
      let offset = 0;
      while (hits.length < limit && offset < PATH_SCAN_HARD_CAP) {
        const rows = await page(pageSize, offset);
        if (rows.length === 0) break;
        for (const row of rows) {
          if (hits.length >= limit) break;
          const hit = toHit(row);
          if (scopeMatchesPaths(hit.decision.scope, paths)) hits.push(hit);
        }
        offset += rows.length;
        if (rows.length < pageSize) break; // ranking exhausted before the cap
      }
      return hits;
    });
  }

  async supersede(args: CreateDecisionArgs & { supersedesId: string }): Promise<Decision> {
    const input = createDecisionSchema.parse(args.input);
    const { status, signals } = applyCreateDefaults(input);
    const scope = decisionScopeSchema.parse(input.scope);

    return this.client.withOrgScope(args.orgId, async (tx) => {
      const old = await tx.decision.findFirst({
        where: { orgId: args.orgId, id: args.supersedesId },
      });
      if (!old) throw new Error(`Decision ${args.supersedesId} not found`);

      const created = await tx.decision.create({
        data: {
          orgId: args.orgId,
          repoId: args.repoId,
          title: input.title,
          rationale: input.rationale,
          tier: input.tier,
          status,
          enforcement: input.enforcement,
          scope: scope as unknown as Prisma.InputJsonValue,
          exemplars: input.exemplars as unknown as Prisma.InputJsonValue,
          provenance: input.provenance as unknown as Prisma.InputJsonValue,
          signals: signals as unknown as Prisma.InputJsonValue,
          includePaths: scope.includePaths,
          excludePaths: scope.excludePaths,
          version: old.version + 1,
          supersedesId: old.id,
          supersededById: null,
        },
      });
      await writeEmbedding(tx, created.id, args.embedding ?? null);

      await tx.decision.updateMany({
        where: { orgId: args.orgId, id: old.id },
        data: { status: 'SUPERSEDED', supersededById: created.id, updatedAt: new Date() },
      });

      return mapDecisionRow(created);
    });
  }

  async recordFeedback(orgId: string, id: string, feedback: DecisionFeedback): Promise<Decision> {
    return this.client.withOrgScope(orgId, async (tx) => {
      const existing = await tx.decision.findFirst({ where: { orgId, id } });
      if (!existing) throw new Error(`Decision ${id} not found`);

      const signals = applyFeedbackToSignals(
        decisionSignalsSchema.parse(existing.signals),
        feedback,
      );
      await tx.decision.updateMany({
        where: { orgId, id },
        data: { signals: signals as unknown as Prisma.InputJsonValue, updatedAt: new Date() },
      });
      const row = await tx.decision.findFirst({ where: { orgId, id } });
      return mapDecisionRow(row!);
    });
  }

  async changesSince(
    orgId: string,
    repoId: string,
    since: Date | null,
    limit = 100,
  ): Promise<Decision[]> {
    return this.client.withOrgScope(orgId, async (tx) => {
      const rows = await tx.decision.findMany({
        where: { orgId, repoId, ...(since ? { updatedAt: { gt: since } } : {}) },
        // (updatedAt, id) is the stable sync cursor.
        orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }],
        take: limit,
      });
      return rows.map(mapDecisionRow);
    });
  }
}

/**
 * Stamp the pgvector column after an insert. Prisma cannot write an
 * `Unsupported(...)` field, so this runs as raw SQL on the same transaction as
 * the insert — a decision is therefore never committed without its embedding.
 * A null embedding leaves the column NULL (the default), so no statement is sent.
 */
async function writeEmbedding(
  tx: OrgScopedTx,
  id: string,
  embedding: number[] | null,
): Promise<void> {
  if (!embedding || embedding.length === 0) return;
  const literal = `[${embedding.join(',')}]`;
  await tx.$executeRaw`update decisions set embedding = ${literal}::vector where id = ${id}::uuid`;
}

/**
 * Every `decisions` column except `embedding`, for the raw projections. Named
 * explicitly (rather than `select *`) because pgvector values are megabytes of
 * text nobody downstream reads.
 */
const DECISION_COLUMNS = Prisma.raw(`
  id, org_id, repo_id, title, rationale, tier, status, enforcement, scope, exemplars,
  provenance, signals, include_paths, exclude_paths, version, supersedes_id,
  superseded_by_id, created_at, updated_at
`);

/** `AND`-join WHERE fragments; an empty list degrades to `true`. */
function joinAnd(conds: Prisma.Sql[]): Prisma.Sql {
  return conds.length === 0 ? Prisma.sql`true` : Prisma.join(conds, ' and ');
}

// ---------------------------------------------------------------------------
// Pure helpers (unit-testable without Postgres)
// ---------------------------------------------------------------------------

/**
 * The shared WHERE conditions for the dashboard list + count queries: org scope
 * (RLS backstop), optional repo, optional enforcement levels, and an optional
 * case-insensitive substring match over title, rationale, scope paths and
 * provenance refs/labels — every string the dashboard puts on screen for a
 * decision, so anything visible is also findable. Kept in one place so the
 * list and its count aggregate can never drift apart — the counts must describe
 * exactly the set the list paginates.
 */
export function decisionFilterConds(query: {
  orgId: string;
  repoId?: string;
  enforcements?: DecisionEnforcement[];
  query?: string;
}): Prisma.Sql[] {
  const conds: Prisma.Sql[] = [Prisma.sql`org_id = ${query.orgId}::uuid`];
  if (query.repoId) conds.push(Prisma.sql`repo_id = ${query.repoId}::uuid`);
  if (query.enforcements?.length) {
    conds.push(Prisma.sql`enforcement in (${Prisma.join(query.enforcements)})`);
  }
  const text = query.query?.trim();
  if (text) {
    const pattern = `%${escapeLike(text)}%`;
    // Also match scope paths: typing part of a path (`src/core`, `/src`, or a
    // single segment) surfaces every decision that governs it. Leading slashes
    // are stripped so `/src` matches `src/**`. The denormalized include/exclude
    // path arrays are joined to a single string for a plain substring test.
    const pathPattern = `%${escapeLike(text.replace(/^\/+/, ''))}%`;
    // …and provenance refs/labels, because that is the path the UI *shows*: a
    // repo-wide decision has no include path, so the tree/detail rows render its
    // source instead (`contribute/architecture/foo.md`). Searching the string in
    // front of the user has to find the row it came from.
    //
    // Matched per array element via `->>`, not with a `provenance::text ILIKE`
    // shortcut: serializing the whole jsonb would also match the JSON *keys* and
    // the `kind` enum, so `ref`, `label` or `doc` would silently match every
    // decision. `jsonb_typeof` guards a non-array value — `jsonb_array_elements`
    // errors on a scalar, which would turn one bad row into a failed query.
    conds.push(Prisma.sql`(
      title ILIKE ${pattern}
      or rationale ILIKE ${pattern}
      or array_to_string(include_paths, ' ') ILIKE ${pathPattern}
      or array_to_string(exclude_paths, ' ') ILIKE ${pathPattern}
      or exists (
        select 1
        from jsonb_array_elements(
          case when jsonb_typeof(provenance) = 'array' then provenance else '[]'::jsonb end
        ) as link
        where link->>'ref' ILIKE ${pathPattern} or link->>'label' ILIKE ${pathPattern}
      )
    )`);
  }
  return conds;
}

/** Escape LIKE/ILIKE wildcards so a user's `%` or `_` matches literally. */
export function escapeLike(input: string): string {
  return input.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/** The row shape needed to build a `Decision` — the embedding vector is not required. */
export type MappableDecisionRow = DecisionModelRow;

/**
 * Map a DB row onto core's `Decision`. Runs the row through `decisionSchema` so
 * timestamps coerce and the jsonb sub-objects are validated — the DB layer maps
 * onto the domain type, it never redefines it.
 */
export function mapDecisionRow(row: MappableDecisionRow): Decision {
  return decisionSchema.parse({
    id: row.id,
    orgId: row.orgId,
    repoId: row.repoId,
    title: row.title,
    rationale: row.rationale,
    tier: row.tier,
    status: row.status,
    enforcement: row.enforcement,
    scope: row.scope,
    exemplars: row.exemplars,
    provenance: row.provenance,
    signals: row.signals,
    version: row.version,
    supersedesId: row.supersedesId,
    supersededById: row.supersededById,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
}

/** Snake_case row shape returned by the raw list/search projections. */
export interface RawDecisionRow {
  id: string;
  org_id: string;
  repo_id: string;
  title: string;
  rationale: string;
  tier: string;
  status: string;
  enforcement: string;
  scope: unknown;
  exemplars: unknown;
  provenance: unknown;
  signals: unknown;
  include_paths: string[];
  exclude_paths: string[];
  version: number;
  supersedes_id: string | null;
  superseded_by_id: string | null;
  created_at: Date;
  updated_at: Date;
}

/** Map a raw (snake_case) projection row onto core's `Decision`. */
export function mapRawDecisionRow(row: RawDecisionRow): Decision {
  return decisionSchema.parse({
    id: row.id,
    orgId: row.org_id,
    repoId: row.repo_id,
    title: row.title,
    rationale: row.rationale,
    tier: row.tier,
    status: row.status,
    enforcement: row.enforcement,
    scope: row.scope,
    exemplars: row.exemplars,
    provenance: row.provenance,
    signals: row.signals,
    version: row.version,
    supersedesId: row.supersedes_id,
    supersededById: row.superseded_by_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

/** Clamp a number into the closed unit interval [0, 1]. */
export function clamp01(n: number): number {
  return Math.max(0, Math.min(1, n));
}

/** Default and maximum page sizes for the keyset-paginated dashboard lists. */
export const DEFAULT_LIST_LIMIT = 50;
export const MAX_LIST_LIMIT = 200;
/**
 * Decisions are bounded per repo (~500 at most), so their list allows a larger
 * page than the shared default — the dashboard loads a whole repo's decisions in
 * one request, keeping the grouped tree stable instead of reshuffling as pages
 * stream in. Findings stay on {@link MAX_LIST_LIMIT}.
 */
export const MAX_DECISION_LIST_LIMIT = 500;

/** Clamp a requested page size into `[1, max]`, defaulting when absent. */
export function clampLimit(limit?: number, max: number = MAX_LIST_LIMIT): number {
  if (limit == null || Number.isNaN(limit)) return DEFAULT_LIST_LIMIT;
  return Math.max(1, Math.min(max, Math.floor(limit)));
}

/**
 * Compile a path glob to an anchored RegExp. Semantics:
 * - `**` matches across path segments (including zero segments, and a trailing
 *   `**` matches everything under a prefix);
 * - `*` matches within a single segment (no `/`);
 * - `?` matches a single non-`/` char.
 */
export function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++; // consume the second `*`
        if (glob[i + 1] === '/') {
          // `**/` spans whole path segments: zero or more `segment/` runs, so
          // `a/**/b` matches `a/b`, `a/x/b`, `a/x/y/b` — but NOT `a/cab` (`b`
          // must be a full segment, not just a suffix). Consume the `/` too.
          i++;
          re += '(?:[^/]+/)*';
        } else {
          // A bare/trailing `**` (e.g. `a/**`) matches everything, `/` included.
          re += '.*';
        }
      } else {
        re += '[^/]*';
      }
    } else if (c === '?') {
      re += '[^/]';
    } else if ('.+^${}()|[]\\/'.includes(c)) {
      re += `\\${c}`;
    } else {
      re += c;
    }
  }
  return new RegExp(`^${re}$`);
}

/** True when `glob` matches the exact `path`. */
export function globMatch(glob: string, path: string): boolean {
  return globToRegExp(glob).test(path);
}

/**
 * How a search path is read. Coding agents name the area they are about to edit
 * as a directory (`packages/reviewer`); PR file paths end in a file name.
 * - `dir`: a trailing `/`, or the repo root (`.`, `./`, empty).
 * - `file`: the last segment has a `.` (`src/a.ts`). A dotted directory
 *   (`.github`, `docs/v1.2`) reads as a file unless it ends in `/`.
 * - `either`: no `.` in the last segment, which is a directory or an
 *   extension-less file (`Makefile`, `bin/cli`). It matches in both senses.
 */
type PathKind = 'file' | 'dir' | 'either';

function pathKind(path: string): PathKind {
  if (path === '' || path === '.' || path.endsWith('/')) return 'dir';
  return path.slice(path.lastIndexOf('/') + 1).includes('.') ? 'file' : 'either';
}

/**
 * True when `glob` can match some path at or under directory `dir`: the glob's
 * leading segments match the directory's segments until the glob runs out, or
 * reaches a `**`. `packages/reviewer/**`, `packages/*\/src/**` and `**\/*.ts` all
 * reach `packages/reviewer`; `packages/core/**` and `*.md` do not.
 */
export function globReachesDir(glob: string, dir: string): boolean {
  const globSegs = glob.split('/');
  const dirSegs = dir.split('/').filter(Boolean);
  for (const [i, seg] of dirSegs.entries()) {
    const g = globSegs[i];
    if (g === undefined) return false; // the glob stops above `dir`
    if (g.includes('**')) return true;
    if (!globToRegExp(g).test(seg)) return false;
  }
  return true;
}

/**
 * A decision's scope matches a set of paths when at least one of the paths is
 * inside it: an `includePaths` glob matches that path and no `excludePaths` glob
 * does (the ratified-exception carve-out wins for that path only). One exempt
 * file in a pull request must not hide the decision from the other files.
 *
 * A directory path matches when an `includePaths` glob reaches anywhere under
 * it, and is vetoed only when an `excludePaths` glob covers the whole directory
 * (probed as `dir/`, so a one-level `dir/*` exclude vetoes it too — a deliberate
 * lean toward the exemption). A path that may be either (see {@link pathKind})
 * is included or excluded when either sense says so, so an exempted
 * extension-less file stays exempted.
 */
export function scopeMatchesPaths(
  scope: Pick<DecisionScope, 'includePaths' | 'excludePaths'>,
  paths: string[],
): boolean {
  if (paths.length === 0) return true;
  return paths.some((raw) => {
    const p = raw.replace(/^\.\//, '');
    const kind = pathKind(p);
    const dir = p.replace(/\/+$/, '').replace(/^\.$/, '');
    const asFile = (g: string) => kind !== 'dir' && globMatch(g, p);
    const asDir = (g: string) => kind !== 'file' && globReachesDir(g, dir);
    const coversDir = (g: string) => kind !== 'file' && globMatch(g, dir ? `${dir}/` : '');
    // Empty includePaths means the decision is unscoped (repo-wide) — it governs
    // every path. Filtering it out here would silently hide global decisions from
    // any path-scoped search, which is exactly the recall failure the MCP gate hit.
    const included =
      scope.includePaths.length === 0 || scope.includePaths.some((g) => asFile(g) || asDir(g));
    const excluded = scope.excludePaths.some((g) => asFile(g) || coversDir(g));
    return included && !excluded;
  });
}

/**
 * Fold reviewer feedback into a decision's signals. `accept` reinforces and
 * lifts accept-rate; `dismiss`/`override` pull accept-rate down (an override
 * also nicks confidence); `flag` dents confidence. Accept-rate is an EMA seeded
 * at 0.5 because the repository stores signals, not raw feedback counts.
 */
/** How far one piece of feedback moves a decision's accept rate (an EMA). */
const ACCEPT_RATE_ALPHA = 0.3;

/**
 * Take back one vote `applyFeedbackToSignals` folded in (a 👍/👎 un-voted, or
 * swapped for the other): the exact inverse of its step — exact while nothing
 * else moved the rate since, a close undo otherwise — and the 👍's
 * reinforcement. Only votes are taken back; other feedback is history.
 */
export function revertFeedbackOnSignals(
  signals: DecisionSignals,
  feedback: DecisionFeedback,
): DecisionSignals {
  const alpha = ACCEPT_RATE_ALPHA;
  const current = signals.acceptRate ?? 0.5;
  switch (feedback) {
    case 'accept':
      return {
        ...signals,
        reinforcement: Math.max(0, signals.reinforcement - 1),
        acceptRate: clamp01((current - alpha) / (1 - alpha)),
      };
    case 'dismiss':
      return { ...signals, acceptRate: clamp01(current / (1 - alpha)) };
    default:
      return signals;
  }
}

export function applyFeedbackToSignals(
  signals: DecisionSignals,
  feedback: DecisionFeedback,
): DecisionSignals {
  const alpha = ACCEPT_RATE_ALPHA;
  const current = signals.acceptRate ?? 0.5;
  const next: DecisionSignals = { ...signals };
  switch (feedback) {
    case 'accept':
      next.reinforcement = signals.reinforcement + 1;
      next.acceptRate = clamp01(current + alpha * (1 - current));
      break;
    case 'dismiss':
      next.acceptRate = clamp01(current + alpha * (0 - current));
      break;
    case 'override':
      next.acceptRate = clamp01(current + alpha * (0 - current));
      next.confidence = clamp01(signals.confidence - 0.05);
      break;
    case 'flag':
      next.confidence = clamp01(signals.confidence - 0.1);
      break;
  }
  return next;
}
