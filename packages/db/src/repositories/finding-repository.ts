import {
  FAILED_REVIEW_ATTENTION_DAYS,
  type FindingSeverity,
  decisionSignalsSchema,
  findingFingerprint,
  findingSchema,
  maxSeverity,
  prNeedsAttention,
  prSummarySchema,
  storedFindingSchema,
} from '@repo/core';
import type {
  CreateFindingArgs,
  DecisionFeedback,
  DecisionImpact,
  FindingCategory,
  FindingCountQuery,
  FindingFeedbackSignal,
  FindingListQuery,
  FindingListResult,
  FindingOutcomes,
  FindingOutcomesQuery,
  FindingRepository,
  FindingState,
  FindingStateCounts,
  PrAttention,
  PrAttentionCounts,
  PrCountQuery,
  PrDetail,
  PrLastReview,
  PrListQuery,
  PrListResult,
  PrSummary,
  StoredFinding,
} from '@repo/core';
import type { DbClient, OrgScopedTx } from '../client.js';
import { Prisma } from '../generated/prisma/client.js';
import type { Finding as FindingModelRow } from '../generated/prisma/client.js';
import { decodeCursor, decodePrCursor, encodeCursor, encodePrCursor } from './cursor.js';
import {
  applyFeedbackToSignals,
  clampLimit,
  escapeLike,
  revertFeedbackOnSignals,
} from './decision-repository.js';

/** The reviewer thumbs reaction surfaced on a stored finding, or null if none. */
type FeedbackValue = 'THUMBS_UP' | 'THUMBS_DOWN' | null;

/**
 * The signals that set the `feedback` a finding shows: the two opinions, and
 * CLEARED, which takes one back. DISMISSED/RESOLVED are lifecycle moves.
 */
const OPINIONS: readonly string[] = ['THUMBS_UP', 'THUMBS_DOWN', 'CLEARED'];

/** A stored opinion signal as the finding's `feedback`: CLEARED reads as none. */
function asFeedback(signal: string | null | undefined): FeedbackValue {
  return signal === 'THUMBS_UP' || signal === 'THUMBS_DOWN' ? signal : null;
}

/**
 * Correlated subquery selecting the most recent opinion for each finding row in
 * the outer query (a CLEARED one reads as null). DISMISSED/RESOLVED are
 * lifecycle moves, not opinions, so they're filtered out — only a
 * THUMBS_UP/THUMBS_DOWN surfaces as `feedback`. One index-friendly scan per row,
 * evaluated in the same query (no N+1). Used by the raw list/aggregate paths;
 * the model-API reads use an `include` instead.
 */
const LATEST_FEEDBACK_SQL = Prisma.raw(`(
    select nullif(ff.signal, 'CLEARED')
    from finding_feedback ff
    where ff.finding_id = findings.id
      and ff.org_id = findings.org_id
      and ff.signal in ('THUMBS_UP', 'THUMBS_DOWN', 'CLEARED')
    order by ff.created_at desc
    limit 1
  )`);

/**
 * `include` clause that rides the latest opinion along with a finding on the
 * model-API reads. Prisma resolves an included relation in one extra batched
 * query for the whole result set, so this stays N+1-free like the SQL subquery.
 */
const LATEST_FEEDBACK_INCLUDE = {
  feedback: {
    where: { signal: { in: OPINIONS as string[] } },
    orderBy: { createdAt: 'desc' },
    take: 1,
    select: { signal: true },
  },
} satisfies Prisma.FindingInclude;

/** Pull the thumbs value out of an `include`d feedback array. */
function feedbackOf(row: { feedback: Array<{ signal: string }> }): FeedbackValue {
  return asFeedback(row.feedback[0]?.signal);
}

/** Fetch the latest thumbs reaction for a single finding (create/feedback paths). */
async function latestFeedbackFor(
  tx: OrgScopedTx,
  orgId: string,
  findingId: string,
): Promise<FeedbackValue> {
  const row = await tx.findingFeedback.findFirst({
    where: { orgId, findingId, signal: { in: OPINIONS as string[] } },
    orderBy: { createdAt: 'desc' },
    select: { signal: true },
  });
  return asFeedback(row?.signal);
}

