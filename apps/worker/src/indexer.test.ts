import type {
  CreateDecisionArgs,
  Decision,
  DecisionRepository,
  DecisionSearchHit,
  Embedder,
  IndexStateRepository,
  ProvenanceLink,
  RepoIndexState,
  RepoRepository,
  SourceAuthority,
} from '@repo/core';
import { estimateIndexTimeoutMs } from '@repo/core';
import type { GetModel } from '@repo/llm';
import type { LanguageModel } from 'ai';
import { describe, expect, it, vi } from 'vitest';
import type { GithubPort } from './github/port.js';
import {
  type IndexRepoDeps,
  type MarkdownSource,
  type MinedDecision,
  collectMarkdown,
  extractDecisions,
  makeIndexRepoHandler,
  storeMinedDecisions,
} from './indexer.js';
import { DEFAULT_JOB_TIMEOUT_MS } from './job-timeout.js';

const ORG = '11111111-1111-1111-1111-111111111111';
const REPO = '22222222-2222-2222-2222-222222222222';

const ZERO_USAGE = {
  inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 0, reasoning: 0 },
  totalTokens: 0,
};

/** A `getModel` whose `generateObject` call returns `object` (as JSON text). */
function getModelReturning(object: unknown): GetModel {
  const model = {
    specificationVersion: 'v4',
    provider: 'mock',
    modelId: 'mock',
    supportedUrls: {},
    async doGenerate() {
      return {
        content: [{ type: 'text', text: JSON.stringify(object) }],
        finishReason: { unified: 'stop', raw: undefined },
        usage: ZERO_USAGE,
        warnings: [],
      };
    },
    async doStream() {
      throw new Error('not used');
    },
  };
  return () => model as unknown as LanguageModel;
}

const PROV: ProvenanceLink = { kind: 'DOC', ref: 'docs/x.md', label: 'docs/x.md' };

/** Embedder that returns a distinct unit vector per text (so dedupe is inert unless
 * two texts are identical). */
function fakeEmbedder(): Embedder {
  const cache = new Map<string, number[]>();
  return {
    dimension: 8,
    embed: vi.fn(async ({ texts }: { texts: string[] }) => ({
      embeddings: texts.map((t) => {
        if (!cache.has(t)) {
          const v = new Array<number>(8).fill(0);
          v[cache.size % 8] = 1;
          cache.set(t, v);
        }
        return cache.get(t)!;
      }),
      model: 'fake',
      inputTokens: 0,
      costUsd: 0,
    })),
  };
}

class FakeDecisionRepo {
  created: CreateDecisionArgs[] = [];
  constructor(private readonly hits: DecisionSearchHit[] = []) {}
  async create(args: CreateDecisionArgs): Promise<Decision> {
    this.created.push(args);
    return { id: `d-${this.created.length}` } as unknown as Decision;
  }
  async search(): Promise<DecisionSearchHit[]> {
    return this.hits;
  }
}

describe('extractDecisions', () => {
  const SOURCE = [
    'File: CLAUDE.md',
    '',
    'All background work is enqueued through the JobQueue interface, never against',
    'pg-boss directly.',
  ].join('\n');

  it('parses structured candidates from the classification model', async () => {
    const out = await extractDecisions({
      getModel: getModelReturning({
        decisions: [
          {
            title: 'Route work through JobQueue',
            rationale: 'never touch pg-boss',
            enforcement: 'BLOCKING',
            confidence: 0.9,
          },
          {
            title: '   ',
            rationale: 'blank title is dropped',
            enforcement: 'ADVISORY',
          },
        ],
      }),
      systemPrompt: 'mine',
      source: SOURCE,
      provenance: PROV,
    });
    expect(out).toHaveLength(1);
    expect(out[0]!.title).toBe('Route work through JobQueue');
    expect(out[0]!.enforcement).toBe('BLOCKING');
    expect(out[0]!.confidence).toBe(0.9);
    expect(out[0]!.provenance).toEqual(PROV);
  });

  it('drops a candidate missing a required classification rather than fabricating one', async () => {
    // `enforcement` carries no schema default: a missing one used to become
    // ADVISORY, silently downgrading a breaking rule to a nit.
    const out = await extractDecisions({
      getModel: getModelReturning({
        decisions: [{ title: 'No enforcement', confidence: 0.9 }],
      }),
      systemPrompt: 'mine',
      source: SOURCE,
      provenance: PROV,
    });
    expect(out).toEqual([]);
  });

  it('returns [] for empty source without calling the model', async () => {
    const getModel = vi.fn(getModelReturning({ decisions: [] }));
    const out = await extractDecisions({
      getModel,
      systemPrompt: 'm',
      source: '   ',
      provenance: PROV,
    });
    expect(out).toEqual([]);
    expect(getModel).not.toHaveBeenCalled();
  });
});

