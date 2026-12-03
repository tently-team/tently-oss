import type { JobData, MentionJob, PurgedReview, StoredFinding } from '@repo/core';
import { markLlmKeySource } from '@repo/core';
import type { MentionIntent } from '@repo/reviewer-2';
import { describe, expect, it, vi } from 'vitest';
import { type MentionDeps, makeMentionHandler } from './mention.js';

const JOB: MentionJob = {
  orgId: '11111111-1111-4111-8111-111111111111',
  repoId: '22222222-2222-4222-8222-222222222222',
  installationId: 555,
  fullName: 'acme/widgets',
  prNumber: 42,
  headSha: 'headsha42',
  baseRef: 'main',
  commentId: '9100',
  commenterLogin: 'dev-sam',
  instruction: 'review the migration files',
};

function makeDeps(over: Partial<MentionDeps> = {}) {
  const enqueue = vi.fn(async () => 'job-1');
  const purgeForPr = vi.fn(async (): Promise<PurgedReview[]> => []);
  const postPrComment = vi.fn(async () => ({ githubCommentId: 'c1' }));
  const startCheckRun = vi.fn(async () => ({ checkRunId: 777 }));
  const listByPr = vi.fn(async (): Promise<StoredFinding[]> => []);
  const deps: MentionDeps = {
    getModel: (() => ({}) as never) as MentionDeps['getModel'],
    github: { postPrComment, startCheckRun } as unknown as MentionDeps['github'],
    decisions: {} as MentionDeps['decisions'],
    embedder: {} as MentionDeps['embedder'],
    findings: { listByPr },
    jobs: { enqueue, purgeForPr, purgeForRepo: vi.fn() } as unknown as MentionDeps['jobs'],
    repos: { findById: vi.fn(async () => REPO) } as unknown as MentionDeps['repos'],
    indexState: {
      get: vi.fn(async () => ({ status: 'READY', lastIndexedSha: 'abc' })),
      ensure: vi.fn(async () => ({})),
      update: vi.fn(async () => ({})),
    } as unknown as MentionDeps['indexState'],
    ...over,
  };
  return { deps, enqueue, purgeForPr, postPrComment, listByPr, startCheckRun };
}

const REPO = {
  id: JOB.repoId,
  orgId: JOB.orgId,
  installationId: 555,
  fullName: 'acme/widgets',
  defaultBranch: 'main',
  prMiningLimit: 100,
  enabled: true,
};

/** An index-state fake answering `state` for the repo. */
function indexStateAt(state: { status: string; lastIndexedSha: string | null } | null) {
  return {
    get: vi.fn(async () => (state ? { updatedAt: new Date(), ...state } : null)),
    ensure: vi.fn(async () => ({})),
    update: vi.fn(async () => ({})),
  } as unknown as MentionDeps['indexState'];
}

const runWith = async (
  intent: MentionIntent,
  over: Partial<MentionDeps> = {},
  data: Partial<MentionJob> = {},
) => {
  const built = makeDeps({ classify: async () => intent, ...over });
  const handler = makeMentionHandler(built.deps);
  await handler({ id: 'j', data: { ...JOB, ...data } as JobData });
  return built;
};