/**
 * Finding repository. Every method runs inside `withOrgScope`, so RLS applies and
 * the application-level `orgId` filter is defence-in-depth, not the only guard.
 *
 * Single-row reads use the Prisma model API; the list, the state tally and both PR
 * aggregates stay hand-written `Prisma.sql` because they need `count(*) filter
 * (where …)`, `array_agg(… order by …)`, a severity CASE, GROUP BY + HAVING and a
 * tuple keyset predicate — none of which Prisma's query API expresses. They run on
 * the scoped transaction, so RLS applies to them exactly as it does to the rest.
 *
 * `recordFeedback` does three things in one transaction: it appends a
 * `finding_feedback` row (the audit trail — one row per reaction), transitions
 * the finding's lifecycle state when the signal implies one (DISMISSED/RESOLVED),
 * and — when the finding cites a decision (drift) — folds the signal into that
 * decision's accept-rate signal via the exact same `applyFeedbackToSignals` math
 * the decision repository uses, so finding feedback and decision feedback stay
 * consistent.
 */
export class PgFindingRepository implements FindingRepository {
  constructor(private readonly client: DbClient) {}

  /**
   * Persist a finding idempotently. Keyed on its natural identity
   * (`org, repo, pr, commit, fingerprint`), so a retried review job — pg-boss
   * re-runs the whole handler on any mid-loop failure — collapses onto the
   * existing row instead of inserting a duplicate. On conflict we only touch
   * `updated_at`: the prior row's `github_comment_id` is preserved untouched, so
   * the caller can see the finding was already posted and skip re-commenting.
   */
  async create(args: CreateFindingArgs): Promise<StoredFinding> {
    const finding = findingSchema.parse(args.finding);
    const fingerprint = findingFingerprint(finding);

    return this.client.withOrgScope(args.orgId, async (tx) => {
      const row = await tx.finding.upsert({
        where: {
          orgId_repoId_prNumber_commitSha_fingerprint: {
            orgId: args.orgId,
            repoId: args.repoId,
            prNumber: args.prNumber,
            commitSha: args.commitSha,
            fingerprint,
          },
        },
        create: {
          orgId: args.orgId,
          repoId: args.repoId,
          prNumber: args.prNumber,
          commitSha: args.commitSha,
          fingerprint,
          category: finding.category,
          severity: finding.severity,
          confidence: finding.confidence,
          title: finding.title,
          body: finding.body,
          location: finding.location as unknown as Prisma.InputJsonValue,
          evidence: finding.evidence as unknown as Prisma.InputJsonValue,
          decisionId: finding.decisionId ?? null,
          impactedSymbolUids: finding.impactedSymbolUids,
          githubCommentId: null,
          author: args.author ?? null,
          prTitle: args.prTitle ?? null,
          state: 'POSTED',
        },
        // No-op touch so the upsert yields the (pre-existing) row without
        // clobbering its github_comment_id / state / feedback.
        update: { updatedAt: new Date() },
      });
      // Reflect the current thumbs reaction (a re-run may land on a row that
      // already carried feedback); a first insert has none.
      const feedback = await latestFeedbackFor(tx, args.orgId, row.id);
      return mapFindingRow(row, feedback);
    });
  }

  async findById(orgId: string, id: string): Promise<StoredFinding | null> {
    return this.client.withOrgScope(orgId, async (tx) => {
      const row = await tx.finding.findFirst({
        where: { orgId, id },
        include: LATEST_FEEDBACK_INCLUDE,
      });
      return row ? mapFindingRow(row, feedbackOf(row)) : null;
    });
  }

  async findByGithubCommentId(
    orgId: string,
    githubCommentId: string,
  ): Promise<StoredFinding | null> {
    return this.client.withOrgScope(orgId, async (tx) => {
      const row = await tx.finding.findFirst({
        where: { orgId, githubCommentId },
        include: LATEST_FEEDBACK_INCLUDE,
      });
      return row ? mapFindingRow(row, feedbackOf(row)) : null;
    });
  }

  async listByPr(orgId: string, repoId: string, prNumber: number): Promise<StoredFinding[]> {
    return this.client.withOrgScope(orgId, async (tx) => {
      const rows = await tx.finding.findMany({
        where: { orgId, repoId, prNumber },
        include: LATEST_FEEDBACK_INCLUDE,
        orderBy: { createdAt: 'asc' },
      });
      return rows.map((r) => mapFindingRow(r, feedbackOf(r)));
    });
  }

