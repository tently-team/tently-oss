import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  type CreateDecisionInput,
  FINDINGS_BULK_MAX,
  createDecision,
  createDecisionsBatch,
  getLlmKey,
  githubLoginUrl,
  importDecisions,
  setFindingsStateApi,
  setLlmKey,
  setReposEnabled,
  toFinding,
  toRepo,
} from './api';

const names = new Map([['repo-1', 'web-platform']]);

/** A full wire decision (ApiDecision shape: string dates, no `repo`). */
function wireDecision(overrides: Record<string, unknown> = {}) {
  return {
    id: 'd-1',
    orgId: 'org-1',
    repoId: 'repo-1',
    title: 'api/ must not import db/ directly',
    rationale: 'boundary',
    tier: 'EXPLICIT',
    status: 'ACTIVE',
    enforcement: 'BLOCKING',
    scope: { includePaths: ['apps/api/**'], excludePaths: [], modules: [] },
    exemplars: [],
    provenance: [],
    signals: { confidence: 0.9, reinforcement: 0, halfLifeDays: 0, acceptRate: null },
    version: 1,
    supersedesId: null,
    supersededById: null,
    createdAt: '2026-07-01T00:00:00.000Z',
    updatedAt: '2026-07-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('toRepo', () => {
  it('flattens the nested index state and derives the short name', () => {
    const repo = toRepo({
      id: 'repo-1',
      fullName: 'acme-inc/web-platform',
      defaultBranch: 'main',
      prMiningLimit: 250,
      reviewBranchMode: 'custom',
      reviewBranchPatterns: ['release/*'],
      reviewTriggerMode: 'on_open_and_commit',
      reviewCheckMode: 'advisory',
      reviewDependencyPrs: false,
      services: [{ key: 'backend', label: 'Backend', description: '', globs: ['apps/api/**'] }],
      indexState: {
        status: 'READY',
        lastIndexedSha: 'abc1234',
        prMiningCursor: 42,
        progress: null,
        updatedAt: '2026-07-01T00:00:00.000Z',
      },
    });
    expect(repo).toMatchObject({
      id: 'repo-1',
      name: 'web-platform',
      fullName: 'acme-inc/web-platform',
      indexState: 'READY',
      lastIndexedSha: 'abc1234',
      prMiningLimit: 250,
      reviewBranchMode: 'custom',
      reviewBranchPatterns: ['release/*'],
      reviewTriggerMode: 'on_open_and_commit',
      reviewCheckMode: 'advisory',
      reviewDependencyPrs: false,
      services: [{ key: 'backend', label: 'Backend', description: '', globs: ['apps/api/**'] }],
    });
  });

  it('reads a missing index state as never indexed, not as queued', () => {
    const repo = toRepo({
      id: 'repo-1',
      fullName: 'acme-inc/web-platform',
      defaultBranch: 'main',
      prMiningLimit: 100,
      reviewBranchMode: 'default_only',
      reviewBranchPatterns: [],
      reviewTriggerMode: 'on_open_and_commit',
      reviewCheckMode: 'advisory',
      reviewDependencyPrs: false,
      services: [],
      indexState: null,
    });
    expect(repo.indexState).toBe('NOT_INDEXED');
    expect(repo.lastIndexedSha).toBeUndefined();
  });
});

describe('toFinding', () => {
  const wire = {
    id: 'f-1',
    orgId: 'org-1',
    repoId: 'repo-1',
    prNumber: 12,
    commitSha: 'deadbee',
    githubCommentId: null,
    state: 'POSTED' as const,
    category: 'REGRESSION' as const,
    severity: 'HIGH' as const,
    confidence: 0.9,
    title: 'Missed caller',
    body: 'body',
    location: { path: 'src/a.ts', line: 3 },
    impactedSymbolUids: [],
    feedback: null,
    author: null,
    prTitle: null,
    createdAt: '2026-07-01T00:00:00.000Z',
    updatedAt: '2026-07-01T00:00:00.000Z',
  };

  it('keeps repoId and resolves the repo short name', () => {
    const finding = toFinding(wire, names);
    expect(finding.repoId).toBe('repo-1');
    expect(finding.repo).toBe('web-platform');
  });

  it('falls back to the PR number when the title is missing', () => {
    expect(toFinding(wire, names).prTitle).toBe('#12');
    expect(toFinding({ ...wire, prTitle: 'Fix the thing' }, names).prTitle).toBe('Fix the thing');
  });

  it('labels unknown repos rather than crashing', () => {
    expect(toFinding({ ...wire, repoId: 'gone' }, names).repo).toBe('unknown');
  });
});