describe('makeMentionHandler', () => {
  it('review → supersedes and enqueues a review-pr job with steering (verb stripped)', async () => {
    const { enqueue, purgeForPr, postPrComment } = await runWith('review');
    expect(purgeForPr).toHaveBeenCalledWith(JOB.repoId, 42);
    expect(enqueue).toHaveBeenCalledTimes(1);
    const [queue, payload] = enqueue.mock.calls[0]!;
    expect(queue).toBe('review-pr');
    expect(payload).toMatchObject({
      orgId: JOB.orgId,
      repoId: JOB.repoId,
      prNumber: 42,
      headSha: 'headsha42',
      baseRef: 'main',
      instruction: 'the migration files',
    });
    expect(postPrComment).not.toHaveBeenCalled();
  });

  it('review → opens the check at queue time so every attempt reuses it', async () => {
    const { enqueue, startCheckRun } = await runWith('review');
    expect(startCheckRun).toHaveBeenCalledWith(
      expect.objectContaining({ fullName: 'acme/widgets', headSha: 'headsha42' }),
    );
    expect(enqueue.mock.calls[0]![1]).toMatchObject({ checkRunId: 777 });
  });

  it('review → still enqueues when the check cannot be opened', async () => {
    const { enqueue } = await runWith('review', {
      github: {
        startCheckRun: vi.fn(async () => {
          throw new Error('github down');
        }),
      } as unknown as MentionDeps['github'],
    });
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue.mock.calls[0]![1]).not.toHaveProperty('checkRunId');
  });

  it('review with a bare "review" carries no instruction', async () => {
    const { enqueue } = await runWith('review', {}, { instruction: 'review' });
    expect(enqueue.mock.calls[0]![1]).not.toHaveProperty('instruction');
  });

  it('answer → runs the responder and posts the reply as a PR comment', async () => {
    const respond = vi.fn(async () => ({
      answer: 'Because it violates the UTC decision.',
      decisionsUsed: 2,
    }));
    const { postPrComment, enqueue, listByPr } = await runWith(
      'answer',
      { respond },
      { instruction: 'why did you flag this?' },
    );
    expect(listByPr).toHaveBeenCalledWith(JOB.orgId, JOB.repoId, 42);
    expect(respond).toHaveBeenCalledTimes(1);
    expect(respond.mock.calls[0]![0]).toMatchObject({ question: 'why did you flag this?' });
    expect(postPrComment).toHaveBeenCalledWith({
      installationId: 555,
      fullName: 'acme/widgets',
      prNumber: 42,
      body: 'Because it violates the UTC decision.',
    });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('ignore → does nothing', async () => {
    const { enqueue, postPrComment, purgeForPr } = await runWith('ignore');
    expect(enqueue).not.toHaveBeenCalled();
    expect(postPrComment).not.toHaveBeenCalled();
    expect(purgeForPr).not.toHaveBeenCalled();
  });

  it('takes the mention trace’s spend — the classify and answer calls share one trace', async () => {
    const traceIds = new Set<string>();
    const getModel = vi.fn((_tier: string, attribution?: { traceId?: string }) => {
      if (attribution?.traceId) traceIds.add(attribution.traceId);
      return {} as never;
    }) as unknown as MentionDeps['getModel'];
    const take = vi.fn(() => null);
    await runWith(
      'answer',
      {
        getModel,
        traceUsage: { take },
        respond: vi.fn(async () => ({ answer: 'ok', decisionsUsed: 0 })),
      },
      { instruction: 'why?' },
    );
    expect(traceIds.size).toBe(1);
    expect(take).toHaveBeenCalledWith([...traceIds][0]);
  });

  it('takes the trace even when the mention fails', async () => {
    const take = vi.fn(() => null);
    await expect(
      runWith('answer', {
        traceUsage: { take },
        respond: vi.fn(async () => {
          throw new Error('model down');
        }),
      }),
    ).rejects.toThrow('model down');
    expect(take).toHaveBeenCalledOnce();
  });

  describe('model failures', () => {
    const providerError = (statusCode: number, keySource: 'org' | 'platform') => {
      const err = Object.assign(new Error('Insufficient credits'), {
        name: 'AI_APICallError',
        statusCode,
      });
      markLlmKeySource(err, keySource);
      return err;
    };

    it('answer → a provider outage fails the job so pg-boss retries it (no reply)', async () => {
      const built = makeDeps({
        classify: async () => 'answer',
        respond: vi.fn(async () => {
          throw providerError(402, 'platform');
        }),
      });
      await expect(
        makeMentionHandler(built.deps)({
          id: 'j',
          data: { ...JOB, instruction: 'why?' } as JobData,
        }),
      ).rejects.toThrow('Insufficient credits');
      expect(built.postPrComment).not.toHaveBeenCalled();
    });

    it('a moderation refusal gets a reply, not three retries', async () => {
      const built = makeDeps({
        classify: async () => {
          throw Object.assign(new Error('Your input was flagged by moderation'), {
            name: 'AI_APICallError',
            statusCode: 403,
          });
        },
      });
      await makeMentionHandler(built.deps)({ id: 'j', data: JOB as JobData });
      const body = (built.postPrComment.mock.calls[0] as unknown as [{ body: string }])[0].body;
      expect(body).toBe(
        "Sorry, I couldn't process this mention: the AI provider's moderation declined its content.",
      );
    });

    it('classify → tells the workspace its own key failed, linking settings', async () => {
      const built = makeDeps({
        settingsUrl: 'https://app.tently.dev/settings',
        classify: async () => {
          throw providerError(401, 'org');
        },
      });
      await makeMentionHandler(built.deps)({ id: 'j', data: JOB as JobData });
      const body = (built.postPrComment.mock.calls[0] as unknown as [{ body: string }])[0].body;
      expect(body).toMatch(
        /^Sorry, I couldn't process this mention: this workspace's OpenRouter API key/,
      );
      // Pointed at the workspace, so a member signed into another one lands right.
      expect(body).toMatch(/\(https:\/\/app\.tently\.dev\/settings\?ws=[0-9a-f-]+\)/);
      expect(built.enqueue).not.toHaveBeenCalled();
    });

    it('any other failure still fails the job, with no reply', async () => {
      const built = makeDeps({
        classify: async () => {
          throw new Error('db down');
        },
      });
      await expect(
        makeMentionHandler(built.deps)({ id: 'j', data: JOB as JobData }),
      ).rejects.toThrow('db down');
      expect(built.postPrComment).not.toHaveBeenCalled();
    });
  });
});

describe('makeMentionHandler — answering before the repo is indexed', () => {
  it('indexes the repo on demand, says so once, and re-queues the answer', async () => {
    const respond = vi.fn();
    const indexState = indexStateAt(null);
    const { enqueue, postPrComment } = await runWith('answer', {
      respond: respond as unknown as MentionDeps['respond'],
      indexState,
    });
    expect(respond).not.toHaveBeenCalled();
    expect(indexState.ensure).toHaveBeenCalledWith(JOB.orgId, JOB.repoId);
    const [indexQueue, indexData, indexOptions] = enqueue.mock.calls[0] as unknown as [
      string,
      Record<string, unknown>,
      Record<string, unknown>,
    ];
    expect(indexQueue).toBe('index-repo');
    expect(indexData).toMatchObject({ repoId: JOB.repoId, trigger: 'on_demand' });
    expect(indexOptions).toMatchObject({ priority: 10, singletonKey: `index-repo:${JOB.repoId}` });
    const [mentionQueue, mentionData, mentionOptions] = enqueue.mock.calls[1] as unknown as [
      string,
      Record<string, unknown>,
      { startAfterSeconds: number },
    ];
    expect(mentionQueue).toBe('mention');
    expect(mentionData).toMatchObject({ intent: 'answer', indexWaitSince: expect.any(Number) });
    expect(mentionOptions.startAfterSeconds).toBeGreaterThanOrEqual(60);
    expect(postPrComment).toHaveBeenCalledTimes(1);
    expect(postPrComment.mock.calls[0]![0]).toMatchObject({
      body: expect.stringContaining('Indexing this repository first'),
    });
  });

  it('a re-queued answer skips classification, waits quietly while indexing, then answers', async () => {
    const classify = vi.fn();
    const waiting = await runWith(
      'answer',
      {
        classify: classify as unknown as MentionDeps['classify'],
        indexState: indexStateAt({ status: 'INDEXING', lastIndexedSha: null }),
      },
      { intent: 'answer', indexWaitSince: Date.now() - 60_000 },
    );
    expect(classify).not.toHaveBeenCalled();
    expect(waiting.postPrComment).not.toHaveBeenCalled();
    // Already indexing: no second index, just the re-queued mention.
    expect(waiting.enqueue.mock.calls.map((c) => (c as unknown[])[0])).toEqual(['mention']);

    const respond = vi.fn(async () => ({ answer: 'here you go', decisionsUsed: 2 }));
    const ready = await runWith(
      'answer',
      {
        classify: classify as unknown as MentionDeps['classify'],
        respond: respond as unknown as MentionDeps['respond'],
      },
      { intent: 'answer', indexWaitSince: Date.now() - 120_000 },
    );
    expect(classify).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledTimes(1);
    expect(ready.postPrComment.mock.calls[0]![0]).toMatchObject({ body: 'here you go' });
  });

  it('gives up with a reply when the index failed or took too long', async () => {
    const failed = await runWith(
      'answer',
      { indexState: indexStateAt({ status: 'FAILED', lastIndexedSha: null }) },
      { intent: 'answer', indexWaitSince: Date.now() - 60_000 },
    );
    expect(failed.enqueue).not.toHaveBeenCalled();
    expect(failed.postPrComment.mock.calls[0]![0]).toMatchObject({
      body: expect.stringContaining("didn't finish"),
    });

    const slow = await runWith(
      'answer',
      { indexState: indexStateAt({ status: 'INDEXING', lastIndexedSha: null }) },
      { intent: 'answer', indexWaitSince: Date.now() - 46 * 60_000 },
    );
    expect(slow.enqueue).not.toHaveBeenCalled();
  });

  it('tells a disconnected repo why it cannot answer, and indexes nothing', async () => {
    const { enqueue, postPrComment } = await runWith('answer', {
      indexState: indexStateAt({ status: 'DISCONNECTED', lastIndexedSha: 'abc' }),
    });
    expect(enqueue).not.toHaveBeenCalled();
    expect(postPrComment.mock.calls[0]![0]).toMatchObject({
      body: expect.stringContaining('no longer has access'),
    });
  });
});

describe('makeMentionHandler — review fixes', () => {
  it('answers from the existing decisions while the repo is re-indexed, starting nothing', async () => {
    const respond = vi.fn(async () => ({ answer: 'from the store', decisionsUsed: 1 }));
    for (const status of ['INDEXING', 'PENDING', 'FAILED']) {
      const indexState = indexStateAt({ status, lastIndexedSha: 'abc' });
      const { enqueue, postPrComment } = await runWith('answer', {
        respond: respond as unknown as MentionDeps['respond'],
        indexState,
      });
      expect(enqueue).not.toHaveBeenCalled();
      expect(indexState.ensure).not.toHaveBeenCalled();
      expect(postPrComment.mock.calls[0]![0]).toMatchObject({ body: 'from the store' });
    }
  });

  it('does not re-run an index that failed within the hour, and says so', async () => {
    const { enqueue, postPrComment } = await runWith('answer', {
      indexState: indexStateAt({ status: 'FAILED', lastIndexedSha: null }),
    });
    expect(enqueue).not.toHaveBeenCalled();
    expect(postPrComment.mock.calls[0]![0]).toMatchObject({
      body: expect.stringContaining('failed a little while ago'),
    });
  });

  it('replies when the repo has no installation to index it with', async () => {
    const { enqueue, postPrComment } = await runWith('answer', {
      indexState: indexStateAt(null),
      repos: {
        findById: vi.fn(async () => ({ ...REPO, installationId: null })),
      } as unknown as MentionDeps['repos'],
    });
    expect(enqueue).not.toHaveBeenCalled();
    expect(postPrComment.mock.calls[0]![0]).toMatchObject({
      body: expect.stringContaining("isn't connected"),
    });
  });

  it('a review request closes the check of the queued review it replaces', async () => {
    const completeCheckRun = vi.fn(async () => {});
    const purgeForPr = vi.fn(
      async (): Promise<PurgedReview[]> => [
        { installationId: 555, fullName: 'acme/widgets', checkRunId: 41 },
        { installationId: 555, fullName: 'acme/widgets', checkRunId: null },
      ],
    );
    const built = makeDeps({
      classify: async () => 'review',
      github: {
        startCheckRun: vi.fn(async () => ({ checkRunId: 777 })),
        completeCheckRun,
      } as unknown as MentionDeps['github'],
    });
    (built.deps.jobs as unknown as { purgeForPr: typeof purgeForPr }).purgeForPr = purgeForPr;
    await makeMentionHandler(built.deps)({ id: 'j', data: JOB as JobData });
    expect(completeCheckRun).toHaveBeenCalledTimes(1);
    expect(completeCheckRun).toHaveBeenCalledWith(
      expect.objectContaining({ checkRunId: 41, conclusion: 'neutral' }),
    );
  });
});

describe('makeMentionHandler — the repository gate', () => {
  it('an off repo gets a reply saying so, and nothing runs — not even the classifier', async () => {
    const respond = vi.fn();
    const classify = vi.fn(async () => 'answer' as const);
    const { enqueue, postPrComment } = await runWith('answer', {
      respond: respond as unknown as MentionDeps['respond'],
      classify,
      repos: {
        findById: vi.fn(async () => ({ ...REPO, enabled: false })),
      } as unknown as MentionDeps['repos'],
    });
    expect(classify).not.toHaveBeenCalled();
    expect(respond).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(postPrComment.mock.calls[0]![0]).toMatchObject({
      body: expect.stringContaining('turned off'),
    });
  });

  it('a repo only added (never indexed) says it isn’t set up yet: an owner indexes it', async () => {
    const { postPrComment } = await runWith('answer', {
      repos: {
        findById: vi.fn(async () => ({ ...REPO, enabled: false })),
      } as unknown as MentionDeps['repos'],
      indexState: indexStateAt(null),
    });
    expect(postPrComment.mock.calls[0]![0]).toMatchObject({
      body: expect.stringContaining("isn't set up on this repository yet"),
    });
  });
});