describe('storeMinedDecisions', () => {
  const mined = (
    title: string,
    confidence: number,
    authority: SourceAuthority = 'CANONICAL',
  ): MinedDecision => ({
    title,
    rationale: `${title} rationale`,
    enforcement: 'ADVISORY',
    includePaths: [],
    sourceQuote: '',
    confidence,
    provenance: PROV,
    authority,
  });

  it('auto-accepts a confident canonical decision, holds a low-confidence one', async () => {
    const decisions = new FakeDecisionRepo();
    await storeMinedDecisions({
      decisions: decisions as unknown as DecisionRepository,
      embedder: fakeEmbedder(),
      orgId: ORG,
      repoId: REPO,
      mined: [mined('high conf rule', 0.9), mined('low conf rule', 0.4)],
    });
    const tiers = decisions.created.map((c) => c.input.tier).sort();
    expect(tiers).toEqual(['MINED', 'PROPOSED']);
  });

  it('never auto-accepts a non-canonical source, however confident', async () => {
    const decisions = new FakeDecisionRepo();
    await storeMinedDecisions({
      decisions: decisions as unknown as DecisionRepository,
      embedder: fakeEmbedder(),
      orgId: ORG,
      repoId: REPO,
      mined: [
        mined('supporting doc rule', 1, 'SUPPORTING'),
        mined('pr sourced rule', 0.95, 'SUPPORTING'),
      ],
    });
    expect(decisions.created.map((c) => c.input.tier)).toEqual(['PROPOSED', 'PROPOSED']);
  });

  it('persists the mined enforcement class', async () => {
    const decisions = new FakeDecisionRepo();
    await storeMinedDecisions({
      decisions: decisions as unknown as DecisionRepository,
      embedder: fakeEmbedder(),
      orgId: ORG,
      repoId: REPO,
      mined: [{ ...mined('no external databases', 0.9), enforcement: 'BLOCKING' }],
    });
    expect(decisions.created[0]!.input.enforcement).toBe('BLOCKING');
  });

  it('drops an exact title duplicate before persisting', async () => {
    const decisions = new FakeDecisionRepo();
    await storeMinedDecisions({
      decisions: decisions as unknown as DecisionRepository,
      embedder: fakeEmbedder(),
      orgId: ORG,
      repoId: REPO,
      mined: [mined('Same Rule', 0.9), mined('same rule', 0.5)],
    });
    expect(decisions.created).toHaveLength(1);
    // The higher-confidence survivor is kept.
    expect(decisions.created[0]!.input.signals?.confidence).toBe(0.9);
  });
});

/** An in-memory {@link MarkdownSource} from a { repo-relative path: content } map. */
function sourceWith(files: Record<string, string>): MarkdownSource {
  return {
    list: async () => Object.keys(files),
    read: async (path) => files[path] ?? null,
  };
}

