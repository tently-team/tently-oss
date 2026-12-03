/**
 * Cross-tenant isolation integration test — the Phase 0 db acceptance criterion.
 *
 * Requires a real Postgres with migrations applied (Docker locally, service
 * container in CI). It creates two orgs and proves that a query scoped to one
 * org cannot read the other's rows, that the RLS backstop fails closed when no
 * scope is set, and that the intentional scope-establishing/auth lookups work.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type DbClient, createClient } from '../src/client.js';
import { PgApiKeyRepository } from '../src/repositories/api-key-repository.js';
import { PgAuditEventRepository } from '../src/repositories/audit-event-repository.js';
import { PgOrgLlmKeyRepository } from '../src/repositories/org-llm-key-repository.js';
import { PgOrgRepoDefaultsRepository } from '../src/repositories/org-repo-defaults-repository.js';
import { PgOrgRepository } from '../src/repositories/org-repository.js';
import { PgRepoRepository } from '../src/repositories/repo-repository.js';
import { PgUsageRepository } from '../src/repositories/usage-repository.js';
import { PgUserRepository } from '../src/repositories/user-repository.js';

let client: DbClient;
let orgRepo: PgOrgRepository;
let userRepo: PgUserRepository;
let repoRepo: PgRepoRepository;
let apiKeyRepo: PgApiKeyRepository;
let llmKeyRepo: PgOrgLlmKeyRepository;
let repoDefaultsRepo: PgOrgRepoDefaultsRepository;
let usageRepo: PgUsageRepository;

// Unique marker so this test's rows are trivially identifiable and cleanable,
// even if a previous run left data behind.
const marker = `iso-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;

let orgAId: string;
let orgBId: string;

beforeAll(async () => {
  client = createClient();
  orgRepo = new PgOrgRepository(client);
  userRepo = new PgUserRepository(client);
  repoRepo = new PgRepoRepository(client);
  apiKeyRepo = new PgApiKeyRepository(client);
  llmKeyRepo = new PgOrgLlmKeyRepository(client);
  repoDefaultsRepo = new PgOrgRepoDefaultsRepository(client);
  usageRepo = new PgUsageRepository(client);

  const orgA = await orgRepo.create({ name: `${marker}-A`, githubLogin: `${marker}-a` });
  const orgB = await orgRepo.create({ name: `${marker}-B`, githubLogin: `${marker}-b` });
  orgAId = orgA.id;
  orgBId = orgB.id;

  await userRepo.create({
    orgId: orgAId,
    githubUserId: 700001,
    githubLogin: `${marker}-user-a`,
  });
  await repoRepo.create({
    orgId: orgAId,
    githubRepoId: 800001,
    fullName: `${marker}/repo-a`,
    defaultBranch: 'main',
    installationId: 900001,
  });
});

afterAll(async () => {
  if (client) {
    // Cascade from orgs cleans users/repos/api_keys. Run unscoped via the raw
    // client is not possible (RLS), so delete each org through its own scope.
    for (const id of [orgAId, orgBId]) {
      if (!id) continue;
      await client.withOrgScope(id, async (tx) => {
        await tx.apiKey.deleteMany({ where: { orgId: id } });
        await tx.orgLlmKey.deleteMany({ where: { orgId: id } });
        await tx.orgRepoDefaults.deleteMany({ where: { orgId: id } });
        await tx.repo.deleteMany({ where: { orgId: id } });
        await tx.user.deleteMany({ where: { orgId: id } });
      });
    }
    // orgs rows: delete within each org's own scope (policy allows id = scope).
    for (const id of [orgAId, orgBId]) {
      if (!id) continue;
      await client.withOrgScope(id, async (tx) => {
        await tx.org.deleteMany({ where: { id } });
      });
    }
    await client.close();
  }
});

describe('cross-tenant isolation (RLS)', () => {
  it('org A can read its own user and repo', async () => {
    const usersA = await userRepo.listByOrg(orgAId);
    const reposA = await repoRepo.listByOrg(orgAId);
    expect(usersA).toHaveLength(1);
    expect(usersA[0]?.githubLogin).toBe(`${marker}-user-a`);
    expect(reposA).toHaveLength(1);
    expect(reposA[0]?.fullName).toBe(`${marker}/repo-a`);
  });

  it("org B cannot read org A's users or repos", async () => {
    const usersSeenByB = await userRepo.listByOrg(orgBId);
    const reposSeenByB = await repoRepo.listByOrg(orgBId);
    expect(usersSeenByB).toHaveLength(0);
    expect(reposSeenByB).toHaveLength(0);
  });

  it("org B cannot fetch org A's user by id even knowing the id", async () => {
    const usersA = await userRepo.listByOrg(orgAId);
    const aUserId = usersA[0]!.id;
    // Ask for A's user id while scoped to B — RLS must return nothing.
    const leaked = await userRepo.findById(orgBId, aUserId);
    expect(leaked).toBeNull();
  });

  it('a query with no org scope set returns nothing (fails closed)', async () => {
    // Raw select outside any withOrgScope transaction: the GUC is unset, so
    // app_current_org_id() is NULL and every policy matches zero rows.
    const rows = await client.db.$queryRaw<Array<{ id: string }>>`select id from users`;
    expect(rows).toHaveLength(0);
  });

  it('org lookups (scope-establishing path) work across the definer function', async () => {
    const byId = await orgRepo.findById(orgAId);
    const byLogin = await orgRepo.findByGithubLogin(`${marker}-a`);
    expect(byId?.id).toBe(orgAId);
    expect(byLogin?.id).toBe(orgAId);
  });

  it('repo lookup by installation id resolves pre-scope, carrying its org (webhook path)', async () => {
    // The webhook receiver has no tenant scope yet; it recovers the org from the
    // repo's installation id via the SECURITY DEFINER function. It must find the
    // repo (and its org_id) even though the repo owner login has no matching org.
    const repo = await repoRepo.findByInstallation(900001, `${marker}/repo-a`);
    expect(repo?.orgId).toBe(orgAId);
    expect(repo?.fullName).toBe(`${marker}/repo-a`);
    // A wrong installation id (or full name) resolves to nothing.
    expect(await repoRepo.findByInstallation(900001, `${marker}/nope`)).toBeNull();
    expect(await repoRepo.findByInstallation(111111, `${marker}/repo-a`)).toBeNull();
  });

  it('repo lookup by github id resolves pre-scope, carrying its org (onboarding guard)', async () => {
    // Onboarding checks global ownership before letting an org claim a repo; the
    // SECURITY DEFINER function returns the one row for the github repo id,
    // regardless of scope, so the caller can compare its org_id.
    const repo = await repoRepo.findByGithubRepoId(800001);
    expect(repo?.orgId).toBe(orgAId);
    expect(repo?.fullName).toBe(`${marker}/repo-a`);
    expect(await repoRepo.findByGithubRepoId(999999)).toBeNull();
  });

  it('a github repo belongs to one org — a second org cannot claim it', async () => {
    // The global unique on github_repo_id is the fail-closed backstop behind the
    // app-level 409: org B connecting a repo org A already owns must be rejected.
    await expect(
      repoRepo.create({
        orgId: orgBId,
        githubRepoId: 800001,
        fullName: `${marker}/repo-a-dup`,
        defaultBranch: 'main',
        installationId: 900002,
      }),
    ).rejects.toThrow();
  });

  it('api key auth lookup by hash resolves regardless of scope, then stays isolated', async () => {
    const created = await apiKeyRepo.create({
      orgId: orgAId,
      name: 'ci-key',
      prefix: 'adr_test_ab12',
      hashedKey: `hash-${marker}`,
    });
    // Auth path: findByHashedKey has no scope and must find it.
    const found = await apiKeyRepo.findByHashedKey(`hash-${marker}`);
    expect(found?.id).toBe(created.id);
    // But org B, scoped, must not see it in a normal list.
    const keysSeenByB = await apiKeyRepo.listByOrg(orgBId);
    expect(keysSeenByB.find((k) => k.id === created.id)).toBeUndefined();
  });
  it("org_llm_keys: org B cannot read, overwrite or delete org A's BYOK key", async () => {
    await llmKeyRepo.upsert({
      orgId: orgAId,
      provider: 'openrouter',
      encryptedKey: `v1:ciphertext-${marker}`,
      keyLastFour: 'ab12',
      createdByGithubUserId: 700001,
    });
    expect((await llmKeyRepo.get(orgAId))?.encryptedKey).toBe(`v1:ciphertext-${marker}`);

    // Scoped to B, A's row is invisible.
    expect(await llmKeyRepo.get(orgBId)).toBeNull();
    const seenByB = await client.withOrgScope(orgBId, (tx) =>
      tx.orgLlmKey.findMany({ where: { orgId: orgAId } }),
    );
    expect(seenByB).toHaveLength(0);

    // B cannot write a row for A (WITH CHECK) …
    await expect(
      client.withOrgScope(orgBId, (tx) =>
        tx.orgLlmKey.create({
          data: {
            orgId: orgAId,
            encryptedKey: 'v1:hijack',
            keyLastFour: 'evil',
            createdByGithubUserId: 1n,
          },
        }),
      ),
    ).rejects.toThrow();
    // … nor delete it.
    await client.withOrgScope(orgBId, (tx) =>
      tx.orgLlmKey.deleteMany({ where: { orgId: orgAId } }),
    );
    expect((await llmKeyRepo.get(orgAId))?.keyLastFour).toBe('ab12');

    // Unscoped reads fail closed.
    const unscoped = await client.db.$queryRaw<Array<{ org_id: string }>>`
      select org_id from org_llm_keys
    `;
    expect(unscoped).toHaveLength(0);

    // Replace, then remove, within A's own scope.
    const replaced = await llmKeyRepo.upsert({
      orgId: orgAId,
      provider: 'openrouter',
      encryptedKey: 'v1:rotated',
      keyLastFour: 'cd34',
      createdByGithubUserId: 700001,
    });
    expect(replaced.keyLastFour).toBe('cd34');
    await llmKeyRepo.remove(orgAId);
    expect(await llmKeyRepo.get(orgAId)).toBeNull();
  });

  it("org_repo_defaults: org B cannot read, overwrite or delete org A's defaults", async () => {
    const custom = {
      newRepoEnabled: true,
      reviewTriggerMode: 'manual' as const,
      reviewCheckMode: 'blocking' as const,
      reviewBranchMode: 'custom' as const,
      reviewBranchPatterns: ['release/*'],
      reviewDependencyPrs: true,
      prMiningLimit: 250,
    };
    expect(await repoDefaultsRepo.get(orgAId)).toMatchObject({ saved: false });
    await repoDefaultsRepo.put(orgAId, custom);
    expect(await repoDefaultsRepo.get(orgAId)).toEqual({ defaults: custom, saved: true });

    // Scoped to B, A's row is invisible and B reads the built-ins.
    expect(await repoDefaultsRepo.get(orgBId)).toMatchObject({ saved: false });
    const seenByB = await client.withOrgScope(orgBId, (tx) =>
      tx.orgRepoDefaults.findMany({ where: { orgId: orgAId } }),
    );
    expect(seenByB).toHaveLength(0);

    // B cannot write a row for A (WITH CHECK), update or delete it.
    await expect(
      client.withOrgScope(orgBId, (tx) =>
        tx.orgRepoDefaults.create({ data: { orgId: orgAId, reviewTriggerMode: 'on_open' } }),
      ),
    ).rejects.toThrow();
    await client.withOrgScope(orgBId, async (tx) => {
      await tx.orgRepoDefaults.updateMany({
        where: { orgId: orgAId },
        data: { reviewTriggerMode: 'on_open' },
      });
      await tx.orgRepoDefaults.deleteMany({ where: { orgId: orgAId } });
    });
    expect((await repoDefaultsRepo.get(orgAId)).defaults.reviewTriggerMode).toBe('manual');

    // Unscoped reads fail closed.
    const unscoped = await client.db.$queryRaw<Array<{ org_id: string }>>`
      select org_id from org_repo_defaults
    `;
    expect(unscoped).toHaveLength(0);

    // Patterns are only kept for custom targeting; the CHECKs back the schema.
    const plain = await repoDefaultsRepo.put(orgAId, {
      ...custom,
      reviewBranchMode: 'default_only',
    });
    expect(plain.reviewBranchPatterns).toEqual([]);
    await expect(
      client.withOrgScope(orgAId, (tx) =>
        tx.orgRepoDefaults.update({ where: { orgId: orgAId }, data: { prMiningLimit: 0 } }),
      ),
    ).rejects.toThrow();
    await expect(
      client.withOrgScope(orgAId, (tx) =>
        tx.orgRepoDefaults.update({
          where: { orgId: orgAId },
          data: { reviewBranchMode: 'custom', reviewBranchPatterns: [] },
        }),
      ),
    ).rejects.toThrow();
  });

  it("audit_events: org B cannot read or forge org A's log, and nobody can rewrite it", async () => {
    const audit = new PgAuditEventRepository(client);
    await audit.record(orgAId, {
      actor: { githubUserId: 700001, login: `${marker}-user-a` },
      action: 'decision.approved',
      subjectType: 'decision',
      subjectId: `${marker}-decision`,
      subjectLabel: 'A decision',
      data: {},
    });
    expect((await audit.list(orgAId)).events).toHaveLength(1);
    expect((await audit.list(orgBId)).events).toHaveLength(0);
    const seenByB = await client.withOrgScope(orgBId, (tx) =>
      tx.auditEvent.findMany({ where: { orgId: orgAId } }),
    );
    expect(seenByB).toHaveLength(0);
    // B can't write into A's log.
    await expect(
      client.withOrgScope(orgBId, (tx) =>
        tx.auditEvent.create({
          data: { orgId: orgAId, action: 'decision.approved', subjectType: 'decision' },
        }),
      ),
    ).rejects.toThrow();
    // Append-only, even for A itself: no UPDATE or DELETE grant.
    await expect(
      client.withOrgScope(orgAId, (tx) =>
        tx.auditEvent.updateMany({ where: { orgId: orgAId }, data: { actorLogin: 'x' } }),
      ),
    ).rejects.toThrow();
    await expect(
      client.withOrgScope(orgAId, (tx) => tx.auditEvent.deleteMany({ where: { orgId: orgAId } })),
    ).rejects.toThrow();
    const unscoped = await client.db.$queryRaw<Array<{ id: string }>>`
      select id from audit_events
    `;
    expect(unscoped).toHaveLength(0);
  });

  it("review_runs: org B cannot read or write org A's usage", async () => {
    const [repoA] = await repoRepo.listByOrg(orgAId);
    const runId = crypto.randomUUID();
    const now = new Date();
    await usageRepo.recordRun({
      id: runId,
      orgId: orgAId,
      repoId: repoA!.id,
      githubRepoId: 800001,
      repoFullName: `${marker}/repo-a`,
      prNumber: 7,
      headSha: 'abc',
      status: 'completed',
      startedAt: now,
      finishedAt: now,
    });

    // Scoped to B, A's rows are invisible.
    const seenByB = await client.withOrgScope(orgBId, (tx) =>
      tx.reviewRun.findMany({ where: { orgId: orgAId } }),
    );
    expect(seenByB).toHaveLength(0);
    const window = { from: new Date(now.getTime() - 60_000), to: new Date(now.getTime() + 60_000) };
    expect((await usageRepo.totals(orgBId, window, { includeCost: false })).reviews).toBe(0);
    expect((await usageRepo.totals(orgAId, window, { includeCost: false })).reviews).toBe(1);

    // B cannot plant a run in A's ledger (WITH CHECK).
    await expect(
      client.withOrgScope(orgBId, (tx) =>
        tx.reviewRun.create({
          data: {
            id: crypto.randomUUID(),
            orgId: orgAId,
            repoId: repoA!.id,
            githubRepoId: BigInt(800001),
            repoFullName: 'x',
            prNumber: 1,
            headSha: 'abc',
            status: 'completed',
            startedAt: now,
            finishedAt: now,
          },
        }),
      ),
    ).rejects.toThrow();

    // The run ledger is append-only even within the owning org's scope.
    await expect(
      client.withOrgScope(
        orgAId,
        (tx) =>
          tx.$executeRaw`update review_runs set model_cost_micros = 0 where id = ${runId}::uuid`,
      ),
    ).rejects.toThrow(/permission denied/);
    await expect(
      client.withOrgScope(
        orgAId,
        (tx) => tx.$executeRaw`delete from review_runs where id = ${runId}::uuid`,
      ),
    ).rejects.toThrow(/permission denied/);

    // Unscoped reads fail closed.
    const unscoped = await client.db.$queryRaw<Array<{ n: number }>>`
      select count(*)::int as n from review_runs
    `;
    expect(unscoped[0]?.n).toBe(0);
  });
});