  async list(query: FindingListQuery): Promise<FindingListResult> {
    const limit = clampLimit(query.limit);
    const cursor = query.cursor ? decodeCursor(query.cursor) : null;

    return this.client.withOrgScope(query.orgId, async (tx) => {
      const conds = findingFilterConds(query);
      if (query.states?.length) conds.push(Prisma.sql`state in (${Prisma.join(query.states)})`);
      if (cursor) {
        // Keyset predicate for descending (updatedAt, id): the next page holds
        // rows strictly "older" than the cursor tuple.
        conds.push(
          Prisma.sql`(updated_at, id) < (${cursor.updatedAt}::timestamptz, ${cursor.id}::uuid)`,
        );
      }

      // Fetch one extra row to learn whether another page follows. The latest
      // thumbs reaction rides along as a correlated subquery (no N+1).
      const rows = await tx.$queryRaw<Array<RawFindingRow & { feedback: FeedbackValue }>>`
        select findings.*, ${LATEST_FEEDBACK_SQL} as feedback
        from findings
        where ${joinAnd(conds)}
        order by updated_at desc, id desc
        limit ${limit + 1}
      `;

      const page = rows.slice(0, limit);
      const items = page.map((r) => mapRawFindingRow(r, r.feedback));
      const last = items[items.length - 1];
      const nextCursor =
        rows.length > limit && last
          ? encodeCursor({ updatedAt: last.updatedAt, id: last.id })
          : undefined;
      return { items, nextCursor };
    });
  }

  async countByState(query: FindingCountQuery): Promise<FindingStateCounts> {
    return this.client.withOrgScope(query.orgId, async (tx) => {
      const rows = await tx.$queryRaw<Array<{ state: string; count: number }>>`
        select state, count(*)::int as count
        from findings
        where ${joinAnd(findingFilterConds(query))}
        group by state
      `;

      const counts: FindingStateCounts = { POSTED: 0, RESOLVED: 0, DISMISSED: 0 };
      for (const row of rows) counts[row.state as FindingState] = Number(row.count);
      return counts;
    });
  }

  async decisionImpact(orgId: string, decisionId: string): Promise<DecisionImpact> {
    return this.client.withOrgScope(orgId, async (tx) => {
      const agg = await tx.finding.aggregate({
        where: { orgId, decisionId },
        _count: { _all: true },
        _max: { createdAt: true },
      });
      return {
        findings: agg._count._all,
        lastCitedAt: agg._max.createdAt ?? null,
      };
    });
  }

  async listPrs(query: PrListQuery): Promise<PrListResult> {
    const limit = clampLimit(query.limit);
    const cursor = query.cursor ? decodePrCursor(query.cursor) : null;

    return this.client.withOrgScope(query.orgId, async (tx) => {
      const conds = prOuterConds(query, query.attention);
      if (cursor) {
        // Next page = PR rows strictly "older" than the cursor in the descending
        // (latestActivity, prNumber, repoId) order. The timestamp is bound as an
        // ISO string with an explicit cast so the comparison is unambiguous.
        conds.push(
          Prisma.sql`("latestActivityAt", "prNumber", "repoId") < (${cursor.latestActivityAt.toISOString()}::timestamptz, ${cursor.prNumber}, ${cursor.repoId}::uuid)`,
        );
      }

      const rows = await tx.$queryRaw<PrAggregateRow[]>`
        select p.* from (${prRowsSql(query)}) p
        where ${joinAnd(conds)}
        order by "latestActivityAt" desc, "prNumber" desc, "repoId" desc
        limit ${limit + 1}
      `;

      const page = rows.slice(0, limit);
      const items = page.map(mapPrRow);
      const last = page[page.length - 1];
      const nextCursor =
        rows.length > limit && last
          ? encodePrCursor({
              latestActivityAt: new Date(last.latestActivityAt),
              prNumber: Number(last.prNumber),
              repoId: last.repoId,
            })
          : undefined;
      return { items, nextCursor };
    });
  }

  async countPrsByAttention(query: PrCountQuery): Promise<PrAttentionCounts> {
    return this.client.withOrgScope(query.orgId, async (tx) => {
      // One row per PR (carrying its derived status), tallied by whether it
      // needs attention.
      const rows = await tx.$queryRaw<Array<{ all: number; open: number; clear: number }>>`
        select
          count(*)::int as all,
          count(*) filter (where ${NEEDS_ATTENTION})::int as open,
          count(*) filter (where not ${NEEDS_ATTENTION})::int as clear
        from (${prRowsSql(query)}) p
        where ${joinAnd(prOuterConds(query))}
      `;
      const row = rows[0];
      return {
        all: Number(row?.all ?? 0),
        open: Number(row?.open ?? 0),
        clear: Number(row?.clear ?? 0),
      };
    });
  }

