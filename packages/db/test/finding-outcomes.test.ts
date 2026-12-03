import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type DbClient, createClient } from '../src/client.js';
import { PgFindingRepository } from '../src/repositories/finding-repository.js';
import { PgOrgRepository } from '../src/repositories/org-repository.js';
import { PgRepoRepository } from '../src/repositories/repo-repository.js';

/**
 * `PgFindingRepository.outcomes` — the Overview's accept rate and "last 7 days"
 * tallies, against a real Postgres. Proves a finding's verdict is its *latest*
 * 👍/👎, that lifecycle signals (resolve) are not verdicts, that the repo and
 * `since` filters narrow, and that another workspace's findings never count.
 *
 * Run via `pnpm --filter @repo/db test:integration`.
 */

let client: DbClient;
let orgRepo: PgOrgRepository;
let findingRepo: PgFindingRepository;

const marker = `outcomes-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
let orgId: string;
let otherOrgId: string;
let repoA: string;
let repoB: string;
let otherRepo: string;

async function finding(org: string, repo: string, title: string) {
  return findingRepo.create({
    orgId: org,
    repoId: repo,
    prNumber: 1,
    commitSha: 'c'.repeat(40),
    finding: {
      category: 'REGRESSION',
      severity: 'MEDIUM',
      confidence: 0.7,
      title,
      body: `${title} body`,
      location: { path: 'a.ts' },
      evidence: [{ path: 'a.ts', startLine: 1, quote: 'export const a = 1;' }],
      impactedSymbolUids: [],
    },
  });
}

beforeAll(async () => {
  client = createClient();
  orgRepo = new PgOrgRepository(client);
  const repoRepo = new PgRepoRepository(client);
  findingRepo = new PgFindingRepository(client);

  orgId = (await orgRepo.create({ name: `${marker}-org`, githubLogin: marker })).id;
  otherOrgId = (await orgRepo.create({ name: `${marker}-other`, githubLogin: `${marker}-o` })).id;
  const repo = (org: string, name: string) =>
    repoRepo.create({
      orgId: org,
      githubRepoId: Math.floor(Math.random() * 1e9),
      fullName: `${marker}/${name}`,
      defaultBranch: 'main',
    });
  repoA = (await repo(orgId, 'a')).id;
  repoB = (await repo(orgId, 'b')).id;
  otherRepo = (await repo(otherOrgId, 'other')).id;

  // repo A: one 👍, one 👎 then changed to 👍, one resolved without a vote.
  const up = await finding(orgId, repoA, 'up');
  await findingRepo.recordFeedback(orgId, up.id, 'THUMBS_UP', 'mona');
  const flipped = await finding(orgId, repoA, 'flipped');
  await findingRepo.recordFeedback(orgId, flipped.id, 'THUMBS_DOWN', 'mona');
  await findingRepo.recordFeedback(orgId, flipped.id, 'THUMBS_UP', 'mona');
  const resolved = await finding(orgId, repoA, 'resolved');
  await findingRepo.recordFeedback(orgId, resolved.id, 'RESOLVED', 'mona');
  // repo B: one 👎, raised long ago.
  const old = await finding(orgId, repoB, 'old');
  await findingRepo.recordFeedback(orgId, old.id, 'THUMBS_DOWN', 'mona');
  await client.withOrgScope(orgId, (tx) =>
    tx.finding.updateMany({
      where: { orgId, id: old.id },
      data: { createdAt: new Date('2020-01-01T00:00:00Z') },
    }),
  );
  // Another workspace's 👎 must never count.
  const foreign = await finding(otherOrgId, otherRepo, 'foreign');
  await findingRepo.recordFeedback(otherOrgId, foreign.id, 'THUMBS_DOWN', 'x');
});

afterAll(async () => {
  if (!client) return;
  if (orgId) await orgRepo.remove(orgId);
  if (otherOrgId) await orgRepo.remove(otherOrgId);
  await client.close();
});

describe('PgFindingRepository.outcomes (integration)', () => {
  it('tallies the workspace: latest verdict per finding, resolve is not a vote', async () => {
    expect(await findingRepo.outcomes({ orgId })).toEqual({
      total: 4,
      resolved: 1,
      helpful: 2,
      notHelpful: 1,
    });
  });

  it('narrows to one repository', async () => {
    expect(await findingRepo.outcomes({ orgId, repoId: repoB })).toEqual({
      total: 1,
      resolved: 0,
      helpful: 0,
      notHelpful: 1,
    });
  });

  it('narrows to findings raised since a time', async () => {
    expect(
      await findingRepo.outcomes({ orgId, since: new Date(Date.now() - 7 * 86_400_000) }),
    ).toEqual({ total: 3, resolved: 1, helpful: 2, notHelpful: 0 });
  });

  it('is zero for a workspace with no findings in scope', async () => {
    expect(await findingRepo.outcomes({ orgId: otherOrgId, repoId: repoA })).toEqual({
      total: 0,
      resolved: 0,
      helpful: 0,
      notHelpful: 0,
    });
  });
});
