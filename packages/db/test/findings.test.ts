import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type DbClient, createClient } from '../src/client.js';
import { PgDecisionRepository } from '../src/repositories/decision-repository.js';
import { PgFindingRepository } from '../src/repositories/finding-repository.js';
import { PgIndexStateRepository } from '../src/repositories/index-state-repository.js';
import { PgOrgRepository } from '../src/repositories/org-repository.js';
import { PgRepoRepository } from '../src/repositories/repo-repository.js';
import { PgUsageRepository } from '../src/repositories/usage-repository.js';
/**
 * Findings + repo-index-state integration test — create → feedback → lifecycle
 * against a real Postgres (Docker locally, service container in CI) with the
 * migrations applied. Gated: run via `pnpm --filter @repo/db test:integration`,
 * never in the default unit lane.
 *
 * It proves that (1) a finding round-trips through the row→StoredFinding mapping,
 * (2) recording feedback appends an event, transitions lifecycle state, and folds
 * the signal into a cited decision's accept-rate, and (3) repo index-state
 * `ensure` is idempotent and `update` patches. Rows are marker-scoped so a
 * previous run's leftovers don't interfere.
 */

let client: DbClient;
let orgRepo: PgOrgRepository;
let decisionRepo: PgDecisionRepository;
let findingRepo: PgFindingRepository;
let indexStateRepo: PgIndexStateRepository;