  async getPr(orgId: string, repoId: string, prNumber: number): Promise<PrDetail | null> {
    return this.client.withOrgScope(orgId, async (tx) => {
      // The review ledger outlives a deleted repo; its PRs go with the repo.
      const repo = await tx.repo.findFirst({ where: { orgId, id: repoId }, select: { id: true } });
      if (!repo) return null;
      const [rows, run] = await Promise.all([
        tx.finding.findMany({
          where: { orgId, repoId, prNumber },
          include: LATEST_FEEDBACK_INCLUDE,
          orderBy: { createdAt: 'asc' },
        }),
        tx.reviewRun.findFirst({
          where: { orgId, repoId, prNumber },
          orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
          select: {
            status: true,
            headSha: true,
            finishedAt: true,
            findingsCount: true,
            prTitle: true,
            prAuthor: true,
          },
        }),
      ]);
      if (rows.length === 0 && !run) return null;
      const prFindings = rows.map((r) => mapFindingRow(r, feedbackOf(r)));
      return { summary: summarizePr(repoId, prNumber, prFindings, run), findings: prFindings };
    });
  }

  async setGithubCommentId(orgId: string, id: string, githubCommentId: string): Promise<void> {
    await this.client.withOrgScope(orgId, async (tx) => {
      await tx.finding.updateMany({
        where: { orgId, id },
        data: { githubCommentId, updatedAt: new Date() },
      });
    });
  }

  async setState(orgId: string, id: string, state: FindingState): Promise<void> {
    await this.client.withOrgScope(orgId, async (tx) => {
      await tx.finding.updateMany({ where: { orgId, id }, data: { state, updatedAt: new Date() } });
    });
  }

  async setStateMany(orgId: string, ids: string[], state: FindingState): Promise<number> {
    if (ids.length === 0) return 0;
    return this.client.withOrgScope(orgId, async (tx) => {
      const { count } = await tx.finding.updateMany({
        where: { orgId, id: { in: ids }, state: { not: state } },
        data: { state, updatedAt: new Date() },
      });
      return count;
    });
  }

  async recordFeedback(
    orgId: string,
    id: string,
    signal: FindingFeedbackSignal,
    actor: string,
  ): Promise<StoredFinding> {
    return this.client.withOrgScope(orgId, async (tx) => {
      const existing = await tx.finding.findFirst({ where: { orgId, id } });
      if (!existing) throw new Error(`Finding ${id} not found`);
      // The 👍/👎 this replaces (null: none), read before the new row lands.
      const previousVote = await latestFeedbackFor(tx, orgId, id);

      // 1. Append the feedback event (one row per reaction).
      await tx.findingFeedback.create({ data: { orgId, findingId: id, signal, actor } });

      // 2. Transition lifecycle state when the signal implies one.
      const nextState = stateForFeedbackSignal(signal);
      await tx.finding.updateMany({
        where: { orgId, id },
        data: { updatedAt: new Date(), ...(nextState ? { state: nextState } : {}) },
      });
      const updated = await tx.finding.findFirst({ where: { orgId, id } });

      // 3. Fold the signal into the linked decision's accept-rate (drift only).
      //    A vote replaces the previous one: un-voting (CLEARED) or switching
      //    👍↔👎 first takes the old vote back, and the same vote again is a
      //    no-op — so toggling can't inflate reinforcement or the rate.
      const isVote = signal === 'THUMBS_UP' || signal === 'THUMBS_DOWN' || signal === 'CLEARED';
      const repeated = isVote && previousVote !== null && previousVote === signal;
      const takeBack =
        isVote && previousVote !== null && !repeated
          ? feedbackSignalToDecisionFeedback(previousVote)
          : null;
      const decisionFeedback = repeated ? null : feedbackSignalToDecisionFeedback(signal);
      if (existing.decisionId && (decisionFeedback || takeBack)) {
        const decisionRow = await tx.decision.findFirst({
          where: { orgId, id: existing.decisionId },
        });
        if (decisionRow) {
          let signals = decisionSignalsSchema.parse(decisionRow.signals);
          if (takeBack) signals = revertFeedbackOnSignals(signals, takeBack);
          if (decisionFeedback) signals = applyFeedbackToSignals(signals, decisionFeedback);
          await tx.decision.updateMany({
            where: { orgId, id: existing.decisionId },
            data: { signals: signals as unknown as Prisma.InputJsonValue, updatedAt: new Date() },
          });
        }
      }

      // Reflect the latest thumbs reaction (this call may have just added one).
      const feedback = await latestFeedbackFor(tx, orgId, id);
      return mapFindingRow(updated!, feedback);
    });
  }