describe('createDecision', () => {
  afterEach(() => vi.restoreAllMocks());

  it('POSTs JSON with repoId + input and maps the wire decision', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify(wireDecision()), { status: 201, headers: {} }),
      );
    vi.stubGlobal('fetch', fetchMock);

    const input: CreateDecisionInput = {
      title: 'api/ must not import db/ directly',
      rationale: 'boundary',
      tier: 'EXPLICIT',
      enforcement: 'BLOCKING',
      scope: { includePaths: ['apps/api/**'], excludePaths: [], modules: [] },
      exemplars: [],
      provenance: [],
      signals: { confidence: 0.9 },
    };
    const decision = await createDecision(names, 'repo-1', input);

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toContain('/v1/decisions');
    expect(init.method).toBe('POST');
    expect(new Headers(init.headers).get('content-type')).toBe('application/json');
    expect(JSON.parse(init.body)).toMatchObject({ repoId: 'repo-1', title: input.title });
    // Adapter attaches the repo short name.
    expect(decision.repo).toBe('web-platform');
  });
});

describe('createDecisionsBatch', () => {
  afterEach(() => vi.restoreAllMocks());

  it('returns what was created and what the server deduped away', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          decisions: [
            {
              id: 'd1',
              orgId: 'o',
              repoId: 'r1',
              title: 'Rule two',
              rationale: '',
              tier: 'MANUAL',
              status: 'ACTIVE',
              enforcement: 'ADVISORY',
              scope: { includePaths: [], excludePaths: [], modules: [] },
              exemplars: [],
              provenance: [],
              signals: {},
              version: 1,
              createdAt: '2026-01-01T00:00:00.000Z',
              updatedAt: '2026-01-01T00:00:00.000Z',
            },
          ],
          skipped: [
            {
              index: 0,
              title: 'Rule one',
              duplicateOf: { id: 'x', title: 'Rule one', similarity: 1 },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const out = await createDecisionsBatch(new Map([['r1', 'web']]), 'r1', []);
    expect(out.created.map((d) => d.title)).toEqual(['Rule two']);
    expect(out.skipped).toHaveLength(1);
    expect(out.skipped[0]!.duplicateOf?.id).toBe('x');
  });

  it('tolerates a server that omits `skipped`', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ decisions: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      ),
    );
    const out = await createDecisionsBatch(new Map(), 'r1', []);
    expect(out.skipped).toEqual([]);
  });
});

describe('importDecisions', () => {
  afterEach(() => vi.restoreAllMocks());

  it('uploads FormData without a client-set content-type and returns candidates', async () => {
    const candidate = {
      decision: { title: 'A rule', enforcement: 'ADVISORY' },
      sourceQuote: 'A rule must hold.',
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ decisions: [candidate] }), { status: 200, headers: {} }),
      );
    vi.stubGlobal('fetch', fetchMock);

    const file = new File(['# spec'], 'spec.md', { type: 'text/markdown' });
    const out = await importDecisions('repo-1', file);

    const [, init] = fetchMock.mock.calls[0]!;
    expect(init.method).toBe('POST');
    expect(init.body).toBeInstanceOf(FormData);
    // The browser must set the multipart boundary — we must NOT force JSON.
    expect(new Headers(init.headers).get('content-type')).toBeNull();
    expect(out).toEqual([candidate]);
    expect(out[0]!.sourceQuote).toBe('A rule must hold.');
  });
});

