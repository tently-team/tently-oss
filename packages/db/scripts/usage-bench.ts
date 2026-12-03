/**
 * Review-usage load benchmark. Seeds a production-shaped dataset (millions of
 * review_runs + findings across thousands of workspaces, with a skewed "whale"),
 * then times every usage query and the run write through the real repository —
 * connected as `tently_app`, so RLS is in the path exactly as in production.
 *
 *   BENCH_RUNS=5000000 pnpm --filter @repo/db bench:usage
 *
 * Env: DATABASE_URL (app role) and DATABASE_URL_OWNER (seeding). LOCAL ONLY —
 * refuses any host but localhost/127.0.0.1, and seeds into a dedicated
 * `bench-` marked set of orgs it deletes first. BENCH_RUNS (default 5M),
 * BENCH_ORGS (default 2000), BENCH_SKIP_SEED=1 to re-time an existing dataset.
 */
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { usageWindows } from '@repo/core';
import pg from 'pg';
import { createClient } from '../src/client.js';
import { PgUsageRepository } from '../src/repositories/usage-repository.js';

const appUrl = requireLocal('DATABASE_URL');
const ownerUrl = requireLocal('DATABASE_URL_OWNER');
const RUNS = Number(process.env.BENCH_RUNS ?? 5_000_000);
const ORGS = Number(process.env.BENCH_ORGS ?? 2_000);
const REPOS_PER_ORG = 5;
/** Share of all runs that belong to the single largest workspace. */
const WHALE_SHARE = 0.1;

function requireLocal(name: string): string {
  const url = process.env[name];
  if (!url) throw new Error(`${name} is not set`);
  const host = new URL(url).hostname;
  if (host !== 'localhost' && host !== '127.0.0.1') {
    throw new Error(`${name} points at ${host}; this benchmark only runs against a local database`);
  }
  return url;
}

async function seed(owner: pg.Client): Promise<void> {
  const t0 = performance.now();
  await owner.query(`delete from orgs where name like 'bench-%'`);
  // Workspaces: org 1 is the whale; the rest share the remaining runs on a
  // power-law skew (a few busy teams, a long tail of quiet ones).
  await owner.query(
    `insert into orgs (name, github_login)
     select 'bench-' || g, 'bench-' || g
     from generate_series(1, $1) g`,
    [ORGS],
  );
  await owner.query(
    `insert into repos (org_id, github_repo_id, full_name, installation_id)
     select o.id, 9000000000 + row_number() over (), o.github_login || '/repo-' || r, 1
     from orgs o cross join generate_series(1, $1) r
     where o.name like 'bench-%'`,
    [REPOS_PER_ORG],
  );
  await owner.query('drop table if exists bench_org_ix');
  await owner.query(
    `create unlogged table bench_org_ix as
     select row_number() over (order by name) as ix, id from orgs where name like 'bench-%'`,
  );
  await owner.query('create index on bench_org_ix (ix)');

  // review_runs: one insert, generated server-side. Each row picks an org
  // (whale with WHALE_SHARE, else power-law), a repo, a PR, a time in the last
  // 365 days, a status mix and a cost of $0.02–0.12.
  await owner.query(
    `insert into review_runs (id, org_id, repo_id, github_repo_id, repo_full_name, pr_number,
       head_sha, pr_title, pr_author, status, requested_at, started_at, finished_at,
       findings_count, llm_calls, input_tokens, output_tokens, cached_input_tokens,
       model_cost_micros, sandbox_seconds, sandbox_cost_micros, key_source)
     select gen_random_uuid(), o.id, r.id, r.github_repo_id, r.full_name, x.pr,
            md5(x.g::text), 'PR ' || x.pr, 'dev-' || (x.g % 40),
            x.status, x.started - interval '40 seconds', x.started,
            x.started + (interval '1 second' * (60 + floor(random() * 600))),
            case when x.status = 'completed' then floor(random() * 6)::int end,
            20, 80000, 6000, 40000,
            20000 + floor(random() * 100000)::bigint,
            60 + floor(random() * 600)::int,
            1400 + floor(random() * 14000)::bigint,
            case when x.oix % 7 = 0 then 'org' else 'platform' end
     from (
       select g,
              case when random() < $2 then 1
                   else 2 + floor(($3 - 1) * power(random(), 3))::int end as oix,
              1 + floor(random() * 2000)::int as pr,
              now() - random() * interval '365 days' as started,
              case when random() < 0.90 then 'completed'
                   when random() < 0.7 then 'failed'
                   else 'interrupted' end as status
       from generate_series(1, $1) g
     ) x
     join bench_org_ix oi on oi.ix = x.oix
     join orgs o on o.id = oi.id
     join lateral (
       select id, github_repo_id, full_name from repos
       where org_id = o.id order by id offset (x.g % ${REPOS_PER_ORG}) limit 1
     ) r on true`,
    [RUNS, WHALE_SHARE, ORGS],
  );
  // Findings: ~0.4 per run, a third of them re-posted on a later push.
  await owner.query(
    `insert into findings (org_id, repo_id, pr_number, commit_sha, fingerprint, category,
       severity, confidence, title, body, location, created_at, updated_at)
     select rr.org_id, rr.repo_id, rr.pr_number, rr.head_sha,
            'fp-' || (abs(hashtext(rr.id::text)) % 3), 'REGRESSION',
            (array['INFO','LOW','MEDIUM','HIGH','CRITICAL'])[1 + abs(hashtext(rr.head_sha)) % 5],
            0.8, 'finding', '', '{"path":"a.ts","line":1}'::jsonb, rr.finished_at, rr.finished_at
     from review_runs rr
     where rr.status = 'completed' and random() < 0.45
       and rr.org_id in (select id from orgs where name like 'bench-%')`,
  );
  await owner.query('drop table bench_org_ix');
  await owner.query('vacuum analyze review_runs');
  await owner.query('vacuum analyze findings');
  console.log(`seeded in ${((performance.now() - t0) / 1000).toFixed(1)}s`);
}

