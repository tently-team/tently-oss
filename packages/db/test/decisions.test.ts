import { randomUUID } from 'node:crypto';
import { normalizeTitle } from '@repo/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type DbClient, createClient } from '../src/client.js';
/**
 * Decision store integration test — create + hybrid search against a real
 * Postgres (Docker locally, service container in CI) with pgvector and the
 * migrations applied. Gated: run via `pnpm --filter @repo/db test:integration`,
 * never in the default unit lane.
 *
 * It proves that (1) a created decision round-trips through the row→Decision
 * mapping, (2) hybrid search intersects vector similarity, scope-glob match, and
 * status, and (3) supersede preserves lineage. Rows are marker-scoped so a
 * previous run's leftovers don't interfere and cleanup is exact.
 */
import { EMBEDDING_DIM } from '../src/embedding.js';
import { PgDecisionRepository } from '../src/repositories/decision-repository.js';
import { PgOrgRepository } from '../src/repositories/org-repository.js';
import { PgRepoRepository } from '../src/repositories/repo-repository.js';

let client: DbClient;
let orgRepo: PgOrgRepository;
let decisionRepo: PgDecisionRepository;

const marker = `dec-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
let orgId: string;
let repoId: string;
// A second repo in the same org, and a foreign org, for the org-wide search test.
let repoId2: string;
let repoId3: string;
let repoId4: string;
let foreignOrgId: string;
let foreignRepoId: string;

/** A unit-length-ish embedding: 1 at `hot`, small noise elsewhere. */
function embedding(hot: number): number[] {
  const v = new Array<number>(EMBEDDING_DIM).fill(0);
  v[hot % EMBEDDING_DIM] = 1;
  return v;
}

beforeAll(async () => {
  client = createClient();
  orgRepo = new PgOrgRepository(client);
  const repoRepo = new PgRepoRepository(client);
  decisionRepo = new PgDecisionRepository(client);

  const org = await orgRepo.create({ name: `${marker}-org`, githubLogin: marker });
  orgId = org.id;
  const repo = await repoRepo.create({
    orgId,
    githubRepoId: Math.floor(Math.random() * 1e9),
    fullName: `${marker}/repo`,
    defaultBranch: 'main',
  });
  repoId = repo.id;
  const repo2 = await repoRepo.create({
    orgId,
    githubRepoId: Math.floor(Math.random() * 1e9),
    fullName: `${marker}/repo2`,
    defaultBranch: 'main',
  });
  repoId2 = repo2.id;
  // A dedicated repo for the filter/count test, so its row set is deterministic
  // and isolated from the other tests' decisions.
  const repo3 = await repoRepo.create({
    orgId,
    githubRepoId: Math.floor(Math.random() * 1e9),
    fullName: `${marker}/repo3`,
    defaultBranch: 'main',
  });
  repoId3 = repo3.id;
  // …and one for the provenance-search test, for the same reason.
  const repo4 = await repoRepo.create({
    orgId,
    githubRepoId: Math.floor(Math.random() * 1e9),
    fullName: `${marker}/repo4`,
    defaultBranch: 'main',
  });
  repoId4 = repo4.id;

  const foreignOrg = await orgRepo.create({
    name: `${marker}-foreign-org`,
    githubLogin: `${marker}-foreign`,
  });
  foreignOrgId = foreignOrg.id;
  const foreignRepo = await repoRepo.create({
    orgId: foreignOrgId,
    githubRepoId: Math.floor(Math.random() * 1e9),
    fullName: `${marker}/foreign`,
    defaultBranch: 'main',
  });
  foreignRepoId = foreignRepo.id;
});

afterAll(async () => {
  if (!client) return;
  // Removing the org cascades (FK ON DELETE CASCADE) to its decisions/repos, so
  // the marker-scoped test tenants don't accumulate across runs.
  for (const id of [orgId, foreignOrgId]) {
    if (id) await orgRepo.remove(id);
  }
  await client.close();
});

describe('PgDecisionRepository (integration)', () => {
  it('creates a decision and reads it back as a Decision', async () => {
    const created = await decisionRepo.create({
      orgId,
      repoId,
      input: {
        title: 'api/ must not import db/ directly',
        rationale: 'Keep layering hexagonal.',
        tier: 'EXPLICIT',
        enforcement: 'BLOCKING',
        scope: { includePaths: ['apps/api/**'], excludePaths: [], modules: [] },
        exemplars: [],
        provenance: [],
      },
      embedding: embedding(1),
    });

    expect(created.id).toBeTruthy();
    expect(created.status).toBe('ACTIVE'); // EXPLICIT defaults to ACTIVE
    expect(created.version).toBe(1);
    expect(created.signals.confidence).toBeCloseTo(0.9, 5); // EXPLICIT baseline

    const fetched = await decisionRepo.findById(orgId, created.id);
    expect(fetched?.title).toBe('api/ must not import db/ directly');
  });

  it('hybrid search intersects vector similarity, scope, and status', async () => {
    const near = await decisionRepo.create({
      orgId,
      repoId,
      input: {
        title: 'web/ owns rendering',
        tier: 'EXPLICIT',
        scope: { includePaths: ['apps/web/**'], excludePaths: [], modules: [] },
        exemplars: [],
        provenance: [],
      },
      embedding: embedding(2),
    });
    await decisionRepo.create({
      orgId,
      repoId,
      input: {
        title: 'unrelated worker rule',
        tier: 'EXPLICIT',
        scope: { includePaths: ['apps/worker/**'], excludePaths: [], modules: [] },
        exemplars: [],
        provenance: [],
      },
      embedding: embedding(900),
    });

    // Query embedding closest to `near`, but scoped to apps/web paths so only the
    // web decision survives the scope filter.
    const hits = await decisionRepo.search({
      orgId,
      repoId,
      queryEmbedding: embedding(2),
      paths: ['apps/web/components/App.tsx'],
    });

    expect(hits.length).toBe(1);
    expect(hits[0]?.decision.id).toBe(near.id);
    expect(hits[0]?.similarity).not.toBeNull();
    expect(hits[0]!.similarity!).toBeGreaterThan(0.9);
  });

  it('org-wide search (no repoId) spans repos but stays org-scoped', async () => {
    // A distinct title marker so this test is independent of other rows.
    const tag = `orgwide-${Math.floor(Math.random() * 1e6)}`;
    const scope = { includePaths: ['**'], excludePaths: [], modules: [] };

    // Two ACTIVE decisions in different repos of the same org…
    await decisionRepo.create({
      orgId,
      repoId,
      input: { title: `${tag} repo1`, tier: 'EXPLICIT', scope, exemplars: [], provenance: [] },
      embedding: embedding(500),
    });
    await decisionRepo.create({
      orgId,
      repoId: repoId2,
      input: { title: `${tag} repo2`, tier: 'EXPLICIT', scope, exemplars: [], provenance: [] },
      embedding: embedding(501),
    });
    // …and one in a foreign org that must never surface.
    await decisionRepo.create({
      orgId: foreignOrgId,
      repoId: foreignRepoId,
      input: { title: `${tag} foreign`, tier: 'EXPLICIT', scope, exemplars: [], provenance: [] },
      embedding: embedding(500),
    });

    // Org-wide search: no repoId, high limit so both repos' rows come back.
    const hits = await decisionRepo.search({
      orgId,
      queryEmbedding: embedding(500),
      limit: 100,
    });
    const mine = hits.filter((h) => h.decision.title.startsWith(tag));
    const repoIds = new Set(mine.map((h) => h.decision.repoId));
    expect(repoIds).toEqual(new Set([repoId, repoId2]));
    // The foreign org's decision is absent regardless of vector proximity.
    expect(mine.some((h) => h.decision.title.endsWith('foreign'))).toBe(false);

    // Passing a repoId still narrows to that one repo (reviewer behaviour).
    const scoped = await decisionRepo.search({
      orgId,
      repoId,
      queryEmbedding: embedding(500),
      limit: 100,
    });
    const scopedMine = scoped.filter((h) => h.decision.title.startsWith(tag));
    expect(scopedMine.every((h) => h.decision.repoId === repoId)).toBe(true);
    expect(scopedMine.some((h) => h.decision.repoId === repoId2)).toBe(false);
  });

  it('list + countByStatus honour repo/status/enforcement/text filters', async () => {
    const scope = { includePaths: ['**'], excludePaths: [], modules: [] };
    // Deterministic set in repo3: 3 BLOCKING (2 PROPOSED, 1 ACTIVE), 1 REJECTED ADVISORY.
    // Two rows carry the "needle" marker in title/rationale for the text filter.
    await decisionRepo.create({
      orgId,
      repoId: repoId3,
      input: {
        title: 'needle boundary one',
        tier: 'PROPOSED',
        enforcement: 'BLOCKING',
        scope,
        exemplars: [],
        provenance: [],
      },
      embedding: embedding(20),
    });
    await decisionRepo.create({
      orgId,
      repoId: repoId3,
      input: {
        title: 'boundary two',
        tier: 'PROPOSED',
        enforcement: 'BLOCKING',
        scope,
        exemplars: [],
        provenance: [],
      },
      embedding: embedding(21),
    });
    await decisionRepo.create({
      orgId,
      repoId: repoId3,
      input: {
        title: 'pattern three',
        rationale: 'a needle in the why',
        tier: 'EXPLICIT',
        enforcement: 'BLOCKING',
        scope,
        exemplars: [],
        provenance: [],
      },
      embedding: embedding(22),
    });
    const toReject = await decisionRepo.create({
      orgId,
      repoId: repoId3,
      input: {
        title: 'advisory four',
        tier: 'EXPLICIT',
        enforcement: 'ADVISORY',
        scope,
        exemplars: [],
        provenance: [],
      },
      embedding: embedding(23),
    });
    await decisionRepo.update(orgId, toReject.id, { status: 'REJECTED' });

    // Counts span every status bucket regardless of pagination.
    const counts = await decisionRepo.countByStatus({ orgId, repoId: repoId3 });
    expect(counts).toMatchObject({
      PROPOSED: 2,
      ACTIVE: 1,
      REJECTED: 1,
      SUPERSEDED: 0,
      ARCHIVED: 0,
    });

    // Status filter on the list.
    const proposed = await decisionRepo.list({ orgId, repoId: repoId3, statuses: ['PROPOSED'] });
    expect(proposed.items).toHaveLength(2);

    // Enforcement filter — both list and counts. Three of the four rows are
    // BLOCKING (2 PROPOSED + 1 ACTIVE); the REJECTED one is ADVISORY.
    const blocking = await decisionRepo.list({
      orgId,
      repoId: repoId3,
      enforcements: ['BLOCKING'],
    });
    expect(blocking.items).toHaveLength(3);
    const blockingCounts = await decisionRepo.countByStatus({
      orgId,
      repoId: repoId3,
      enforcements: ['BLOCKING'],
    });
    expect(blockingCounts).toMatchObject({ PROPOSED: 2, ACTIVE: 1, REJECTED: 0 });

    const advisoryCounts = await decisionRepo.countByStatus({
      orgId,
      repoId: repoId3,
      enforcements: ['ADVISORY'],
    });
    expect(advisoryCounts).toMatchObject({ PROPOSED: 0, ACTIVE: 0, REJECTED: 1 });

    // Text filter matches title OR rationale, case-insensitively.
    const needle = await decisionRepo.list({ orgId, repoId: repoId3, query: 'NEEDLE' });
    expect(needle.items).toHaveLength(2);
    const needleCounts = await decisionRepo.countByStatus({
      orgId,
      repoId: repoId3,
      query: 'needle',
    });
    expect(needleCounts).toMatchObject({ PROPOSED: 1, ACTIVE: 1 });
  });

  it('text filter finds a repo-wide decision by its provenance path', async () => {
    // The shape that used to be unfindable: no include path of its own, so the
    // only path the dashboard shows for it is the doc it was mined from.
    const docPath = 'contribute/architecture/frontend-data-requests.md';
    const mined = await decisionRepo.create({
      orgId,
      repoId: repoId4,
      input: {
        title: 'All outgoing HTTP requests must go through BackendSrv',
        rationale: 'BackendSrv centralizes cancellation and queuing.',
        tier: 'MINED',
        scope: { includePaths: [], excludePaths: [], modules: [] },
        exemplars: [],
        provenance: [{ kind: 'DOC', ref: docPath, label: docPath }],
      },
      embedding: embedding(30),
    });
    // A neighbour with unrelated provenance, to prove the filter still narrows.
    await decisionRepo.create({
      orgId,
      repoId: repoId4,
      input: {
        title: 'Panels must not query the datasource directly',
        tier: 'MINED',
        scope: { includePaths: [], excludePaths: [], modules: [] },
        exemplars: [],
        provenance: [{ kind: 'DOC', ref: 'contribute/style-guide.md' }],
      },
      embedding: embedding(31),
    });

    // The exact string the UI renders, a single segment of it, and a
    // slash-prefixed fragment all find the row.
    for (const q of [docPath, 'frontend-data-requests', '/contribute/architecture']) {
      const hits = await decisionRepo.list({ orgId, repoId: repoId4, query: q });
      expect(hits.items.map((d) => d.id)).toEqual([mined.id]);
    }
    // Counts describe the same set the list paginates.
    const counts = await decisionRepo.countByStatus({ orgId, repoId: repoId4, query: docPath });
    expect(counts).toMatchObject({ ACTIVE: 1, PROPOSED: 0 });

    // Both rows share the `contribute/` prefix, so it must match both.
    const shared = await decisionRepo.list({ orgId, repoId: repoId4, query: 'contribute/' });
    expect(shared.items).toHaveLength(2);

    // The jsonb keys and the `kind` enum must NOT be searchable — a
    // `provenance::text ILIKE` shortcut would make these match everything.
    for (const q of ['ref', 'label', 'DOC']) {
      const spurious = await decisionRepo.list({ orgId, repoId: repoId4, query: q });
      expect(spurious.items).toHaveLength(0);
    }
  });

  it('supersede preserves lineage', async () => {
    const original = await decisionRepo.create({
      orgId,
      repoId,
      input: {
        title: 'old rule',
        tier: 'MINED',
        scope: { includePaths: ['packages/core/**'], excludePaths: [], modules: [] },
        exemplars: [],
        provenance: [],
      },
      embedding: embedding(10),
    });

    const next = await decisionRepo.supersede({
      orgId,
      repoId,
      supersedesId: original.id,
      input: {
        title: 'new rule',
        tier: 'EXPLICIT',
        scope: { includePaths: ['packages/core/**'], excludePaths: [], modules: [] },
        exemplars: [],
        provenance: [],
      },
      embedding: embedding(11),
    });

    expect(next.version).toBe(original.version + 1);
    expect(next.supersedesId).toBe(original.id);

    const old = await decisionRepo.findById(orgId, original.id);
    expect(old?.status).toBe('SUPERSEDED');
    expect(old?.supersededById).toBe(next.id);
  });

  it('findByNormalizedTitles matches the JS normalization, ignoring retired rows', async () => {
    const scope = { includePaths: ['packages/db/**'], excludePaths: [], modules: [] };
    const active = await decisionRepo.create({
      orgId,
      repoId,
      input: {
        title: 'Use pnpm, not npm!',
        tier: 'EXPLICIT',
        status: 'ACTIVE',
        scope,
        exemplars: [],
        provenance: [],
      },
      embedding: embedding(15),
    });
    await decisionRepo.create({
      orgId,
      repoId,
      input: {
        title: 'Archived rule',
        tier: 'EXPLICIT',
        status: 'ARCHIVED',
        scope,
        exemplars: [],
        provenance: [],
      },
      embedding: embedding(16),
    });

    // Different case and punctuation normalize to the same key as the stored row.
    const hits = await decisionRepo.findByNormalizedTitles({
      orgId,
      repoId,
      normalizedTitles: [normalizeTitle('USE PNPM — NOT NPM'), normalizeTitle('Archived rule')],
    });
    expect(hits).toEqual([{ id: active.id, title: 'Use pnpm, not npm!' }]);

    // Another org sees nothing, and an empty key list never scans.
    expect(
      await decisionRepo.findByNormalizedTitles({
        orgId: randomUUID(),
        repoId,
        normalizedTitles: [normalizeTitle('Use pnpm, not npm!')],
      }),
    ).toEqual([]);
    expect(
      await decisionRepo.findByNormalizedTitles({ orgId, repoId, normalizedTitles: ['', ' '] }),
    ).toEqual([]);
  });

  it('remove hard-deletes and detaches the lineage pointers on both sides', async () => {
    const scope = { includePaths: ['packages/db/**'], excludePaths: [], modules: [] };
    const original = await decisionRepo.create({
      orgId,
      repoId,
      input: { title: 'doomed v1', tier: 'MINED', scope, exemplars: [], provenance: [] },
      embedding: embedding(12),
    });
    const next = await decisionRepo.supersede({
      orgId,
      repoId,
      supersedesId: original.id,
      input: { title: 'doomed v2', tier: 'EXPLICIT', scope, exemplars: [], provenance: [] },
      embedding: embedding(13),
    });

    await decisionRepo.remove(orgId, next.id);

    expect(await decisionRepo.findById(orgId, next.id)).toBeNull();
    const old = await decisionRepo.findById(orgId, original.id);
    expect(old?.supersededById).toBeNull();
    // The ancestor is not resurrected — deleting v2 must not re-enforce v1.
    expect(old?.status).toBe('SUPERSEDED');

    await decisionRepo.remove(orgId, original.id);
    expect(await decisionRepo.findById(orgId, original.id)).toBeNull();
  });

  it('remove is a no-op across orgs', async () => {
    const mine = await decisionRepo.create({
      orgId,
      repoId,
      input: {
        title: 'not yours to delete',
        tier: 'MINED',
        scope: { includePaths: ['**'], excludePaths: [], modules: [] },
        exemplars: [],
        provenance: [],
      },
      embedding: embedding(14),
    });

    await decisionRepo.remove(randomUUID(), mine.id);
    expect(await decisionRepo.findById(orgId, mine.id)).not.toBeNull();
  });
});
