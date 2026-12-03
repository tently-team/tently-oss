import type {
  CreateDecisionArgs,
  Decision,
  DecisionRepository,
  Embedder,
  Repo,
  RepoRepository,
} from '@repo/core';
import type { GetModel } from '@repo/llm';
import type { LanguageModel } from 'ai';
import { describe, expect, it, vi } from 'vitest';
import type { GithubPort } from '../github/port.js';
import { type ExtractDecisionsDeps, makeExtractDecisionsHandler } from './extract-decisions.js';

const ZERO_USAGE = {
  inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 0, reasoning: 0 },
  totalTokens: 0,
};

/** A `getModel` whose `generateObject` call returns `object` (as JSON text). */
function getModelReturning(object: unknown): { getModel: GetModel; calls: () => number } {
  let calls = 0;
  const model = {
    specificationVersion: 'v4',
    provider: 'mock',
    modelId: 'mock',
    supportedUrls: {},
    async doGenerate() {
      calls += 1;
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
  return { getModel: () => model as unknown as LanguageModel, calls: () => calls };
}

const ORG = '11111111-1111-1111-1111-111111111111';
const REPO = '22222222-2222-2222-2222-222222222222';

const JOB = {
  orgId: ORG,
  repoId: REPO,
  installationId: 42,
  fullName: 'acme/widgets',
  prNumber: 12,
  mergeCommitSha: 'cafebabecafebabecafebabecafebabecafebabe',
};

class FakeDecisionRepo {
  created: CreateDecisionArgs[] = [];
  async create(args: CreateDecisionArgs): Promise<Decision> {
    this.created.push(args);
    return { id: `d-${this.created.length}` } as unknown as Decision;
  }
  // Empty store: the semantic-dedupe step in storeMinedDecisions queries this.
  async search() {
    return [];
  }
}

/** Index-state fake: READY (with an index) by default; `null` = never indexed. */
function fakeIndexState(
  state: { status: string; lastIndexedSha: string | null } | null = {
    status: 'READY',
    lastIndexedSha: 'abc',
  },
) {
  return { get: vi.fn(async () => state) } as unknown as ExtractDecisionsDeps['indexState'];
}

/** Repo-existence gate fake: connected by default, `null` = disconnected. */
function fakeRepos(repo: Partial<Repo> | null = { id: REPO, enabled: true }): RepoRepository {
  return { findById: vi.fn(async () => repo as Repo | null) } as unknown as RepoRepository;
}

const embedder: Embedder = {
  dimension: 3,
  // Zero vectors never trigger semantic dedupe (see `cosine`), keeping this
  // handler test focused on mining, not dedupe.
  embed: vi.fn(async ({ texts }) => ({
    embeddings: texts.map(() => [0, 0, 0]),
    model: 'fake',
    inputTokens: 0,
    costUsd: 0,
  })),
};

describe('extract-decisions handler', () => {
  it('mines a merged PR and stores a PROPOSED decision anchored to the merge commit', async () => {
    const decisions = new FakeDecisionRepo();
    const { getModel } = getModelReturning({
      decisions: [
        {
          title: 'enqueue via JobQueue',
          rationale: 'r',
          kind: 'PROCESS',
          enforcement: 'BLOCKING',
        },
      ],
    });
    const github: GithubPort = {
      getPrDiff: vi.fn(),
      listRecentMergedPrs: vi.fn(),
      getMergedPr: vi.fn(async () => ({
        number: 12,
        title: 'Route work through JobQueue',
        body: 'Never touch pg-boss directly.',
        comments: [],
        diffSummary: 'apps/worker/x.ts +10 -2',
      })),
      startCheckRun: vi.fn(),
      updateCheckRun: vi.fn(),
      postFinding: vi.fn(),
      completeCheckRun: vi.fn(),
    };

    const deps: ExtractDecisionsDeps = {
      repos: fakeRepos(),
      indexState: fakeIndexState(),
      decisions: decisions as unknown as DecisionRepository,
      getModel,
      embedder,
      github,
      loadMiningPrompts: vi.fn(async () => ({ markdown: 'MD', pr: 'PR' })),
    };

    await makeExtractDecisionsHandler(deps)({ id: 'ex-1', data: JOB });

    expect(github.getMergedPr).toHaveBeenCalledWith({
      installationId: 42,
      fullName: 'acme/widgets',
      prNumber: 12,
    });
    expect(decisions.created).toHaveLength(1);
    const input = decisions.created[0]!.input;
    expect(input.tier).toBe('PROPOSED');
    expect(input.provenance?.[0]).toMatchObject({
      kind: 'PR',
      ref: `https://github.com/acme/widgets/commit/${JOB.mergeCommitSha}`,
    });
  });

  it('completes without mining when the repo was disconnected (no retry, no LLM calls)', async () => {
    const decisions = new FakeDecisionRepo();
    const { getModel, calls } = getModelReturning({ decisions: [] });
    const github: GithubPort = {
      getPrDiff: vi.fn(),
      listRecentMergedPrs: vi.fn(),
      getMergedPr: vi.fn(),
      startCheckRun: vi.fn(),
      updateCheckRun: vi.fn(),
      postFinding: vi.fn(),
      completeCheckRun: vi.fn(),
    };
    const deps: ExtractDecisionsDeps = {
      repos: fakeRepos(null),
      indexState: fakeIndexState(),
      decisions: decisions as unknown as DecisionRepository,
      getModel,
      embedder,
      github,
      loadMiningPrompts: vi.fn(async () => ({ markdown: 'MD', pr: 'PR' })),
    };

    // Resolves (job completes) instead of throwing — retrying can never succeed.
    await makeExtractDecisionsHandler(deps)({ id: 'ex-2', data: JOB });

    expect(github.getMergedPr).not.toHaveBeenCalled();
    expect(calls()).toBe(0);
    expect(decisions.created).toHaveLength(0);
  });

  it('skips mining a repo that was never indexed, and mines one being re-indexed', async () => {
    const run = async (state: Parameters<typeof fakeIndexState>[0]) => {
      const decisions = new FakeDecisionRepo();
      const { getModel, calls } = getModelReturning({ decisions: [] });
      const github = {
        getMergedPr: vi.fn(async () => ({
          number: 12,
          title: 't',
          body: '',
          comments: [],
          diffSummary: '',
        })),
      } as unknown as GithubPort;
      await makeExtractDecisionsHandler({
        repos: fakeRepos(),
        indexState: fakeIndexState(state),
        decisions: decisions as unknown as DecisionRepository,
        getModel,
        embedder,
        github,
        loadMiningPrompts: vi.fn(async () => ({ markdown: 'MD', pr: 'PR' })),
      })({ id: 'ex-3', data: JOB });
      return { fetched: vi.mocked(github.getMergedPr).mock.calls.length, calls: calls() };
    };

    for (const state of [
      null,
      { status: 'PENDING', lastIndexedSha: null },
      { status: 'FAILED', lastIndexedSha: null },
    ]) {
      expect(await run(state)).toEqual({ fetched: 0, calls: 0 });
    }
    // Indexed once and now re-indexing: its store exists, so the merge is mined.
    expect((await run({ status: 'INDEXING', lastIndexedSha: 'abc' })).fetched).toBe(1);
  });

  it('mines nothing on a repo that is off', async () => {
    {
      const github = { getMergedPr: vi.fn() } as unknown as GithubPort;
      const { getModel, calls } = getModelReturning({ decisions: [] });
      await makeExtractDecisionsHandler({
        repos: fakeRepos({ id: REPO, enabled: false }),
        indexState: fakeIndexState(),
        decisions: new FakeDecisionRepo() as unknown as DecisionRepository,
        getModel,
        embedder,
        github,
        loadMiningPrompts: vi.fn(async () => ({ markdown: 'MD', pr: 'PR' })),
      })({ id: 'ex-g', data: JOB });
      expect(github.getMergedPr).not.toHaveBeenCalled();
      expect(calls()).toBe(0);
    }
  });
});
