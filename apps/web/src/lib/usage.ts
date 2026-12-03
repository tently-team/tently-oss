/**
 * Review usage — the Usage page's data shapes, formatting, and demo dataset.
 *
 * The wire types mirror `@repo/core`'s usage schemas (`usageSummarySchema`,
 * `usagePrListSchema`); like the rest of `lib/types.ts` they are hand-written
 * because the dashboard deliberately does not depend on core. Everything here is
 * pure so it unit-tests without a DOM.
 */

export type UsageWindowDays = 7 | 30 | 90;
export const USAGE_WINDOWS: UsageWindowDays[] = [7, 30, 90];

export interface UsageTotals {
  prsReviewed: number;
  reviews: number;
  failedReviews: number;
  issues: number;
  highSeverityIssues: number;
  medianTimeToReviewMs: number | null;
  p90TimeToReviewMs: number | null;
  /**
   * What reviews cost, all-in (model calls + review sandbox + decision ranking),
   * shown only as totals. Every cost field is null when the server hides cost.
   */
  medianCostPerPrUsd: number | null;
  p90CostPerPrUsd: number | null;
  totalCostUsd: number | null;
}

export interface UsageDay {
  /** `YYYY-MM-DD` (UTC). */
  date: string;
  reviews: number;
  failed: number;
  issues: number;
  highSeverityIssues: number;
  /** All-in cost of the day's reviews. */
  costUsd: number | null;
}

export interface UsageRepoRow {
  repoId: string;
  repoFullName: string;
  prsReviewed: number;
  reviews: number;
  issues: number;
  medianTimeToReviewMs: number | null;
  costUsd: number | null;
}

export interface UsageSummary {
  windowDays: number;
  /** The repository the numbers are narrowed to; null = the whole workspace. */
  repoId: string | null;
  from: string;
  to: string;
  /** Whether dollar figures are shown (the workspace pays with its own key). */
  costVisible: boolean;
  current: UsageTotals;
  previous: UsageTotals;
  daily: UsageDay[];
  byRepo: UsageRepoRow[];
}

export interface UsagePrRow {
  repoId: string;
  repoFullName: string;
  prNumber: number;
  prTitle: string | null;
  prAuthor: string | null;
  reviews: number;
  failedReviews: number;
  issues: number;
  lastReviewedAt: string;
  costUsd: number | null;
}

export interface UsagePrPage {
  items: UsagePrRow[];
  nextCursor?: string;
}

// ── Formatting ──────────────────────────────────────────────────────────────

/** `3m 40s`, `45s`, `1h 05m`; `—` when unknown. */
export function formatDuration(ms: number | null): string {
  if (ms === null) return '—';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}