describe('collectMarkdown', () => {
  const body = (rule: string) => `# Doc\n\n${rule} `.repeat(12);

  it('mines a README only for its rules section, not its prose', async () => {
    // `body()` injects headings, which would close a section — build these by hand.
    const prose = 'Run pnpm install to get started. '.repeat(8);
    const rules = 'No imports of pg, openai, or fs — I/O belongs behind an interface. '.repeat(4);
    const source = sourceWith({
      'README.md': ['# @repo/core', '', prose, '', '## Rules', '', rules].join('\n'),
      'packages/web/README.md': ['# @repo/web', '', prose].join('\n'),
    });

    const docs = await collectMarkdown(source);
    const readme = docs.find((d) => d.path === 'README.md');
    // The rules section is extracted; the surrounding prose is dropped.
    expect(readme?.content).toContain('No imports of pg');
    expect(readme?.content).not.toContain('pnpm install');
    // Never canonical, so a README rule can never auto-accept.
    expect(readme?.authority).toBe('SUPPORTING');
  });

  it('falls back to the whole README when it has no rules section', async () => {
    // A project whose only documentation is a README must still be mineable —
    // skipping it outright would mine nothing at all.
    const prose = 'Run pnpm install to get started. '.repeat(8);
    const source = sourceWith({ 'README.md': ['# @repo/web', '', prose].join('\n') });

    const docs = await collectMarkdown(source);
    expect(docs.map((d) => d.path)).toEqual(['README.md']);
    expect(docs[0]!.content).toContain('pnpm install');
    expect(docs[0]!.authority).toBe('SUPPORTING');
  });

  it('mines rulebook sources and skips changelogs, samples and plans', async () => {
    const source = sourceWith({
      'CLAUDE.md': body('Never import db from api.'),
      'CONTRIBUTING.md': body('Use Protocols over inheritance.'),
      'docs/adr/0001-store.md': body('Do not depend on external databases.'),
      'docs/onboarding.md': body('New services register in the catalog.'),
      'CHANGELOG.md': body('Added pagination to the decisions endpoint.'),
      'migration-plan.md': body('We will rebuild the graph per review.'),
      'examples/workflows/README.md': body('Cache the store between runs.'),
      'packages/core/README.md': body('buildApp assembles Fastify without listening.'),
    });

    const docs = await collectMarkdown(source);
    const paths = docs.map((d) => d.path).sort();
    expect(paths).toEqual([
      'CLAUDE.md',
      'CONTRIBUTING.md',
      'docs/adr/0001-store.md',
      'docs/onboarding.md',
      // Mined via the whole-file fallback (no rules section), never canonical.
      'packages/core/README.md',
    ]);
    expect(docs.find((d) => d.path === 'packages/core/README.md')?.authority).toBe('SUPPORTING');
    // Canonical sources still outrank it, so a cap trims the README first.
    expect(docs[0]!.authority).toBe('CANONICAL');
  });

  it('orders canonical sources ahead of supporting ones so the cap trims prose', async () => {
    const source = sourceWith({
      'docs/a.md': body('Supporting prose a.'),
      'docs/b.md': body('Supporting prose b.'),
      'CLAUDE.md': body('The actual rulebook.'),
    });

    const docs = await collectMarkdown(source, { maxFiles: 1 });
    expect(docs).toHaveLength(1);
    expect(docs[0]!.path).toBe('CLAUDE.md');
    expect(docs[0]!.authority).toBe('CANONICAL');
  });

  it('strips injected tool blocks and drops a doc that is entirely generated', async () => {
    const source = sourceWith({
      'CLAUDE.md': [
        '<!-- gitnexus:start -->',
        'MUST run impact analysis before editing any symbol. '.repeat(6),
        '<!-- gitnexus:end -->',
      ].join('\n'),
      'CONTRIBUTING.md': [
        body('Every enqueue sets an explicit retry policy.'),
        '<!-- gitnexus:start -->',
        'NEVER rename symbols with find-and-replace.',
        '<!-- gitnexus:end -->',
      ].join('\n'),
    });

    const docs = await collectMarkdown(source);
    // The all-boilerplate CLAUDE.md has nothing left to mine.
    expect(docs.map((d) => d.path)).toEqual(['CONTRIBUTING.md']);
    expect(docs[0]!.content).toContain('retry policy');
    expect(docs[0]!.content).not.toContain('find-and-replace');
  });
});

// --- handler state machine -------------------------------------------------

function fakeIndexState(
  over: { runningAlongside?: number; current?: Partial<RepoIndexState> | null } = {},
): IndexStateRepository & {
  updates: Partial<RepoIndexState>[];
  phases: (string | null)[];
} {
  const updates: Partial<RepoIndexState>[] = [];
  const phases: (string | null)[] = [];
  const recordProgress = (progress: RepoIndexState['progress'] | undefined) => {
    if (progress !== undefined) phases.push(progress?.phase ?? null);
  };
  return {
    updates,
    phases,
    ensure: vi.fn(async () => {}),
    get: vi.fn(async () => over.current ?? null),
    reset: vi.fn(async () => {}),
    countIndexing: vi.fn(async () => over.runningAlongside ?? 0),
    update: vi.fn(async (_o: string, _r: string, patch: Partial<RepoIndexState>) => {
      updates.push(patch);
      recordProgress(patch.progress);
    }),
    setProgress: vi.fn(async (_o: string, _r: string, progress: RepoIndexState['progress']) => {
      recordProgress(progress);
    }),
  } as unknown as IndexStateRepository & {
    updates: Partial<RepoIndexState>[];
    phases: (string | null)[];
  };
}

const CLAUDE_MD =
  '# Conventions\n\nAll background work goes through the JobQueue interface, never pg-boss directly. '.repeat(
    3,
  );

/**
 * A `GithubPort` serving one repo over the Git-data API — the indexer's only
 * repo access now that it does not clone. `files` maps repo-relative path to
 * content; blob SHAs are synthesized from the path.
 */