describe('llm key (BYOK) client', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const reply = (status: number, body: unknown) =>
    vi.fn(async () => new Response(JSON.stringify(body), { status }));

  it('returns the status from GET /v1/workspaces/active/llm-key', async () => {
    const status = { configured: true, provider: 'openrouter', lastFour: 'abcd', updatedAt: null };
    const fetchMock = reply(200, status);
    vi.stubGlobal('fetch', fetchMock);
    expect(await getLlmKey()).toEqual(status);
    expect(String((fetchMock.mock.calls[0] as unknown[])[0])).toMatch(
      /\/v1\/workspaces\/active\/llm-key$/,
    );
  });

  it('maps a 503 (BYOK disabled on the server) to null', async () => {
    vi.stubGlobal('fetch', reply(503, { error: 'BYOK is not configured on this server.' }));
    expect(await getLlmKey()).toBeNull();
  });

  it('surfaces the server error when a key is rejected', async () => {
    vi.stubGlobal('fetch', reply(400, { error: 'OpenRouter rejected this API key.' }));
    await expect(setLlmKey('sk-or-v1-bad')).rejects.toThrow('OpenRouter rejected this API key.');
  });
});

describe('setReposEnabled', () => {
  afterEach(() => vi.restoreAllMocks());

  it('sends a selection past the API’s 1000 ids in batches, in order', async () => {
    const ids = Array.from({ length: 2500 }, (_, i) => `r-${i}`);
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { repoIds: string[] };
      return new Response(
        JSON.stringify({
          results: body.repoIds.map((id) => ({ id, enabled: true, indexing: false })),
        }),
        { status: 200 },
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const out = await setReposEnabled(ids, true);
    const bodies = fetchMock.mock.calls.map(
      ([, init]) => JSON.parse(String(init.body)) as Record<string, unknown>,
    );
    expect(bodies.map((b) => (b.repoIds as string[]).length)).toEqual([1000, 1000, 500]);
    // Nothing else to confirm: the body is just the ids and the switch.
    expect(Object.keys(bodies[0] ?? {}).sort()).toEqual(['enabled', 'repoIds']);
    expect(out).toEqual({ results: expect.any(Array) });
    expect(out.results).toHaveLength(2500);
  });
});

describe('githubLoginUrl', () => {
  it('carries only the in-app `next` path', () => {
    const url = new URL(githubLoginUrl('/repos'));
    expect(url.pathname).toBe('/v1/auth/github');
    expect([...url.searchParams.entries()]).toEqual([['next', '/repos']]);
    expect(new URL(githubLoginUrl()).search).toBe('');
  });
});

describe('failed request messages', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const reply = (status: number, body: string) => vi.fn(async () => new Response(body, { status }));

  it("prefers the global handler's `message` over its status name", async () => {
    vi.stubGlobal(
      'fetch',
      reply(
        500,
        JSON.stringify({
          error: 'Internal Server Error',
          message: 'An unexpected error occurred.',
        }),
      ),
    );
    await expect(getLlmKey()).rejects.toThrow('An unexpected error occurred.');
  });

  it('falls back to copy for an empty or non-JSON error body', async () => {
    vi.stubGlobal('fetch', reply(502, '<html>Bad gateway</html>'));
    await expect(getLlmKey()).rejects.toThrow(
      'Something went wrong on our side. Try again in a moment.',
    );
  });

  it('turns a network failure into copy, as a retryable status-0 ApiError', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch');
      }),
    );
    const err = await getLlmKey().catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(0);
    expect(err.message).toBe("Couldn't reach Tently. Check your connection and try again.");
  });
});

describe('setFindingsStateApi', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('sends a large selection in calls the API accepts, and adds up what changed', async () => {
    const bodies: Array<{ ids: string[]; state: string }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as { ids: string[]; state: string };
        bodies.push(body);
        return new Response(JSON.stringify({ updated: body.ids.length }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }),
    );
    const ids = Array.from({ length: 250 }, (_, i) => `f${i}`);
    expect(await setFindingsStateApi(ids, 'RESOLVED')).toBe(250);
    expect(bodies.map((b) => b.ids.length)).toEqual([FINDINGS_BULK_MAX, 50]);
    expect(bodies.every((b) => b.state === 'RESOLVED')).toBe(true);
  });
});