/** Review costs are cents, so show sub-dollar amounts to the tenth of a cent. */
export function formatUsd(usd: number | null): string {
  if (usd === null) return '—';
  if (usd === 0) return '$0';
  if (usd < 1) return `$${usd.toFixed(3)}`;
  return `$${usd.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** Signed change vs the previous window, or null when there's nothing to compare. */
export function periodDelta(current: number, previous: number): number | null {
  if (current === 0 && previous === 0) return null;
  return current - previous;
}

/** Average reviews per reviewed PR, one decimal; null with no PRs. */
export function reviewsPerPr(totals: Pick<UsageTotals, 'reviews' | 'prsReviewed'>): number | null {
  if (totals.prsReviewed === 0) return null;
  return Math.round((totals.reviews / totals.prsReviewed) * 10) / 10;
}

/** `Oct 11` from a `YYYY-MM-DD` UTC day. */
export function formatDay(day: string): string {
  return new Date(`${day}T00:00:00Z`).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });
}

export type SpendMetric = 'total' | 'perReview';

/**
 * The cost chart's series. `total` is the day's all-in cost of completed
 * reviews; `perReview` divides it by those reviews, null on days with none — a
 * gap, not a misleading $0. Failed attempts are never in either.
 */
export function spendSeries(
  daily: UsageDay[],
  metric: SpendMetric,
): Array<{ date: string; value: number | null }> {
  return daily.map((d) => {
    const cost = d.costUsd ?? 0;
    if (metric === 'total') return { date: d.date, value: cost };
    return { date: d.date, value: d.reviews > 0 ? cost / d.reviews : null };
  });
}

/** What a completed review costs on average over the window; null when hidden or idle. */
export function costPerReview(totals: UsageTotals): number | null {
  if (totals.totalCostUsd === null || totals.reviews === 0) return null;
  return totals.totalCostUsd / totals.reviews;
}

// ── Demo dataset ────────────────────────────────────────────────────────────

/** Small deterministic PRNG so the demo series is stable across renders. */
function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

interface DemoRepo {
  id: string;
  fullName: string;
}

const DEMO_TITLES = [
  'Move session refresh into middleware',
  'Add retry budget to payment webhooks',
  'Split notification service config',
  'Drop legacy feature-flag client',
  'Cache org settings per request',
  'Rename useTenant to useWorkspace',
  'Batch analytics events',
  'Tighten CSP for the editor iframe',
  'Paginate audit log export',
  'Replace moment with date-fns',
];
const DEMO_AUTHORS = ['maya-k', 'jlee', 'ops-sam', 'dvorak', 'nina-r'];

/** One demo PR: its day, its reviews, and what they cost by component. */
interface DemoPr {
  day: string;
  row: UsagePrRow;
  failed: number;
  high: number;
  ttrMs: number;
  model: number;
  sandbox: number;
  ranker: number;
}

const round3 = (n: number) => Math.round(n * 1000) / 1000;

/**
 * A plausible usage story for the demo workspace: weekday-heavy review traffic,
 * ~2 reviews per PR, a few issues, and all-in per-review cost in the range real
 * reviews land in (model + sandbox + ranking, ~$0.03–0.08). PRs are generated
 * workspace-wide, then filtered to `repoId` and aggregated, so a repo's numbers
 * add up to the workspace's.
 */
export function demoUsage(
  repos: DemoRepo[],
  days: UsageWindowDays,
  opts: { costVisible: boolean; repoId?: string; now?: Date },
): { summary: UsageSummary; prs: UsagePrRow[] } {
  const now = opts.now ?? new Date();
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const rand = rng(days * 7919 + repos.length);
  const cost = (usd: number) => (opts.costVisible ? round3(usd) : null);

  const dates: string[] = [];
  const all: DemoPr[] = [];
  let prNumber = 1400;
  for (let i = days - 1; i >= 0; i--) {
    const t = today - i * 86_400_000;
    const day = new Date(t).toISOString().slice(0, 10);
    dates.push(day);
    const weekday = new Date(t).getUTCDay() % 6 !== 0;
    const prCount = Math.floor(rand() * (weekday ? 4 : 1.5));
    for (let p = 0; p < prCount; p++) {
      const repo = repos[Math.floor(rand() * repos.length)] ?? repos[0]!;
      const reviews = 1 + Math.floor(rand() * 3);
      const failed = rand() < 0.08 ? 1 : 0;
      const issues = rand() < 0.45 ? 1 + Math.floor(rand() * 2) : 0;
      const high = issues > 1 || (issues > 0 && rand() < 0.35) ? 1 : 0;
      // Each completed review's all-in cost (a failed attempt never shows as cost).
      const model = reviews * (0.025 + rand() * 0.05);
      const sandbox = reviews * (0.003 + rand() * 0.004);
      const ranker = reviews * (0.001 + rand() * 0.002);
      all.push({
        day,
        failed,
        high,
        ttrMs: 150_000 + Math.floor(rand() * 240_000),
        model,
        sandbox,
        ranker,
        row: {
          repoId: repo.id,
          repoFullName: repo.fullName,
          prNumber: prNumber++,
          prTitle: DEMO_TITLES[Math.floor(rand() * DEMO_TITLES.length)] ?? null,
          prAuthor: DEMO_AUTHORS[Math.floor(rand() * DEMO_AUTHORS.length)] ?? null,
          reviews,
          failedReviews: failed,
          issues,
          lastReviewedAt: new Date(t + (9 + rand() * 8) * 3_600_000).toISOString(),
          costUsd: cost(model + sandbox + ranker),
        },
      });
    }
  }

  const prs = opts.repoId ? all.filter((p) => p.row.repoId === opts.repoId) : all;
  const sum = (pick: (p: DemoPr) => number, from: DemoPr[] = prs) =>
    from.reduce((n, p) => n + pick(p), 0);

  const daily: UsageDay[] = dates.map((date) => {
    const onDay = prs.filter((p) => p.day === date);
    const model = sum((p) => p.model, onDay);
    const sandbox = sum((p) => p.sandbox, onDay);
    const ranker = sum((p) => p.ranker, onDay);
    return {
      date,
      reviews: sum((p) => p.row.reviews, onDay),
      failed: sum((p) => p.failed, onDay),
      issues: sum((p) => p.row.issues, onDay),
      highSeverityIssues: sum((p) => p.high, onDay),
      costUsd: cost(model + sandbox + ranker),
    };
  });

  const quantile = (values: number[], q: number) => {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted.length ? (sorted[Math.floor(q * (sorted.length - 1))] ?? 0) : 0;
  };
  const prCosts = prs.map((p) => p.model + p.sandbox + p.ranker);
  const ttrs = prs.map((p) => p.ttrMs);
  const current: UsageTotals = {
    prsReviewed: prs.length,
    reviews: sum((p) => p.row.reviews),
    failedReviews: sum((p) => p.failed),
    issues: sum((p) => p.row.issues),
    highSeverityIssues: sum((p) => p.high),
    medianTimeToReviewMs: ttrs.length ? quantile(ttrs, 0.5) : null,
    p90TimeToReviewMs: ttrs.length ? quantile(ttrs, 0.9) : null,
    medianCostPerPrUsd: cost(quantile(prCosts, 0.5)),
    p90CostPerPrUsd: cost(quantile(prCosts, 0.9)),
    totalCostUsd: cost(sum((p) => p.model + p.sandbox + p.ranker)),
  };
  const shrink = (n: number) => Math.round(n * 0.8);
  const previous: UsageTotals = {
    ...current,
    prsReviewed: shrink(current.prsReviewed),
    reviews: shrink(current.reviews),
    issues: shrink(current.issues),
    highSeverityIssues: shrink(current.highSeverityIssues),
    medianTimeToReviewMs: current.medianTimeToReviewMs && current.medianTimeToReviewMs * 1.15,
  };

  const byRepo = new Map<string, UsageRepoRow>();
  for (const p of opts.repoId ? [] : prs) {
    const row = byRepo.get(p.row.repoId) ?? {
      repoId: p.row.repoId,
      repoFullName: p.row.repoFullName,
      prsReviewed: 0,
      reviews: 0,
      issues: 0,
      medianTimeToReviewMs: 150_000 + (p.row.prNumber % 7) * 20_000,
      costUsd: cost(0),
    };
    row.prsReviewed += 1;
    row.reviews += p.row.reviews;
    row.issues += p.row.issues;
    if (row.costUsd !== null) row.costUsd = round3(row.costUsd + (p.row.costUsd ?? 0));
    byRepo.set(p.row.repoId, row);
  }

  return {
    summary: {
      windowDays: days,
      repoId: opts.repoId ?? null,
      from: dates[0] ?? '',
      to: now.toISOString(),
      costVisible: opts.costVisible,
      current,
      previous,
      daily,
      byRepo: [...byRepo.values()].sort((a, b) => b.reviews - a.reviews),
    },
    prs: prs.map((p) => p.row).sort((a, b) => (a.lastReviewedAt < b.lastReviewedAt ? 1 : -1)),
  };
}
