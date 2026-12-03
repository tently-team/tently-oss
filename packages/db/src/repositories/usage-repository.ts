import {
  type RecordReviewRunInput,
  type UsageDay,
  type UsagePrList,
  type UsageQueryOptions,
  type UsageRepoRow,
  type UsageRepository,
  type UsageTotals,
  type UsageWindow,
  microsToUsd,
  usdToMicros,
} from '@repo/core';
import type { DbClient } from '../client.js';
import { Prisma } from '../generated/prisma/client.js';
import { decodePrCursor, encodePrCursor } from './cursor.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/** The page-size ceiling for {@link PgUsageRepository.listPrs}. */
export const MAX_USAGE_PR_PAGE = 100;

/**
 * Review usage: the per-attempt usage ledger (`review_runs`). A run's cost is
 * recorded per part (model calls, review sandbox) for every attempt, and read as
 * `RUN_COST`: the all-in cost of completed reviews only. Every read can be narrowed to one repo
 * (`UsageWindow.repoId`). Every method runs in `withOrgScope`, and every query filters
 * on `org_id` — the tables' FORCE RLS policies are the backstop.
 *
 * Read-side cost: every aggregate is one workspace over a bounded window, served
 * by `review_runs_org_started_idx` / `findings_org_created_idx`, so it scales with
 * that workspace's activity in the window, not with the table. Medians/p90s are
 * exact `percentile_cont` over those rows — see the README for when to switch to
 * pre-aggregated rollups.
 */