interface Timing {
  name: string;
  p50: number;
  p95: number;
  max: number;
}

async function time(name: string, n: number, fn: () => Promise<unknown>): Promise<Timing> {
  await fn(); // warm: plan cache, buffers
  const samples: number[] = [];
  for (let i = 0; i < n; i++) {
    const t = performance.now();
    await fn();
    samples.push(performance.now() - t);
  }
  samples.sort((a, b) => a - b);
  const at = (q: number) => samples[Math.min(samples.length - 1, Math.floor(q * samples.length))]!;
  return { name, p50: at(0.5), p95: at(0.95), max: samples.at(-1)! };
}

async function main(): Promise<void> {
  const owner = new pg.Client({ connectionString: ownerUrl });
  await owner.connect();
  if (!process.env.BENCH_SKIP_SEED) await seed(owner);

  const sizes = await owner.query(`
    select relname as table, n_live_tup as rows,
           pg_size_pretty(pg_total_relation_size(relid)) as total,
           pg_size_pretty(pg_indexes_size(relid)) as indexes
    from pg_stat_user_tables where relname in ('review_runs', 'findings')
    order by relname`);
  console.table(sizes.rows);

  // The whale and a median workspace.
  const whale = (await owner.query(`select id from orgs where name = 'bench-1'`)).rows[0].id;
  const median = (
    await owner.query(`
      select org_id as id from review_runs
      where org_id in (select id from orgs where name like 'bench-%')
      group by org_id order by count(*) offset ${Math.floor(ORGS / 2)} limit 1`)
  ).rows[0].id;
  const counts = await owner.query(
    'select org_id, count(*)::int as runs from review_runs where org_id = any($1) group by org_id',
    [[whale, median]],
  );
  console.table(counts.rows);
  await owner.end();

  const owner2 = async (sql: string, params: unknown[]) => {
    const c = new pg.Client({ connectionString: ownerUrl });
    await c.connect();
    try {
      return await c.query(sql, params);
    } finally {
      await c.end();
    }
  };
  const client = createClient({ connectionString: appUrl, max: 30 });
  const usage = new PgUsageRepository(client);
  const opts = { includeCost: true };
  const results: Timing[] = [];
  const N = 30;

  for (const [label, org] of [
    ['median', median],
    ['whale', whale],
  ] as const) {
    for (const days of [7, 30, 90]) {
      const { current } = usageWindows(days);
      results.push(
        await time(`${label} totals ${days}d`, N, () => usage.totals(org, current, opts)),
      );
      results.push(await time(`${label} daily ${days}d`, N, () => usage.daily(org, current, opts)));
      results.push(
        await time(`${label} byRepo ${days}d`, N, () => usage.byRepo(org, current, opts)),
      );
      results.push(
        await time(`${label} listPrs ${days}d`, N, () =>
          usage.listPrs(org, current, { limit: 25 }, opts),
        ),
      );
    }
  }

  // A repo's own Usage tab: the whale's busiest repository.
  const whaleRepo = (
    await owner2(
      'select repo_id from review_runs where org_id = $1 group by repo_id order by count(*) desc limit 1',
      [whale],
    )
  ).rows[0].repo_id as string;
  for (const days of [30, 90]) {
    const { current } = usageWindows(days);
    const scoped = { ...current, repoId: whaleRepo };
    results.push(
      await time(`whale repo totals ${days}d`, N, () => usage.totals(whale, scoped, opts)),
    );
    results.push(
      await time(`whale repo daily ${days}d`, N, () => usage.daily(whale, scoped, opts)),
    );
    results.push(
      await time(`whale repo listPrs ${days}d`, N, () =>
        usage.listPrs(whale, scoped, { limit: 25 }, opts),
      ),
    );
  }

  // The write path: record a run after a review.
  results.push(
    await time('recordRun', N, () =>
      usage.recordRun({
        id: randomUUID(),
        orgId: median,
        repoId: randomUUID(),
        githubRepoId: 1,
        repoFullName: 'o/r',
        prNumber: 1,
        headSha: 'sha',
        status: 'failed',
        startedAt: new Date(),
        finishedAt: new Date(),
      }),
    ),
  );

  console.table(
    results.map((r) => ({
      query: r.name,
      'p50 ms': r.p50.toFixed(1),
      'p95 ms': r.p95.toFixed(1),
      'max ms': r.max.toFixed(1),
    })),
  );

  await client.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