const marker = `find-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
let orgId: string;
let repoId: string;

beforeAll(async () => {
  client = createClient();
  orgRepo = new PgOrgRepository(client);
  const repoRepo = new PgRepoRepository(client);
  decisionRepo = new PgDecisionRepository(client);
  findingRepo = new PgFindingRepository(client);
  indexStateRepo = new PgIndexStateRepository(client);

  const org = await orgRepo.create({ name: `${marker}-org`, githubLogin: marker });
  orgId = org.id;
  const repo = await repoRepo.create({
    orgId,
    githubRepoId: Math.floor(Math.random() * 1e9),
    fullName: `${marker}/repo`,
    defaultBranch: 'main',
  });
  repoId = repo.id;
});

afterAll(async () => {
  if (!client) return;
  // Removing the org cascades (FK ON DELETE CASCADE) to its findings/feedback,
  // repo-index-state, and decisions, so the marker-scoped test tenant doesn't
  // accumulate across runs.
  if (orgId) await orgRepo.remove(orgId);
  await client.close();
});

describe('PgFindingRepository (integration)', () => {
  it('creates a finding and reads it back as a StoredFinding', async () => {
    const created = await findingRepo.create({
      orgId,
      repoId,
      prNumber: 7,
      commitSha: 'a'.repeat(40),
      finding: {
        category: 'REGRESSION',
        severity: 'MEDIUM',
        confidence: 0.7,
        title: 'breaks a caller of parseConfig',
        body: 'The signature change drops the second argument used in worker/.',
        location: { path: 'packages/core/src/config.ts', line: 20 },
        evidence: [{ path: 'apps/worker/src/main.ts', startLine: 12, quote: 'parseConfig(raw)' }],
        impactedSymbolUids: ['sym:apps/worker/src/main.ts#boot'],
      },
      author: 'octocat',
      prTitle: 'Change parseConfig signature',
    });

    expect(created.id).toBeTruthy();
    expect(created.state).toBe('POSTED');
    expect(created.decisionId).toBeUndefined();
    expect(created.prNumber).toBe(7);
    // PR context round-trips; no feedback yet.
    expect(created.author).toBe('octocat');
    expect(created.prTitle).toBe('Change parseConfig signature');
    expect(created.feedback).toBeNull();

    const fetched = await findingRepo.findById(orgId, created.id);
    expect(fetched?.title).toBe('breaks a caller of parseConfig');
    expect(fetched?.author).toBe('octocat');
    expect(fetched?.feedback).toBeNull();

    const listed = await findingRepo.listByPr(orgId, repoId, 7);
    expect(listed.some((f) => f.id === created.id)).toBe(true);
  });

  it('create is idempotent on the natural key — a retried review never duplicates (H2)', async () => {
    const finding = {
      category: 'REGRESSION' as const,
      severity: 'HIGH' as const,
      confidence: 0.9,
      title: 'null deref on retry path',
      body: 'The retry handler dereferences an undefined result.',
      location: { path: 'apps/worker/src/retry.ts', line: 42 },
      evidence: [{ path: 'apps/worker/src/retry.ts', startLine: 42, quote: 'result.value' }],
      impactedSymbolUids: [],
    };
    const args = { orgId, repoId, prNumber: 4242, commitSha: 'b'.repeat(40), finding };

    const first = await findingRepo.create(args);
    // Simulate a mid-loop failure: the comment got posted before the job died.
    await findingRepo.setGithubCommentId(orgId, first.id, 'gh-comment-1');

    // The retry re-creates the identical finding: same row, comment id preserved.
    const second = await findingRepo.create(args);
    expect(second.id).toBe(first.id);
    expect(second.githubCommentId).toBe('gh-comment-1');

    // Exactly one row exists for this (repo, pr, commit) — no duplicate posted.
    const rows = await findingRepo.listByPr(orgId, repoId, 4242);
    expect(rows.filter((f) => f.commitSha === 'b'.repeat(40))).toHaveLength(1);
  });

  it('setGithubCommentId and setState move the row', async () => {
    const created = await findingRepo.create({
      orgId,
      repoId,
      prNumber: 8,
      commitSha: 'b'.repeat(40),
      finding: {
        category: 'REGRESSION',
        severity: 'LOW',
        confidence: 0.5,
        title: 'minor regression',
        body: 'details',
        location: { path: 'a.ts' },
        evidence: [{ path: 'a.ts', startLine: 1, quote: 'export const a = 1;' }],
      },
    });

    await findingRepo.setGithubCommentId(orgId, created.id, 'gh-comment-123');
    await findingRepo.setState(orgId, created.id, 'RESOLVED');

    const fetched = await findingRepo.findById(orgId, created.id);
    expect(fetched?.githubCommentId).toBe('gh-comment-123');
    expect(fetched?.state).toBe('RESOLVED');

    // The reply-command lookup finds the finding by its posted comment id.
    const byComment = await findingRepo.findByGithubCommentId(orgId, 'gh-comment-123');
    expect(byComment?.id).toBe(created.id);
    // A comment id no finding carries → null (the API then ignores the reply).
    expect(await findingRepo.findByGithubCommentId(orgId, 'gh-nope')).toBeNull();
  });

  it('list + countByState honour repo/state/category/text filters', async () => {
    // A dedicated repo so its finding set is deterministic and isolated.
    const repoRepo = new PgRepoRepository(client);
    const rf = await repoRepo.create({
      orgId,
      githubRepoId: Math.floor(Math.random() * 1e9),
      fullName: `${marker}/repo-counts`,
      defaultBranch: 'main',
    });
    const base = (over: Record<string, unknown>) => ({
      category: 'REGRESSION' as const,
      severity: 'MEDIUM' as const,
      confidence: 0.7,
      title: 'plain title',
      body: 'plain body',
      location: { path: 'a.ts' },
      evidence: [{ path: 'a.ts', startLine: 1, quote: 'export const a = 1;' }],
      ...over,
    });

    await findingRepo.create({
      orgId,
      repoId: rf.id,
      prNumber: 21,
      commitSha: 'd'.repeat(40),
      finding: base({ category: 'REGRESSION', title: 'needle regression' }),
    });
    await findingRepo.create({
      orgId,
      repoId: rf.id,
      prNumber: 22,
      commitSha: 'e'.repeat(40),
      finding: base({ category: 'DRIFT', title: 'drift two', body: 'a needle in the body' }),
    });
    const toResolve = await findingRepo.create({
      orgId,
      repoId: rf.id,
      prNumber: 23,
      commitSha: 'f'.repeat(40),
      finding: base({ category: 'REGRESSION', title: 'regression three' }),
    });
    await findingRepo.setState(orgId, toResolve.id, 'RESOLVED');

    // Counts span every state bucket regardless of pagination.
    const counts = await findingRepo.countByState({ orgId, repoId: rf.id });
    expect(counts).toMatchObject({ POSTED: 2, RESOLVED: 1, DISMISSED: 0 });

    // Category filter — list and counts.
    const drift = await findingRepo.list({ orgId, repoId: rf.id, categories: ['DRIFT'] });
    expect(drift.items).toHaveLength(1);
    const regCounts = await findingRepo.countByState({
      orgId,
      repoId: rf.id,
      categories: ['REGRESSION'],
    });
    expect(regCounts).toMatchObject({ POSTED: 1, RESOLVED: 1 });

    // Text filter matches title OR body, case-insensitively.
    const needle = await findingRepo.list({ orgId, repoId: rf.id, query: 'NEEDLE' });
    expect(needle.items).toHaveLength(2);
    const needleCounts = await findingRepo.countByState({ orgId, repoId: rf.id, query: 'needle' });
    expect(needleCounts).toMatchObject({ POSTED: 2, RESOLVED: 0 });
  });

  it('listPrs / countPrsByAttention / getPr group findings by PR with derived status', async () => {
    const repoRepo = new PgRepoRepository(client);
    const rp = await repoRepo.create({
      orgId,
      githubRepoId: Math.floor(Math.random() * 1e9),
      fullName: `${marker}/repo-prs`,
      defaultBranch: 'main',
    });
    const base = (over: Record<string, unknown>) => ({
      category: 'REGRESSION' as const,
      severity: 'MEDIUM' as const,
      confidence: 0.7,
      title: 'plain title',
      body: 'plain body',
      location: { path: 'a.ts' },
      evidence: [{ path: 'a.ts', startLine: 1, quote: 'export const a = 1;' }],
      ...over,
    });

    // PR 100: one open HIGH + one resolved LOW → needs attention, worst-open HIGH.
    await findingRepo.create({
      orgId,
      repoId: rp.id,
      prNumber: 100,
      commitSha: '1'.repeat(40),
      finding: base({ severity: 'HIGH', title: 'open high' }),
      author: 'alice',
      prTitle: 'Refactor auth',
    });
    const pr100Resolved = await findingRepo.create({
      orgId,
      repoId: rp.id,
      prNumber: 100,
      commitSha: '1'.repeat(40),
      finding: base({ severity: 'LOW', title: 'resolved low' }),
      author: 'alice',
      prTitle: 'Refactor auth',
    });
    await findingRepo.setState(orgId, pr100Resolved.id, 'RESOLVED');

    // PR 101: single resolved finding → clear (no open), no worst-open severity.
    const pr101 = await findingRepo.create({
      orgId,
      repoId: rp.id,
      prNumber: 101,
      commitSha: '2'.repeat(40),
      finding: base({ severity: 'MEDIUM', title: 'was fixed' }),
      author: 'bob',
      prTitle: 'Add rate limiting',
    });
    await findingRepo.setState(orgId, pr101.id, 'RESOLVED');

    // PR 102: single open CRITICAL DRIFT finding → needs attention.
    await findingRepo.create({
      orgId,
      repoId: rp.id,
      prNumber: 102,
      commitSha: '3'.repeat(40),
      finding: base({ category: 'DRIFT', severity: 'CRITICAL', title: 'layering drift' }),
      author: 'carol',
      prTitle: 'Wire billing',
    });

    // All three PRs, one row each.
    const all = await findingRepo.listPrs({ orgId, repoId: rp.id });
    expect(all.items).toHaveLength(3);
    const byPr = new Map(all.items.map((p) => [p.prNumber, p]));

    const pr100 = byPr.get(100)!;
    expect(pr100.counts).toMatchObject({ POSTED: 1, RESOLVED: 1, DISMISSED: 0 });
    expect(pr100.total).toBe(2);
    expect(pr100.needsAttention).toBe(true);
    expect(pr100.maxOpenSeverity).toBe('HIGH'); // resolved LOW is ignored
    expect(pr100.prTitle).toBe('Refactor auth');
    expect(pr100.author).toBe('alice');

    expect(byPr.get(101)!.needsAttention).toBe(false);
    expect(byPr.get(101)!.maxOpenSeverity).toBeNull();
    expect(byPr.get(102)!.maxOpenSeverity).toBe('CRITICAL');

    // Attention filter.
    const open = await findingRepo.listPrs({ orgId, repoId: rp.id, attention: 'open' });
    expect(open.items.map((p) => p.prNumber).sort()).toEqual([100, 102]);
    const clear = await findingRepo.listPrs({ orgId, repoId: rp.id, attention: 'clear' });
    expect(clear.items.map((p) => p.prNumber)).toEqual([101]);

    // Attention counts.
    expect(await findingRepo.countPrsByAttention({ orgId, repoId: rp.id })).toEqual({
      all: 3,
      open: 2,
      clear: 1,
    });

    // Category filter narrows to PRs that have a matching finding.
    const drift = await findingRepo.listPrs({ orgId, repoId: rp.id, categories: ['DRIFT'] });
    expect(drift.items.map((p) => p.prNumber)).toEqual([102]);

    // PR-altitude text search matches title/author.
    const byAuthor = await findingRepo.listPrs({ orgId, repoId: rp.id, query: 'CAROL' });
    expect(byAuthor.items.map((p) => p.prNumber)).toEqual([102]);

    // Keyset pagination covers every PR exactly once, no duplicates.
    const seen: number[] = [];
    let cursor: string | undefined;
    do {
      const page = await findingRepo.listPrs({ orgId, repoId: rp.id, limit: 1, cursor });
      expect(page.items).toHaveLength(1);
      seen.push(page.items[0]!.prNumber);
      cursor = page.nextCursor;
    } while (cursor && seen.length < 5);
    expect(seen.sort()).toEqual([100, 101, 102]);

    // getPr returns the summary + all findings, and null for an unknown PR.
    const detail = await findingRepo.getPr(orgId, rp.id, 100);
    expect(detail?.findings).toHaveLength(2);
    expect(detail?.summary.maxOpenSeverity).toBe('HIGH');
    expect(detail?.summary.needsAttention).toBe(true);
    expect(await findingRepo.getPr(orgId, rp.id, 999)).toBeNull();
  });

  it('recordFeedback appends an event, transitions state, and folds into the cited decision', async () => {
    const decision = await decisionRepo.create({
      orgId,
      repoId,
      input: {
        title: 'api/ must not import db/ directly',
        tier: 'EXPLICIT',
        scope: { includePaths: ['apps/api/**'], excludePaths: [], modules: [] },
        exemplars: [],
        provenance: [],
      },
    });
    const before = decision.signals.acceptRate; // null seed for a fresh decision

    const finding = await findingRepo.create({
      orgId,
      repoId,
      prNumber: 9,
      commitSha: 'c'.repeat(40),
      finding: {
        category: 'DRIFT',
        severity: 'HIGH',
        confidence: 0.9,
        title: 'apps/api imports @repo/db',
        body: 'Violates the layering decision.',
        location: { path: 'apps/api/src/routes/get.ts', line: 3 },
        evidence: [
          {
            path: 'apps/api/src/routes/get.ts',
            startLine: 3,
            quote: "import { db } from '@repo/db';",
          },
        ],
        decisionId: decision.id,
      },
    });

    // THUMBS_UP is a calibration reaction: it does not move lifecycle state, but
    // it reinforces the cited decision (accept → accept-rate lifts off the seed).
    const afterUp = await findingRepo.recordFeedback(orgId, finding.id, 'THUMBS_UP', 'reviewer@x');
    expect(afterUp.state).toBe('POSTED');
    // The latest thumbs reaction surfaces on the finding + a fresh read.
    expect(afterUp.feedback).toBe('THUMBS_UP');
    expect((await findingRepo.findById(orgId, finding.id))?.feedback).toBe('THUMBS_UP');

    const decisionAfterUp = await decisionRepo.findById(orgId, decision.id);
    expect(before).toBeNull();
    expect(decisionAfterUp?.signals.acceptRate).not.toBeNull();
    expect(decisionAfterUp!.signals.acceptRate!).toBeGreaterThan(0.5);

    // DISMISSED both moves the finding to DISMISSED and pulls the decision down.
    const afterDismiss = await findingRepo.recordFeedback(
      orgId,
      finding.id,
      'DISMISSED',
      'reviewer@x',
    );
    expect(afterDismiss.state).toBe('DISMISSED');
    // DISMISSED is a lifecycle move, not a thumbs opinion, so the surfaced
    // feedback stays the last thumbs reaction (THUMBS_UP), not the dismissal.
    expect(afterDismiss.feedback).toBe('THUMBS_UP');

    const decisionAfterDismiss = await decisionRepo.findById(orgId, decision.id);
    expect(decisionAfterDismiss!.signals.acceptRate!).toBeLessThan(
      decisionAfterUp!.signals.acceptRate!,
    );

    // Two feedback events were appended, one per reaction.
    const events = await client.withOrgScope(orgId, (tx) =>
      tx.findingFeedback.findMany({ where: { findingId: finding.id } }),
    );
    expect(events.length).toBe(2);
  });
});

describe('PgFindingRepository PR views over the review ledger (integration)', () => {
  const finding = (over: Record<string, unknown> = {}) => ({
    category: 'REGRESSION' as const,
    severity: 'MEDIUM' as const,
    confidence: 0.7,
    title: 'a finding',
    body: 'body',
    location: { path: 'a.ts', line: 2 },
    evidence: [{ path: 'a.ts', startLine: 2, quote: 'export const a = 1;' }],
    ...over,
  });

  it('lists clean and failed reviews, keeps the last run, and hides deleted repos and limit skips', async () => {
    const repoRepo = new PgRepoRepository(client);
    const usage = new PgUsageRepository(client);
    const rp = await repoRepo.create({
      orgId,
      githubRepoId: Math.floor(Math.random() * 1e9),
      fullName: `${marker}/repo-runs`,
      defaultBranch: 'main',
    });
    const gone = await repoRepo.create({
      orgId,
      githubRepoId: Math.floor(Math.random() * 1e9),
      fullName: `${marker}/repo-gone`,
      defaultBranch: 'main',
    });
    const t0 = Date.now() - 60 * 60_000;
    const at = (min: number) => new Date(t0 + min * 60_000);
    const run = (over: Record<string, unknown>) =>
      usage.recordRun({
        id: randomUUID(),
        orgId,
        repoId: rp.id,
        githubRepoId: rp.githubRepoId,
        repoFullName: rp.fullName,
        prNumber: 1,
        headSha: 'a'.repeat(40),
        status: 'completed',
        startedAt: at(0),
        finishedAt: at(1),
        findingsCount: 0,
        ...over,
      } as Parameters<typeof usage.recordRun>[0]);

    // PR 1: reviewed clean — no findings at all.
    await run({ prNumber: 1, prTitle: 'Clean change', prAuthor: 'dana' });
    // PR 2: the first review failed, then a retry completed clean: the last run wins.
    await run({ prNumber: 2, status: 'failed', startedAt: at(2), finishedAt: at(3) });
    await run({
      prNumber: 2,
      headSha: 'b'.repeat(40),
      startedAt: at(4),
      finishedAt: at(5),
      prTitle: 'Retried',
    });
    // PR 3: its last review failed — needs attention with no findings.
    await run({ prNumber: 3, status: 'failed', startedAt: at(6), finishedAt: at(7) });
    // PR 5: reviewed with an open finding.
    await run({ prNumber: 5, startedAt: at(9), finishedAt: at(10), findingsCount: 1 });
    await findingRepo.create({
      orgId,
      repoId: rp.id,
      prNumber: 5,
      commitSha: 'a'.repeat(40),
      finding: finding({ severity: 'HIGH' }),
    });
    // A run of a repo since deleted: the ledger keeps it, the PR list doesn't.
    await usage.recordRun({
      id: randomUUID(),
      orgId,
      repoId: gone.id,
      githubRepoId: gone.githubRepoId,
      repoFullName: gone.fullName,
      prNumber: 9,
      headSha: 'c'.repeat(40),
      status: 'completed',
      startedAt: at(11),
      finishedAt: at(12),
      findingsCount: 0,
    });
    await repoRepo.remove(orgId, gone.id);

    const all = await findingRepo.listPrs({ orgId, repoId: rp.id });
    expect(all.items.map((p) => p.prNumber)).toEqual([5, 3, 2, 1]); // newest activity first
    const byPr = new Map(all.items.map((p) => [p.prNumber, p]));

    const clean = byPr.get(1)!;
    expect(clean.total).toBe(0);
    expect(clean.needsAttention).toBe(false);
    expect(clean.prTitle).toBe('Clean change');
    expect(clean.author).toBe('dana');
    expect(clean.lastReview).toMatchObject({ status: 'completed', findingsCount: 0 });
    expect(clean.lastReview?.finishedAt.toISOString()).toBe(at(1).toISOString());

    expect(byPr.get(2)!.lastReview?.status).toBe('completed');
    expect(byPr.get(2)!.headSha).toBe('b'.repeat(40));
    expect(byPr.get(2)!.needsAttention).toBe(false);
    expect(byPr.get(3)!.lastReview?.status).toBe('failed');
    expect(byPr.get(3)!.needsAttention).toBe(true);
    expect(byPr.get(5)!.counts.POSTED).toBe(1);
    expect(byPr.get(5)!.maxOpenSeverity).toBe('HIGH');

    // "Needs attention" = open findings or a failed last review.
    const open = await findingRepo.listPrs({ orgId, repoId: rp.id, attention: 'open' });
    expect(open.items.map((p) => p.prNumber)).toEqual([5, 3]);
    const clear = await findingRepo.listPrs({ orgId, repoId: rp.id, attention: 'clear' });
    expect(clear.items.map((p) => p.prNumber)).toEqual([2, 1]);
    expect(await findingRepo.countPrsByAttention({ orgId, repoId: rp.id })).toEqual({
      all: 4,
      open: 2,
      clear: 2,
    });
    // Text search reaches run-only PRs (their title came from the run).
    const byTitle = await findingRepo.listPrs({ orgId, repoId: rp.id, query: 'clean' });
    expect(byTitle.items.map((p) => p.prNumber)).toEqual([1]);
    // A category filter keeps only PRs with a finding in it.
    const regressions = await findingRepo.listPrs({
      orgId,
      repoId: rp.id,
      categories: ['REGRESSION'],
    });
    expect(regressions.items.map((p) => p.prNumber)).toEqual([5]);

    // Keyset pagination walks run-only and finding PRs alike, each once.
    const seen: number[] = [];
    let cursor: string | undefined;
    do {
      const page = await findingRepo.listPrs({ orgId, repoId: rp.id, limit: 1, cursor });
      seen.push(...page.items.map((p) => p.prNumber));
      cursor = page.nextCursor;
    } while (cursor && seen.length < 10);
    expect(seen).toEqual([5, 3, 2, 1]);

    // Org-wide: the deleted repo's PR is absent.
    const orgWide = await findingRepo.listPrs({ orgId, limit: 200 });
    expect(orgWide.items.some((p) => p.repoId === gone.id)).toBe(false);

    // Detail: a clean PR and a failed one read back (no 404), with their last run.
    const cleanDetail = await findingRepo.getPr(orgId, rp.id, 1);
    expect(cleanDetail?.findings).toEqual([]);
    expect(cleanDetail?.summary.lastReview?.status).toBe('completed');
    expect(cleanDetail?.summary.prTitle).toBe('Clean change');
    const failedDetail = await findingRepo.getPr(orgId, rp.id, 3);
    expect(failedDetail?.summary.needsAttention).toBe(true);
    expect(await findingRepo.getPr(orgId, rp.id, 4)).toBeNull(); // only a limit skip
    expect(await findingRepo.getPr(orgId, gone.id, 9)).toBeNull(); // repo deleted

    // Another workspace sees none of it.
    const other = await orgRepo.create({ name: `${marker}-other`, githubLogin: `${marker}-o` });
    try {
      expect((await findingRepo.listPrs({ orgId: other.id, repoId: rp.id })).items).toEqual([]);
      expect(await findingRepo.countPrsByAttention({ orgId: other.id })).toEqual({
        all: 0,
        open: 0,
        clear: 0,
      });
      expect(await findingRepo.getPr(other.id, rp.id, 1)).toBeNull();
    } finally {
      await orgRepo.remove(other.id);
    }
  });

  it('un-voting or switching a vote takes the old one back from the decision; the same vote twice counts once', async () => {
    const decision = await decisionRepo.create({
      orgId,
      repoId,
      input: {
        title: `vote-toggle ${Date.now()}`,
        tier: 'EXPLICIT',
        scope: { includePaths: [], excludePaths: [], modules: [] },
        exemplars: [],
        provenance: [],
      },
    });
    const f = await findingRepo.create({
      orgId,
      repoId,
      prNumber: 31,
      commitSha: 'd'.repeat(40),
      finding: {
        category: 'DRIFT',
        severity: 'LOW',
        confidence: 0.9,
        title: 'toggled',
        body: 'b',
        location: { path: 'a.ts', line: 1 },
        evidence: [{ path: 'a.ts', startLine: 1, quote: 'x' }],
        decisionId: decision.id,
      },
    });
    const signals = async () => (await decisionRepo.findById(orgId, decision.id))!.signals;
    const start = await signals();

    await findingRepo.recordFeedback(orgId, f.id, 'THUMBS_UP', 'reviewer@x');
    const up = await signals();
    expect(up.reinforcement).toBe(start.reinforcement + 1);
    // The same vote again (a double click) changes nothing more.
    await findingRepo.recordFeedback(orgId, f.id, 'THUMBS_UP', 'reviewer@x');
    expect(await signals()).toEqual(up);

    // Un-voting takes the 👍 back: reinforcement and the rate where they were.
    await findingRepo.recordFeedback(orgId, f.id, 'CLEARED', 'reviewer@x');
    const cleared = await signals();
    expect(cleared.reinforcement).toBe(start.reinforcement);
    expect(cleared.acceptRate ?? 0.5).toBeCloseTo(start.acceptRate ?? 0.5, 6);

    // 👍 then 👎: only the 👎 counts.
    await findingRepo.recordFeedback(orgId, f.id, 'THUMBS_UP', 'reviewer@x');
    await findingRepo.recordFeedback(orgId, f.id, 'THUMBS_DOWN', 'reviewer@x');
    const down = await signals();
    expect(down.reinforcement).toBe(start.reinforcement);
    expect(down.acceptRate!).toBeCloseTo(0.35, 6);
  });

  it('CLEARED takes a thumbs reaction back, and the trail stays append-only', async () => {
    const f = await findingRepo.create({
      orgId,
      repoId,
      prNumber: 77,
      commitSha: 'd'.repeat(40),
      finding: finding({ title: 'clear me' }),
    });
    await findingRepo.recordFeedback(orgId, f.id, 'THUMBS_DOWN', 'reviewer@x');
    const cleared = await findingRepo.recordFeedback(orgId, f.id, 'CLEARED', 'reviewer@x');
    expect(cleared.feedback).toBeNull();
    expect(cleared.state).toBe('POSTED');
    expect((await findingRepo.findById(orgId, f.id))?.feedback).toBeNull();
    const listed = await findingRepo.list({ orgId, repoId, query: 'clear me' });
    expect(listed.items[0]?.feedback).toBeNull();
    // A later vote shows again.
    await findingRepo.recordFeedback(orgId, f.id, 'THUMBS_UP', 'reviewer@x');
    expect((await findingRepo.findById(orgId, f.id))?.feedback).toBe('THUMBS_UP');
    const events = await client.withOrgScope(orgId, (tx) =>
      tx.findingFeedback.findMany({ where: { findingId: f.id } }),
    );
    expect(events.map((e) => e.signal).sort()).toEqual(['CLEARED', 'THUMBS_DOWN', 'THUMBS_UP']);
  });

  it('filters by severity and moves many findings at once, within the org', async () => {
    const low = await findingRepo.create({
      orgId,
      repoId,
      prNumber: 78,
      commitSha: 'e'.repeat(40),
      finding: finding({ severity: 'LOW', title: 'sev low' }),
    });
    const crit = await findingRepo.create({
      orgId,
      repoId,
      prNumber: 78,
      commitSha: 'e'.repeat(40),
      finding: finding({ severity: 'CRITICAL', title: 'sev critical' }),
    });
    const onlyCritical = await findingRepo.list({
      orgId,
      repoId,
      severities: ['CRITICAL'],
      query: 'sev ',
    });
    expect(onlyCritical.items.map((x) => x.id)).toEqual([crit.id]);
    expect(
      await findingRepo.countByState({ orgId, repoId, severities: ['LOW'], query: 'sev ' }),
    ).toEqual({ POSTED: 1, RESOLVED: 0, DISMISSED: 0 });

    const other = await orgRepo.create({ name: `${marker}-bulk`, githubLogin: `${marker}-b` });
    try {
      // Another workspace can't move them.
      expect(await findingRepo.setStateMany(other.id, [low.id, crit.id], 'RESOLVED')).toBe(0);
    } finally {
      await orgRepo.remove(other.id);
    }
    expect(await findingRepo.setStateMany(orgId, [low.id, crit.id], 'RESOLVED')).toBe(2);
    // Already there: nothing changes.
    expect(await findingRepo.setStateMany(orgId, [low.id], 'RESOLVED')).toBe(0);
    expect((await findingRepo.findById(orgId, crit.id))?.state).toBe('RESOLVED');
  });
});

describe('PgIndexStateRepository (integration)', () => {
  it('ensure is idempotent and update patches the row', async () => {
    const first = await indexStateRepo.ensure(orgId, repoId);
    expect(first.status).toBe('PENDING');
    expect(first.lastIndexedSha).toBeNull();

    const second = await indexStateRepo.ensure(orgId, repoId);
    expect(second.status).toBe('PENDING'); // not reset — same row

    const updated = await indexStateRepo.update(orgId, repoId, {
      status: 'READY',
      lastIndexedSha: 'f'.repeat(40),
      prMiningCursor: 200,
    });
    expect(updated.status).toBe('READY');
    expect(updated.lastIndexedSha).toBe('f'.repeat(40));
    expect(updated.prMiningCursor).toBe(200);

    const fetched = await indexStateRepo.get(orgId, repoId);
    expect(fetched?.status).toBe('READY');
  });

  it('reset deletes the row (the repo reads as never indexed), idempotently', async () => {
    await indexStateRepo.ensure(orgId, repoId);
    await indexStateRepo.reset(orgId, repoId);
    expect(await indexStateRepo.get(orgId, repoId)).toBeNull();
    await expect(indexStateRepo.reset(orgId, repoId)).resolves.toBeUndefined();
    // Another org's scope can't delete it: the repository's org filter...
    await indexStateRepo.ensure(orgId, repoId);
    await indexStateRepo.reset(randomUUID(), repoId);
    expect(await indexStateRepo.get(orgId, repoId)).not.toBeNull();
    // ...and RLS on its own, with no org filter in the query at all.
    const { count } = await client.withOrgScope(randomUUID(), (tx) =>
      tx.repoIndexState.deleteMany({ where: { repoId } }),
    );
    expect(count).toBe(0);
    expect(await indexStateRepo.get(orgId, repoId)).not.toBeNull();
  });

  it("countIndexing counts the org's other fresh INDEXING rows", async () => {
    await indexStateRepo.ensure(orgId, repoId);
    await indexStateRepo.update(orgId, repoId, { status: 'INDEXING' });
    // Its own row isn't counted; another repo's would be.
    expect(await indexStateRepo.countIndexing(orgId, repoId, 60_000)).toBe(0);
    expect(await indexStateRepo.countIndexing(orgId, randomUUID(), 60_000)).toBe(1);
    // A row older than the freshness window is a dead index.
    expect(await indexStateRepo.countIndexing(orgId, randomUUID(), -1)).toBe(0);
    await indexStateRepo.update(orgId, repoId, { status: 'READY' });
  });
});