  async outcomes(query: FindingOutcomesQuery): Promise<FindingOutcomes> {
    return this.client.withOrgScope(query.orgId, async (tx) => {
      const conds = [Prisma.sql`findings.org_id = ${query.orgId}::uuid`];
      if (query.repoId) conds.push(Prisma.sql`findings.repo_id = ${query.repoId}::uuid`);
      if (query.since) conds.push(Prisma.sql`findings.created_at >= ${query.since}`);
      // The verdict is the same latest-opinion subquery the list shows as
      // `feedback`, so the rate always agrees with the 👍/👎 on the rows.
      const [row] = await tx.$queryRaw<
        Array<{ total: number; resolved: number; helpful: number; not_helpful: number }>
      >`
        select
          count(*)::int as total,
          count(*) filter (where state = 'RESOLVED')::int as resolved,
          count(*) filter (where verdict = 'THUMBS_UP')::int as helpful,
          count(*) filter (where verdict = 'THUMBS_DOWN')::int as not_helpful
        from (
          select findings.state, ${LATEST_FEEDBACK_SQL} as verdict
          from findings
          where ${joinAnd(conds)}
        ) t
      `;
      return {
        total: Number(row?.total ?? 0),
        resolved: Number(row?.resolved ?? 0),
        helpful: Number(row?.helpful ?? 0),
        notHelpful: Number(row?.not_helpful ?? 0),
      };
    });
  }
}

/** `AND`-join WHERE/HAVING fragments; an empty list degrades to `true`. */
function joinAnd(conds: Prisma.Sql[]): Prisma.Sql {
  return conds.length === 0 ? Prisma.sql`true` : Prisma.join(conds, ' and ');
}

/** Severity → ordinal rank as a SQL CASE, so the DB can `max()` over severities. */
const SEVERITY_RANK_CASE = Prisma.raw(`case severity
    when 'CRITICAL' then 4
    when 'HIGH' then 3
    when 'MEDIUM' then 2
    when 'LOW' then 1
    else 0 end`);

/**
 * A PR row's derived status (see core's `prNeedsAttention`): open findings, or
 * a last review that failed within `FAILED_REVIEW_ATTENTION_DAYS`. Evaluated
 * over `prRowsSql`'s columns; never NULL (a PR with no run has a NULL status),
 * so `not` of it is the clear set.
 */
const NEEDS_ATTENTION = Prisma.raw(
  `(p.posted > 0 or (p."lastStatus" is not distinct from 'failed' and coalesce(p."lastFinishedAt" > now() - interval '${FAILED_REVIEW_ATTENTION_DAYS} days', false)))`,
);

/**
 * One row per PR the org's review ledger or findings know of: the findings
 * grouped by `(repo_id, pr_number)` (per-state tallies, worst open severity, the
 * latest commit and activity) full-joined to the PR's last review run. A category
 * filter keeps only PRs with a finding in it (a left join), so the tallies
 * describe that set.
 * Runs of a repo no longer in the workspace are left out: the ledger outlives a
 * deleted repo, its findings (and the PR pages) don't.
 *
 * `latestActivityAt` is the later of the findings' last `updated_at` and the
 * run's end, truncated to milliseconds: the driver hands timestamptz back as a
 * millisecond-precision JS Date, so a full-precision value would never compare
 * equal to the cursor it produced, silently skipping rows at a page boundary.
 * The (prNumber, repoId) tiebreak orders any PRs that share a millisecond.
 */