function fakeGithub(files: Record<string, string> = { 'CLAUDE.md': CLAUDE_MD }): GithubPort {
  return {
    getBranchHead: vi.fn(async () => 'abc123'),
    listTree: vi.fn(async () => ({
      entries: Object.keys(files).map((path) => ({ path, sha: `blob-${path}` })),
      truncated: false,
    })),
    readBlob: vi.fn(async ({ sha }: { sha: string }) => files[sha.replace(/^blob-/, '')] ?? ''),
    getPrDiff: vi.fn(),
    listRecentMergedPrs: vi.fn(async () => [
      { number: 7, title: 'Add merge queue', body: 'Route through JobQueue.' },
    ]),
    getMergedPr: vi.fn(async () => ({
      number: 7,
      title: 'Add merge queue',
      body: 'Route through JobQueue.',
      comments: [],
      diffSummary: 'apps/worker/x.ts +9 -1',
    })),
    startCheckRun: vi.fn(),
    updateCheckRun: vi.fn(),
    postFinding: vi.fn(),
    completeCheckRun: vi.fn(),
  } as unknown as GithubPort;
}

const JOB_DATA = {
  orgId: ORG,
  repoId: REPO,
  installationId: 5,
  fullName: 'acme/widgets',
  defaultBranch: 'main',
  prMiningLimit: 10,
};