export class PgUsageRepository implements UsageRepository {
  constructor(
    private readonly client: DbClient,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async recordRun(input: RecordReviewRunInput): Promise<void> {
    const usage = input.usage ?? null;
    await this.client.withOrgScope(input.orgId, async (tx) => {
      // Append-only (the app role has no UPDATE/DELETE on review_runs);
      // skipDuplicates = ON CONFLICT DO NOTHING on the trace-id primary key.
      await tx.reviewRun.createMany({
        skipDuplicates: true,
        data: {
          id: input.id,
          orgId: input.orgId,
          repoId: input.repoId,
          githubRepoId: BigInt(input.githubRepoId),
          repoFullName: input.repoFullName,
          prNumber: input.prNumber,
          headSha: input.headSha,
          prTitle: input.prTitle ?? null,
          prAuthor: input.prAuthor ?? null,
          status: input.status,
          requestedAt: input.requestedAt ?? null,
          startedAt: input.startedAt,
          finishedAt: input.finishedAt,
          findingsCount: input.findingsCount ?? null,
          llmCalls: usage?.llmCalls ?? null,
          inputTokens: usage ? BigInt(usage.inputTokens) : null,
          outputTokens: usage ? BigInt(usage.outputTokens) : null,
          cachedInputTokens: usage ? BigInt(usage.cachedInputTokens) : null,
          modelCostMicros: usage ? usdToMicros(usage.costUsd) : null,
          orgModelCostMicros:
            usage?.orgCostUsd !== undefined ? usdToMicros(usage.orgCostUsd) : null,
          sandboxSeconds: input.sandbox ? Math.round(input.sandbox.seconds) : null,
          sandboxCostMicros: input.sandbox ? usdToMicros(input.sandbox.costUsd) : null,
          keySource: usage?.keySource ?? null,
          error: input.error ?? null,
        },
      });
    });
  }

  async totals(orgId: string, window: UsageWindow, opts: UsageQueryOptions): Promise<UsageTotals> {
    return this.client.withOrgScope(orgId, async (tx) => {
      const [runs] = await tx.$queryRaw<RunTotalsRow[]>`
        with runs as (
          select repo_id, pr_number, status, ${RUN_COST} as cost_micros,
                 extract(epoch from finished_at - coalesce(requested_at, started_at)) * 1000 as ttr_ms
          from review_runs
          where ${windowConds('started_at', orgId, window)}
        ),
        per_pr as (
          -- PRs with a posted review in the window and what their completed
          -- reviews cost (RUN_COST is 0 for failed attempts).
          select sum(cost_micros)::float8 as cost
          from runs
          group by repo_id, pr_number
          having count(*) filter (where status = 'completed') > 0
        )
        select
          (select count(*) from per_pr)::int as "prsReviewed",
          count(*) filter (where status = 'completed')::int as reviews,
          count(*) filter (where status = 'failed')::int as "failedReviews",
          percentile_cont(0.5) within group (order by ttr_ms) filter (where status = 'completed') as "p50Ttr",
          percentile_cont(0.9) within group (order by ttr_ms) filter (where status = 'completed') as "p90Ttr",
          (select percentile_cont(0.5) within group (order by cost) from per_pr where cost is not null) as "p50Cost",
          (select percentile_cont(0.9) within group (order by cost) from per_pr where cost is not null) as "p90Cost",
          sum(cost_micros)::float8 as "totalCost"
        from runs
      `;
      const [issues] = await tx.$queryRaw<Array<{ issues: number; high: number }>>`
        select count(*)::int as issues, count(*) filter (where high)::int as high
        from (${distinctIssues(orgId, window)}) i
      `;
      const r = runs!;
      return {
        prsReviewed: r.prsReviewed,
        reviews: r.reviews,
        failedReviews: r.failedReviews,
        issues: issues?.issues ?? 0,
        highSeverityIssues: issues?.high ?? 0,
        medianTimeToReviewMs: roundOrNull(r.p50Ttr),
        p90TimeToReviewMs: roundOrNull(r.p90Ttr),
        medianCostPerPrUsd: opts.includeCost ? microsOrNull(r.p50Cost) : null,
        p90CostPerPrUsd: opts.includeCost ? microsOrNull(r.p90Cost) : null,
        totalCostUsd: opts.includeCost ? (microsOrNull(r.totalCost) ?? 0) : null,
      };
    });
  }

  async daily(orgId: string, window: UsageWindow, opts: UsageQueryOptions): Promise<UsageDay[]> {
    return this.client.withOrgScope(orgId, async (tx) => {
      const runRows = await tx.$queryRaw<DailyRunRow[]>`
        select to_char(started_at at time zone 'UTC', 'YYYY-MM-DD') as day,
               count(*) filter (where status = 'completed')::int as reviews,
               count(*) filter (where status = 'failed')::int as failed,
               coalesce(sum(${RUN_COST}), 0)::float8 as cost
        from review_runs
        where ${windowConds('started_at', orgId, window)}
        group by 1
      `;
      const issueRows = await tx.$queryRaw<Array<{ day: string; issues: number; high: number }>>`
        select to_char(first_at at time zone 'UTC', 'YYYY-MM-DD') as day,
               count(*)::int as issues,
               count(*) filter (where high)::int as high
        from (${distinctIssues(orgId, window)}) i
        group by 1
      `;
      return fillDays(window, runRows, issueRows, opts.includeCost);
    });
  }

  async byRepo(
    orgId: string,
    window: UsageWindow,
    opts: UsageQueryOptions,
  ): Promise<UsageRepoRow[]> {
    return this.client.withOrgScope(orgId, async (tx) => {
      const rows = await tx.$queryRaw<RepoRow[]>`
        with runs as (
          select repo_id, repo_full_name, pr_number, status, started_at, ${RUN_COST} as cost_micros,
                 extract(epoch from finished_at - coalesce(requested_at, started_at)) * 1000 as ttr_ms
          from review_runs
          where ${windowConds('started_at', orgId, window)}
        ),
        issues as (
          select repo_id, count(*)::int as issues
          from (${distinctIssues(orgId, window)}) i
          group by repo_id
        )
        select r.repo_id as "repoId",
               (array_agg(r.repo_full_name order by r.started_at desc))[1] as "repoFullName",
               count(distinct r.pr_number) filter (where r.status = 'completed')::int as "prsReviewed",
               count(*) filter (where r.status = 'completed')::int as reviews,
               coalesce(max(i.issues), 0)::int as issues,
               percentile_cont(0.5) within group (order by r.ttr_ms) filter (where r.status = 'completed') as "p50Ttr",
               sum(r.cost_micros)::float8 as cost
        from runs r
        left join issues i on i.repo_id = r.repo_id
        group by r.repo_id
        order by reviews desc, "repoFullName"
        limit 100
      `;
      return rows.map((row) => ({
        repoId: row.repoId,
        repoFullName: row.repoFullName,
        prsReviewed: row.prsReviewed,
        reviews: row.reviews,
        issues: row.issues,
        medianTimeToReviewMs: roundOrNull(row.p50Ttr),
        costUsd: opts.includeCost ? (microsOrNull(row.cost) ?? 0) : null,
      }));
    });
  }

  async listPrs(
    orgId: string,
    window: UsageWindow,
    page: { cursor?: string; limit: number },
    opts: UsageQueryOptions,
  ): Promise<UsagePrList> {
    const limit = Math.min(Math.max(1, page.limit), MAX_USAGE_PR_PAGE);
    const cursor = page.cursor ? decodePrCursor(page.cursor) : null;
    return this.client.withOrgScope(orgId, async (tx) => {
      // Keyset on the grouped PR's (lastReviewedAt, prNumber, repoId), descending
      // — the same tuple and millisecond truncation the findings PR list uses, so
      // a page boundary can't skip or repeat a PR.
      const having = cursor
        ? Prisma.sql`having (${LAST_RUN}, pr_number, repo_id) < (${cursor.latestActivityAt.toISOString()}::timestamptz, ${cursor.prNumber}, ${cursor.repoId}::uuid)`
        : Prisma.empty;
      const rows = await tx.$queryRaw<PrRow[]>`
        with prs as (
          select repo_id, pr_number,
                 (array_agg(repo_full_name order by started_at desc))[1] as repo_full_name,
                 (array_agg(pr_title order by started_at desc) filter (where pr_title is not null))[1] as pr_title,
                 (array_agg(pr_author order by started_at desc) filter (where pr_author is not null))[1] as pr_author,
                 count(*) filter (where status = 'completed')::int as reviews,
                 count(*) filter (where status = 'failed')::int as failed,
                 sum(${RUN_COST})::float8 as cost,
                 ${LAST_RUN} as last_at
          from review_runs
          where ${windowConds('started_at', orgId, window)}
          group by repo_id, pr_number
          ${having}
          order by last_at desc, pr_number desc, repo_id desc
          limit ${limit + 1}
        ),
        issues as (
          select i.repo_id, i.pr_number, count(*)::int as issues
          from (${distinctIssues(orgId, window)}) i
          join prs p on p.repo_id = i.repo_id and p.pr_number = i.pr_number
          group by i.repo_id, i.pr_number
        )
        select p.repo_id as "repoId", p.repo_full_name as "repoFullName", p.pr_number as "prNumber",
               p.pr_title as "prTitle", p.pr_author as "prAuthor", p.reviews, p.failed,
               coalesce(i.issues, 0)::int as issues, p.cost, p.last_at as "lastAt"
        from prs p
        left join issues i on i.repo_id = p.repo_id and i.pr_number = p.pr_number
        order by p.last_at desc, p.pr_number desc, p.repo_id desc
      `;
      const items = rows.slice(0, limit).map((row) => ({
        repoId: row.repoId,
        repoFullName: row.repoFullName,
        prNumber: row.prNumber,
        prTitle: row.prTitle,
        prAuthor: row.prAuthor,
        reviews: row.reviews,
        failedReviews: row.failed,
        issues: row.issues,
        lastReviewedAt: new Date(row.lastAt),
        costUsd: opts.includeCost ? (microsOrNull(row.cost) ?? 0) : null,
      }));
      const last = items[items.length - 1];
      const nextCursor =
        rows.length > limit && last
          ? encodePrCursor({
              latestActivityAt: last.lastReviewedAt,
              prNumber: last.prNumber,
              repoId: last.repoId,
            })
          : undefined;
      return { items, nextCursor };
    });
  }
}

/**
 * What a run costs, in micro-USD: model + review sandbox for a completed review,
 * and 0 for anything else. A failed or interrupted attempt's spend stays in the
 * per-part columns, out of the headline numbers.
 */
const RUN_COST = Prisma.raw(
  `(case when status = 'completed' then coalesce(model_cost_micros, 0) + coalesce(sandbox_cost_micros, 0) else 0 end)`,
);

/** A grouped PR's last run, truncated to ms so the cursor round-trips exactly. */
const LAST_RUN = Prisma.raw(`date_trunc('milliseconds', max(started_at))`);

/** One org, one time window, and — when the window names one — one repo. */
function windowConds(column: 'started_at' | 'created_at', orgId: string, window: UsageWindow) {
  const col = Prisma.raw(column);
  const repo = window.repoId ? Prisma.sql` and repo_id = ${window.repoId}::uuid` : Prisma.empty;
  return Prisma.sql`org_id = ${orgId}::uuid and ${col} >= ${window.from} and ${col} < ${window.to}${repo}`;
}

/**
 * Distinct issues posted in the window: a finding re-posted on each re-review of
 * a PR shares its fingerprint, so (repo, PR, fingerprint) is one issue, dated by
 * its first posting (so per-day counts sum to the window total).
 */
function distinctIssues(orgId: string, window: UsageWindow): Prisma.Sql {
  return Prisma.sql`
    select repo_id, pr_number, min(created_at) as first_at,
           bool_or(severity in ('HIGH', 'CRITICAL')) as high
    from findings
    where ${windowConds('created_at', orgId, window)}
    group by repo_id, pr_number, fingerprint
  `;
}

/** One `YYYY-MM-DD` bucket per UTC day in the window, zero-filled. Pure. */
export function fillDays(
  window: UsageWindow,
  runRows: DailyRunRow[],
  issueRows: Array<{ day: string; issues: number; high: number }>,
  includeCost: boolean,
): UsageDay[] {
  const runs = new Map(runRows.map((r) => [r.day, r]));
  const issues = new Map(issueRows.map((r) => [r.day, r]));
  const days: UsageDay[] = [];
  for (let t = window.from.getTime(); t < window.to.getTime(); t += DAY_MS) {
    const day = new Date(t).toISOString().slice(0, 10);
    const run = runs.get(day);
    const issue = issues.get(day);
    days.push({
      date: day,
      reviews: run?.reviews ?? 0,
      failed: run?.failed ?? 0,
      issues: issue?.issues ?? 0,
      highSeverityIssues: issue?.high ?? 0,
      costUsd: includeCost ? microsToUsd(run?.cost ?? 0) : null,
    });
  }
  return days;
}

function roundOrNull(value: number | null): number | null {
  return value === null ? null : Math.round(value);
}

function microsOrNull(value: number | null): number | null {
  return value === null ? null : microsToUsd(value);
}

interface RunTotalsRow {
  prsReviewed: number;
  reviews: number;
  failedReviews: number;
  p50Ttr: number | null;
  p90Ttr: number | null;
  p50Cost: number | null;
  p90Cost: number | null;
  totalCost: number | null;
}

export interface DailyRunRow {
  day: string;
  reviews: number;
  failed: number;
  /** All-in cost, micro-USD. */
  cost: number;
}

interface RepoRow {
  repoId: string;
  repoFullName: string;
  prsReviewed: number;
  reviews: number;
  issues: number;
  p50Ttr: number | null;
  cost: number | null;
}

interface PrRow {
  repoId: string;
  repoFullName: string;
  prNumber: number;
  prTitle: string | null;
  prAuthor: string | null;
  reviews: number;
  failed: number;
  issues: number;
  cost: number | null;
  lastAt: Date;
}