export function prRowsSql(query: {
  orgId: string;
  repoId?: string;
  categories?: FindingCategory[];
}): Prisma.Sql {
  const findingConds: Prisma.Sql[] = [Prisma.sql`org_id = ${query.orgId}::uuid`];
  const runConds: Prisma.Sql[] = [
    Prisma.sql`org_id = ${query.orgId}::uuid`,
    Prisma.sql`exists (select 1 from repos where repos.id = review_runs.repo_id and repos.org_id = review_runs.org_id)`,
  ];
  if (query.repoId) {
    findingConds.push(Prisma.sql`repo_id = ${query.repoId}::uuid`);
    runConds.push(Prisma.sql`repo_id = ${query.repoId}::uuid`);
  }
  const byCategory = Boolean(query.categories?.length);
  if (query.categories?.length) {
    findingConds.push(Prisma.sql`category in (${Prisma.join(query.categories)})`);
  }
  const join = byCategory ? Prisma.sql`left join` : Prisma.sql`full join`;
  return Prisma.sql`
    with f as (
      select
        repo_id,
        pr_number,
        max(pr_title) as pr_title,
        max(author) as author,
        (array_agg(commit_sha order by updated_at desc, created_at desc))[1] as head_sha,
        count(*)::int as total,
        count(*) filter (where state = 'POSTED')::int as posted,
        count(*) filter (where state = 'RESOLVED')::int as resolved,
        count(*) filter (where state = 'DISMISSED')::int as dismissed,
        max(case when state = 'POSTED' then ${SEVERITY_RANK_CASE} end) as max_open_rank,
        max(updated_at) as last_at
      from findings
      where ${joinAnd(findingConds)}
      group by repo_id, pr_number
    ),
    r as (
      select distinct on (repo_id, pr_number)
        repo_id, pr_number, status, head_sha, finished_at, findings_count, pr_title, pr_author
      from review_runs
      where ${joinAnd(runConds)}
      order by repo_id, pr_number, started_at desc, id desc
    )
    select
      repo_id as "repoId",
      pr_number as "prNumber",
      coalesce(r.pr_title, f.pr_title) as "prTitle",
      coalesce(r.pr_author, f.author) as author,
      coalesce(r.head_sha, f.head_sha) as "headSha",
      coalesce(f.total, 0) as total,
      coalesce(f.posted, 0) as posted,
      coalesce(f.resolved, 0) as resolved,
      coalesce(f.dismissed, 0) as dismissed,
      f.max_open_rank as "maxOpenRank",
      r.status as "lastStatus",
      r.head_sha as "lastHeadSha",
      r.finished_at as "lastFinishedAt",
      r.findings_count as "lastFindingsCount",
      date_trunc('milliseconds', greatest(f.last_at, r.finished_at)) as "latestActivityAt"
    from f ${join} r using (repo_id, pr_number)
  `;
}

/**
 * WHERE conditions over `prRowsSql`'s rows: the derived-status filter and the
 * text match at PR altitude (title/author), mirroring the flat list's
 * title/body match. One source so the counts describe exactly the set the list
 * paginates (the counts pass no `attention`).
 */
export function prOuterConds(query: { query?: string }, attention?: PrAttention): Prisma.Sql[] {
  const conds: Prisma.Sql[] = [];
  if (attention === 'open') conds.push(NEEDS_ATTENTION);
  else if (attention === 'clear') conds.push(Prisma.sql`not ${NEEDS_ATTENTION}`);
  const text = query.query?.trim();
  if (text) {
    const pattern = `%${escapeLike(text)}%`;
    conds.push(Prisma.sql`(p."prTitle" ILIKE ${pattern} or p.author ILIKE ${pattern})`);
  }
  return conds;
}

// ---------------------------------------------------------------------------
// Pure helpers (unit-testable without Postgres)
// ---------------------------------------------------------------------------

/**
 * Shared WHERE conditions for the findings list + count queries: org scope,
 * optional repo, categories and severities, and an optional case-insensitive substring
 * match over title/body. One source so the counts describe exactly the set the
 * list paginates.
 */
export function findingFilterConds(query: {
  orgId: string;
  repoId?: string;
  categories?: FindingCategory[];
  severities?: FindingSeverity[];
  decisionId?: string;
  query?: string;
}): Prisma.Sql[] {
  const conds: Prisma.Sql[] = [Prisma.sql`org_id = ${query.orgId}::uuid`];
  if (query.repoId) conds.push(Prisma.sql`repo_id = ${query.repoId}::uuid`);
  if (query.categories?.length) {
    conds.push(Prisma.sql`category in (${Prisma.join(query.categories)})`);
  }
  if (query.severities?.length) {
    conds.push(Prisma.sql`severity in (${Prisma.join(query.severities)})`);
  }
  if (query.decisionId) conds.push(Prisma.sql`decision_id = ${query.decisionId}::uuid`);
  const text = query.query?.trim();
  if (text) {
    const pattern = `%${escapeLike(text)}%`;
    conds.push(Prisma.sql`(title ILIKE ${pattern} or body ILIKE ${pattern})`);
  }
  return conds;
}