describe('makeIndexRepoHandler', () => {
  it('walks INDEXING → READY, mines markdown + PRs, and stores decisions', async () => {
    const indexState = fakeIndexState();
    const decisions = new FakeDecisionRepo();
    const github = fakeGithub();

    await makeIndexRepoHandler({
      indexState,
      decisions: decisions as unknown as DecisionRepository,
      getModel: getModelReturning({
        decisions: [
          {
            title: 'JobQueue for background work',
            rationale: 'r',
            enforcement: 'BLOCKING',
            confidence: 0.9,
          },
        ],
      }),
      embedder: fakeEmbedder(),
      github,
      loadMiningPrompts: vi.fn(async () => ({ markdown: 'MD', pr: 'PR' })),
    })({ id: 'idx-1', data: JOB_DATA });

    // Read the repo over the API — the default branch resolved to a commit, then
    // that commit's tree listed. No clone anywhere in this path.
    expect(github.getBranchHead).toHaveBeenCalledWith({
      installationId: 5,
      fullName: 'acme/widgets',
      branch: 'main',
    });
    expect(github.listTree).toHaveBeenCalledWith({
      installationId: 5,
      fullName: 'acme/widgets',
      commitSha: 'abc123',
    });
    // The job's PR budget drives how many recent merged PRs we ask GitHub for.
    expect(github.listRecentMergedPrs).toHaveBeenCalledWith({
      installationId: 5,
      fullName: 'acme/widgets',
      limit: 10,
    });
    // The list's title/body ride along, so the PR itself isn't fetched again.
    expect(github.getMergedPr).toHaveBeenCalledWith({
      installationId: 5,
      fullName: 'acme/widgets',
      prNumber: 7,
      summary: { number: 7, title: 'Add merge queue', body: 'Route through JobQueue.' },
    });
    // Transitioned INDEXING then READY (dedupe collapses the two identical mined titles).
    const statuses = indexState.updates.map((u) => u.status);
    expect(statuses).toContain('INDEXING');
    expect(statuses[statuses.length - 1]).toBe('READY');
    expect(decisions.created.length).toBeGreaterThanOrEqual(1);
    // The resolved head is what the index records, exactly as the clone's did.
    expect(indexState.updates[indexState.updates.length - 1]!.lastIndexedSha).toBe('abc123');

    // Reported every phase, in order, then cleared progress on READY. (Mining
    // phases tick per item, so collapse consecutive duplicates first.)
    const distinctPhases = indexState.phases.filter((p, i) => p !== indexState.phases[i - 1]);
    expect(distinctPhases).toEqual([
      'resolving',
      'scanning_docs',
      'mining_docs',
      'mining_prs',
      'deduping',
      'finalizing',
      null,
    ]);
  });

  it('detects services from the repo and persists the manifest', async () => {
    // One workspace unit and no mineable docs/PRs, so the only model call that
    // matters is service detection. Served over the same Git-data source the
    // mining uses — no checkout.
    const manifest = [
      { key: 'backend', label: 'Backend API', description: '', globs: ['apps/api/**'] },
    ];
    const updateServices = vi.fn(async () => ({}) as never);
    const github = fakeGithub({
      'apps/api/package.json': JSON.stringify({
        name: '@repo/api',
        dependencies: { fastify: '^5' },
      }),
    });
    github.listRecentMergedPrs = vi.fn(async () => []);

    await makeIndexRepoHandler({
      indexState: fakeIndexState(),
      decisions: new FakeDecisionRepo() as unknown as DecisionRepository,
      getModel: getModelReturning({ services: manifest }),
      embedder: fakeEmbedder(),
      github,
      loadMiningPrompts: vi.fn(async () => ({ markdown: 'MD', pr: 'PR', judge: 'J' })),
      repos: {
        findById: vi.fn(async () => ({ id: REPO, orgId: ORG, enabled: true })),
        updateServices,
      } as never,
      loadServiceDetectionPrompt: vi.fn(async () => 'DETECT'),
    })({ id: 'idx-svc', data: JOB_DATA });

    expect(updateServices).toHaveBeenCalledWith(ORG, REPO, manifest);
    // The tree is listed once and shared by mining and detection.
    expect(github.listTree).toHaveBeenCalledTimes(1);
  });

  it('marks the repo FAILED and rethrows when the repo read throws', async () => {
    const indexState = fakeIndexState();
    const github = fakeGithub();
    github.listTree = vi.fn(async () => {
      throw new Error('tree boom');
    });

    await expect(
      makeIndexRepoHandler({
        indexState,
        decisions: new FakeDecisionRepo() as unknown as DecisionRepository,
        getModel: getModelReturning({ decisions: [] }),
        embedder: fakeEmbedder(),
        github,
        loadMiningPrompts: vi.fn(async () => ({ markdown: 'MD', pr: 'PR' })),
      })({ id: 'idx-2', data: JOB_DATA }),
    ).rejects.toThrow('tree boom');

    expect(indexState.updates.map((u) => u.status)).toContain('FAILED');
  });

  it('marks the repo FAILED when the default branch cannot be resolved', async () => {
    // Previously the clone sat *outside* the try/catch, so a failure to acquire
    // the repo left the state stuck at INDEXING. Resolving the head is inside it.
    const indexState = fakeIndexState();
    const github = fakeGithub();
    github.getBranchHead = vi.fn(async () => {
      throw new Error('no such branch');
    });

    await expect(
      makeIndexRepoHandler({
        indexState,
        decisions: new FakeDecisionRepo() as unknown as DecisionRepository,
        getModel: getModelReturning({ decisions: [] }),
        embedder: fakeEmbedder(),
        github,
        loadMiningPrompts: vi.fn(async () => ({ markdown: 'MD', pr: 'PR' })),
      })({ id: 'idx-3', data: JOB_DATA }),
    ).rejects.toThrow('no such branch');

    expect(indexState.updates.map((u) => u.status)).toContain('FAILED');
  });

  describe('GitHub rate limit', () => {
    /** An Octokit `HttpError` for a spent hourly budget that resets in `inS` seconds. */
    function rateLimited(inS: number) {
      return Object.assign(new Error('API rate limit exceeded for installation ID 172622244.'), {
        name: 'HttpError',
        status: 403,
        response: {
          headers: {
            'x-ratelimit-remaining': '0',
            'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + inS),
          },
        },
      });
    }

    function runWith(data: Record<string, unknown>) {
      const indexState = fakeIndexState();
      const github = fakeGithub();
      github.listRecentMergedPrs = vi.fn(async () => {
        throw rateLimited(1_800);
      });
      const jobs = { enqueue: vi.fn(async () => 'job-2') };
      const run = makeIndexRepoHandler({
        indexState,
        decisions: new FakeDecisionRepo() as unknown as DecisionRepository,
        getModel: getModelReturning({ decisions: [] }),
        embedder: fakeEmbedder(),
        github,
        loadMiningPrompts: vi.fn(async () => ({ markdown: 'MD', pr: 'PR' })),
        jobs,
      })({ id: 'idx-rl', data });
      return { run, indexState, jobs };
    }

    it('re-queues for after the reset instead of failing', async () => {
      const { run, indexState, jobs } = runWith(JOB_DATA);
      await run; // resolves: no throw, no pg-boss retry

      expect(jobs.enqueue).toHaveBeenCalledOnce();
      const [name, data, options] = jobs.enqueue.mock.calls[0] as unknown as [
        string,
        Record<string, unknown>,
        { startAfterSeconds: number; singletonKey: string; retryDelaySeconds: number },
      ];
      expect(name).toBe('index-repo');
      expect(data).toMatchObject({ ...JOB_DATA, rateLimitDeferrals: 1 });
      // ~30 min to the reset, plus up to a minute of jitter.
      expect(options.startAfterSeconds).toBeGreaterThanOrEqual(1_800);
      expect(options.startAfterSeconds).toBeLessThanOrEqual(1_800 + 62);
      expect(options.retryDelaySeconds).toBe(60);
      const statuses = indexState.updates.map((u) => u.status);
      expect(statuses[statuses.length - 1]).toBe('PENDING');
      expect(statuses).not.toContain('FAILED');
    });

    /** Run the handler over `github`, with a queue to defer onto. */
    async function indexWith(github: GithubPort) {
      const indexState = fakeIndexState();
      const jobs = { enqueue: vi.fn(async () => 'job-2') };
      const outcome = await makeIndexRepoHandler({
        indexState,
        decisions: new FakeDecisionRepo() as unknown as DecisionRepository,
        getModel: getModelReturning({ decisions: [] }),
        embedder: fakeEmbedder(),
        github,
        loadMiningPrompts: vi.fn(async () => ({ markdown: 'MD', pr: 'PR' })),
        jobs,
      })({ id: 'idx-rl', data: JOB_DATA }).then(
        () => 'resolved',
        (e: unknown) => e,
      );
      return { outcome, indexState, jobs };
    }

    it('defers before spending anything when the budget cannot cover the run', async () => {
      const github = fakeGithub();
      const resetAt = new Date(Date.now() + 1_200_000);
      github.getRateLimit = vi.fn(async () => ({ remaining: 80, limit: 5_000, resetAt }));
      const { outcome, indexState, jobs } = await indexWith(github);

      expect(outcome).toBe('resolved');
      expect(github.listTree).not.toHaveBeenCalled();
      expect(github.getBranchHead).not.toHaveBeenCalled();
      expect(jobs.enqueue).toHaveBeenCalledOnce();
      const options = (
        jobs.enqueue.mock.calls[0] as unknown as [string, unknown, { startAfterSeconds: number }]
      )[2];
      expect(options.startAfterSeconds).toBeGreaterThanOrEqual(1_200);
      expect(indexState.updates.map((u) => u.status)).toEqual(['PENDING']);
    });

    it('runs when the budget covers it, or when no budget ever could', async () => {
      const resetAt = new Date(Date.now() + 1_200_000);
      const plenty = fakeGithub();
      plenty.getRateLimit = vi.fn(async () => ({ remaining: 4_000, limit: 5_000, resetAt }));
      expect((await indexWith(plenty)).jobs.enqueue).not.toHaveBeenCalled();

      // A 10-PR run needs ~364 requests; an installation capped below that would wait forever.
      const tiny = fakeGithub();
      tiny.getRateLimit = vi.fn(async () => ({ remaining: 50, limit: 100, resetAt }));
      expect((await indexWith(tiny)).jobs.enqueue).not.toHaveBeenCalled();

      const unreadable = fakeGithub();
      unreadable.getRateLimit = vi.fn(async () => {
        throw new Error('boom');
      });
      const { indexState } = await indexWith(unreadable);
      expect(indexState.updates.at(-1)?.status).toBe('READY');
    });

    it('defers instead of finishing READY when a doc read hits the limit', async () => {
      const github = fakeGithub();
      github.readBlob = vi.fn(async () => {
        throw rateLimited(900);
      });
      const { outcome, indexState, jobs } = await indexWith(github);
      expect(outcome).toBe('resolved');
      expect(jobs.enqueue).toHaveBeenCalledOnce();
      expect(indexState.updates.map((u) => u.status)).not.toContain('READY');
    });

    it('paints no progress over the PENDING row once deferred', async () => {
      const github = fakeGithub();
      github.listRecentMergedPrs = vi.fn(async () => [
        { number: 1, title: 'Slow', body: '' },
        { number: 2, title: 'Limited', body: '' },
      ]);
      github.getMergedPr = vi.fn(async ({ prNumber }: { prNumber: number }) => {
        if (prNumber === 2) throw rateLimited(900);
        // Still mining when PR #2's failure defers the run.
        await new Promise((r) => setTimeout(r, 30));
        return { number: 1, title: 'Slow', body: '', comments: [], diffSummary: '' };
      }) as GithubPort['getMergedPr'];
      const { indexState } = await indexWith(github);
      await new Promise((r) => setTimeout(r, 80));
      expect(indexState.updates.at(-1)?.status).toBe('PENDING');
      expect(indexState.phases.at(-1)).toBeNull();
    });

    it('fails once it has waited out the limit too many times', async () => {
      const { run, indexState, jobs } = runWith({ ...JOB_DATA, rateLimitDeferrals: 6 });
      await expect(run).rejects.toThrow(/rate limit exceeded/);
      expect(jobs.enqueue).not.toHaveBeenCalled();
      expect(indexState.updates.map((u) => u.status)).toContain('FAILED');
    });

    it('counts waits for the budget apart from mid-run limits, and keeps a waiting review ahead', async () => {
      const resetAt = new Date(Date.now() + 1_200_000);
      const github = fakeGithub();
      github.getRateLimit = vi.fn(async () => ({ remaining: 80, limit: 5_000, resetAt }));
      const jobs = { enqueue: vi.fn(async () => 'job-2') };
      const deps = {
        indexState: fakeIndexState(),
        decisions: new FakeDecisionRepo() as unknown as DecisionRepository,
        getModel: getModelReturning({ decisions: [] }),
        embedder: fakeEmbedder(),
        github,
        loadMiningPrompts: vi.fn(async () => ({ markdown: 'MD', pr: 'PR' })),
        jobs,
      };
      // Six mid-run waits used up: a budget wait still has its own allowance.
      await makeIndexRepoHandler(deps)({
        id: 'idx-b',
        data: { ...JOB_DATA, rateLimitDeferrals: 6, budgetDeferrals: 10, trigger: 'on_demand' },
      });
      const [, data, options] = jobs.enqueue.mock.calls[0] as unknown as [
        string,
        Record<string, unknown>,
        { priority: number },
      ];
      expect(data).toMatchObject({ rateLimitDeferrals: 6, budgetDeferrals: 11 });
      expect(options.priority).toBe(10);

      // At its budget cap it runs anyway instead of waiting a 49th time.
      jobs.enqueue.mockClear();
      await makeIndexRepoHandler(deps)({
        id: 'idx-c',
        data: { ...JOB_DATA, budgetDeferrals: 48 },
      });
      expect(jobs.enqueue).not.toHaveBeenCalled();
      expect(github.listTree).toHaveBeenCalled();
    });
  });

  it('reserves budget for the indexes already running in the workspace', async () => {
    const resetAt = new Date(Date.now() + 1_200_000);
    const run = async (runningAlongside: number) => {
      const github = fakeGithub();
      // A 10-PR run needs ~364 requests with the headroom; 400 covers one, not two.
      github.getRateLimit = vi.fn(async () => ({ remaining: 400, limit: 5_000, resetAt }));
      const jobs = { enqueue: vi.fn(async () => 'job-2') };
      await makeIndexRepoHandler({
        indexState: fakeIndexState({ runningAlongside }),
        decisions: new FakeDecisionRepo() as unknown as DecisionRepository,
        getModel: getModelReturning({ decisions: [] }),
        embedder: fakeEmbedder(),
        github,
        loadMiningPrompts: vi.fn(async () => ({ markdown: 'MD', pr: 'PR' })),
        jobs,
      })({ id: 'idx-r', data: JOB_DATA });
      return jobs.enqueue.mock.calls.length;
    };
    expect(await run(0)).toBe(0); // fits: runs
    expect(await run(1)).toBe(1); // another index is spending the same budget: waits
  });

  it('leaves DISCONNECTED standing when access was removed while it ran', async () => {
    const indexState = fakeIndexState({ current: { status: 'DISCONNECTED' } });
    await makeIndexRepoHandler({
      indexState,
      decisions: new FakeDecisionRepo() as unknown as DecisionRepository,
      getModel: getModelReturning({ decisions: [] }),
      embedder: fakeEmbedder(),
      github: fakeGithub(),
      loadMiningPrompts: vi.fn(async () => ({ markdown: 'MD', pr: 'PR' })),
    })({ id: 'idx-d', data: JOB_DATA });
    expect(indexState.updates.map((u) => u.status)).not.toContain('READY');

    // And a failure caused by the removal neither overwrites it nor retries.
    const failing = fakeGithub();
    failing.listTree = vi.fn(async () => {
      throw new Error('boom');
    });
    const gone = fakeIndexState({ current: { status: 'DISCONNECTED' } });
    await expect(
      makeIndexRepoHandler({
        indexState: gone,
        decisions: new FakeDecisionRepo() as unknown as DecisionRepository,
        getModel: getModelReturning({ decisions: [] }),
        embedder: fakeEmbedder(),
        github: failing,
        loadMiningPrompts: vi.fn(async () => ({ markdown: 'MD', pr: 'PR' })),
      })({ id: 'idx-e', data: JOB_DATA }),
    ).resolves.toBeUndefined();
    expect(gone.updates.map((u) => u.status)).not.toContain('FAILED');
  });

  describe('the repository gate', () => {
    function gated(
      repoOver: Record<string, unknown>,
      current: Partial<RepoIndexState> | null = null,
    ) {
      const indexState = fakeIndexState({ current });
      const github = fakeGithub();
      const run = makeIndexRepoHandler({
        indexState,
        decisions: new FakeDecisionRepo() as unknown as DecisionRepository,
        getModel: getModelReturning({ decisions: [] }),
        embedder: fakeEmbedder(),
        github,
        loadMiningPrompts: vi.fn(async () => ({ markdown: 'MD', pr: 'PR' })),
        repos: {
          findById: vi.fn(async () => ({ id: REPO, orgId: ORG, enabled: true, ...repoOver })),
          updateServices: vi.fn(),
        } as unknown as RepoRepository,
      })({ id: 'idx-g', data: JOB_DATA });
      return { run, indexState, github };
    }

    it('skips a repo that is off', async () => {
      const { run, indexState, github } = gated({ enabled: false });
      await run;
      expect(indexState.updates).toHaveLength(0);
      expect(github.listTree).not.toHaveBeenCalled();
    });

    it('an off, never-indexed repo goes back to "not indexed", not stuck pending', async () => {
      const { run, indexState } = gated(
        { enabled: false },
        { status: 'PENDING', lastIndexedSha: null },
      );
      await run;
      expect(indexState.reset).toHaveBeenCalledWith(ORG, REPO);
      expect(indexState.updates).toHaveLength(0);
    });

    it('an off repo keeps the index it has (READY, not stuck pending)', async () => {
      const { run, indexState, github } = gated(
        { enabled: false },
        { status: 'PENDING', lastIndexedSha: 'abc123' },
      );
      await run;
      expect(indexState.updates).toEqual([{ status: 'READY', error: null, progress: null }]);
      expect(indexState.reset).not.toHaveBeenCalled();
      expect(github.listTree).not.toHaveBeenCalled();
    });
    it('indexes a repo that is on', async () => {
      const { run, indexState } = gated({});
      await run;
      expect(indexState.updates.at(-1)).toMatchObject({ status: 'READY' });
    });
  });

  describe('GitHub access lost', () => {
    function refused(status: number) {
      return Object.assign(new Error('Not Found'), { name: 'HttpError', status });
    }

    async function indexWhenRefused(reachable: boolean) {
      const indexState = fakeIndexState();
      const github = fakeGithub();
      github.getBranchHead = vi.fn(async () => {
        throw refused(404);
      });
      github.canReachRepo = vi.fn(async () => reachable);
      const outcome = await makeIndexRepoHandler({
        indexState,
        decisions: new FakeDecisionRepo() as unknown as DecisionRepository,
        getModel: getModelReturning({ decisions: [] }),
        embedder: fakeEmbedder(),
        github,
        loadMiningPrompts: vi.fn(async () => ({ markdown: 'MD', pr: 'PR' })),
      })({ id: 'idx-gone', data: JOB_DATA }).then(
        () => 'resolved',
        (e: unknown) => e,
      );
      return { outcome, indexState };
    }

    it('marks the repo disconnected and finishes, instead of retrying a repo it cannot reach', async () => {
      const { outcome, indexState } = await indexWhenRefused(false);
      expect(outcome).toBe('resolved');
      expect(indexState.updates.at(-1)).toMatchObject({ status: 'DISCONNECTED' });
    });

    it('still fails (and retries) when the repo is reachable — a 404 for another reason', async () => {
      const { outcome, indexState } = await indexWhenRefused(true);
      expect(outcome).toBeInstanceOf(Error);
      expect(indexState.updates.at(-1)).toMatchObject({ status: 'FAILED' });
    });
  });
});

describe('estimateIndexTimeoutMs', () => {
  it('keeps the default budget for small mines', () => {
    expect(estimateIndexTimeoutMs(100)).toBe(DEFAULT_JOB_TIMEOUT_MS);
    expect(estimateIndexTimeoutMs(1)).toBe(DEFAULT_JOB_TIMEOUT_MS);
  });

  it('scales past the default for large mines so a 1000-PR run can finish', () => {
    const big = estimateIndexTimeoutMs(1000);
    expect(big).toBeGreaterThan(DEFAULT_JOB_TIMEOUT_MS);
    // Monotonic in the PR count.
    expect(estimateIndexTimeoutMs(1000)).toBeGreaterThan(estimateIndexTimeoutMs(500));
  });
});