/** Severity by ordinal rank — the inverse of the DB `SEVERITY_RANK_CASE` mapping. */
const SEVERITY_BY_RANK: readonly FindingSeverity[] = ['INFO', 'LOW', 'MEDIUM', 'HIGH', 'CRITICAL'];

/** The raw row shape `prRowsSql` selects, before validation. */
interface PrAggregateRow {
  repoId: string;
  prNumber: number;
  prTitle: string | null;
  author: string | null;
  headSha: string;
  total: number;
  posted: number;
  resolved: number;
  dismissed: number;
  maxOpenRank: number | null;
  lastStatus: string | null;
  lastHeadSha: string | null;
  lastFinishedAt: Date | string | null;
  lastFindingsCount: number | null;
  latestActivityAt: Date | string;
}

/** A PR's last review run as `getPr` reads it (the Prisma model's fields). */
interface LastRunRow {
  status: string;
  headSha: string;
  finishedAt: Date;
  findingsCount: number | null;
  prTitle: string | null;
  prAuthor: string | null;
}

/** The last review as core's `PrLastReview`, or null when the PR has no run. */
function lastReviewOf(run: {
  status: string | null;
  headSha: string | null;
  finishedAt: Date | string | null;
  findingsCount: number | null;
}): PrLastReview | null {
  if (!run.status || !run.headSha || !run.finishedAt) return null;
  return {
    status: run.status as PrLastReview['status'],
    headSha: run.headSha,
    finishedAt: new Date(run.finishedAt),
    findingsCount: run.findingsCount == null ? null : Number(run.findingsCount),
  };
}

/** Map a `prRowsSql` row onto core's `PrSummary` (validated). */
export function mapPrRow(row: PrAggregateRow): PrSummary {
  const posted = Number(row.posted);
  const lastReview = lastReviewOf({
    status: row.lastStatus,
    headSha: row.lastHeadSha,
    finishedAt: row.lastFinishedAt,
    findingsCount: row.lastFindingsCount,
  });
  return prSummarySchema.parse({
    repoId: row.repoId,
    prNumber: Number(row.prNumber),
    prTitle: row.prTitle,
    author: row.author,
    headSha: row.headSha,
    counts: {
      POSTED: posted,
      RESOLVED: Number(row.resolved),
      DISMISSED: Number(row.dismissed),
    },
    total: Number(row.total),
    maxOpenSeverity: row.maxOpenRank == null ? null : (SEVERITY_BY_RANK[row.maxOpenRank] ?? null),
    needsAttention: prNeedsAttention(posted, lastReview),
    latestActivityAt: row.latestActivityAt,
    lastReview,
  });
}

/**
 * Derive a `PrSummary` from a PR's findings and its last review run in memory —
 * the `getPr` path, where every finding is already loaded so there's no reason
 * to re-aggregate in SQL. Mirrors `prRowsSql` exactly so the two views never
 * disagree: the run's title, author and head commit win, the findings fill in.
 */
export function summarizePr(
  repoId: string,
  prNumber: number,
  prFindings: StoredFinding[],
  run: LastRunRow | null = null,
): PrSummary {
  const counts = { POSTED: 0, RESOLVED: 0, DISMISSED: 0 };
  let maxOpenSeverity: FindingSeverity | null = null;
  let prTitle: string | null = null;
  let author: string | null = null;
  // Latest by (updatedAt, createdAt) carries the head sha + last-activity instant.
  let latest: StoredFinding | undefined = prFindings[0];

  for (const f of prFindings) {
    counts[f.state] += 1;
    if (f.state === 'POSTED') {
      maxOpenSeverity = maxOpenSeverity ? maxSeverity(maxOpenSeverity, f.severity) : f.severity;
    }
    if (prTitle === null && f.prTitle) prTitle = f.prTitle;
    if (author === null && f.author) author = f.author;
    if (
      latest &&
      (f.updatedAt > latest.updatedAt ||
        (f.updatedAt.getTime() === latest.updatedAt.getTime() && f.createdAt > latest.createdAt))
    ) {
      latest = f;
    }
  }

  const lastReview = run ? lastReviewOf(run) : null;
  const activity = Math.max(
    latest?.updatedAt.getTime() ?? 0,
    lastReview?.finishedAt.getTime() ?? 0,
  );
  return prSummarySchema.parse({
    repoId,
    prNumber,
    prTitle: run?.prTitle ?? prTitle,
    author: run?.prAuthor ?? author,
    headSha: run?.headSha ?? latest?.commitSha ?? '',
    counts,
    total: prFindings.length,
    maxOpenSeverity,
    needsAttention: prNeedsAttention(counts.POSTED, lastReview),
    latestActivityAt: new Date(activity),
    lastReview,
  });
}

/**
 * Map a DB row onto core's `StoredFinding`. Runs the model's `Finding` fields
 * through `findingSchema` so the jsonb `location` and enums are validated — the
 * DB layer maps onto the domain type, it never redefines it — then layers on the
 * server-owned identity, PR context, and lifecycle. `decision_id` is nullable in
 * the DB but optional (undefined) in the schema, so null is normalised away.
 *
 * `evidence` is validated separately against `storedFindingSchema`'s relaxed
 * shape (`.default([])`, no `min(1)`) rather than `findingSchema`'s: rows
 * persisted before the evidence column existed have none, and must still parse.
 */
export function mapFindingRow(row: FindingModelRow, feedback: FeedbackValue = null): StoredFinding {
  const finding = findingSchema.omit({ evidence: true }).parse({
    category: row.category,
    severity: row.severity,
    confidence: row.confidence,
    title: row.title,
    body: row.body,
    location: row.location,
    decisionId: row.decisionId ?? undefined,
    impactedSymbolUids: row.impactedSymbolUids,
  });
  const evidence = storedFindingSchema.shape.evidence.parse(row.evidence);
  return {
    ...finding,
    evidence,
    id: row.id,
    orgId: row.orgId,
    repoId: row.repoId,
    prNumber: row.prNumber,
    commitSha: row.commitSha,
    githubCommentId: row.githubCommentId,
    state: row.state as FindingState,
    feedback,
    author: row.author ?? null,
    prTitle: row.prTitle ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** Snake_case row shape returned by the raw `findings.*` projections. */
export interface RawFindingRow {
  id: string;
  org_id: string;
  repo_id: string;
  pr_number: number;
  commit_sha: string;
  fingerprint: string;
  category: string;
  severity: string;
  confidence: number;
  title: string;
  body: string;
  location: unknown;
  evidence: unknown;
  decision_id: string | null;
  impacted_symbol_uids: string[];
  github_comment_id: string | null;
  author: string | null;
  pr_title: string | null;
  state: string;
  created_at: Date;
  updated_at: Date;
}

/** Map a raw (snake_case) findings row onto core's `StoredFinding`. */
export function mapRawFindingRow(
  row: RawFindingRow,
  feedback: FeedbackValue = null,
): StoredFinding {
  return mapFindingRow(
    {
      id: row.id,
      orgId: row.org_id,
      repoId: row.repo_id,
      prNumber: Number(row.pr_number),
      commitSha: row.commit_sha,
      fingerprint: row.fingerprint,
      category: row.category,
      severity: row.severity,
      confidence: Number(row.confidence),
      title: row.title,
      body: row.body,
      location: row.location as FindingModelRow['location'],
      evidence: row.evidence as FindingModelRow['evidence'],
      decisionId: row.decision_id,
      impactedSymbolUids: row.impacted_symbol_uids,
      githubCommentId: row.github_comment_id,
      author: row.author,
      prTitle: row.pr_title,
      state: row.state,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    },
    feedback,
  );
}

/**
 * The lifecycle transition a feedback signal implies, or null when the signal is
 * a calibration reaction that leaves the finding posted. `DISMISSED` and
 * `RESOLVED` name their target state directly; thumbs are opinions, not moves.
 */
export function stateForFeedbackSignal(signal: FindingFeedbackSignal): FindingState | null {
  switch (signal) {
    case 'DISMISSED':
      return 'DISMISSED';
    case 'RESOLVED':
      return 'RESOLVED';
    default:
      return null;
  }
}

/**
 * Translate a finding-feedback signal into the linked decision's feedback verb,
 * so a reaction on a drift finding calibrates the decision it cited. A finding
 * the reviewer agrees with (thumbs-up) or acts on (resolved) reinforces the
 * decision; one they wave off (thumbs-down / dismissed) pulls its accept-rate
 * down. Regressions cite no decision, so the caller only uses this when
 * `decisionId` is set.
 */
export function feedbackSignalToDecisionFeedback(
  signal: FindingFeedbackSignal,
): DecisionFeedback | null {
  switch (signal) {
    case 'THUMBS_UP':
    case 'RESOLVED':
      return 'accept';
    case 'THUMBS_DOWN':
    case 'DISMISSED':
      return 'dismiss';
    default:
      return null;
  }
}
