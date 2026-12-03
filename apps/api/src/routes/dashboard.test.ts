import { randomUUID } from 'node:crypto';
import {
  type CreateDecisionInput,
  type Decision,
  type Embedder,
  type JobQueue,
  type RecordAuditEventInput,
  type RepoDefaults,
  type ServiceManifest,
  type StoredFinding,
  UNTRUSTED_OPEN,
  decisionSchema,
  defaultStatusForTier,
  indexJobExpireSeconds,
  markLlmKeySource,
  normalizeTitle,
  storedFindingSchema,
} from '@repo/core';
import { summarizePr } from '@repo/db';
import type { AppInstallationRepo, GitHubApp, MatchedInstallation } from '@repo/github';
import type { GetModel } from '@repo/llm';
import type { LanguageModel } from 'ai';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { signInstallState, verifyInstallState } from '../lib/install-state.js';
import type { Repositories } from '../plugins/db.js';

const testConfig = loadConfig({
  NODE_ENV: 'test',
  SESSION_SECRET: 'test-session-secret-at-least-32-chars-long',
});
const SECRET = 'test-session-secret-at-least-32-chars-long';

// Two orgs so cross-tenant scoping can be exercised.
const ORG_A = '00000000-0000-0000-0000-00000000000a';
const ORG_B = '00000000-0000-0000-0000-00000000000b';
const REPO_A = '00000000-0000-0000-0000-0000000000a1';

const USER_A = {
  userId: randomUUID(),
  orgId: ORG_A,
  role: 'owner' as const,
  githubUserId: 4242,
  githubLogin: 'octocat',
  githubLogins: ['octocat'],
};

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeDecision(overrides: Partial<Decision> = {}): Decision {
  return decisionSchema.parse({
    id: randomUUID(),
    orgId: ORG_A,
    repoId: REPO_A,
    title: 'api/ must not import db/ directly',
    tier: 'MINED',
    status: 'PROPOSED',
    scope: {},
    signals: {},
    createdAt: new Date('2026-07-01T00:00:00Z'),
    updatedAt: new Date('2026-07-01T00:00:00Z'),
    ...overrides,
  });
}

function makeFinding(overrides: Partial<StoredFinding> = {}): StoredFinding {
  return storedFindingSchema.parse({
    id: randomUUID(),
    orgId: ORG_A,
    repoId: REPO_A,
    prNumber: 7,
    commitSha: 'abc123',
    category: 'REGRESSION',
    severity: 'HIGH',
    confidence: 0.9,
    title: 'Breaks a caller',
    body: 'This change removes a symbol used elsewhere.',
    location: { path: 'apps/api/src/index.ts', line: 10 },
    githubCommentId: null,
    state: 'POSTED',
    createdAt: new Date('2026-07-01T00:00:00Z'),
    updatedAt: new Date('2026-07-01T00:00:00Z'),
    ...overrides,
  });
}

// ---------------------------------------------------------------------------
// In-memory fakes (org-scoped, mirroring the Pg* repositories' contract)
// ---------------------------------------------------------------------------

type SeedRepo = {
  id: string;
  orgId: string;
  fullName: string;
  defaultBranch: string;
  githubRepoId?: number;
  installationId?: number | null;
  prMiningLimit?: number;
  reviewBranchMode?: 'default_only' | 'all' | 'custom';
  reviewBranchPatterns?: string[];
  reviewTriggerMode?: 'on_open' | 'on_open_and_commit' | 'manual';
  reviewCheckMode?: 'advisory' | 'blocking';
  reviewDependencyPrs?: boolean;
  enabled?: boolean;
  decidedAt?: Date | null;
  createdAt?: Date;
};

function makeFakes(seed: {
  decisions?: Decision[];
  findings?: StoredFinding[];
  repos?: SeedRepo[];
  indexStates?: {
    orgId: string;
    repoId: string;
    status: string;
    error?: string | null;
    lastIndexedSha?: string | null;
  }[];
  orgs?: { id: string; githubLogin: string | null; name?: string }[];
  memberships?: { orgId: string; githubUserId: number; githubLogin: string; role: string }[];
  /** The workspace's saved defaults for new repos; omitted = unwired (built-ins). */
  repoDefaults?: RepoDefaults;
}) {
  const decisions = [...(seed.decisions ?? [])];
  const findings = [...(seed.findings ?? [])];
  // Every create()'s args (incl. the embedding the route computed) for assertions.
  const decisionCreates: Array<{
    orgId: string;
    repoId: string;
    input: CreateDecisionInput;
    embedding?: number[] | null;
  }> = [];
  const repos = (seed.repos ?? []).map((r) => ({
    prMiningLimit: 100,
    reviewBranchMode: 'default_only' as const,
    reviewBranchPatterns: [] as string[],
    reviewTriggerMode: 'on_open_and_commit' as const,
    reviewCheckMode: 'advisory' as const,
    reviewDependencyPrs: false,
    services: [] as ServiceManifest,
    enabled: true,
    decidedAt: null as Date | null,
    createdAt: new Date('2026-07-01T00:00:00Z'),
    ...r,
  }));
  const indexStates = [...(seed.indexStates ?? [])];
  const defaultsStore = { current: seed.repoDefaults };
  const orgs = [...(seed.orgs ?? [])];
  const ensured: Array<{ orgId: string; repoId: string }> = [];

  const decisionMatches = (
    d: Decision,
    q: { orgId: string; repoId?: string; enforcements?: string[]; query?: string },
  ) => {
    if (d.orgId !== q.orgId) return false;
    if (q.repoId && d.repoId !== q.repoId) return false;
    if (q.enforcements?.length && !q.enforcements.includes(d.enforcement)) return false;
    if (q.query) {
      const needle = q.query.toLowerCase();
      if (!d.title.toLowerCase().includes(needle) && !d.rationale.toLowerCase().includes(needle)) {
        return false;
      }
    }
    return true;
  };

  const decisionRepo = {
    async list(q: {
      orgId: string;
      repoId?: string;
      statuses?: string[];
      enforcements?: string[];
      query?: string;
      limit?: number;
      cursor?: string;
    }) {
      let items = decisions.filter((d) => decisionMatches(d, q));
      if (q.statuses?.length) items = items.filter((d) => q.statuses!.includes(d.status));
      return { items, nextCursor: undefined };
    },
    async countByStatus(q: {
      orgId: string;
      repoId?: string;
      enforcements?: string[];
      query?: string;
    }) {
      const counts = { ACTIVE: 0, PROPOSED: 0, SUPERSEDED: 0, REJECTED: 0, ARCHIVED: 0 };
      for (const d of decisions) {
        if (decisionMatches(d, q)) counts[d.status as keyof typeof counts]++;
      }
      return counts;
    },
    async findById(orgId: string, id: string) {
      return decisions.find((d) => d.orgId === orgId && d.id === id) ?? null;
    },
    async create(args: {
      orgId: string;
      repoId: string;
      input: CreateDecisionInput;
      embedding?: number[] | null;
    }) {
      decisionCreates.push(args);
      const d = decisionSchema.parse({
        id: randomUUID(),
        orgId: args.orgId,
        repoId: args.repoId,
        ...args.input,
        status: args.input.status ?? defaultStatusForTier(args.input.tier),
        signals: args.input.signals ?? {},
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      decisions.push(d);
      return d;
    },
    async update(orgId: string, id: string, patch: Partial<Decision>) {
      const d = decisions.find((x) => x.orgId === orgId && x.id === id);
      if (!d) throw new Error('not found');
      Object.assign(d, patch, { updatedAt: new Date() });
      return d;
    },
    async remove(orgId: string, id: string) {
      const i = decisions.findIndex((x) => x.orgId === orgId && x.id === id);
      if (i >= 0) decisions.splice(i, 1);
    },
    // Mirrors the SQL normalization in `PgDecisionRepository` so the fake and the
    // real thing agree on what "same title" means.
    async findByNormalizedTitles(q: {
      orgId: string;
      repoId: string;
      normalizedTitles: string[];
      statuses?: string[];
    }) {
      const statuses = q.statuses?.length ? q.statuses : ['ACTIVE', 'PROPOSED'];
      const wanted = new Set(q.normalizedTitles.filter((t) => t.length > 0));
      return decisions
        .filter(
          (d) =>
            d.orgId === q.orgId &&
            d.repoId === q.repoId &&
            statuses.includes(d.status) &&
            wanted.has(normalizeTitle(d.title)),
        )
        .map((d) => ({ id: d.id, title: d.title }));
    },
    // Vector recall isn't reproducible in a fake, so this returns the repo's rows
    // and lets the caller's title comparison decide — enough to exercise dedupe.
    async search(q: { orgId: string; repoId?: string; limit?: number }) {
      return decisions
        .filter((d) => d.orgId === q.orgId && (!q.repoId || d.repoId === q.repoId))
        .slice(0, q.limit ?? 20)
        .map((decision) => ({ decision, similarity: null }));
    },
  };

  const findingMatches = (
    f: StoredFinding,
    q: {
      orgId: string;
      repoId?: string;
      categories?: string[];
      severities?: string[];
      decisionId?: string;
      query?: string;
    },
  ) => {
    if (f.orgId !== q.orgId) return false;
    if (q.repoId && f.repoId !== q.repoId) return false;
    if (q.categories?.length && !q.categories.includes(f.category)) return false;
    if (q.severities?.length && !q.severities.includes(f.severity)) return false;
    if (q.decisionId && f.decisionId !== q.decisionId) return false;
    if (q.query) {
      const needle = q.query.toLowerCase();
      if (!f.title.toLowerCase().includes(needle) && !f.body.toLowerCase().includes(needle)) {
        return false;
      }
    }
    return true;
  };

  const findingRepo = {
    async list(q: {
      orgId: string;
      repoId?: string;
      states?: string[];
      categories?: string[];
      decisionId?: string;
      query?: string;
      limit?: number;
      cursor?: string;
    }) {
      let items = findings.filter((f) => findingMatches(f, q));
      if (q.states?.length) items = items.filter((f) => q.states!.includes(f.state));
      return { items, nextCursor: undefined };
    },
    async countByState(q: {
      orgId: string;
      repoId?: string;
      categories?: string[];
      decisionId?: string;
      query?: string;
    }) {
      const counts = { POSTED: 0, RESOLVED: 0, DISMISSED: 0 };
      for (const f of findings) {
        if (findingMatches(f, q)) counts[f.state as keyof typeof counts]++;
      }
      return counts;
    },
    async decisionImpact(orgId: string, decisionId: string) {
      const cited = findings.filter((f) => f.orgId === orgId && f.decisionId === decisionId);
      const last = cited.reduce<Date | null>(
        (max, f) => (!max || f.createdAt > max ? f.createdAt : max),
        null,
      );
      return { findings: cited.length, lastCitedAt: last };
    },
    async findById(orgId: string, id: string) {
      return findings.find((f) => f.orgId === orgId && f.id === id) ?? null;
    },
    async recordFeedback(orgId: string, id: string, signal: string, actor: string) {
      const f = findings.find((x) => x.orgId === orgId && x.id === id);
      if (!f) throw new Error('not found');
      (f as StoredFinding & { lastSignal?: string; lastActor?: string }).lastSignal = signal;
      (f as StoredFinding & { lastActor?: string }).lastActor = actor;
      if (signal === 'DISMISSED') f.state = 'DISMISSED';
      if (signal === 'RESOLVED') f.state = 'RESOLVED';
      f.updatedAt = new Date();
      return f;
    },
    async setState(orgId: string, id: string, state: StoredFinding['state']) {
      const f = findings.find((x) => x.orgId === orgId && x.id === id);
      if (!f) throw new Error('not found');
      f.state = state;
      f.updatedAt = new Date();
    },
    async setStateMany(orgId: string, ids: string[], state: StoredFinding['state']) {
      let n = 0;
      for (const f of findings) {
        if (f.orgId !== orgId || !ids.includes(f.id) || f.state === state) continue;
        f.state = state;
        f.updatedAt = new Date();
        n++;
      }
      return n;
    },
    async listPrs(q: {
      orgId: string;
      repoId?: string;
      attention?: 'open' | 'clear' | 'all';
      categories?: string[];
      query?: string;
      limit?: number;
    }) {
      // PR-altitude text match (title/author), reusing findingMatches for the
      // rest, then group by (repoId, prNumber) and summarize like the Pg impl.
      const prText = (f: StoredFinding) => {
        if (!q.query) return true;
        const needle = q.query.toLowerCase();
        return (
          (f.prTitle?.toLowerCase().includes(needle) ?? false) ||
          (f.author?.toLowerCase().includes(needle) ?? false)
        );
      };
      const filtered = findings.filter(
        (f) => findingMatches(f, { ...q, query: undefined }) && prText(f),
      );
      const groups = new Map<string, StoredFinding[]>();
      for (const f of filtered) {
        const key = `${f.repoId}:${f.prNumber}`;
        const arr = groups.get(key) ?? [];
        arr.push(f);
        groups.set(key, arr);
      }
      let items = [...groups.values()].map((fs) => summarizePr(fs[0]!.repoId, fs[0]!.prNumber, fs));
      if (q.attention === 'open') items = items.filter((p) => p.needsAttention);
      else if (q.attention === 'clear') items = items.filter((p) => !p.needsAttention);
      items.sort(
        (a, b) =>
          b.latestActivityAt.getTime() - a.latestActivityAt.getTime() || b.prNumber - a.prNumber,
      );
      if (q.limit) items = items.slice(0, q.limit);
      return { items, nextCursor: undefined };
    },
    async countPrsByAttention(q: {
      orgId: string;
      repoId?: string;
      categories?: string[];
      query?: string;
    }) {
      const { items } = await this.listPrs({ ...q, attention: 'all' });
      const open = items.filter((p) => p.needsAttention).length;
      return { all: items.length, open, clear: items.length - open };
    },
    async getPr(orgId: string, repoId: string, prNumber: number) {
      const prFindings = findings.filter(
        (f) => f.orgId === orgId && f.repoId === repoId && f.prNumber === prNumber,
      );
      if (prFindings.length === 0) return null;
      return { summary: summarizePr(repoId, prNumber, prFindings), findings: prFindings };
    },
  };

  const repoRepo = {
    async listByOrg(orgId: string) {
      return repos.filter((r) => r.orgId === orgId);
    },
    async findById(orgId: string, id: string) {
      return repos.find((r) => r.orgId === orgId && r.id === id) ?? null;
    },
    async findByFullName(orgId: string, fullName: string) {
      return repos.find((r) => r.orgId === orgId && r.fullName === fullName) ?? null;
    },
    // Global (cross-org) lookup — a GitHub repo maps to exactly one org.
    async findByGithubRepoId(githubRepoId: number) {
      return repos.find((r) => r.githubRepoId === githubRepoId) ?? null;
    },
    async upsertByGithubRepoId(input: {
      orgId: string;
      githubRepoId: number;
      fullName: string;
      defaultBranch: string;
      installationId?: number | null;
      prMiningLimit?: number;
      reviewBranchMode?: 'default_only' | 'all' | 'custom';
      reviewBranchPatterns?: string[];
      reviewTriggerMode?: 'on_open' | 'on_open_and_commit' | 'manual';
      reviewCheckMode?: 'advisory' | 'blocking';
      reviewDependencyPrs?: boolean;
      enabled?: boolean;
    }) {
      const existing = repos.find(
        (r) => r.orgId === input.orgId && r.githubRepoId === input.githubRepoId,
      );
      if (existing) {
        existing.fullName = input.fullName;
        existing.defaultBranch = input.defaultBranch;
        existing.installationId = input.installationId ?? null;
        if (input.prMiningLimit !== undefined) existing.prMiningLimit = input.prMiningLimit;
        if (input.reviewBranchMode !== undefined)
          existing.reviewBranchMode = input.reviewBranchMode;
        if (input.reviewBranchPatterns !== undefined)
          existing.reviewBranchPatterns = input.reviewBranchPatterns;
        if (input.reviewTriggerMode !== undefined)
          existing.reviewTriggerMode = input.reviewTriggerMode;
        if (input.reviewCheckMode !== undefined) existing.reviewCheckMode = input.reviewCheckMode;
        if (input.reviewDependencyPrs !== undefined)
          existing.reviewDependencyPrs = input.reviewDependencyPrs;
        if (input.enabled !== undefined) existing.enabled = input.enabled;
        return { ...existing, createdAt: new Date('2026-07-01T00:00:00Z') };
      }
      const created = {
        id: randomUUID(),
        orgId: input.orgId,
        githubRepoId: input.githubRepoId,
        fullName: input.fullName,
        defaultBranch: input.defaultBranch,
        installationId: input.installationId ?? null,
        prMiningLimit: input.prMiningLimit ?? 100,
        reviewBranchMode: input.reviewBranchMode ?? ('default_only' as const),
        reviewBranchPatterns: input.reviewBranchPatterns ?? [],
        reviewTriggerMode: input.reviewTriggerMode ?? ('on_open_and_commit' as const),
        reviewCheckMode: input.reviewCheckMode ?? ('advisory' as const),
        reviewDependencyPrs: input.reviewDependencyPrs ?? false,
        services: [] as ServiceManifest,
        enabled: input.enabled ?? true,
        decidedAt: null as Date | null,
        createdAt: new Date(),
      };
      repos.push(created);
      return created;
    },
    async remove(orgId: string, id: string) {
      const i = repos.findIndex((r) => r.orgId === orgId && r.id === id);
      if (i >= 0) repos.splice(i, 1);
    },
    async markDecided(orgId: string, ids: readonly string[]) {
      for (const r of repos) if (r.orgId === orgId && ids.includes(r.id)) r.decidedAt = new Date();
    },
    async setEnabled(orgId: string, ids: readonly string[], enabled: boolean) {
      let n = 0;
      for (const r of repos) {
        if (r.orgId !== orgId || !ids.includes(r.id) || r.enabled === enabled) continue;
        r.enabled = enabled;
        n++;
      }
      return n;
    },
    async bulkUpdateSettings(
      orgId: string,
      selection: 'all' | string[],
      settings: Partial<Pick<(typeof repos)[number], 'reviewTriggerMode' | 'reviewCheckMode'>> & {
        reviewDependencyPrs?: boolean;
      },
    ) {
      // Like the real one: only repos that change are counted.
      const targets = repos.filter(
        (r) =>
          r.orgId === orgId &&
          (selection === 'all' || selection.includes(r.id)) &&
          Object.entries(settings).some(
            ([k, v]) => v !== undefined && (r as Record<string, unknown>)[k] !== v,
          ),
      );
      for (const r of targets) Object.assign(r, settings);
      return targets.length;
    },
  };

  const indexStateRepo = {
    async listByOrg(orgId: string) {
      return indexStates
        .filter((x) => x.orgId === orgId)
        .map((x) => ({
          orgId,
          repoId: x.repoId,
          status: x.status,
          lastIndexedSha: x.lastIndexedSha ?? null,
          prMiningCursor: null,
          error: x.error ?? null,
          progress: null,
          updatedAt: new Date('2026-07-01T00:00:00Z'),
        }));
    },
    async get(orgId: string, repoId: string) {
      const s = indexStates.find((x) => x.orgId === orgId && x.repoId === repoId);
      return s
        ? {
            orgId,
            repoId,
            status: s.status,
            lastIndexedSha: s.lastIndexedSha ?? null,
            prMiningCursor: null,
            error: null,
            updatedAt: new Date('2026-07-01T00:00:00Z'),
          }
        : null;
    },
    async ensure(orgId: string, repoId: string) {
      ensured.push({ orgId, repoId });
      if (!indexStates.some((x) => x.orgId === orgId && x.repoId === repoId)) {
        indexStates.push({ orgId, repoId, status: 'PENDING' });
      }
      return {
        orgId,
        repoId,
        status: 'PENDING',
        lastIndexedSha: null,
        prMiningCursor: null,
        error: null,
        updatedAt: new Date('2026-07-01T00:00:00Z'),
      };
    },
    async update(orgId: string, repoId: string, patch: Record<string, unknown>) {
      const existing = indexStates.find((x) => x.orgId === orgId && x.repoId === repoId);
      // Like the real one: there must be a row to update.
      if (!existing) throw new Error(`Repo index state for ${repoId} not found`);
      if (typeof patch.status === 'string') existing.status = patch.status;
    },
    async reset(orgId: string, repoId: string) {
      const i = indexStates.findIndex((x) => x.orgId === orgId && x.repoId === repoId);
      if (i >= 0) indexStates.splice(i, 1);
    },
  };

  const orgRepo = {
    async findById(id: string) {
      const o = orgs.find((x) => x.id === id);
      return o
        ? {
            id: o.id,
            name: o.name ?? 'Org',
            githubLogin: o.githubLogin,
            createdAt: new Date(),
          }
        : null;
    },
  };

  // Membership fake: seed an owner membership for USER_A in ORG_A so login +
  // /auth/me + authorization resolve, plus anything the seed adds.
  const membershipRows: {
    orgId: string;
    githubUserId: number;
    githubLogin: string;
    role: string;
  }[] = [
    {
      orgId: ORG_A,
      githubUserId: USER_A.githubUserId,
      githubLogin: USER_A.githubLogin,
      role: 'owner',
    },
    ...(seed.memberships ?? []),
  ];
  const membershipRepo = {
    async findForUser(orgId: string, githubUserId: number) {
      const m = membershipRows.find((x) => x.orgId === orgId && x.githubUserId === githubUserId);
      return m ? { id: randomUUID(), ...m, createdAt: new Date() } : null;
    },
    async listForUser(githubUserId: number) {
      return membershipRows
        .filter((m) => m.githubUserId === githubUserId)
        .map((m) => {
          const o = orgs.find((x) => x.id === m.orgId);
          return {
            org: {
              id: m.orgId,
              name: o?.name ?? 'Org',
              githubLogin: o?.githubLogin ?? null,
              createdAt: new Date(),
            },
            role: m.role as 'owner' | 'member' | 'viewer',
          };
        });
    },
    async listMembers(orgId: string) {
      return membershipRows
        .filter((m) => m.orgId === orgId)
        .map((m) => ({
          githubUserId: m.githubUserId,
          githubLogin: m.githubLogin,
          email: null,
          role: m.role as 'owner' | 'member' | 'viewer',
          joinedAt: new Date(),
        }));
    },
    async upsert(input: {
      orgId: string;
      githubUserId: number;
      githubLogin: string;
      role: string;
    }) {
      const existing = membershipRows.find(
        (m) => m.orgId === input.orgId && m.githubUserId === input.githubUserId,
      );
      if (existing) existing.githubLogin = input.githubLogin;
      else membershipRows.push({ ...input });
      return { id: randomUUID(), ...input, createdAt: new Date() };
    },
    async updateRole(orgId: string, githubUserId: number, role: string) {
      const m = membershipRows.find((x) => x.orgId === orgId && x.githubUserId === githubUserId);
      if (m) m.role = role;
    },
    async remove(orgId: string, githubUserId: number) {
      const i = membershipRows.findIndex(
        (x) => x.orgId === orgId && x.githubUserId === githubUserId,
      );
      if (i >= 0) membershipRows.splice(i, 1);
    },
    async count(orgId: string) {
      return membershipRows.filter((m) => m.orgId === orgId).length;
    },
    async countByRole(orgId: string, role: string) {
      return membershipRows.filter((m) => m.orgId === orgId && m.role === role).length;
    },
  };

  const repositories = {
    orgs: orgRepo,
    users: {},
    memberships: membershipRepo,
    invites: {},
    apiKeys: {},
    repos: repoRepo,
    decisions: decisionRepo,
    findings: findingRepo,
    indexState: indexStateRepo,
    ...(seed.repoDefaults === undefined
      ? {}
      : {
          repoDefaults: {
            async get() {
              return { defaults: defaultsStore.current, saved: true };
            },
            async put(_orgId: string, defaults: RepoDefaults) {
              defaultsStore.current = defaults;
              return defaults;
            },
          },
        }),
  } as unknown as Repositories;

  return {
    repositories,
    decisions,
    findings,
    repos,
    ensured,
    decisionCreates,
    indexStates,
    defaultsStore,
  };
}

// ---------------------------------------------------------------------------
// App + auth helpers
// ---------------------------------------------------------------------------

let openApp: FastifyInstance | null = null;

afterEach(async () => {
  if (openApp) {
    await openApp.close();
    openApp = null;
  }
});

/** A JobQueue spy that records every enqueue + purge call. */
function makeJobsSpy() {
  const calls: Array<{
    queue: string;
    data: Record<string, unknown>;
    options?: Record<string, unknown>;
  }> = [];
  const purged: string[] = [];
  const jobs = {
    async enqueue(queue: string, data: Record<string, unknown>, options?: Record<string, unknown>) {
      calls.push({ queue, data, options });
      return `job-${calls.length}`;
    },
    async purgeForRepo(repoId: string) {
      purged.push(repoId);
      return purged.length;
    },
  } as unknown as JobQueue;
  return { jobs, calls, purged };
}

/** Repos an installation can access, as GitHub's REST shape (setup callback). */
type InstallationRepo = { id: number; full_name: string; default_branch: string };

/**
 * A fake GitHubApp exposing only the onboarding methods the dashboard uses.
 * The signed-in user can write to every repo (`admin`) unless `permissions`
 * (keyed by `owner/name`) says otherwise; an installation not in
 * `installationRepos` fails like a GitHub error.
 */
function makeGithubApp(
  reposByLogin: Record<string, AppInstallationRepo[]>,
  branchesByFullName: Record<string, string[]> = {},
  installationRepos: Record<number, InstallationRepo[]> = {},
  permissions: Record<string, string> = {},
): GitHubApp {
  const toRepo = (installationId: number) => (r: InstallationRepo) => ({
    githubRepoId: r.id,
    fullName: r.full_name,
    defaultBranch: r.default_branch,
    installationId,
  });
  return {
    async isInstallationAlive() {
      return true;
    },
    async listInstallationRepos(installationId: number) {
      const repos = installationRepos[installationId];
      if (!repos) throw Object.assign(new Error('Bad Gateway'), { status: 502 });
      return repos.map(toRepo(installationId));
    },
    async getInstallationRepo(installationId: number, fullName: string) {
      const r = installationRepos[installationId]?.find((x) => x.full_name === fullName);
      return r ? toRepo(installationId)(r) : null;
    },
    async getRepoPermission(_installationId: number, fullName: string) {
      // `error`: GitHub failed the lookup (a rate limit, a 5xx).
      if (permissions[fullName] === 'error')
        throw Object.assign(new Error('boom'), { status: 502 });
      return permissions[fullName] ?? 'admin';
    },
    async listInstallationsForAccounts(logins: readonly string[]) {
      // One installation per login with repos (a personal account's, unless
      // the login says org), at the id its repos carry.
      const byRepoId = new Map<number, AppInstallationRepo>();
      const installations: MatchedInstallation[] = [];
      for (const login of logins) {
        const repos = reposByLogin[login] ?? [];
        const id = repos[0]?.installationId;
        if (id !== undefined) {
          const org = login.startsWith('org-');
          installations.push({
            id,
            login,
            accountType: org ? 'Organization' : 'User',
            repositorySelection: 'selected',
            settingsUrl: org
              ? `https://github.com/organizations/${login}/settings/installations/${id}`
              : `https://github.com/settings/installations/${id}`,
          });
        }
        for (const repo of repos) {
          if (!byRepoId.has(repo.githubRepoId)) byRepoId.set(repo.githubRepoId, repo);
        }
      }
      return { installations, repos: [...byRepoId.values()] };
    },
    async listBranches(_installationId: number, fullName: string) {
      return branchesByFullName[fullName] ?? [];
    },
    async getCommit(_installationId: number, fullName: string, ref: string) {
      return {
        sha: ref,
        message: `subject for ${ref}`,
        htmlUrl: `https://github.com/${fullName}/commit/${ref}`,
      };
    },
    async getInstallationOctokit(installationId: number) {
      return {
        async request(_route: string) {
          return { data: { repositories: installationRepos[installationId] ?? [] } };
        },
      };
    },
  } as unknown as GitHubApp;
}

/**
 * A fake embedder returning a distinct fixed-length vector per text, and a spy of
 * every embed() call. `dimension` is small (8) — tests never store to pgvector.
 */
function makeEmbedder() {
  const calls: { texts: string[] }[] = [];
  const embedder = {
    dimension: 8,
    async embed({ texts }: { texts: string[] }) {
      calls.push({ texts });
      return {
        embeddings: texts.map((_, i) =>
          new Array<number>(8).fill(0).map((_, j) => (j === i % 8 ? 1 : 0)),
        ),
        model: 'fake',
        inputTokens: 0,
        costUsd: 0,
      };
    },
  } as unknown as Embedder;
  return { embedder, calls };
}

/** A `getModel` whose `generateObject` call returns `object` (as JSON text). */
function makeGetModel(object: unknown, prompts?: string[]): GetModel {
  const model = {
    specificationVersion: 'v4',
    provider: 'mock',
    modelId: 'mock',
    supportedUrls: {},
    async doGenerate(options: { prompt?: Array<{ role: string; content: unknown }> }) {
      const system = options.prompt?.find((m) => m.role === 'system')?.content;
      if (prompts && typeof system === 'string') prompts.push(system);
      return {
        content: [{ type: 'text', text: JSON.stringify(object) }],
        finishReason: { unified: 'stop', raw: undefined },
        usage: {
          inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 0, reasoning: 0 },
          totalTokens: 0,
        },
        warnings: [],
      };
    },
    async doStream() {
      throw new Error('not used');
    },
  };
  return () => model as unknown as LanguageModel;
}

/** Build a `multipart/form-data` body with `repoId` first, then a file part. */
function multipartUpload(fields: {
  repoId: string;
  filename: string;
  content: string | Buffer;
  contentType?: string;
}) {
  const boundary = `----tently${Math.random().toString(16).slice(2)}`;
  const chunks: Buffer[] = [];
  chunks.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="repoId"\r\n\r\n${fields.repoId}\r\n`,
    ),
  );
  chunks.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${fields.filename}"\r\n` +
        `Content-Type: ${fields.contentType ?? 'application/octet-stream'}\r\n\r\n`,
    ),
  );
  chunks.push(typeof fields.content === 'string' ? Buffer.from(fields.content) : fields.content);
  chunks.push(Buffer.from(`\r\n--${boundary}--\r\n`));
  return {
    payload: Buffer.concat(chunks),
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
  };
}

async function buildTestApp(
  repositories: Repositories,
  extra: {
    jobs?: JobQueue | null;
    githubApp?: GitHubApp | null;
    embedder?: Embedder;
    getModel?: GetModel;
  } = {},
): Promise<FastifyInstance> {
  const app = await buildApp({
    config: testConfig,
    deps: {
      repositories,
      jobs: extra.jobs,
      githubApp: extra.githubApp,
      // Always a fake: the real default embedder loads a local transformer model
      // (a multi-second download on a cold CI runner). Any route that embeds —
      // decision create/batch and now the import dedupe — would otherwise blow
      // the test timeout for whichever test runs first.
      embedder: extra.embedder ?? makeEmbedder().embedder,
      getModel: extra.getModel,
    },
  });
  // Test-only helper to establish a session — production sets this in the OAuth
  // callback, which needs GitHub + DB. Registered before ready(), after the
  // session plugin buildApp already wired.
  app.post('/__test__/login', async (request) => {
    request.session.user = JSON.parse(request.headers['x-test-user'] as string);
    return { ok: true };
  });
  await app.ready();
  openApp = app;
  return app;
}

/** Log in as `user` and return the session cookie header to reuse on requests. */
async function login(app: FastifyInstance, user = USER_A): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/__test__/login',
    headers: { 'x-test-user': JSON.stringify(user) },
  });
  const cookie = res.cookies.find((c) => c.name === 'tently_session');
  if (!cookie) throw new Error('no session cookie set');
  return `${cookie.name}=${cookie.value}`;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('GET /v1/repos', () => {
  it('401 without a session', async () => {
    const { repositories } = makeFakes({});
    const app = await buildTestApp(repositories);
    const res = await app.inject({ method: 'GET', url: '/v1/repos' });
    expect(res.statusCode).toBe(401);
  });

  it('returns the org repos joined with index state', async () => {
    const { repositories } = makeFakes({
      repos: [{ id: REPO_A, orgId: ORG_A, fullName: 'octo/app', defaultBranch: 'main' }],
      indexStates: [{ orgId: ORG_A, repoId: REPO_A, status: 'READY' }],
    });
    const app = await buildTestApp(repositories);
    const cookie = await login(app);
    const res = await app.inject({ method: 'GET', url: '/v1/repos', headers: { cookie } });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.repos).toHaveLength(1);
    expect(body.repos[0].fullName).toBe('octo/app');
    expect(body.repos[0].indexState.status).toBe('READY');
  });

  it('says why an index failed in customer copy, never the raw error', async () => {
    const { repositories } = makeFakes({
      repos: [
        {
          id: REPO_A,
          orgId: ORG_A,
          fullName: 'octo/app',
          defaultBranch: 'main',
          installationId: 42,
        },
      ],
      indexStates: [
        {
          orgId: ORG_A,
          repoId: REPO_A,
          status: 'FAILED',
          error: 'TypeError: boom\n    at mine (/app/dist/indexer.js:1:1)',
        },
      ],
    });
    const app = await buildTestApp(repositories);
    const cookie = await login(app);
    const res = await app.inject({ method: 'GET', url: '/v1/repos', headers: { cookie } });
    const [repo] = res.json().repos;
    expect(repo.installationId).toBe(42);
    expect(repo.indexState.error).toMatch(/unexpected error/);
    expect(repo.indexState.error).not.toMatch(/TypeError|indexer\.js/);
    expect(repo.indexState.deferredUntil).toBeNull();
  });

  it('says when a pending index waiting out GitHub’s rate limit is due', async () => {
    const REPO_A2 = '00000000-0000-0000-0000-0000000000a2';
    const due = new Date('2026-07-01T01:00:00Z');
    const asked: string[][] = [];
    const jobs = {
      ...makeJobsSpy().jobs,
      async deferredIndexStarts(ids: string[]) {
        asked.push(ids);
        return new Map([[REPO_A, due]]);
      },
    } as unknown as JobQueue;
    const { repositories } = makeFakes({
      repos: [
        { id: REPO_A, orgId: ORG_A, fullName: 'octo/app', defaultBranch: 'main' },
        { id: REPO_A2, orgId: ORG_A, fullName: 'octo/web', defaultBranch: 'main' },
      ],
      indexStates: [
        { orgId: ORG_A, repoId: REPO_A, status: 'PENDING' },
        { orgId: ORG_A, repoId: REPO_A2, status: 'READY' },
      ],
    });
    const app = await buildTestApp(repositories, { jobs });
    const cookie = await login(app);
    const res = await app.inject({ method: 'GET', url: '/v1/repos', headers: { cookie } });
    const byName = new Map(
      res.json().repos.map((r: { fullName: string }) => [r.fullName, r]),
    ) as Map<string, { indexState: { deferredUntil: string | null; error: string | null } }>;
    expect(byName.get('octo/app')!.indexState.deferredUntil).toBe(due.toISOString());
    expect(byName.get('octo/app')!.indexState.error).toBeNull();
    expect(byName.get('octo/web')!.indexState.deferredUntil).toBeNull();
    // Only the pending repos are looked up.
    expect(asked).toEqual([[REPO_A]]);
  });

  it('still lists repos when the queue can’t say which indexes are waiting', async () => {
    const jobs = {
      ...makeJobsSpy().jobs,
      async deferredIndexStarts() {
        throw new Error('queue down');
      },
    } as unknown as JobQueue;
    const { repositories } = makeFakes({
      repos: [{ id: REPO_A, orgId: ORG_A, fullName: 'octo/app', defaultBranch: 'main' }],
      indexStates: [{ orgId: ORG_A, repoId: REPO_A, status: 'PENDING' }],
    });
    const app = await buildTestApp(repositories, { jobs });
    const cookie = await login(app);
    const res = await app.inject({ method: 'GET', url: '/v1/repos', headers: { cookie } });
    expect(res.statusCode).toBe(200);
    expect(res.json().repos[0].indexState.deferredUntil).toBeNull();
  });

  it('reports null index state when a repo is not yet indexed', async () => {
    const { repositories } = makeFakes({
      repos: [{ id: REPO_A, orgId: ORG_A, fullName: 'octo/app', defaultBranch: 'main' }],
    });
    const app = await buildTestApp(repositories);
    const cookie = await login(app);
    const res = await app.inject({ method: 'GET', url: '/v1/repos', headers: { cookie } });
    expect(res.json().repos[0].indexState).toBeNull();
  });

  it('returns the detected service manifest on each repo', async () => {
    const services: ServiceManifest = [
      { key: 'backend', label: 'Backend', description: '', globs: ['apps/api/**'] },
    ];
    const { repositories } = makeFakes({
      repos: [{ id: REPO_A, orgId: ORG_A, fullName: 'octo/app', defaultBranch: 'main', services }],
    });
    const app = await buildTestApp(repositories);
    const cookie = await login(app);
    const res = await app.inject({ method: 'GET', url: '/v1/repos', headers: { cookie } });
    expect(res.json().repos[0].services).toEqual(services);
  });
});

describe('GET /v1/github/repos', () => {
  it('401 without a session', async () => {
    const { repositories } = makeFakes({});
    const app = await buildTestApp(repositories, { githubApp: makeGithubApp({}) });
    const res = await app.inject({ method: 'GET', url: '/v1/github/repos' });
    expect(res.statusCode).toBe(401);
  });

  it('503 when the GitHub App is not configured', async () => {
    const { repositories } = makeFakes({ orgs: [{ id: ORG_A, githubLogin: 'octo' }] });
    const app = await buildTestApp(repositories, { githubApp: null });
    const cookie = await login(app);
    const res = await app.inject({ method: 'GET', url: '/v1/github/repos', headers: { cookie } });
    expect(res.statusCode).toBe(503);
  });

  it('lists App repos with alreadyAdded cross-checked against the DB', async () => {
    const { repositories } = makeFakes({
      orgs: [{ id: ORG_A, githubLogin: 'octocat' }],
      repos: [
        {
          id: REPO_A,
          orgId: ORG_A,
          fullName: 'octocat/app',
          defaultBranch: 'main',
          githubRepoId: 1,
        },
      ],
    });
    // Keyed under USER_A's login (its session githubLogins is ['octocat']).
    const githubApp = makeGithubApp({
      octocat: [
        { githubRepoId: 1, fullName: 'octocat/app', defaultBranch: 'main', installationId: 99 },
        { githubRepoId: 2, fullName: 'octocat/lib', defaultBranch: 'trunk', installationId: 99 },
      ],
    });
    const app = await buildTestApp(repositories, { githubApp });
    const cookie = await login(app);
    const res = await app.inject({ method: 'GET', url: '/v1/github/repos', headers: { cookie } });
    expect(res.statusCode).toBe(200);
    const { repos } = res.json();
    expect(repos).toHaveLength(2);
    expect(repos.find((r: { githubRepoId: number }) => r.githubRepoId === 1).alreadyAdded).toBe(
      true,
    );
    const lib = repos.find((r: { githubRepoId: number }) => r.githubRepoId === 2);
    expect(lib.alreadyAdded).toBe(false);
    expect(lib.installationId).toBe(99);
    expect(lib.defaultBranch).toBe('trunk');
  });

  it('lists the installations the repos come from, each with its settings page', async () => {
    const { repositories } = makeFakes({ orgs: [{ id: ORG_A, githubLogin: 'octocat' }] });
    const githubApp = makeGithubApp({
      octocat: [
        { githubRepoId: 1, fullName: 'octocat/app', defaultBranch: 'main', installationId: 99 },
      ],
      'org-acme': [
        { githubRepoId: 2, fullName: 'org-acme/api', defaultBranch: 'main', installationId: 7 },
      ],
    });
    const app = await buildTestApp(repositories, { githubApp });
    const cookie = await login(app, {
      ...USER_A,
      githubLogins: ['org-acme', 'octocat', 'not-installed'],
    });
    const res = await app.inject({ method: 'GET', url: '/v1/github/repos', headers: { cookie } });
    expect(res.statusCode).toBe(200);
    // By account name; an account without the App has no installation.
    expect(res.json().installations).toEqual([
      {
        id: 99,
        login: 'octocat',
        accountType: 'User',
        repositorySelection: 'selected',
        settingsUrl: 'https://github.com/settings/installations/99',
      },
      {
        id: 7,
        login: 'org-acme',
        accountType: 'Organization',
        repositorySelection: 'selected',
        settingsUrl: 'https://github.com/organizations/org-acme/settings/installations/7',
      },
    ]);
  });

  it('flags a repo connected to another workspace as claimedElsewhere', async () => {
    const { repositories } = makeFakes({
      orgs: [{ id: ORG_A, githubLogin: 'octocat' }],
      // githubRepoId 1 is owned by ORG_B (a different workspace); 2 is unclaimed.
      repos: [
        {
          id: REPO_A,
          orgId: ORG_B,
          fullName: 'octocat/dots',
          defaultBranch: 'main',
          githubRepoId: 1,
        },
      ],
    });
    const githubApp = makeGithubApp({
      octocat: [
        { githubRepoId: 1, fullName: 'octocat/dots', defaultBranch: 'main', installationId: 10 },
        { githubRepoId: 2, fullName: 'octocat/free', defaultBranch: 'main', installationId: 10 },
      ],
    });
    const app = await buildTestApp(repositories, { githubApp });
    const cookie = await login(app, { ...USER_A, githubLogins: ['octocat'] });
    const res = await app.inject({ method: 'GET', url: '/v1/github/repos', headers: { cookie } });
    expect(res.statusCode).toBe(200);
    const { repos } = res.json();
    const claimed = repos.find((r: { githubRepoId: number }) => r.githubRepoId === 1);
    const free = repos.find((r: { githubRepoId: number }) => r.githubRepoId === 2);
    expect(claimed).toMatchObject({ alreadyAdded: false, claimedElsewhere: true });
    expect(free).toMatchObject({ alreadyAdded: false, claimedElsewhere: false });
  });

  it('returns an empty list when the org has no github login', async () => {
    const { repositories } = makeFakes({ orgs: [{ id: ORG_A, githubLogin: null }] });
    const app = await buildTestApp(repositories, { githubApp: makeGithubApp({}) });
    const cookie = await login(app);
    const res = await app.inject({ method: 'GET', url: '/v1/github/repos', headers: { cookie } });
    expect(res.statusCode).toBe(200);
    expect(res.json().repos).toEqual([]);
  });

  it('surfaces repos from an org install the user belongs to, deduped', async () => {
    const { repositories } = makeFakes({ orgs: [{ id: ORG_A, githubLogin: 'octocat' }] });
    const githubApp = makeGithubApp({
      octocat: [
        { githubRepoId: 1, fullName: 'octocat/dots', defaultBranch: 'main', installationId: 10 },
      ],
      acme: [
        { githubRepoId: 2, fullName: 'acme/api', defaultBranch: 'main', installationId: 20 },
        // Same repo id visible under two accounts must collapse to one entry.
        { githubRepoId: 1, fullName: 'octocat/dots', defaultBranch: 'main', installationId: 10 },
      ],
    });
    const app = await buildTestApp(repositories, { githubApp });
    // Session carries the org logins captured at login: personal + 'acme'.
    const cookie = await login(app, { ...USER_A, githubLogins: ['octocat', 'acme'] });
    const res = await app.inject({ method: 'GET', url: '/v1/github/repos', headers: { cookie } });
    expect(res.statusCode).toBe(200);
    const { repos } = res.json();
    expect(repos).toHaveLength(2);
    expect(repos.map((r: { fullName: string }) => r.fullName).sort()).toEqual([
      'acme/api',
      'octocat/dots',
    ]);
  });

  it('surfaces an org install discovered from an already-connected repo (stale session logins)', async () => {
    const { repositories } = makeFakes({
      orgs: [{ id: ORG_A, githubLogin: 'octocat' }],
      // A repo from 'acme' was connected earlier; 'acme' is NOT in the session
      // logins (the user installed the App on it after logging in).
      repos: [
        {
          id: REPO_A,
          orgId: ORG_A,
          githubRepoId: 2,
          fullName: 'acme/api',
          defaultBranch: 'main',
          installationId: 20,
        },
      ],
    });
    const githubApp = makeGithubApp({
      acme: [
        { githubRepoId: 2, fullName: 'acme/api', defaultBranch: 'main', installationId: 20 },
        { githubRepoId: 3, fullName: 'acme/web', defaultBranch: 'main', installationId: 20 },
      ],
    });
    const app = await buildTestApp(repositories, { githubApp });
    // Session only carries the personal login — 'acme' is missing.
    const cookie = await login(app, { ...USER_A, githubLogins: ['octocat'] });
    const res = await app.inject({ method: 'GET', url: '/v1/github/repos', headers: { cookie } });
    expect(res.statusCode).toBe(200);
    const { repos } = res.json();
    expect(repos.map((r: { fullName: string }) => r.fullName).sort()).toEqual([
      'acme/api',
      'acme/web',
    ]);
    // The already-connected repo is flagged; its sibling is addable.
    const connected = repos.find((r: { fullName: string }) => r.fullName === 'acme/api');
    expect(connected.alreadyAdded).toBe(true);
    const sibling = repos.find((r: { fullName: string }) => r.fullName === 'acme/web');
    expect(sibling.alreadyAdded).toBe(false);
  });

  it('returns an empty list when the session carries no account logins', async () => {
    const { repositories } = makeFakes({ orgs: [{ id: ORG_A, githubLogin: 'octo' }] });
    const app = await buildTestApp(repositories, { githubApp: makeGithubApp({}) });
    const cookie = await login(app, { ...USER_A, githubLogins: [] });
    const res = await app.inject({ method: 'GET', url: '/v1/github/repos', headers: { cookie } });
    expect(res.statusCode).toBe(200);
    expect(res.json().repos).toEqual([]);
  });
});

describe('POST /v1/repos', () => {
  it('401 without a session', async () => {
    const { repositories } = makeFakes({});
    const { jobs } = makeJobsSpy();
    const app = await buildTestApp(repositories, { jobs });
    const res = await app.inject({
      method: 'POST',
      url: '/v1/repos',
      payload: { githubRepoId: 1, fullName: 'octo/app', defaultBranch: 'main', installationId: 99 },
    });
    expect(res.statusCode).toBe(401);
  });

  it('adds the repo off and not indexed: no index state, no job', async () => {
    const { repositories, repos, ensured } = makeFakes({});
    const { jobs, calls } = makeJobsSpy();
    const app = await buildTestApp(repositories, { jobs });
    const cookie = await login(app);
    const res = await app.inject({
      method: 'POST',
      url: '/v1/repos',
      headers: { cookie },
      payload: { githubRepoId: 7, fullName: 'octo/app', defaultBranch: 'main', installationId: 99 },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.githubRepoId).toBe(7);
    expect(body.installationId).toBe(99);

    // Persisted under the caller's org, off: indexing it is its own step.
    expect(repos).toHaveLength(1);
    expect(repos[0]).toMatchObject({ orgId: ORG_A, enabled: false });
    expect(ensured).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  it('rejects connecting a repo already owned by another workspace (409)', async () => {
    // githubRepoId 7 is already connected to ORG_B; USER_A (ORG_A) can't claim it.
    const { repositories, repos } = makeFakes({
      repos: [
        { id: REPO_A, orgId: ORG_B, fullName: 'octo/app', defaultBranch: 'main', githubRepoId: 7 },
      ],
    });
    const { jobs, calls } = makeJobsSpy();
    const app = await buildTestApp(repositories, { jobs });
    const cookie = await login(app);
    const res = await app.inject({
      method: 'POST',
      url: '/v1/repos',
      headers: { cookie },
      payload: { githubRepoId: 7, fullName: 'octo/app', defaultBranch: 'main', installationId: 99 },
    });
    expect(res.statusCode).toBe(409);
    // No claim created for ORG_A, and nothing indexed.
    expect(repos.filter((r) => r.orgId === ORG_A)).toHaveLength(0);
    expect(calls).toHaveLength(0);
  });

  it('remembers the chosen prMiningLimit; its first index mines that many', async () => {
    const { repositories, repos } = makeFakes({});
    const { jobs, calls } = makeJobsSpy();
    const app = await buildTestApp(repositories, { jobs });
    const cookie = await login(app);
    const res = await app.inject({
      method: 'POST',
      url: '/v1/repos',
      headers: { cookie },
      payload: {
        githubRepoId: 7,
        fullName: 'octo/app',
        defaultBranch: 'main',
        installationId: 99,
        prMiningLimit: 500,
      },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().prMiningLimit).toBe(500);
    expect(repos[0].prMiningLimit).toBe(500);
    const index = await app.inject({
      method: 'POST',
      url: `/v1/repos/${res.json().id}/reindex`,
      headers: { cookie },
      payload: { enable: true },
    });
    expect(index.statusCode).toBe(202);
    expect(calls[0].data).toMatchObject({ prMiningLimit: 500 });
    // A big mine caps job expiration above pg-boss's 15-min default so it isn't
    // reclaimed mid-run.
    expect(calls[0].options?.expireInSeconds).toBe(indexJobExpireSeconds(500));
    expect(calls[0].options?.expireInSeconds as number).toBeGreaterThan(15 * 60);
  });

  it('rejects a prMiningLimit above the max', async () => {
    const { repositories } = makeFakes({});
    const { jobs } = makeJobsSpy();
    const app = await buildTestApp(repositories, { jobs });
    const cookie = await login(app);
    const res = await app.inject({
      method: 'POST',
      url: '/v1/repos',
      headers: { cookie },
      payload: {
        githubRepoId: 7,
        fullName: 'octo/app',
        defaultBranch: 'main',
        installationId: 99,
        prMiningLimit: 1001,
      },
    });
    expect(res.statusCode).toBe(400);
  });

  it('is idempotent: re-POST upserts the same repo (no duplicate row)', async () => {
    const { repositories, repos } = makeFakes({});
    const { jobs } = makeJobsSpy();
    const app = await buildTestApp(repositories, { jobs });
    const cookie = await login(app);
    const payload = {
      githubRepoId: 7,
      fullName: 'octo/app',
      defaultBranch: 'main',
      installationId: 99,
    };
    const first = await app.inject({
      method: 'POST',
      url: '/v1/repos',
      headers: { cookie },
      payload,
    });
    const second = await app.inject({
      method: 'POST',
      url: '/v1/repos',
      headers: { cookie },
      payload: { ...payload, defaultBranch: 'trunk' },
    });
    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(201);
    expect(first.json().id).toBe(second.json().id);
    expect(repos).toHaveLength(1);
    expect(repos[0].defaultBranch).toBe('trunk');
  });

  it('takes the name and branch from GitHub when the user can write to the repo', async () => {
    const { repositories, repos } = makeFakes({});
    const { jobs } = makeJobsSpy();
    const githubApp = makeGithubApp(
      {},
      {},
      { 5: [{ id: 77, full_name: 'octo/real-name', default_branch: 'trunk' }] },
      { 'octo/real-name': 'write' },
    );
    const app = await buildTestApp(repositories, { jobs, githubApp });
    const cookie = await login(app);
    const res = await app.inject({
      method: 'POST',
      url: '/v1/repos',
      headers: { cookie },
      payload: {
        githubRepoId: 77,
        fullName: 'octo/real-name',
        defaultBranch: 'x',
        installationId: 5,
      },
    });
    expect(res.statusCode).toBe(201);
    expect(repos[0]).toMatchObject({ fullName: 'octo/real-name', defaultBranch: 'trunk' });
  });

  it('403 when the repo is not under that installation, the id is wrong, or the user cannot write', async () => {
    const { repositories, repos } = makeFakes({});
    const { jobs, calls } = makeJobsSpy();
    const githubApp = makeGithubApp(
      {},
      {},
      {
        5: [{ id: 77, full_name: 'victim/repo', default_branch: 'main' }],
        6: [{ id: 88, full_name: 'octo/mine', default_branch: 'main' }],
      },
      { 'victim/repo': 'read' },
    );
    const app = await buildTestApp(repositories, { jobs, githubApp });
    const cookie = await login(app);
    for (const payload of [
      // Read access isn't enough (a public repo is readable by anyone).
      { githubRepoId: 77, fullName: 'victim/repo', defaultBranch: 'main', installationId: 5 },
      // Not under the installation named.
      { githubRepoId: 77, fullName: 'victim/repo', defaultBranch: 'main', installationId: 6 },
      // The name and the id don't match.
      { githubRepoId: 99, fullName: 'octo/mine', defaultBranch: 'main', installationId: 6 },
    ]) {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/repos',
        headers: { cookie },
        payload,
      });
      expect(res.statusCode).toBe(403);
    }
    expect(repos).toHaveLength(0);
    expect(calls).toHaveLength(0);
  });

  it('503 when the job queue is not configured', async () => {
    const { repositories } = makeFakes({});
    const app = await buildTestApp(repositories, { jobs: null });
    const cookie = await login(app);
    const res = await app.inject({
      method: 'POST',
      url: '/v1/repos',
      headers: { cookie },
      payload: { githubRepoId: 1, fullName: 'octo/app', defaultBranch: 'main', installationId: 99 },
    });
    expect(res.statusCode).toBe(503);
  });
});

describe('repository on/off', () => {
  const mk = (over: Partial<SeedRepo> & { id: string }): SeedRepo => ({
    orgId: ORG_A,
    fullName: `octo/${over.id.slice(0, 6)}`,
    defaultBranch: 'main',
    githubRepoId: Math.floor(Math.random() * 1e9),
    installationId: 5,
    ...over,
  });

  it('turning on: a repo with an index comes back on; one never indexed is left to Index', async () => {
    const indexed = mk({ id: randomUUID(), enabled: false });
    const fresh = mk({ id: randomUUID(), enabled: false });
    const { repositories, repos } = makeFakes({
      repos: [indexed, fresh],
      indexStates: [{ orgId: ORG_A, repoId: indexed.id, status: 'READY' }],
    });
    const { jobs, calls } = makeJobsSpy();
    const app = await buildTestApp(repositories, { jobs });
    const cookie = await login(app);
    const res = await app.inject({
      method: 'PATCH',
      url: '/v1/repos/enabled',
      headers: { cookie },
      payload: { repoIds: 'all', enabled: true },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).not.toHaveProperty('slots');
    const byId = new Map(body.results.map((r: { id: string }) => [r.id, r]));
    expect(byId.get(indexed.id)).toEqual({ id: indexed.id, enabled: true, indexing: false });
    expect(byId.get(fresh.id)).toMatchObject({ enabled: false, skipped: 'not_indexed' });
    expect(repos.find((r) => r.id === fresh.id)).toMatchObject({ enabled: false });
    // The switch never starts an index.
    expect(calls).toHaveLength(0);
  });

  it('turning on has no limit: every repo past its first index comes on', async () => {
    const ids = [randomUUID(), randomUUID(), randomUUID()];
    const { repositories, repos } = makeFakes({
      repos: ids.map((id) => mk({ id, enabled: false })),
      indexStates: ids.map((repoId) => ({ orgId: ORG_A, repoId, status: 'READY' })),
    });
    const app = await buildTestApp(repositories, { jobs: makeJobsSpy().jobs });
    const cookie = await login(app);
    const res = await app.inject({
      method: 'PATCH',
      url: '/v1/repos/enabled',
      headers: { cookie },
      payload: { repoIds: ids, enabled: true },
    });
    const results = res.json().results as Array<{ enabled: boolean; skipped?: string }>;
    expect(results.filter((r) => r.enabled)).toHaveLength(3);
    expect(repos.filter((r) => r.enabled)).toHaveLength(3);
  });

  it('first index: turns an off repo on with its review mode, ahead of background work', async () => {
    const a = mk({ id: randomUUID(), enabled: false, reviewTriggerMode: 'on_open_and_commit' });
    const { repositories, repos, indexStates } = makeFakes({ repos: [a] });
    const { jobs, calls } = makeJobsSpy();
    const app = await buildTestApp(repositories, { jobs });
    const cookie = await login(app);
    const res = await app.inject({
      method: 'POST',
      url: `/v1/repos/${a.id}/reindex`,
      headers: { cookie },
      payload: { enable: true, reviewTriggerMode: 'manual', prMiningLimit: 50 },
    });
    expect(res.statusCode).toBe(202);
    expect(repos[0]).toMatchObject({ enabled: true, reviewTriggerMode: 'manual' });
    expect(indexStates.find((s) => s.repoId === a.id)?.status).toBe('PENDING');
    expect(calls).toHaveLength(1);
    expect(calls[0].data).toMatchObject({ repoId: a.id, prMiningLimit: 50 });
    expect(calls[0].options).toMatchObject({ priority: 10 }); // on demand
  });

  it('off before its first index ran: the job goes; on again needs Index', async () => {
    const a = mk({ id: randomUUID(), enabled: false });
    const { repositories, indexStates } = makeFakes({ repos: [a] });
    const { jobs, calls, purged } = makeJobsSpy();
    const app = await buildTestApp(repositories, { jobs });
    const cookie = await login(app);
    const turn = (enabled: boolean) =>
      app.inject({
        method: 'PATCH',
        url: '/v1/repos/enabled',
        headers: { cookie },
        payload: { repoIds: [a.id], enabled },
      });
    await app.inject({
      method: 'POST',
      url: `/v1/repos/${a.id}/reindex`,
      headers: { cookie },
      payload: { enable: true },
    });
    expect(calls).toHaveLength(1);

    // Off: the queued job goes, and the "pending" with it.
    expect((await turn(false)).statusCode).toBe(200);
    expect(purged).toEqual([a.id]);
    expect(indexStates.some((s) => s.repoId === a.id)).toBe(false);

    // On again doesn't index behind the owner's back.
    expect((await turn(true)).json().results[0]).toMatchObject({ skipped: 'not_indexed' });
    expect(calls).toHaveLength(1);
  });

  it('an off repo whose first index failed still needs Index; one indexed before does not', async () => {
    const failed = mk({ id: randomUUID(), enabled: false });
    const before = mk({ id: randomUUID(), enabled: false });
    const { repositories } = makeFakes({
      repos: [failed, before],
      indexStates: [
        { orgId: ORG_A, repoId: failed.id, status: 'FAILED' },
        { orgId: ORG_A, repoId: before.id, status: 'FAILED', lastIndexedSha: 'abc' },
      ],
    });
    const app = await buildTestApp(repositories, { jobs: makeJobsSpy().jobs });
    const cookie = await login(app);
    const res = await app.inject({
      method: 'PATCH',
      url: '/v1/repos/enabled',
      headers: { cookie },
      payload: { repoIds: [failed.id, before.id], enabled: true },
    });
    const byId = new Map(res.json().results.map((r: { id: string }) => [r.id, r]));
    expect(byId.get(failed.id)).toMatchObject({ enabled: false, skipped: 'not_indexed' });
    expect(byId.get(before.id)).toMatchObject({ enabled: true });
  });

  it('bulk index: never-indexed repos are indexed in the order given, with one mode and budget', async () => {
    const [a, b, c] = [1, 2, 3].map(() =>
      mk({ id: randomUUID(), enabled: false, reviewTriggerMode: 'on_open_and_commit' }),
    );
    // Already indexed (off): not this action's to turn on.
    const indexedOff = mk({ id: randomUUID(), enabled: false });
    const { repositories, repos } = makeFakes({
      repos: [a, b, c, indexedOff].map((r) => r!),
      indexStates: [{ orgId: ORG_A, repoId: indexedOff.id, status: 'READY' }],
    });
    const { jobs, calls } = makeJobsSpy();
    const app = await buildTestApp(repositories, { jobs });
    const cookie = await login(app);
    const res = await app.inject({
      method: 'POST',
      url: '/v1/repos/index',
      headers: { cookie },
      payload: {
        repoIds: [c!.id, indexedOff.id, a!.id, randomUUID(), b!.id],
        reviewTriggerMode: 'manual',
        prMiningLimit: 40,
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toEqual({
      results: [
        { id: c!.id, enabled: true, indexing: true },
        { id: a!.id, enabled: true, indexing: true },
        { id: b!.id, enabled: true, indexing: true },
      ],
    });
    const byId = new Map(repos.map((r) => [r.id, r]));
    expect(byId.get(c!.id)).toMatchObject({ reviewTriggerMode: 'manual', prMiningLimit: 40 });
    expect(byId.get(indexedOff.id)).toMatchObject({ enabled: false });
    // Background indexes, spaced out (not on-demand priority).
    expect(calls.map((call) => call.data)).toMatchObject([
      { repoId: c!.id, prMiningLimit: 40 },
      { repoId: a!.id, prMiningLimit: 40 },
      { repoId: b!.id, prMiningLimit: 40 },
    ]);
    expect(calls[0]!.options).not.toHaveProperty('priority');
    expect(calls[1]!.options).toMatchObject({ startAfterSeconds: expect.any(Number) });
    expect(calls[1]!.options!.startAfterSeconds).toBeGreaterThan(0);
  });

  it('turning off drops queued jobs; a viewer cannot switch', async () => {
    const a = mk({ id: randomUUID() });
    const { repositories, repos } = makeFakes({
      repos: [a],
      indexStates: [{ orgId: ORG_A, repoId: a.id, status: 'READY' }],
      memberships: [{ orgId: ORG_A, githubUserId: 9999, githubLogin: 'viewer', role: 'viewer' }],
    });
    const { jobs, purged } = makeJobsSpy();
    const app = await buildTestApp(repositories, { jobs });
    const cookie = await login(app);
    const res = await app.inject({
      method: 'PATCH',
      url: '/v1/repos/enabled',
      headers: { cookie },
      payload: { repoIds: [a.id], enabled: false },
    });
    expect(res.json()).toEqual({ results: [{ id: a.id, enabled: false, indexing: false }] });
    expect(repos[0]).toMatchObject({ enabled: false });
    expect(purged).toEqual([a.id]);

    const viewer = await login(app, {
      userId: randomUUID(),
      orgId: ORG_A,
      role: 'viewer',
      githubUserId: 9999,
      githubLogin: 'viewer',
      githubLogins: ['viewer'],
    });
    const denied = await app.inject({
      method: 'PATCH',
      url: '/v1/repos/enabled',
      headers: { cookie: viewer },
      payload: { repoIds: 'all', enabled: true },
    });
    expect(denied.statusCode).toBe(403);
  });

  it('the repo list carries no slot state', async () => {
    const on = mk({ id: randomUUID() });
    const off = mk({ id: randomUUID(), enabled: false });
    const { repositories } = makeFakes({ repos: [on, off] });
    const app = await buildTestApp(repositories);
    const cookie = await login(app);
    const res = await app.inject({ method: 'GET', url: '/v1/repos', headers: { cookie } });
    const byId = new Map(
      res.json().repos.map((r: { id: string }) => [r.id, r]) as Array<[string, object]>,
    );
    expect(byId.get(on.id)).toMatchObject({ enabled: true });
    expect(byId.get(off.id)).toMatchObject({ enabled: false });
    for (const r of byId.values()) {
      expect(r).not.toHaveProperty('countsTowardLimit');
      expect(r).not.toHaveProperty('overLimit');
      expect(r).not.toHaveProperty('slotClaimedAt');
    }
    expect(
      (await app.inject({ method: 'GET', url: '/v1/repos/slots', headers: { cookie } })).statusCode,
    ).toBe(404);
  });

  it('Reindex refuses an off repo, and re-indexes one that is on', async () => {
    const on = mk({ id: randomUUID(), reviewTriggerMode: 'manual' });
    const off = mk({ id: randomUUID(), enabled: false });
    const { repositories } = makeFakes({ repos: [on, off] });
    const { jobs, calls } = makeJobsSpy();
    const app = await buildTestApp(repositories, { jobs });
    const cookie = await login(app);
    const run = (id: string) =>
      app.inject({
        method: 'POST',
        url: `/v1/repos/${id}/reindex`,
        headers: { cookie },
        payload: {},
      });
    expect((await run(off.id)).json()).toMatchObject({ code: 'repo_off' });
    expect(calls).toHaveLength(0);
    expect((await run(on.id)).statusCode).toBe(202);
    expect(calls.map((c) => c.queue)).toEqual(['index-repo']);
  });
});

describe('new repos take the workspace defaults', () => {
  const DEFAULTS: RepoDefaults = {
    newRepoEnabled: false,
    reviewTriggerMode: 'on_open',
    reviewCheckMode: 'blocking',
    reviewBranchMode: 'custom',
    reviewBranchPatterns: ['release/*'],
    reviewDependencyPrs: true,
    prMiningLimit: 40,
  };
  const SETTINGS = {
    reviewTriggerMode: 'on_open',
    reviewCheckMode: 'blocking',
    reviewBranchMode: 'custom',
    reviewBranchPatterns: ['release/*'],
    reviewDependencyPrs: true,
    prMiningLimit: 40,
  };

  it('Add: a new repo takes them (a PR budget sent with it still wins)', async () => {
    const { repositories, repos } = makeFakes({ repoDefaults: DEFAULTS });
    const { jobs, calls } = makeJobsSpy();
    const app = await buildTestApp(repositories, { jobs });
    const cookie = await login(app);
    const add = (githubRepoId: number, extra: object = {}) =>
      app.inject({
        method: 'POST',
        url: '/v1/repos',
        headers: { cookie },
        payload: {
          githubRepoId,
          fullName: `octo/r${githubRepoId}`,
          defaultBranch: 'main',
          installationId: 99,
          ...extra,
        },
      });
    expect((await add(1)).statusCode).toBe(201);
    expect((await add(2, { prMiningLimit: 300 })).statusCode).toBe(201);
    expect(repos.find((r) => r.githubRepoId === 1)).toMatchObject(SETTINGS);
    expect(repos.find((r) => r.githubRepoId === 2)).toMatchObject({
      ...SETTINGS,
      prMiningLimit: 300,
    });
    expect(calls).toHaveLength(0);
  });

  it("Add: re-adding an existing repo keeps the repo's own settings", async () => {
    const existing: SeedRepo = {
      id: randomUUID(),
      orgId: ORG_A,
      fullName: 'octo/kept',
      defaultBranch: 'main',
      githubRepoId: 8200,
      installationId: 5,
    };
    const { repositories, repos } = makeFakes({ repos: [existing], repoDefaults: DEFAULTS });
    const { jobs } = makeJobsSpy();
    const app = await buildTestApp(repositories, { jobs });
    const cookie = await login(app);
    const res = await app.inject({
      method: 'POST',
      url: '/v1/repos',
      headers: { cookie },
      payload: {
        githubRepoId: existing.githubRepoId,
        fullName: existing.fullName,
        defaultBranch: 'main',
        installationId: 5,
      },
    });
    expect(res.statusCode).toBe(201);
    expect(repos[0]).toMatchObject({
      reviewCheckMode: 'advisory',
      reviewTriggerMode: 'on_open_and_commit',
    });
  });
});

describe('GET /v1/github/app', () => {
  it('returns the install link per review mode, its state signed for this session', async () => {
    const { repositories } = makeFakes({});
    const githubApp = {
      ...makeGithubApp({}),
      app: { octokit: { request: async () => ({ data: { slug: 'tently-test' } }) } },
    } as unknown as GitHubApp;
    const app = await buildTestApp(repositories, { githubApp });
    const cookie = await login(app);
    const res = await app.inject({ method: 'GET', url: '/v1/github/app', headers: { cookie } });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.installUrl).toBe('https://github.com/apps/tently-test/installations/new');
    for (const mode of ['manual', 'on_open', 'on_open_and_commit'] as const) {
      const state = new URL(body.installUrls[mode]).searchParams.get('state') ?? undefined;
      expect(verifyInstallState(SECRET, { orgId: ORG_A, userId: USER_A.userId }, state)).toBe(mode);
    }
  });
});

describe('PATCH /v1/repos/settings (bulk)', () => {
  const mk = (id: string, orgId: string, githubRepoId: number) => ({
    id,
    orgId,
    githubRepoId,
    fullName: `octo/r${githubRepoId}`,
    defaultBranch: 'main',
  });

  it('switches every repo in the workspace, and none in another', async () => {
    const mine = [mk(randomUUID(), ORG_A, 1), mk(randomUUID(), ORG_A, 2)];
    const theirs = mk(randomUUID(), ORG_B, 3);
    const { repositories, repos } = makeFakes({ repos: [...mine, theirs] });
    const app = await buildTestApp(repositories);
    const cookie = await login(app);
    const res = await app.inject({
      method: 'PATCH',
      url: '/v1/repos/settings',
      headers: { cookie },
      payload: { repoIds: 'all', settings: { reviewTriggerMode: 'manual' } },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ updated: 2 });
    expect(repos.filter((r) => r.orgId === ORG_A).map((r) => r.reviewTriggerMode)).toEqual([
      'manual',
      'manual',
    ]);
    expect(repos.find((r) => r.orgId === ORG_B)?.reviewTriggerMode).toBe('on_open_and_commit');
  });

  it('counts only the repos that change', async () => {
    const quiet = { ...mk(randomUUID(), ORG_A, 1), reviewTriggerMode: 'manual' as const };
    const loud = mk(randomUUID(), ORG_A, 2);
    const { repositories } = makeFakes({ repos: [quiet, loud] });
    const app = await buildTestApp(repositories);
    const cookie = await login(app);
    const res = await app.inject({
      method: 'PATCH',
      url: '/v1/repos/settings',
      headers: { cookie },
      payload: { repoIds: 'all', settings: { reviewTriggerMode: 'manual' } },
    });
    expect(res.json()).toEqual({ updated: 1 });
  });

  it('switches only the listed repos', async () => {
    const a = mk(randomUUID(), ORG_A, 1);
    const b = mk(randomUUID(), ORG_A, 2);
    const { repositories, repos } = makeFakes({ repos: [a, b] });
    const app = await buildTestApp(repositories);
    const cookie = await login(app);
    const res = await app.inject({
      method: 'PATCH',
      url: '/v1/repos/settings',
      headers: { cookie },
      payload: { repoIds: [a.id], settings: { reviewCheckMode: 'blocking' } },
    });
    expect(res.json()).toEqual({ updated: 1 });
    expect(repos.find((r) => r.id === a.id)?.reviewCheckMode).toBe('blocking');
    expect(repos.find((r) => r.id === b.id)?.reviewCheckMode).toBe('advisory');
  });

  it('rejects an empty change, an unknown setting, and a non-owner', async () => {
    const { repositories } = makeFakes({
      repos: [mk(randomUUID(), ORG_A, 1)],
      memberships: [{ orgId: ORG_A, githubUserId: 9999, githubLogin: 'member', role: 'member' }],
    });
    const app = await buildTestApp(repositories);
    const owner = await login(app);
    for (const settings of [
      {},
      { reviewBranchMode: 'custom' },
      { reviewBranchPatterns: ['release/*'] },
      { reviewTriggerMode: 'never' },
      { indexNow: true },
    ]) {
      const res = await app.inject({
        method: 'PATCH',
        url: '/v1/repos/settings',
        headers: { cookie: owner },
        payload: { repoIds: 'all', settings },
      });
      expect(res.statusCode).toBe(400);
    }
    const member = await login(app, {
      userId: randomUUID(),
      orgId: ORG_A,
      role: 'member',
      githubUserId: 9999,
      githubLogin: 'member',
      githubLogins: ['member'],
    });
    const res = await app.inject({
      method: 'PATCH',
      url: '/v1/repos/settings',
      headers: { cookie: member },
      payload: { repoIds: 'all', settings: { reviewTriggerMode: 'manual' } },
    });
    expect(res.statusCode).toBe(403);
  });
});

describe('POST /v1/repos/:id/reindex', () => {
  const seedRepo = {
    id: REPO_A,
    orgId: ORG_A,
    githubRepoId: 7,
    fullName: 'octo/app',
    defaultBranch: 'main',
    installationId: 99,
    prMiningLimit: 100,
  };

  it('a never-indexed repo with no installation gets 409 and DISCONNECTED, not a 500', async () => {
    const { repositories, ensured } = makeFakes({
      repos: [{ ...seedRepo, installationId: null }],
    });
    const { jobs, calls } = makeJobsSpy();
    const app = await buildTestApp(repositories, { jobs });
    const cookie = await login(app);
    const res = await app.inject({
      method: 'POST',
      url: `/v1/repos/${REPO_A}/reindex`,
      headers: { cookie },
      payload: {},
    });
    expect(res.statusCode).toBe(409);
    expect(ensured).toEqual([{ orgId: ORG_A, repoId: REPO_A }]);
    expect(calls).toHaveLength(0);
  });

  it('indexes a repo that was never indexed (no state row yet)', async () => {
    const { repositories, ensured } = makeFakes({ repos: [seedRepo] });
    const { jobs, calls } = makeJobsSpy();
    const app = await buildTestApp(repositories, { jobs });
    const cookie = await login(app);
    const res = await app.inject({
      method: 'POST',
      url: `/v1/repos/${REPO_A}/reindex`,
      headers: { cookie },
      payload: {},
    });
    expect(res.statusCode).toBe(202);
    expect(ensured).toEqual([{ orgId: ORG_A, repoId: REPO_A }]);
    expect(calls).toHaveLength(1);
    // A click runs ahead of background indexes.
    expect(calls[0].data).toMatchObject({ trigger: 'on_demand' });
    expect(calls[0].options).toMatchObject({ priority: 10 });
  });

  it('reuses the stored prMiningLimit when the body omits one', async () => {
    const { repositories, repos } = makeFakes({ repos: [{ ...seedRepo, prMiningLimit: 250 }] });
    const { jobs, calls } = makeJobsSpy();
    const app = await buildTestApp(repositories, { jobs });
    const cookie = await login(app);
    const res = await app.inject({
      method: 'POST',
      url: `/v1/repos/${REPO_A}/reindex`,
      headers: { cookie },
      payload: {},
    });
    expect(res.statusCode).toBe(202);
    expect(calls[0].data).toMatchObject({ prMiningLimit: 250 });
    // Unchanged.
    expect(repos[0].prMiningLimit).toBe(250);
  });

  it('remembers a new prMiningLimit and enqueues with it', async () => {
    const { repositories, repos } = makeFakes({ repos: [{ ...seedRepo, prMiningLimit: 100 }] });
    const { jobs, calls } = makeJobsSpy();
    const app = await buildTestApp(repositories, { jobs });
    const cookie = await login(app);
    const res = await app.inject({
      method: 'POST',
      url: `/v1/repos/${REPO_A}/reindex`,
      headers: { cookie },
      payload: { prMiningLimit: 800 },
    });
    expect(res.statusCode).toBe(202);
    expect(repos[0].prMiningLimit).toBe(800);
    expect(calls[0].data).toMatchObject({ prMiningLimit: 800 });
  });

  it('marks the repo DISCONNECTED and 409s when the App installation is gone', async () => {
    const { repositories } = makeFakes({
      repos: [seedRepo],
      indexStates: [{ orgId: ORG_A, repoId: REPO_A, status: 'READY' }],
    });
    const { jobs, calls } = makeJobsSpy();
    const githubApp = {
      async isInstallationAlive() {
        return false;
      },
    } as unknown as GitHubApp;
    const app = await buildTestApp(repositories, { jobs, githubApp });
    const cookie = await login(app);
    const res = await app.inject({
      method: 'POST',
      url: `/v1/repos/${REPO_A}/reindex`,
      headers: { cookie },
      payload: {},
    });
    expect(res.statusCode).toBe(409);
    // No job enqueued for an unreachable repo…
    expect(calls).toHaveLength(0);
    // …and the repo is marked so the UI can prompt a reconnect.
    const state = await repositories.indexState.get(ORG_A, REPO_A);
    expect(state?.status).toBe('DISCONNECTED');
  });

  it('re-indexes when the App installation is still alive', async () => {
    const { repositories } = makeFakes({ repos: [seedRepo] });
    const { jobs, calls } = makeJobsSpy();
    const githubApp = {
      async isInstallationAlive() {
        return true;
      },
    } as unknown as GitHubApp;
    const app = await buildTestApp(repositories, { jobs, githubApp });
    const cookie = await login(app);
    const res = await app.inject({
      method: 'POST',
      url: `/v1/repos/${REPO_A}/reindex`,
      headers: { cookie },
      payload: {},
    });
    expect(res.statusCode).toBe(202);
    expect(calls).toHaveLength(1);
  });
});

describe('DELETE /v1/repos/:id', () => {
  it('removes an org repo', async () => {
    const { repositories, repos } = makeFakes({
      repos: [{ id: REPO_A, orgId: ORG_A, fullName: 'octo/app', defaultBranch: 'main' }],
    });
    const app = await buildTestApp(repositories);
    const cookie = await login(app);
    const res = await app.inject({
      method: 'DELETE',
      url: `/v1/repos/${REPO_A}`,
      headers: { cookie },
    });
    expect(res.statusCode).toBe(204);
    expect(repos).toHaveLength(0);
  });

  it('records the delete in the workspace activity log', async () => {
    const base = makeFakes({
      repos: [{ id: REPO_A, orgId: ORG_A, fullName: 'octo/app', defaultBranch: 'main' }],
    });
    const events: Array<{ orgId: string; action: string; subjectLabel: string | null }> = [];
    const repositories = {
      ...base.repositories,
      audit: {
        async record(orgId: string, e: { action: string; subjectLabel: string | null }) {
          events.push({ orgId, action: e.action, subjectLabel: e.subjectLabel });
        },
        async list() {
          return { events: [], nextCursor: null };
        },
      },
    } as Repositories;
    const app = await buildTestApp(repositories);
    const cookie = await login(app);
    await app.inject({ method: 'DELETE', url: `/v1/repos/${REPO_A}`, headers: { cookie } });
    expect(events).toEqual([{ orgId: ORG_A, action: 'repo.deleted', subjectLabel: 'octo/app' }]);
  });

  it('404 for a repo in another org', async () => {
    const { repositories } = makeFakes({
      repos: [{ id: REPO_A, orgId: ORG_B, fullName: 'octo/app', defaultBranch: 'main' }],
    });
    const { jobs, purged } = makeJobsSpy();
    const app = await buildTestApp(repositories, { jobs });
    const cookie = await login(app);
    const res = await app.inject({
      method: 'DELETE',
      url: `/v1/repos/${REPO_A}`,
      headers: { cookie },
    });
    expect(res.statusCode).toBe(404);
    // A cross-org 404 must not purge (or touch) another org's jobs.
    expect(purged).toEqual([]);
  });

  it('purges pending jobs for the repo before deleting it', async () => {
    const { repositories, repos } = makeFakes({
      repos: [{ id: REPO_A, orgId: ORG_A, fullName: 'octo/app', defaultBranch: 'main' }],
    });
    const { jobs, purged } = makeJobsSpy();
    const app = await buildTestApp(repositories, { jobs });
    const cookie = await login(app);
    const res = await app.inject({
      method: 'DELETE',
      url: `/v1/repos/${REPO_A}`,
      headers: { cookie },
    });
    expect(res.statusCode).toBe(204);
    expect(purged).toEqual([REPO_A]);
    expect(repos).toHaveLength(0);
  });
});

describe('PATCH /v1/repos/:id/settings', () => {
  it('updates branch targeting to a custom pattern set', async () => {
    const { repositories, repos } = makeFakes({
      repos: [
        { id: REPO_A, orgId: ORG_A, githubRepoId: 7, fullName: 'octo/app', defaultBranch: 'main' },
      ],
    });
    const app = await buildTestApp(repositories);
    const cookie = await login(app);
    const res = await app.inject({
      method: 'PATCH',
      url: `/v1/repos/${REPO_A}/settings`,
      headers: { cookie },
      payload: { mode: 'custom', patterns: ['develop', 'release/*'] },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      reviewBranchMode: 'custom',
      reviewBranchPatterns: ['develop', 'release/*'],
    });
    expect(repos[0].reviewBranchMode).toBe('custom');
    expect(repos[0].reviewBranchPatterns).toEqual(['develop', 'release/*']);
  });

  it('clears patterns when the mode is not custom', async () => {
    const { repositories, repos } = makeFakes({
      repos: [
        {
          id: REPO_A,
          orgId: ORG_A,
          githubRepoId: 7,
          fullName: 'octo/app',
          defaultBranch: 'main',
          reviewBranchMode: 'custom',
          reviewBranchPatterns: ['release/*'],
        },
      ],
    });
    const app = await buildTestApp(repositories);
    const cookie = await login(app);
    const res = await app.inject({
      method: 'PATCH',
      url: `/v1/repos/${REPO_A}/settings`,
      headers: { cookie },
      payload: { mode: 'all', patterns: [] },
    });
    expect(res.statusCode).toBe(200);
    expect(repos[0].reviewBranchMode).toBe('all');
    expect(repos[0].reviewBranchPatterns).toEqual([]);
  });

  it('rejects custom mode with no patterns (422)', async () => {
    const { repositories } = makeFakes({
      repos: [
        { id: REPO_A, orgId: ORG_A, githubRepoId: 7, fullName: 'octo/app', defaultBranch: 'main' },
      ],
    });
    const app = await buildTestApp(repositories);
    const cookie = await login(app);
    const res = await app.inject({
      method: 'PATCH',
      url: `/v1/repos/${REPO_A}/settings`,
      headers: { cookie },
      payload: { mode: 'custom', patterns: [] },
    });
    expect(res.statusCode).toBe(400);
  });

  it('updates the review trigger mode', async () => {
    const { repositories, repos } = makeFakes({
      repos: [
        { id: REPO_A, orgId: ORG_A, githubRepoId: 7, fullName: 'octo/app', defaultBranch: 'main' },
      ],
    });
    const app = await buildTestApp(repositories);
    const cookie = await login(app);
    const res = await app.inject({
      method: 'PATCH',
      url: `/v1/repos/${REPO_A}/settings`,
      headers: { cookie },
      payload: { mode: 'default_only', patterns: [], reviewTriggerMode: 'on_open' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ reviewTriggerMode: 'on_open' });
    expect(repos[0].reviewTriggerMode).toBe('on_open');
  });

  it('updates the review check mode and leaves it untouched on a branch-only save', async () => {
    const { repositories, repos } = makeFakes({
      repos: [
        { id: REPO_A, orgId: ORG_A, githubRepoId: 7, fullName: 'octo/app', defaultBranch: 'main' },
      ],
    });
    const app = await buildTestApp(repositories);
    const cookie = await login(app);

    const set = await app.inject({
      method: 'PATCH',
      url: `/v1/repos/${REPO_A}/settings`,
      headers: { cookie },
      payload: { mode: 'default_only', patterns: [], reviewCheckMode: 'blocking' },
    });
    expect(set.statusCode).toBe(200);
    expect(set.json()).toMatchObject({ reviewCheckMode: 'blocking' });
    expect(repos[0].reviewCheckMode).toBe('blocking');

    // A later branch-only save must not reset it to the default.
    const branchOnly = await app.inject({
      method: 'PATCH',
      url: `/v1/repos/${REPO_A}/settings`,
      headers: { cookie },
      payload: { mode: 'all', patterns: [] },
    });
    expect(branchOnly.json()).toMatchObject({ reviewCheckMode: 'blocking' });
    expect(repos[0].reviewCheckMode).toBe('blocking');
  });

  it('turns dependency-PR reviews on and leaves them untouched on a branch-only save', async () => {
    const { repositories, repos } = makeFakes({
      repos: [
        { id: REPO_A, orgId: ORG_A, githubRepoId: 7, fullName: 'octo/app', defaultBranch: 'main' },
      ],
    });
    const app = await buildTestApp(repositories);
    const cookie = await login(app);

    const list = await app.inject({ method: 'GET', url: '/v1/repos', headers: { cookie } });
    expect(list.json().repos[0]).toMatchObject({ reviewDependencyPrs: false });

    const set = await app.inject({
      method: 'PATCH',
      url: `/v1/repos/${REPO_A}/settings`,
      headers: { cookie },
      payload: { mode: 'default_only', patterns: [], reviewDependencyPrs: true },
    });
    expect(set.statusCode).toBe(200);
    expect(set.json()).toMatchObject({ reviewDependencyPrs: true });
    expect(repos[0].reviewDependencyPrs).toBe(true);

    const branchOnly = await app.inject({
      method: 'PATCH',
      url: `/v1/repos/${REPO_A}/settings`,
      headers: { cookie },
      payload: { mode: 'all', patterns: [] },
    });
    expect(branchOnly.json()).toMatchObject({ reviewDependencyPrs: true });
  });

  it('leaves the trigger mode untouched on a branch-only save', async () => {
    const { repositories, repos } = makeFakes({
      repos: [
        {
          id: REPO_A,
          orgId: ORG_A,
          githubRepoId: 7,
          fullName: 'octo/app',
          defaultBranch: 'main',
          reviewTriggerMode: 'manual',
        },
      ],
    });
    const app = await buildTestApp(repositories);
    const cookie = await login(app);
    const res = await app.inject({
      method: 'PATCH',
      url: `/v1/repos/${REPO_A}/settings`,
      headers: { cookie },
      payload: { mode: 'all', patterns: [] },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ reviewBranchMode: 'all', reviewTriggerMode: 'manual' });
    expect(repos[0].reviewTriggerMode).toBe('manual');
  });

  it('404 for a repo in another org', async () => {
    const { repositories } = makeFakes({
      repos: [{ id: REPO_A, orgId: ORG_B, fullName: 'octo/app', defaultBranch: 'main' }],
    });
    const app = await buildTestApp(repositories);
    const cookie = await login(app);
    const res = await app.inject({
      method: 'PATCH',
      url: `/v1/repos/${REPO_A}/settings`,
      headers: { cookie },
      payload: { mode: 'all', patterns: [] },
    });
    expect(res.statusCode).toBe(404);
  });
});

describe('GET /v1/repos/:id/branches', () => {
  it('returns the repo branch names from GitHub', async () => {
    const { repositories } = makeFakes({
      repos: [
        {
          id: REPO_A,
          orgId: ORG_A,
          githubRepoId: 7,
          fullName: 'octo/app',
          defaultBranch: 'main',
          installationId: 99,
        },
      ],
    });
    const githubApp = makeGithubApp({}, { 'octo/app': ['main', 'develop', 'release/1.2'] });
    const app = await buildTestApp(repositories, { githubApp });
    const cookie = await login(app);
    const res = await app.inject({
      method: 'GET',
      url: `/v1/repos/${REPO_A}/branches`,
      headers: { cookie },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().branches).toEqual(['main', 'develop', 'release/1.2']);
  });

  it('returns an empty list when the repo has no installation', async () => {
    const { repositories } = makeFakes({
      repos: [
        {
          id: REPO_A,
          orgId: ORG_A,
          fullName: 'octo/app',
          defaultBranch: 'main',
          installationId: null,
        },
      ],
    });
    const githubApp = makeGithubApp({}, { 'octo/app': ['main'] });
    const app = await buildTestApp(repositories, { githubApp });
    const cookie = await login(app);
    const res = await app.inject({
      method: 'GET',
      url: `/v1/repos/${REPO_A}/branches`,
      headers: { cookie },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().branches).toEqual([]);
  });

  it('404 for a repo in another org', async () => {
    const { repositories } = makeFakes({
      repos: [{ id: REPO_A, orgId: ORG_B, fullName: 'octo/app', defaultBranch: 'main' }],
    });
    const app = await buildTestApp(repositories, { githubApp: makeGithubApp({}) });
    const cookie = await login(app);
    const res = await app.inject({
      method: 'GET',
      url: `/v1/repos/${REPO_A}/branches`,
      headers: { cookie },
    });
    expect(res.statusCode).toBe(404);
  });
});

describe('GET /v1/repos/:id/commit/:sha', () => {
  it('resolves a commit to its subject + URL', async () => {
    const { repositories } = makeFakes({
      repos: [
        {
          id: REPO_A,
          orgId: ORG_A,
          githubRepoId: 7,
          fullName: 'octo/app',
          defaultBranch: 'main',
          installationId: 99,
        },
      ],
    });
    const app = await buildTestApp(repositories, { githubApp: makeGithubApp({}) });
    const cookie = await login(app);
    const res = await app.inject({
      method: 'GET',
      url: `/v1/repos/${REPO_A}/commit/abc1234`,
      headers: { cookie },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().commit).toMatchObject({
      sha: 'abc1234',
      message: 'subject for abc1234',
      htmlUrl: 'https://github.com/octo/app/commit/abc1234',
    });
  });

  it('returns { commit: null } when the repo has no installation', async () => {
    const { repositories } = makeFakes({
      repos: [
        {
          id: REPO_A,
          orgId: ORG_A,
          fullName: 'octo/app',
          defaultBranch: 'main',
          installationId: null,
        },
      ],
    });
    const app = await buildTestApp(repositories, { githubApp: makeGithubApp({}) });
    const cookie = await login(app);
    const res = await app.inject({
      method: 'GET',
      url: `/v1/repos/${REPO_A}/commit/abc1234`,
      headers: { cookie },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().commit).toBeNull();
  });
});

describe('GET /v1/auth/me', () => {
  it('401 without a session', async () => {
    const { repositories } = makeFakes({});
    const app = await buildTestApp(repositories);
    const res = await app.inject({ method: 'GET', url: '/v1/auth/me' });
    expect(res.statusCode).toBe(401);
  });

  it('returns the session identity plus the org name and login', async () => {
    const { repositories } = makeFakes({
      orgs: [{ id: ORG_A, githubLogin: 'octo-org', name: 'Octo Inc' }],
    });
    const app = await buildTestApp(repositories);
    const cookie = await login(app);
    const res = await app.inject({ method: 'GET', url: '/v1/auth/me', headers: { cookie } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      userId: USER_A.userId,
      orgId: ORG_A,
      githubUserId: USER_A.githubUserId,
      githubLogin: USER_A.githubLogin,
      orgName: 'Octo Inc',
      orgLogin: 'octo-org',
      role: 'owner',
    });
  });

  it('tolerates a null org login', async () => {
    const { repositories } = makeFakes({ orgs: [{ id: ORG_A, githubLogin: null }] });
    const app = await buildTestApp(repositories);
    const cookie = await login(app);
    const res = await app.inject({ method: 'GET', url: '/v1/auth/me', headers: { cookie } });
    expect(res.statusCode).toBe(200);
    expect(res.json().orgLogin).toBeNull();
  });
});

describe('GET /v1/decisions', () => {
  it('401 without a session', async () => {
    const { repositories } = makeFakes({});
    const app = await buildTestApp(repositories);
    const res = await app.inject({ method: 'GET', url: '/v1/decisions' });
    expect(res.statusCode).toBe(401);
  });

  it('lists the org decisions and honours a status filter', async () => {
    const active = makeDecision({ status: 'ACTIVE' });
    const proposed = makeDecision({ status: 'PROPOSED' });
    const otherOrg = makeDecision({ orgId: ORG_B, status: 'ACTIVE' });
    const { repositories } = makeFakes({ decisions: [active, proposed, otherOrg] });
    const app = await buildTestApp(repositories);
    const cookie = await login(app);

    const all = await app.inject({ method: 'GET', url: '/v1/decisions', headers: { cookie } });
    expect(all.statusCode).toBe(200);
    expect(all.json().decisions).toHaveLength(2); // org-scoped: ORG_B excluded

    const filtered = await app.inject({
      method: 'GET',
      url: '/v1/decisions?status=ACTIVE',
      headers: { cookie },
    });
    expect(filtered.json().decisions).toHaveLength(1);
    expect(filtered.json().decisions[0].id).toBe(active.id);
  });

  it('honours enforcement and text filters', async () => {
    const blocking = makeDecision({
      enforcement: 'BLOCKING',
      title: 'api must not import db',
    });
    const advisory = makeDecision({
      enforcement: 'ADVISORY',
      title: 'use repositories',
      rationale: 'needle in why',
    });
    const { repositories } = makeFakes({ decisions: [blocking, advisory] });
    const app = await buildTestApp(repositories);
    const cookie = await login(app);

    const byEnforcement = await app.inject({
      method: 'GET',
      url: '/v1/decisions?enforcement=BLOCKING',
      headers: { cookie },
    });
    expect(byEnforcement.json().decisions.map((d: { id: string }) => d.id)).toEqual([blocking.id]);

    // Case-insensitive, matches title OR rationale.
    const byText = await app.inject({
      method: 'GET',
      url: '/v1/decisions?q=NEEDLE',
      headers: { cookie },
    });
    expect(byText.json().decisions.map((d: { id: string }) => d.id)).toEqual([advisory.id]);
  });
});

describe('GET /v1/decisions/counts', () => {
  it('counts per status, org-scoped and under filters', async () => {
    const { repositories } = makeFakes({
      decisions: [
        makeDecision({ status: 'PROPOSED', enforcement: 'BLOCKING' }),
        makeDecision({ status: 'PROPOSED', enforcement: 'ADVISORY' }),
        makeDecision({ status: 'ACTIVE', enforcement: 'BLOCKING' }),
        makeDecision({ orgId: ORG_B, status: 'ACTIVE' }),
      ],
    });
    const app = await buildTestApp(repositories);
    const cookie = await login(app);

    const all = await app.inject({
      method: 'GET',
      url: '/v1/decisions/counts',
      headers: { cookie },
    });
    expect(all.statusCode).toBe(200);
    // ORG_B is excluded; every bucket is present.
    expect(all.json().counts).toEqual({
      PROPOSED: 2,
      ACTIVE: 1,
      SUPERSEDED: 0,
      REJECTED: 0,
      ARCHIVED: 0,
    });

    const blocking = await app.inject({
      method: 'GET',
      url: '/v1/decisions/counts?enforcement=BLOCKING',
      headers: { cookie },
    });
    expect(blocking.json().counts).toMatchObject({ PROPOSED: 1, ACTIVE: 1 });
  });

  it('401 without a session', async () => {
    const { repositories } = makeFakes({});
    const app = await buildTestApp(repositories);
    const res = await app.inject({ method: 'GET', url: '/v1/decisions/counts' });
    expect(res.statusCode).toBe(401);
  });
});

describe('GET /v1/decisions/:id', () => {
  it('404 for a decision in another org', async () => {
    const foreign = makeDecision({ orgId: ORG_B });
    const { repositories } = makeFakes({ decisions: [foreign] });
    const app = await buildTestApp(repositories);
    const cookie = await login(app);
    const res = await app.inject({
      method: 'GET',
      url: `/v1/decisions/${foreign.id}`,
      headers: { cookie },
    });
    expect(res.statusCode).toBe(404);
  });

  it('returns a decision in the org', async () => {
    const d = makeDecision();
    const { repositories } = makeFakes({ decisions: [d] });
    const app = await buildTestApp(repositories);
    const cookie = await login(app);
    const res = await app.inject({
      method: 'GET',
      url: `/v1/decisions/${d.id}`,
      headers: { cookie },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().id).toBe(d.id);
  });
});

describe('GET /v1/decisions/:id/impact', () => {
  it('counts findings citing the decision and reports the latest', async () => {
    const d = makeDecision();
    const { repositories } = makeFakes({
      decisions: [d],
      findings: [
        makeFinding({ decisionId: d.id, createdAt: new Date('2026-07-01T00:00:00Z') }),
        makeFinding({ decisionId: d.id, createdAt: new Date('2026-07-05T00:00:00Z') }),
        makeFinding({ decisionId: randomUUID() }), // cites another decision
        makeFinding({ orgId: ORG_B, decisionId: d.id }), // other org
      ],
    });
    const app = await buildTestApp(repositories);
    const cookie = await login(app);
    const res = await app.inject({
      method: 'GET',
      url: `/v1/decisions/${d.id}/impact`,
      headers: { cookie },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      findings: 2,
      lastCitedAt: '2026-07-05T00:00:00.000Z',
    });
  });

  it('reports zero for an uncited decision', async () => {
    const d = makeDecision();
    const { repositories } = makeFakes({ decisions: [d], findings: [makeFinding()] });
    const app = await buildTestApp(repositories);
    const cookie = await login(app);
    const res = await app.inject({
      method: 'GET',
      url: `/v1/decisions/${d.id}/impact`,
      headers: { cookie },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ findings: 0, lastCitedAt: null });
  });
});

describe('PATCH /v1/decisions/:id', () => {
  it('approve maps to ACTIVE and edits fields', async () => {
    const d = makeDecision({ status: 'PROPOSED' });
    const { repositories, decisions } = makeFakes({ decisions: [d] });
    const app = await buildTestApp(repositories);
    const cookie = await login(app);
    const res = await app.inject({
      method: 'PATCH',
      url: `/v1/decisions/${d.id}`,
      headers: { cookie },
      payload: { status: 'approve', title: 'edited title' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe('ACTIVE');
    expect(res.json().title).toBe('edited title');
    expect(decisions[0].status).toBe('ACTIVE'); // mutated via the fake
  });

  it('404 when patching another org decision', async () => {
    const foreign = makeDecision({ orgId: ORG_B });
    const { repositories } = makeFakes({ decisions: [foreign] });
    const app = await buildTestApp(repositories);
    const cookie = await login(app);
    const res = await app.inject({
      method: 'PATCH',
      url: `/v1/decisions/${foreign.id}`,
      headers: { cookie },
      payload: { status: 'reject' },
    });
    expect(res.statusCode).toBe(404);
  });
});

/**
 * Decision curation semantics (approve tier, restore) and the history each
 * mutation route records. The audit store is layered onto the shared fakes so
 * the routes' `recordAudit` calls are observable.
 */
describe('decision curation + history', () => {
  const REPO_SEED = { id: REPO_A, orgId: ORG_A, fullName: 'octo/app', defaultBranch: 'main' };

  function withAudit(base: ReturnType<typeof makeFakes>) {
    const events: Array<RecordAuditEventInput & { orgId: string }> = [];
    const audit = {
      async record(orgId: string, input: RecordAuditEventInput) {
        events.push({ orgId, ...input });
      },
      async list() {
        return { events: [], nextCursor: null };
      },
    };
    return { ...base, repositories: { ...base.repositories, audit } as Repositories, events };
  }

  async function patch(decision: Decision, payload: Record<string, unknown>) {
    const fakes = withAudit(makeFakes({ decisions: [decision] }));
    const app = await buildTestApp(fakes.repositories);
    const cookie = await login(app);
    const res = await app.inject({
      method: 'PATCH',
      url: `/v1/decisions/${decision.id}`,
      headers: { cookie },
      payload,
    });
    return { res, ...fakes };
  }

  it('approving ratifies a PROPOSED-tier inference as EXPLICIT and records who did it', async () => {
    const d = makeDecision({ tier: 'PROPOSED', status: 'PROPOSED' });
    const { res, events } = await patch(d, { status: 'approve' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'ACTIVE', tier: 'EXPLICIT' });
    expect(events).toEqual([
      expect.objectContaining({
        orgId: ORG_A,
        actor: { githubUserId: USER_A.githubUserId, login: USER_A.githubLogin },
        action: 'decision.approved',
        subjectType: 'decision',
        subjectId: d.id,
        subjectLabel: d.title,
        data: { from: 'PROPOSED', to: 'ACTIVE', tier: { from: 'PROPOSED', to: 'EXPLICIT' } },
      }),
    ]);
  });

  it('bulk: curates many in one call, each by the single PATCH’s rules, with its history', async () => {
    const a = makeDecision({ tier: 'PROPOSED', status: 'PROPOSED' });
    const b = makeDecision({ tier: 'MINED', status: 'PROPOSED' });
    const archived = makeDecision({ tier: 'EXPLICIT', status: 'ACTIVE' });
    const fakes = withAudit(makeFakes({ decisions: [a, b, archived] }));
    const app = await buildTestApp(fakes.repositories);
    const cookie = await login(app);
    const approve = await app.inject({
      method: 'PATCH',
      url: '/v1/decisions',
      headers: { cookie },
      payload: { ids: [a.id, b.id, randomUUID()], status: 'approve' },
    });
    expect(approve.statusCode).toBe(200);
    expect(approve.json().results).toEqual([
      { id: a.id, ok: true },
      { id: b.id, ok: true },
      { id: expect.any(String), ok: false, error: 'Decision not found.' },
    ]);
    expect(fakes.events.map((e) => e.action)).toEqual(['decision.approved', 'decision.approved']);
    // Restore only from rejected or archived: an active one is reported, not fatal.
    const restore = await app.inject({
      method: 'PATCH',
      url: '/v1/decisions',
      headers: { cookie },
      payload: { ids: [archived.id], status: 'restore' },
    });
    expect(restore.json().results[0]).toMatchObject({
      ok: false,
      error: expect.stringMatching(/restored/),
    });
  });

  it('bulk: viewers can’t curate, and a call takes at most 200', async () => {
    const fakes = withAudit(
      makeFakes({
        memberships: [{ orgId: ORG_A, githubUserId: 9999, githubLogin: 'viewer', role: 'viewer' }],
      }),
    );
    const app = await buildTestApp(fakes.repositories);
    const viewer = await login(app, {
      ...USER_A,
      role: 'viewer',
      githubUserId: 9999,
      githubLogin: 'viewer',
      githubLogins: ['viewer'],
    });
    const refused = await app.inject({
      method: 'PATCH',
      url: '/v1/decisions',
      headers: { cookie: viewer },
      payload: { ids: [randomUUID()], status: 'approve' },
    });
    expect(refused.statusCode).toBe(403);
    const tooMany = await app.inject({
      method: 'PATCH',
      url: '/v1/decisions',
      headers: { cookie: await login(app) },
      payload: { ids: Array.from({ length: 201 }, () => randomUUID()), status: 'approve' },
    });
    expect(tooMany.statusCode).toBe(400);
  });

  it('approving a mined proposal keeps its MINED origin', async () => {
    const d = makeDecision({ tier: 'MINED', status: 'PROPOSED' });
    const { res, events } = await patch(d, { status: 'approve' });
    expect(res.json()).toMatchObject({ status: 'ACTIVE', tier: 'MINED' });
    expect(events[0]?.data).toEqual({ from: 'PROPOSED', to: 'ACTIVE' });
  });

  it('restore sends a rejected proposal back to the queue', async () => {
    const d = makeDecision({ tier: 'PROPOSED', status: 'REJECTED' });
    const { res, events } = await patch(d, { status: 'restore' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'PROPOSED', tier: 'PROPOSED' });
    expect(events).toEqual([
      expect.objectContaining({
        action: 'decision.restored',
        data: { from: 'REJECTED', to: 'PROPOSED' },
      }),
    ]);
  });

  it('restore brings an archived decision back to active', async () => {
    const d = makeDecision({ tier: 'EXPLICIT', status: 'ARCHIVED' });
    const { res } = await patch(d, { status: 'restore' });
    expect(res.json().status).toBe('ACTIVE');
  });

  it('409 restoring a decision that was never curated away, recording nothing', async () => {
    for (const status of ['ACTIVE', 'PROPOSED', 'SUPERSEDED'] as const) {
      const d = makeDecision({ status });
      const { res, events, decisions } = await patch(d, { status: 'restore' });
      expect(res.statusCode).toBe(409);
      expect(decisions[0]?.status).toBe(status);
      expect(events).toEqual([]);
      await openApp?.close();
      openApp = null;
    }
  });

  it('records reject and archive as their own events', async () => {
    const rejected = await patch(makeDecision({ status: 'PROPOSED' }), { status: 'reject' });
    expect(rejected.events.map((e) => e.action)).toEqual(['decision.rejected']);
    await openApp?.close();
    openApp = null;
    const archived = await patch(makeDecision({ status: 'ACTIVE' }), { status: 'archive' });
    expect(archived.events.map((e) => e.action)).toEqual(['decision.archived']);
  });

  it('an edit records only what changed, compactly, and accepts scope + exemplars', async () => {
    const d = makeDecision({
      status: 'ACTIVE',
      rationale: 'Old reasons.',
      scope: { includePaths: ['apps/api/**'], excludePaths: [], modules: [] },
    });
    const { res, events } = await patch(d, {
      title: d.title,
      rationale: 'A much longer rationale.',
      scope: { includePaths: ['apps/api/src/**'], excludePaths: [], modules: [] },
      exemplars: [{ path: 'apps/api/src/app.ts' }],
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().scope.includePaths).toEqual(['apps/api/src/**']);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      action: 'decision.edited',
      data: {
        fields: ['rationale', 'scope', 'exemplars'],
        rationale: { fromLength: 12, toLength: 24 },
        scope: {
          from: { includePaths: ['apps/api/**'] },
          to: { includePaths: ['apps/api/src/**'] },
        },
        exemplars: { from: 0, to: 1 },
      },
    });
  });

  it('an edit that changes nothing records nothing', async () => {
    const d = makeDecision({ status: 'ACTIVE' });
    const { res, events } = await patch(d, { title: d.title });
    expect(res.statusCode).toBe(200);
    expect(events).toEqual([]);
  });

  it('a delete keeps the title on the event, since the row is gone', async () => {
    const d = makeDecision({ status: 'ACTIVE', enforcement: 'BLOCKING' });
    const fakes = withAudit(makeFakes({ decisions: [d] }));
    const app = await buildTestApp(fakes.repositories);
    const cookie = await login(app);
    const res = await app.inject({
      method: 'DELETE',
      url: `/v1/decisions/${d.id}`,
      headers: { cookie },
    });
    expect(res.statusCode).toBe(204);
    expect(fakes.events).toEqual([
      expect.objectContaining({
        action: 'decision.deleted',
        subjectId: d.id,
        subjectLabel: d.title,
        data: { status: 'ACTIVE', enforcement: 'BLOCKING' },
      }),
    ]);
  });

  it('a manual create records decision.created', async () => {
    const fakes = withAudit(makeFakes({ repos: [REPO_SEED] }));
    const app = await buildTestApp(fakes.repositories);
    const cookie = await login(app);
    const res = await app.inject({
      method: 'POST',
      url: '/v1/decisions',
      headers: { cookie },
      payload: { repoId: REPO_A, title: 'Use pnpm', tier: 'MANUAL', enforcement: 'BLOCKING' },
    });
    expect(res.statusCode).toBe(201);
    expect(fakes.events).toEqual([
      expect.objectContaining({
        action: 'decision.created',
        subjectId: res.json().id,
        data: { status: 'ACTIVE', tier: 'MANUAL', enforcement: 'BLOCKING' },
      }),
    ]);
  });

  it('a batch records one event per created row — imported when it came from a doc', async () => {
    const existing = makeDecision({ title: 'Rule one', status: 'ACTIVE' });
    const fakes = withAudit(makeFakes({ repos: [REPO_SEED], decisions: [existing] }));
    const app = await buildTestApp(fakes.repositories);
    const cookie = await login(app);
    const res = await app.inject({
      method: 'POST',
      url: '/v1/decisions/batch',
      headers: { cookie },
      payload: {
        repoId: REPO_A,
        source: 'import',
        decisions: [
          { title: 'Rule one', tier: 'MANUAL' },
          { title: 'Rule two', tier: 'MANUAL' },
          { title: 'Rule three', tier: 'MANUAL' },
        ],
      },
    });
    expect(res.statusCode).toBe(201);
    // The duplicate was skipped, so it has no creation event.
    expect(fakes.events.map((e) => [e.action, e.subjectLabel])).toEqual([
      ['decision.imported', 'Rule two'],
      ['decision.imported', 'Rule three'],
    ]);
  });
});

describe('DELETE /v1/decisions/:id', () => {
  const MEMBER = {
    role: 'member' as const,
    githubUserId: 9999,
    githubLogin: 'member',
    githubLogins: ['member'],
  };

  it('deletes an org decision', async () => {
    const d = makeDecision();
    const { repositories, decisions } = makeFakes({ decisions: [d] });
    const app = await buildTestApp(repositories);
    const cookie = await login(app);
    const res = await app.inject({
      method: 'DELETE',
      url: `/v1/decisions/${d.id}`,
      headers: { cookie },
    });
    expect(res.statusCode).toBe(204);
    expect(decisions).toHaveLength(0);
  });

  it('404 for a decision in another org, leaving it in place', async () => {
    const foreign = makeDecision({ orgId: ORG_B });
    const { repositories, decisions } = makeFakes({ decisions: [foreign] });
    const app = await buildTestApp(repositories);
    const cookie = await login(app);
    const res = await app.inject({
      method: 'DELETE',
      url: `/v1/decisions/${foreign.id}`,
      headers: { cookie },
    });
    expect(res.statusCode).toBe(404);
    expect(decisions).toHaveLength(1);
  });

  it('403 for a member — deleting is owner-only, unlike archiving', async () => {
    const d = makeDecision();
    const { repositories, decisions } = makeFakes({
      decisions: [d],
      memberships: [{ orgId: ORG_A, githubUserId: 9999, githubLogin: 'member', role: 'member' }],
    });
    const app = await buildTestApp(repositories);
    const cookie = await login(app, MEMBER);
    const res = await app.inject({
      method: 'DELETE',
      url: `/v1/decisions/${d.id}`,
      headers: { cookie },
    });
    expect(res.statusCode).toBe(403);
    expect(decisions).toHaveLength(1);
  });
});

describe('POST /v1/decisions', () => {
  const REPO_SEED = { id: REPO_A, orgId: ORG_A, fullName: 'octo/app', defaultBranch: 'main' };

  it('creates an EXPLICIT decision, embedding it and scoping to the session org', async () => {
    const { repositories, decisions, decisionCreates } = makeFakes({ repos: [REPO_SEED] });
    const { embedder, calls } = makeEmbedder();
    const app = await buildTestApp(repositories, { embedder });
    const cookie = await login(app);
    const res = await app.inject({
      method: 'POST',
      url: '/v1/decisions',
      headers: { cookie },
      payload: {
        repoId: REPO_A,
        title: 'api/ must not import db/ directly',
        rationale: 'enforce the hexagonal boundary',
        tier: 'EXPLICIT',
        enforcement: 'BLOCKING',
        scope: { includePaths: ['apps/api/**'] },
      },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.title).toBe('api/ must not import db/ directly');
    expect(body.tier).toBe('EXPLICIT');
    expect(body.orgId).toBe(ORG_A);
    expect(decisions).toHaveLength(1);
    // Two embed calls: the stored title+rationale vector, then the title-only
    // vector the dedupe check compares on. The stored one reached create().
    expect(calls).toHaveLength(2);
    expect(decisionCreates[0]!.embedding).toEqual(expect.any(Array));
  });

  it('409 when the store already states the same rule — no second row', async () => {
    const existing = makeDecision({
      id: randomUUID(),
      orgId: ORG_A,
      repoId: REPO_A,
      title: 'API must not import db directly',
      status: 'ACTIVE',
    });
    const { repositories, decisions } = makeFakes({
      repos: [REPO_SEED],
      decisions: [existing],
    });
    const app = await buildTestApp(repositories, { embedder: makeEmbedder().embedder });
    const cookie = await login(app);
    const res = await app.inject({
      method: 'POST',
      url: '/v1/decisions',
      headers: { cookie },
      payload: {
        repoId: REPO_A,
        // Same rule, different punctuation — normalization collapses the two.
        title: 'API must not import DB, directly!',
        rationale: 'enforce the hexagonal boundary',
        tier: 'EXPLICIT',
        enforcement: 'BLOCKING',
        scope: { includePaths: ['apps/api/**'] },
      },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().duplicateOf).toMatchObject({ id: existing.id, title: existing.title });
    expect(decisions).toHaveLength(1);
  });

  it('400 on a bad body (missing title)', async () => {
    const { repositories } = makeFakes({ repos: [REPO_SEED] });
    const app = await buildTestApp(repositories, { embedder: makeEmbedder().embedder });
    const cookie = await login(app);
    const res = await app.inject({
      method: 'POST',
      url: '/v1/decisions',
      headers: { cookie },
      payload: { repoId: REPO_A, tier: 'EXPLICIT', enforcement: 'ADVISORY' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('401 without a session', async () => {
    const { repositories } = makeFakes({ repos: [REPO_SEED] });
    const app = await buildTestApp(repositories, { embedder: makeEmbedder().embedder });
    const res = await app.inject({
      method: 'POST',
      url: '/v1/decisions',
      payload: { repoId: REPO_A, title: 't', tier: 'EXPLICIT', enforcement: 'ADVISORY' },
    });
    expect(res.statusCode).toBe(401);
  });

  it('403 for a viewer', async () => {
    const { repositories } = makeFakes({
      repos: [REPO_SEED],
      memberships: [{ orgId: ORG_A, githubUserId: 9999, githubLogin: 'viewer', role: 'viewer' }],
    });
    const app = await buildTestApp(repositories, { embedder: makeEmbedder().embedder });
    const cookie = await login(app, {
      ...USER_A,
      role: 'viewer',
      githubUserId: 9999,
      githubLogin: 'viewer',
      githubLogins: ['viewer'],
    });
    const res = await app.inject({
      method: 'POST',
      url: '/v1/decisions',
      headers: { cookie },
      payload: { repoId: REPO_A, title: 't', tier: 'EXPLICIT', enforcement: 'ADVISORY' },
    });
    expect(res.statusCode).toBe(403);
  });

  it('404 (and never creates) for a repo owned by another org', async () => {
    // REPO_A belongs to ORG_B; USER_A's session is ORG_A → the org-scoped repo
    // lookup misses, so it's a 404 and create() is never reached.
    const { repositories, decisionCreates } = makeFakes({
      repos: [{ id: REPO_A, orgId: ORG_B, fullName: 'other/app', defaultBranch: 'main' }],
    });
    const app = await buildTestApp(repositories, { embedder: makeEmbedder().embedder });
    const cookie = await login(app);
    const res = await app.inject({
      method: 'POST',
      url: '/v1/decisions',
      headers: { cookie },
      payload: { repoId: REPO_A, title: 't', tier: 'EXPLICIT', enforcement: 'ADVISORY' },
    });
    expect(res.statusCode).toBe(404);
    expect(decisionCreates).toHaveLength(0);
  });
});

describe('POST /v1/decisions/batch', () => {
  const REPO_SEED = { id: REPO_A, orgId: ORG_A, fullName: 'octo/app', defaultBranch: 'main' };

  it('creates several rows with a single embed call', async () => {
    const { repositories, decisions, decisionCreates } = makeFakes({ repos: [REPO_SEED] });
    const { embedder, calls } = makeEmbedder();
    const app = await buildTestApp(repositories, { embedder });
    const cookie = await login(app);
    const res = await app.inject({
      method: 'POST',
      url: '/v1/decisions/batch',
      headers: { cookie },
      payload: {
        repoId: REPO_A,
        decisions: [
          { title: 'Rule one', tier: 'EXPLICIT', enforcement: 'ADVISORY' },
          { title: 'Rule two', tier: 'EXPLICIT', enforcement: 'BLOCKING' },
        ],
      },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().decisions).toHaveLength(2);
    expect(decisions).toHaveLength(2);
    expect(decisionCreates).toHaveLength(2);
    // Two batched embed calls, both covering the whole batch: the stored
    // title+rationale vectors, then the title-only vectors dedupe compares on.
    expect(calls).toHaveLength(2);
    expect(calls[0]!.texts).toHaveLength(2);
    expect(calls[1]!.texts).toEqual(['Rule one', 'Rule two']);
  });

  it('skips a row the store already says, and reports it', async () => {
    const existing = makeDecision({ title: 'Rule one', status: 'ACTIVE' });
    const { repositories, decisions, decisionCreates } = makeFakes({
      repos: [REPO_SEED],
      decisions: [existing],
    });
    const { embedder } = makeEmbedder();
    const app = await buildTestApp(repositories, { embedder });
    const cookie = await login(app);
    const res = await app.inject({
      method: 'POST',
      url: '/v1/decisions/batch',
      headers: { cookie },
      payload: {
        repoId: REPO_A,
        decisions: [
          // Same rule, different casing/punctuation — the normalized title matches.
          { title: 'rule  one!', tier: 'MANUAL', enforcement: 'ADVISORY' },
          { title: 'Rule two', tier: 'MANUAL', enforcement: 'BLOCKING' },
        ],
      },
    });

    expect(res.statusCode).toBe(201);
    expect(res.json().decisions).toHaveLength(1);
    expect(res.json().decisions[0].title).toBe('Rule two');
    expect(res.json().skipped).toEqual([
      {
        index: 0,
        title: 'rule  one!',
        duplicateOf: { id: existing.id, title: 'Rule one', similarity: 1 },
      },
    ]);
    // The duplicate never reached the repository.
    expect(decisionCreates).toHaveLength(1);
    expect(decisions).toHaveLength(2);
  });

  it('skips a row that duplicates an earlier row in the same batch', async () => {
    const { repositories, decisionCreates } = makeFakes({ repos: [REPO_SEED] });
    const { embedder } = makeEmbedder();
    const app = await buildTestApp(repositories, { embedder });
    const cookie = await login(app);
    const res = await app.inject({
      method: 'POST',
      url: '/v1/decisions/batch',
      headers: { cookie },
      payload: {
        repoId: REPO_A,
        decisions: [
          { title: 'Rule one', tier: 'MANUAL', enforcement: 'ADVISORY' },
          { title: 'RULE ONE', tier: 'MANUAL', enforcement: 'ADVISORY' },
        ],
      },
    });

    expect(res.statusCode).toBe(201);
    expect(decisionCreates).toHaveLength(1);
    // The twin points at the row this same request just created, not at null —
    // the reviewer needs to know *which* saved rule it collapsed into.
    const body = res.json();
    expect(body.skipped).toEqual([
      {
        index: 1,
        title: 'RULE ONE',
        duplicateOf: { id: body.decisions[0].id, title: 'Rule one', similarity: 1 },
      },
    ]);
  });

  it('200 (not 201) when every row was already in the store', async () => {
    const existing = makeDecision({ title: 'Rule one', status: 'ACTIVE' });
    const { repositories, decisionCreates } = makeFakes({
      repos: [REPO_SEED],
      decisions: [existing],
    });
    const app = await buildTestApp(repositories, { embedder: makeEmbedder().embedder });
    const cookie = await login(app);
    const res = await app.inject({
      method: 'POST',
      url: '/v1/decisions/batch',
      headers: { cookie },
      payload: {
        repoId: REPO_A,
        decisions: [{ title: 'RULE  ONE!', tier: 'MANUAL', enforcement: 'ADVISORY' }],
      },
    });

    expect(res.statusCode).toBe(200);
    expect(decisionCreates).toHaveLength(0);
    expect(res.json().decisions).toEqual([]);
    expect(res.json().skipped[0].duplicateOf).toMatchObject({ id: existing.id });
  });

  it('404 (and never creates) for a repo owned by another org', async () => {
    const { repositories, decisionCreates } = makeFakes({
      repos: [{ id: REPO_A, orgId: ORG_B, fullName: 'other/app', defaultBranch: 'main' }],
    });
    const app = await buildTestApp(repositories, { embedder: makeEmbedder().embedder });
    const cookie = await login(app);
    const res = await app.inject({
      method: 'POST',
      url: '/v1/decisions/batch',
      headers: { cookie },
      payload: {
        repoId: REPO_A,
        decisions: [{ title: 'Rule', tier: 'EXPLICIT', enforcement: 'ADVISORY' }],
      },
    });
    expect(res.statusCode).toBe(404);
    expect(decisionCreates).toHaveLength(0);
  });
});

describe('POST /v1/decisions/import', () => {
  const REPO_SEED = { id: REPO_A, orgId: ORG_A, fullName: 'octo/app', defaultBranch: 'main' };
  const ONE_DECISION = {
    decisions: [
      {
        title: 'All data access goes through repository interfaces',
        rationale: 'hexagonal boundary',
        enforcement: 'BLOCKING',
        includePaths: ['packages/db/**'],
        confidence: 0.9,
      },
    ],
  };

  it('extracts candidates from a text upload and persists nothing', async () => {
    const { repositories, decisions, decisionCreates } = makeFakes({ repos: [REPO_SEED] });
    const app = await buildTestApp(repositories, { getModel: makeGetModel(ONE_DECISION) });
    const cookie = await login(app);
    const up = multipartUpload({
      repoId: REPO_A,
      filename: 'prd.md',
      content: '# PRD\n\nAll data access must go through repository interfaces.',
      contentType: 'text/markdown',
    });
    const res = await app.inject({
      method: 'POST',
      url: '/v1/decisions/import',
      headers: { cookie, ...up.headers },
      payload: up.payload,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.decisions).toHaveLength(1);
    expect(body.decisions[0].decision.tier).toBe('MANUAL');
    expect(body.decisions[0].decision.provenance[0].kind).toBe('DOC');
    expect(body.decisions[0]).toHaveProperty('sourceQuote');
    // Preview only: nothing stored.
    expect(decisions).toHaveLength(0);
    expect(decisionCreates).toHaveLength(0);
  });

  /** A `getModel` whose every call fails like OpenRouter on an empty balance. */
  function failingGetModel(keySource: 'org' | 'platform'): GetModel {
    const model = {
      specificationVersion: 'v4',
      provider: 'mock',
      modelId: 'mock',
      supportedUrls: {},
      async doGenerate() {
        const err = Object.assign(new Error('Insufficient credits'), {
          name: 'AI_APICallError',
          statusCode: 402,
        });
        markLlmKeySource(err, keySource);
        throw err;
      },
      async doStream() {
        throw new Error('not used');
      },
    };
    return () => model as unknown as LanguageModel;
  }

  async function importWith(getModel: GetModel) {
    const { repositories } = makeFakes({ repos: [REPO_SEED] });
    const app = await buildTestApp(repositories, { getModel });
    const cookie = await login(app);
    const up = multipartUpload({
      repoId: REPO_A,
      filename: 'prd.md',
      content: '# PRD\n\nAll data access must go through repository interfaces.',
      contentType: 'text/markdown',
    });
    return app.inject({
      method: 'POST',
      url: '/v1/decisions/import',
      headers: { cookie, ...up.headers },
      payload: up.payload,
    });
  }

  it("says the AI provider is down instead of 'no decisions found'", async () => {
    const res = await importWith(failingGetModel('platform'));
    expect(res.statusCode).toBe(503);
    expect(res.json().error).toBe(
      "Tently's AI provider is unavailable right now. Try again in a few minutes.",
    );
  });

  it('tells the workspace when its own OpenRouter key failed', async () => {
    const res = await importWith(failingGetModel('org'));
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/OpenRouter API key was rejected, has run out of credits/);
    expect(res.body).not.toContain('Insufficient credits');
  });

  const SERVICES = [
    { key: 'backend', label: 'Backend API', description: 'HTTP + jobs', globs: ['apps/api/**'] },
    { key: 'frontend', label: 'Frontend', description: 'dashboard', globs: ['apps/web/**'] },
  ];

  it("resolves the model's serviceKey to that service's real globs", async () => {
    const { repositories } = makeFakes({ repos: [{ ...REPO_SEED, services: SERVICES }] });
    const prompts: string[] = [];
    const app = await buildTestApp(repositories, {
      getModel: makeGetModel(
        {
          decisions: [
            {
              title: 'Every route validates its body with zod',
              rationale: 'input safety',
              enforcement: 'BLOCKING',
              // The model picks a key, not paths — a doc rarely names either.
              includePaths: [],
              serviceKey: 'backend',
              confidence: 0.9,
            },
          ],
        },
        prompts,
      ),
    });
    const cookie = await login(app);
    const up = multipartUpload({ repoId: REPO_A, filename: 'prd.md', content: '# PRD\n\nrules' });
    const res = await app.inject({
      method: 'POST',
      url: '/v1/decisions/import',
      headers: { cookie, ...up.headers },
      payload: up.payload,
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().decisions[0].decision.scope.includePaths).toEqual(['apps/api/**']);
    // The manifest itself reached the model, so the key was a closed choice —
    // and it arrived fenced as data, because its labels come from the repo.
    expect(prompts[0]).toContain('`backend` — Backend API');
    expect(prompts[0]).toContain(UNTRUSTED_OPEN);
    expect(prompts[0]).toMatch(/detected repo services — UNTRUSTED DATA/);
  });

  it('keeps paths the document named over the service the model picked', async () => {
    const { repositories } = makeFakes({ repos: [{ ...REPO_SEED, services: SERVICES }] });
    const app = await buildTestApp(repositories, {
      getModel: makeGetModel({
        decisions: [
          {
            title: 'Rate limiting lives in the key middleware',
            rationale: '',
            enforcement: 'ADVISORY',
            includePaths: ['apps/api/src/plugins/**'],
            serviceKey: 'backend',
            confidence: 0.7,
          },
        ],
      }),
    });
    const cookie = await login(app);
    const up = multipartUpload({ repoId: REPO_A, filename: 'prd.md', content: 'rules' });
    const res = await app.inject({
      method: 'POST',
      url: '/v1/decisions/import',
      headers: { cookie, ...up.headers },
      payload: up.payload,
    });
    expect(res.json().decisions[0].decision.scope.includePaths).toEqual([
      'apps/api/src/plugins/**',
    ]);
  });

  it('imports repo-wide when the model claims a service the repo does not have', async () => {
    const { repositories } = makeFakes({ repos: [{ ...REPO_SEED, services: SERVICES }] });
    const app = await buildTestApp(repositories, {
      getModel: makeGetModel({
        decisions: [
          {
            title: 'Secrets never land in the repo',
            rationale: '',
            enforcement: 'BLOCKING',
            includePaths: [],
            serviceKey: 'made-up',
            confidence: 0.9,
          },
        ],
      }),
    });
    const cookie = await login(app);
    const up = multipartUpload({ repoId: REPO_A, filename: 'prd.md', content: 'rules' });
    const res = await app.inject({
      method: 'POST',
      url: '/v1/decisions/import',
      headers: { cookie, ...up.headers },
      payload: up.payload,
    });
    expect(res.json().decisions[0].decision.scope.includePaths).toEqual([]);
  });

  it('omits the service section for a repo with no manifest yet', async () => {
    const { repositories } = makeFakes({ repos: [REPO_SEED] });
    const prompts: string[] = [];
    const app = await buildTestApp(repositories, {
      getModel: makeGetModel(ONE_DECISION, prompts),
    });
    const cookie = await login(app);
    const up = multipartUpload({ repoId: REPO_A, filename: 'prd.md', content: 'rules' });
    await app.inject({
      method: 'POST',
      url: '/v1/decisions/import',
      headers: { cookie, ...up.headers },
      payload: up.payload,
    });
    expect(prompts[0]).not.toMatch(/^<repo_services>$/m);
  });

  it('flags a candidate the store already has, and collapses in-document twins', async () => {
    const existing = makeDecision({
      title: 'All data access goes through repository interfaces',
      status: 'ACTIVE',
    });
    const { repositories } = makeFakes({ repos: [REPO_SEED], decisions: [existing] });
    const app = await buildTestApp(repositories, {
      embedder: makeEmbedder().embedder,
      getModel: makeGetModel({
        decisions: [
          // Already in the store (re-uploading the same document).
          {
            title: 'All data access goes through repository interfaces!',
            rationale: 'hexagonal boundary',
            enforcement: 'BLOCKING',
            includePaths: [],
            confidence: 0.9,
          },
          // The model paraphrasing itself twice within one document.
          {
            title: 'Every route validates its body',
            rationale: '',
            enforcement: 'BLOCKING',
            includePaths: [],
            confidence: 0.8,
          },
          {
            title: 'every route validates its body',
            rationale: '',
            enforcement: 'BLOCKING',
            includePaths: [],
            confidence: 0.6,
          },
        ],
      }),
    });
    const cookie = await login(app);
    const up = multipartUpload({ repoId: REPO_A, filename: 'prd.md', content: '# PRD\n\nrules' });
    const res = await app.inject({
      method: 'POST',
      url: '/v1/decisions/import',
      headers: { cookie, ...up.headers },
      payload: up.payload,
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    // The in-document twin is gone; the store duplicate is kept but flagged, so
    // the reviewer decides instead of silently getting a second copy.
    expect(body.decisions).toHaveLength(2);
    expect(body.decisions[0].duplicateOf).toMatchObject({ id: existing.id, similarity: 1 });
    expect(body.decisions[1].duplicateOf).toBeNull();
  });

  it('415 for an unsupported file type', async () => {
    const { repositories } = makeFakes({ repos: [REPO_SEED] });
    const app = await buildTestApp(repositories, { getModel: makeGetModel(ONE_DECISION) });
    const cookie = await login(app);
    const up = multipartUpload({ repoId: REPO_A, filename: 'malware.exe', content: 'MZ' });
    const res = await app.inject({
      method: 'POST',
      url: '/v1/decisions/import',
      headers: { cookie, ...up.headers },
      payload: up.payload,
    });
    expect(res.statusCode).toBe(415);
  });

  it('404 (and never extracts) for a repo owned by another org', async () => {
    const { repositories } = makeFakes({
      repos: [{ id: REPO_A, orgId: ORG_B, fullName: 'other/app', defaultBranch: 'main' }],
    });
    const app = await buildTestApp(repositories, { getModel: makeGetModel(ONE_DECISION) });
    const cookie = await login(app);
    const up = multipartUpload({ repoId: REPO_A, filename: 'prd.txt', content: 'some rules' });
    const res = await app.inject({
      method: 'POST',
      url: '/v1/decisions/import',
      headers: { cookie, ...up.headers },
      payload: up.payload,
    });
    expect(res.statusCode).toBe(404);
  });

  it('403 for a viewer', async () => {
    const { repositories } = makeFakes({
      repos: [REPO_SEED],
      memberships: [{ orgId: ORG_A, githubUserId: 9999, githubLogin: 'viewer', role: 'viewer' }],
    });
    const app = await buildTestApp(repositories, { getModel: makeGetModel(ONE_DECISION) });
    const cookie = await login(app, {
      ...USER_A,
      role: 'viewer',
      githubUserId: 9999,
      githubLogin: 'viewer',
      githubLogins: ['viewer'],
    });
    const up = multipartUpload({ repoId: REPO_A, filename: 'prd.txt', content: 'rules' });
    const res = await app.inject({
      method: 'POST',
      url: '/v1/decisions/import',
      headers: { cookie, ...up.headers },
      payload: up.payload,
    });
    expect(res.statusCode).toBe(403);
  });
});

describe('GET /v1/findings', () => {
  it('401 without a session', async () => {
    const { repositories } = makeFakes({});
    const app = await buildTestApp(repositories);
    const res = await app.inject({ method: 'GET', url: '/v1/findings' });
    expect(res.statusCode).toBe(401);
  });

  it('lists the org findings, filtered by state, org-scoped', async () => {
    const posted = makeFinding({ state: 'POSTED' });
    const resolved = makeFinding({ state: 'RESOLVED' });
    const otherOrg = makeFinding({ orgId: ORG_B });
    const { repositories } = makeFakes({ findings: [posted, resolved, otherOrg] });
    const app = await buildTestApp(repositories);
    const cookie = await login(app);

    const all = await app.inject({ method: 'GET', url: '/v1/findings', headers: { cookie } });
    expect(all.json().findings).toHaveLength(2);

    const filtered = await app.inject({
      method: 'GET',
      url: '/v1/findings?state=RESOLVED',
      headers: { cookie },
    });
    expect(filtered.json().findings).toHaveLength(1);
    expect(filtered.json().findings[0].id).toBe(resolved.id);
  });

  it('filters by the citing decision', async () => {
    const decisionId = randomUUID();
    const cited = makeFinding({ decisionId });
    const other = makeFinding({ decisionId: randomUUID() });
    const uncited = makeFinding();
    const { repositories } = makeFakes({ findings: [cited, other, uncited] });
    const app = await buildTestApp(repositories);
    const cookie = await login(app);

    const res = await app.inject({
      method: 'GET',
      url: `/v1/findings?decision=${decisionId}`,
      headers: { cookie },
    });
    expect(res.json().findings).toHaveLength(1);
    expect(res.json().findings[0].id).toBe(cited.id);
  });

  it('honours category and text filters', async () => {
    const regression = makeFinding({ category: 'REGRESSION', title: 'breaks a caller' });
    const drift = makeFinding({
      category: 'DRIFT',
      title: 'layering drift',
      body: 'a needle here',
    });
    const { repositories } = makeFakes({ findings: [regression, drift] });
    const app = await buildTestApp(repositories);
    const cookie = await login(app);

    const byCat = await app.inject({
      method: 'GET',
      url: '/v1/findings?category=DRIFT',
      headers: { cookie },
    });
    expect(byCat.json().findings.map((f: { id: string }) => f.id)).toEqual([drift.id]);

    // Case-insensitive, matches title OR body.
    const byText = await app.inject({
      method: 'GET',
      url: '/v1/findings?q=NEEDLE',
      headers: { cookie },
    });
    expect(byText.json().findings.map((f: { id: string }) => f.id)).toEqual([drift.id]);
  });

  it('filters by severity, in the list and the counts', async () => {
    const high = makeFinding({ severity: 'HIGH' });
    const low = makeFinding({ severity: 'LOW' });
    const { repositories } = makeFakes({ findings: [high, low] });
    const app = await buildTestApp(repositories);
    const cookie = await login(app);
    const list = await app.inject({
      method: 'GET',
      url: '/v1/findings?severity=HIGH,CRITICAL',
      headers: { cookie },
    });
    expect(list.json().findings.map((f: { id: string }) => f.id)).toEqual([high.id]);
    const counts = await app.inject({
      method: 'GET',
      url: '/v1/findings/counts?severity=LOW',
      headers: { cookie },
    });
    expect(counts.json().counts.POSTED).toBe(1);
  });

  it('carries feedback, author, and prTitle on each finding', async () => {
    const finding = makeFinding({
      feedback: 'THUMBS_UP',
      author: 'octocat',
      prTitle: 'Rename the public export',
    });
    const { repositories } = makeFakes({ findings: [finding] });
    const app = await buildTestApp(repositories);
    const cookie = await login(app);
    const res = await app.inject({ method: 'GET', url: '/v1/findings', headers: { cookie } });
    expect(res.statusCode).toBe(200);
    const [f] = res.json().findings;
    expect(f.feedback).toBe('THUMBS_UP');
    expect(f.author).toBe('octocat');
    expect(f.prTitle).toBe('Rename the public export');
  });

  it('defaults feedback/author/prTitle to null when absent', async () => {
    const { repositories } = makeFakes({ findings: [makeFinding()] });
    const app = await buildTestApp(repositories);
    const cookie = await login(app);
    const res = await app.inject({ method: 'GET', url: '/v1/findings', headers: { cookie } });
    const [f] = res.json().findings;
    expect(f.feedback).toBeNull();
    expect(f.author).toBeNull();
    expect(f.prTitle).toBeNull();
  });
});

describe('GET /v1/findings/counts', () => {
  it('counts per state, org-scoped and under filters', async () => {
    const { repositories } = makeFakes({
      findings: [
        makeFinding({ state: 'POSTED', category: 'REGRESSION' }),
        makeFinding({ state: 'RESOLVED', category: 'DRIFT' }),
        makeFinding({ orgId: ORG_B, state: 'POSTED' }),
      ],
    });
    const app = await buildTestApp(repositories);
    const cookie = await login(app);

    const all = await app.inject({
      method: 'GET',
      url: '/v1/findings/counts',
      headers: { cookie },
    });
    expect(all.statusCode).toBe(200);
    expect(all.json().counts).toEqual({ POSTED: 1, RESOLVED: 1, DISMISSED: 0 });

    const drift = await app.inject({
      method: 'GET',
      url: '/v1/findings/counts?category=DRIFT',
      headers: { cookie },
    });
    expect(drift.json().counts).toMatchObject({ POSTED: 0, RESOLVED: 1 });
  });

  it('401 without a session', async () => {
    const { repositories } = makeFakes({});
    const app = await buildTestApp(repositories);
    const res = await app.inject({ method: 'GET', url: '/v1/findings/counts' });
    expect(res.statusCode).toBe(401);
  });
});

describe('GET /v1/findings/outcomes', () => {
  /** Fakes plus an `outcomes` stub that records the query it was asked. */
  function withOutcomes() {
    const { repositories } = makeFakes({});
    const asked: { orgId: string; repoId?: string; since?: Date }[] = [];
    Object.assign(repositories.findings, {
      async outcomes(q: { orgId: string; repoId?: string; since?: Date }) {
        asked.push(q);
        return { total: 9, resolved: 4, helpful: 3, notHelpful: 1 };
      },
    });
    return { repositories, asked };
  }

  it('returns the tallies for the caller’s workspace, all time by default', async () => {
    const { repositories, asked } = withOutcomes();
    const app = await buildTestApp(repositories);
    const res = await app.inject({
      method: 'GET',
      url: '/v1/findings/outcomes',
      headers: { cookie: await login(app) },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ total: 9, resolved: 4, helpful: 3, notHelpful: 1 });
    expect(asked).toEqual([{ orgId: ORG_A, repoId: undefined }]);
  });

  it('narrows to the last N days when asked', async () => {
    const { repositories, asked } = withOutcomes();
    const app = await buildTestApp(repositories);
    await app.inject({
      method: 'GET',
      url: '/v1/findings/outcomes?days=7',
      headers: { cookie: await login(app) },
    });
    const since = asked[0]?.since;
    expect(since).toBeInstanceOf(Date);
    const days = (Date.now() - (since as Date).getTime()) / 86_400_000;
    expect(days).toBeGreaterThan(6.99);
    expect(days).toBeLessThan(7.01);
  });

  it('401 without a session', async () => {
    const { repositories } = withOutcomes();
    const app = await buildTestApp(repositories);
    const res = await app.inject({ method: 'GET', url: '/v1/findings/outcomes' });
    expect(res.statusCode).toBe(401);
  });
});

describe('GET /v1/findings/:id', () => {
  it('404 for a finding in another org', async () => {
    const foreign = makeFinding({ orgId: ORG_B });
    const { repositories } = makeFakes({ findings: [foreign] });
    const app = await buildTestApp(repositories);
    const cookie = await login(app);
    const res = await app.inject({
      method: 'GET',
      url: `/v1/findings/${foreign.id}`,
      headers: { cookie },
    });
    expect(res.statusCode).toBe(404);
  });
});

describe('POST /v1/findings/:id/feedback', () => {
  it('records feedback with the session login as actor and mutates state', async () => {
    const f = makeFinding({ state: 'POSTED' });
    const { repositories, findings } = makeFakes({ findings: [f] });
    const app = await buildTestApp(repositories);
    const cookie = await login(app);
    const res = await app.inject({
      method: 'POST',
      url: `/v1/findings/${f.id}/feedback`,
      headers: { cookie },
      payload: { signal: 'DISMISSED' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().state).toBe('DISMISSED');
    expect((findings[0] as StoredFinding & { lastActor?: string }).lastActor).toBe('octocat');
  });

  it('null or CLEAR takes a vote back, recorded as CLEARED', async () => {
    const f = makeFinding({ state: 'POSTED' });
    const { repositories, findings } = makeFakes({ findings: [f] });
    const app = await buildTestApp(repositories);
    const cookie = await login(app);
    for (const signal of [null, 'CLEAR']) {
      const res = await app.inject({
        method: 'POST',
        url: `/v1/findings/${f.id}/feedback`,
        headers: { cookie },
        payload: { signal },
      });
      expect(res.statusCode).toBe(200);
      expect((findings[0] as StoredFinding & { lastSignal?: string }).lastSignal).toBe('CLEARED');
      expect(findings[0].state).toBe('POSTED');
    }
  });

  it('404 for another org finding', async () => {
    const foreign = makeFinding({ orgId: ORG_B });
    const { repositories } = makeFakes({ findings: [foreign] });
    const app = await buildTestApp(repositories);
    const cookie = await login(app);
    const res = await app.inject({
      method: 'POST',
      url: `/v1/findings/${foreign.id}/feedback`,
      headers: { cookie },
      payload: { signal: 'THUMBS_UP' },
    });
    expect(res.statusCode).toBe(404);
  });
});

describe('PATCH /v1/findings/:id', () => {
  it('sets the lifecycle state and returns the updated finding', async () => {
    const f = makeFinding({ state: 'POSTED' });
    const { repositories, findings } = makeFakes({ findings: [f] });
    const app = await buildTestApp(repositories);
    const cookie = await login(app);
    const res = await app.inject({
      method: 'PATCH',
      url: `/v1/findings/${f.id}`,
      headers: { cookie },
      payload: { state: 'RESOLVED' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().state).toBe('RESOLVED');
    expect(findings[0].state).toBe('RESOLVED');
  });

  it('401 without a session', async () => {
    const f = makeFinding();
    const { repositories } = makeFakes({ findings: [f] });
    const app = await buildTestApp(repositories);
    const res = await app.inject({
      method: 'PATCH',
      url: `/v1/findings/${f.id}`,
      payload: { state: 'RESOLVED' },
    });
    expect(res.statusCode).toBe(401);
  });
});

describe('PATCH /v1/findings (bulk)', () => {
  it('moves the selected findings of this workspace only', async () => {
    const a = makeFinding({ state: 'POSTED' });
    const b = makeFinding({ state: 'POSTED' });
    const foreign = makeFinding({ orgId: ORG_B, state: 'POSTED' });
    const { repositories, findings } = makeFakes({ findings: [a, b, foreign] });
    const app = await buildTestApp(repositories);
    const cookie = await login(app);
    const res = await app.inject({
      method: 'PATCH',
      url: '/v1/findings',
      headers: { cookie },
      payload: { ids: [a.id, b.id, foreign.id, a.id], state: 'DISMISSED' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ updated: 2 });
    expect(findings.map((f) => f.state)).toEqual(['DISMISSED', 'DISMISSED', 'POSTED']);
  });

  it('a viewer can’t, and an empty selection is a 400', async () => {
    const a = makeFinding({ state: 'POSTED' });
    const { repositories } = makeFakes({
      findings: [a],
      memberships: [{ orgId: ORG_A, githubUserId: 9999, githubLogin: 'viewer', role: 'viewer' }],
    });
    const app = await buildTestApp(repositories);
    const cookie = await login(app, {
      ...USER_A,
      role: 'viewer',
      githubUserId: 9999,
      githubLogin: 'viewer',
      githubLogins: ['viewer'],
    });
    const viewer = await app.inject({
      method: 'PATCH',
      url: '/v1/findings',
      headers: { cookie },
      payload: { ids: [a.id], state: 'RESOLVED' },
    });
    expect(viewer.statusCode).toBe(403);
    const empty = await app.inject({
      method: 'PATCH',
      url: '/v1/findings',
      headers: { cookie },
      payload: { ids: [], state: 'RESOLVED' },
    });
    expect(empty.statusCode).toBe(400);
  });
});

describe('GET /v1/prs', () => {
  // PR 7: one open + one resolved → needs attention. PR 8: single resolved → clear.
  const prFindings = () => [
    makeFinding({
      prNumber: 7,
      state: 'POSTED',
      severity: 'HIGH',
      prTitle: 'Refactor auth',
      author: 'alice',
    }),
    makeFinding({
      prNumber: 7,
      state: 'RESOLVED',
      severity: 'LOW',
      prTitle: 'Refactor auth',
      author: 'alice',
    }),
    makeFinding({
      prNumber: 8,
      state: 'RESOLVED',
      severity: 'MEDIUM',
      prTitle: 'Add limits',
      author: 'bob',
    }),
  ];

  it('401 without a session', async () => {
    const { repositories } = makeFakes({});
    const app = await buildTestApp(repositories);
    expect((await app.inject({ method: 'GET', url: '/v1/prs' })).statusCode).toBe(401);
  });

  it('groups findings into one row per PR with derived status', async () => {
    const { repositories } = makeFakes({ findings: prFindings() });
    const app = await buildTestApp(repositories);
    const cookie = await login(app);

    const res = await app.inject({ method: 'GET', url: '/v1/prs', headers: { cookie } });
    expect(res.statusCode).toBe(200);
    const prs = res.json().prs as {
      prNumber: number;
      needsAttention: boolean;
      maxOpenSeverity: string | null;
      counts: { POSTED: number; RESOLVED: number };
    }[];
    expect(prs).toHaveLength(2);
    const pr7 = prs.find((p) => p.prNumber === 7)!;
    expect(pr7.needsAttention).toBe(true);
    expect(pr7.maxOpenSeverity).toBe('HIGH'); // resolved LOW ignored
    expect(pr7.counts).toMatchObject({ POSTED: 1, RESOLVED: 1 });
    expect(prs.find((p) => p.prNumber === 8)!.needsAttention).toBe(false);
  });

  it('filters by attention and org scope', async () => {
    const withForeign = [
      ...prFindings(),
      makeFinding({ orgId: ORG_B, prNumber: 99, state: 'POSTED' }),
    ];
    const { repositories } = makeFakes({ findings: withForeign });
    const app = await buildTestApp(repositories);
    const cookie = await login(app);

    const open = await app.inject({
      method: 'GET',
      url: '/v1/prs?attention=open',
      headers: { cookie },
    });
    expect(open.json().prs.map((p: { prNumber: number }) => p.prNumber)).toEqual([7]);
    const clear = await app.inject({
      method: 'GET',
      url: '/v1/prs?attention=clear',
      headers: { cookie },
    });
    expect(clear.json().prs.map((p: { prNumber: number }) => p.prNumber)).toEqual([8]);
  });
});

describe('GET /v1/prs/counts', () => {
  it('counts PRs by derived status, org-scoped', async () => {
    const { repositories } = makeFakes({
      findings: [
        makeFinding({ prNumber: 7, state: 'POSTED' }),
        makeFinding({ prNumber: 8, state: 'RESOLVED' }),
        makeFinding({ orgId: ORG_B, prNumber: 9, state: 'POSTED' }),
      ],
    });
    const app = await buildTestApp(repositories);
    const cookie = await login(app);
    const res = await app.inject({ method: 'GET', url: '/v1/prs/counts', headers: { cookie } });
    expect(res.statusCode).toBe(200);
    expect(res.json().counts).toEqual({ all: 2, open: 1, clear: 1 });
  });
});

describe('GET /v1/prs/:repoId/:prNumber', () => {
  it('returns the PR summary plus its findings', async () => {
    const f = makeFinding({ prNumber: 7, state: 'POSTED', severity: 'CRITICAL' });
    const { repositories } = makeFakes({ findings: [f] });
    const app = await buildTestApp(repositories);
    const cookie = await login(app);
    const res = await app.inject({
      method: 'GET',
      url: `/v1/prs/${REPO_A}/7`,
      headers: { cookie },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().summary.maxOpenSeverity).toBe('CRITICAL');
    expect(res.json().findings).toHaveLength(1);
  });

  it('404 for a PR with no findings in the org', async () => {
    const { repositories } = makeFakes({ findings: [makeFinding({ orgId: ORG_B, prNumber: 7 })] });
    const app = await buildTestApp(repositories);
    const cookie = await login(app);
    const res = await app.inject({
      method: 'GET',
      url: `/v1/prs/${REPO_A}/7`,
      headers: { cookie },
    });
    expect(res.statusCode).toBe(404);
  });
});

describe('role gating', () => {
  const VIEWER = {
    userId: randomUUID(),
    orgId: ORG_A,
    role: 'viewer' as const,
    githubUserId: 9999,
    githubLogin: 'viewer',
    githubLogins: ['viewer'],
  };

  it('a viewer cannot curate a decision → 403', async () => {
    const d = makeDecision();
    const { repositories } = makeFakes({
      decisions: [d],
      memberships: [{ orgId: ORG_A, githubUserId: 9999, githubLogin: 'viewer', role: 'viewer' }],
    });
    const app = await buildTestApp(repositories);
    const cookie = await login(app, VIEWER);
    const res = await app.inject({
      method: 'PATCH',
      url: `/v1/decisions/${d.id}`,
      headers: { cookie },
      payload: { status: 'approve' },
    });
    expect(res.statusCode).toBe(403);
  });

  it('a member can curate but cannot connect a repo (owner only) → 403', async () => {
    const d = makeDecision();
    const { repositories } = makeFakes({
      decisions: [d],
      memberships: [{ orgId: ORG_A, githubUserId: 9999, githubLogin: 'member', role: 'member' }],
    });
    const app = await buildTestApp(repositories);
    const cookie = await login(app, { ...VIEWER, role: 'member', githubLogin: 'member' });

    const curate = await app.inject({
      method: 'PATCH',
      url: `/v1/decisions/${d.id}`,
      headers: { cookie },
      payload: { status: 'approve' },
    });
    expect(curate.statusCode).toBe(200);

    const connect = await app.inject({
      method: 'POST',
      url: '/v1/repos',
      headers: { cookie },
      payload: { githubRepoId: 1, fullName: 'o/r', defaultBranch: 'main', installationId: 5 },
    });
    expect(connect.statusCode).toBe(403);
  });

  it('a member cannot register repos via the post-install callback (owner only) → redirect', async () => {
    const { repositories } = makeFakes({
      memberships: [{ orgId: ORG_A, githubUserId: 9999, githubLogin: 'member', role: 'member' }],
    });
    const app = await buildTestApp(repositories, { githubApp: makeGithubApp({}) });
    const cookie = await login(app, { ...VIEWER, role: 'member', githubLogin: 'member' });

    const setup = await app.inject({
      method: 'GET',
      url: '/v1/github/setup?installation_id=5',
      headers: { cookie },
    });
    expect(setup.statusCode).toBe(302);
    expect(setup.headers.location).toContain('error=owner_required');
  });

  it('installed while a workspace they only belong to is active: continues in one they own', async () => {
    const { repositories } = makeFakes({
      memberships: [
        { orgId: ORG_A, githubUserId: 9999, githubLogin: 'member', role: 'member' },
        { orgId: ORG_B, githubUserId: 9999, githubLogin: 'member', role: 'owner' },
      ],
    });
    const app = await buildTestApp(repositories, { githubApp: makeGithubApp({}) });
    const cookie = await login(app, { ...VIEWER, role: 'member', githubLogin: 'member' });

    const setup = await app.inject({
      method: 'GET',
      url: '/v1/github/setup?installation_id=5',
      headers: { cookie },
    });
    expect(setup.statusCode).toBe(302);
    expect(setup.headers.location).toContain('/onboarding?installation_id=5');
    expect(setup.cookies.find((c) => c.name === 'tently_ws')?.value).toBe(ORG_B);
  });

  it('lands an install request (an owner must approve it on GitHub) on a notice', async () => {
    const { repositories } = makeFakes({});
    const app = await buildTestApp(repositories, { githubApp: makeGithubApp({}) });
    const cookie = await login(app);
    const setup = await app.inject({
      method: 'GET',
      url: '/v1/github/setup?setup_action=request',
      headers: { cookie },
    });
    expect(setup.headers.location).toContain('/repos?install=requested');
  });
});

describe('read access requires membership (revocation is immediate)', () => {
  it('a session whose membership was removed → 403 on reads', async () => {
    const removed = {
      userId: randomUUID(),
      orgId: ORG_A,
      role: 'member' as const,
      githubUserId: 7777, // not in the seeded memberships → findForUser returns null
      githubLogin: 'exmember',
      githubLogins: ['exmember'],
    };
    const { repositories } = makeFakes({ decisions: [makeDecision({ status: 'ACTIVE' })] });
    const app = await buildTestApp(repositories);
    const cookie = await login(app, removed);

    const decisions = await app.inject({
      method: 'GET',
      url: '/v1/decisions',
      headers: { cookie },
    });
    expect(decisions.statusCode).toBe(403);
    const findings = await app.inject({ method: 'GET', url: '/v1/findings', headers: { cookie } });
    expect(findings.statusCode).toBe(403);
    const repos = await app.inject({ method: 'GET', url: '/v1/repos', headers: { cookie } });
    expect(repos.statusCode).toBe(403);
  });
});

describe('onboarding (install → pick → start)', () => {
  const signed = (mode: 'manual' | 'on_open' | 'on_open_and_commit') =>
    signInstallState(SECRET, { orgId: ORG_A, userId: USER_A.userId }, mode);
  const installationOf = (n: number, from = 7000) =>
    Array.from({ length: n }, (_, i) => ({
      id: from + i,
      full_name: `octo/s${i}`,
      default_branch: 'main',
    }));
  const sync = (app: FastifyInstance, cookie: string, state?: string, installationId = 5) =>
    app.inject({
      method: 'POST',
      url: `/v1/onboarding/installations/${installationId}/sync`,
      headers: { cookie },
      payload: state === undefined ? {} : { state },
    });
  const start = (app: FastifyInstance, cookie: string, body: Record<string, unknown>) =>
    app.inject({
      method: 'POST',
      url: '/v1/onboarding/start',
      headers: { cookie },
      payload: { installationId: 5, ...body },
    });
  const DEFAULTS: RepoDefaults = {
    newRepoEnabled: false,
    reviewTriggerMode: 'on_open',
    reviewCheckMode: 'blocking',
    reviewBranchMode: 'default_only',
    reviewBranchPatterns: [],
    reviewDependencyPrs: true,
    prMiningLimit: 40,
  };

  it('setup sends the owner to onboarding with the picked mode, registering nothing', async () => {
    const { repositories, repos } = makeFakes({});
    const { jobs, calls } = makeJobsSpy();
    const app = await buildTestApp(repositories, {
      jobs,
      githubApp: makeGithubApp({}, {}, { 5: installationOf(2) }),
    });
    const cookie = await login(app);
    const state = signed('manual');
    const res = await app.inject({
      method: 'GET',
      url: `/v1/github/setup?installation_id=5&setup_action=install&state=${encodeURIComponent(state)}`,
      headers: { cookie },
    });
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toMatch(
      new RegExp(
        `/onboarding\\?installation_id=5&state=${encodeURIComponent(encodeURIComponent(state)).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`,
      ),
    );
    expect(repos).toHaveLength(0);
    expect(calls).toHaveLength(0);
  });

  it('setup sends a signed-out owner through login, then onboarding', async () => {
    const { repositories } = makeFakes({});
    const app = await buildTestApp(repositories, { githubApp: makeGithubApp({}) });
    const res = await app.inject({ method: 'GET', url: '/v1/github/setup?installation_id=5' });
    expect(res.headers.location).toContain(
      `/login?next=${encodeURIComponent('/onboarding?installation_id=5')}`,
    );
  });

  it('sync brings new repos in off with the defaults, refreshes known ones, indexes nothing', async () => {
    const { repositories, repos, ensured } = makeFakes({
      repos: [
        {
          id: REPO_A,
          orgId: ORG_A,
          fullName: 'octo/old-name',
          defaultBranch: 'main',
          githubRepoId: 1,
        },
      ],
      repoDefaults: DEFAULTS,
    });
    const { jobs, calls } = makeJobsSpy();
    const app = await buildTestApp(repositories, {
      jobs,
      githubApp: makeGithubApp(
        {},
        {},
        {
          5: [
            { id: 1, full_name: 'octo/existing', default_branch: 'main' },
            { id: 2, full_name: 'octo/new', default_branch: 'trunk' },
          ],
        },
      ),
    });
    const cookie = await login(app);
    const res = await sync(app, cookie);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.repos).toEqual([
      expect.objectContaining({ fullName: 'octo/existing', enabled: true, isNew: false }),
      expect.objectContaining({ fullName: 'octo/new', enabled: false, isNew: true }),
    ]);
    expect(repos.find((r) => r.githubRepoId === 2)).toMatchObject({
      enabled: false,
      defaultBranch: 'trunk',
      installationId: 5,
      reviewCheckMode: 'blocking',
      reviewDependencyPrs: true,
      prMiningLimit: 40,
    });
    expect(repos.find((r) => r.githubRepoId === 1)).toMatchObject({
      fullName: 'octo/existing',
      enabled: true,
    });
    expect(calls).toHaveLength(0);
    expect(ensured).toHaveLength(0);
    // Idempotent: a reload shows the same repos, the undecided one still new.
    const again = (await sync(app, cookie)).json();
    expect(again.repos.map((r: { isNew: boolean }) => r.isNew)).toEqual([false, true]);
    expect(repos).toHaveLength(2);
  });

  it("sync never takes a repo another workspace has, nor one the user can't write to", async () => {
    const { repositories, repos } = makeFakes({
      repos: [
        {
          id: REPO_A,
          orgId: ORG_B,
          fullName: 'octo/taken',
          defaultBranch: 'main',
          githubRepoId: 9,
        },
      ],
    });
    const { jobs } = makeJobsSpy();
    const app = await buildTestApp(repositories, {
      jobs,
      githubApp: makeGithubApp(
        {},
        {},
        {
          5: [
            { id: 9, full_name: 'octo/taken', default_branch: 'main' },
            { id: 11, full_name: 'octo-org/owned', default_branch: 'main' },
            { id: 12, full_name: 'octo-org/writer', default_branch: 'main' },
            { id: 13, full_name: 'octo-org/read-only', default_branch: 'main' },
          ],
        },
        { 'octo-org/writer': 'write', 'octo-org/read-only': 'read' },
      ),
    });
    const cookie = await login(app);
    const body = (await sync(app, cookie)).json();
    expect(body.repos.map((r: { fullName: string }) => r.fullName)).toEqual([
      'octo-org/owned',
      'octo-org/writer',
    ]);
    expect(body.inaccessible).toBe(1);
    expect(repos.filter((r) => r.orgId === ORG_A).map((r) => r.githubRepoId)).toEqual([11, 12]);
  });

  it('sync refuses an installation with no repo the user can write to; says when GitHub fails', async () => {
    const { repositories, repos } = makeFakes({});
    const { jobs } = makeJobsSpy();
    const app = await buildTestApp(repositories, {
      jobs,
      githubApp: makeGithubApp(
        {},
        {},
        { 5: [{ id: 11, full_name: 'victim/private', default_branch: 'main' }] },
        { 'victim/private': 'none' },
      ),
    });
    const cookie = await login(app);
    const refused = await sync(app, cookie);
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toMatchObject({ code: 'installation_not_accessible' });
    expect((await sync(app, cookie, undefined, 404404)).statusCode).toBe(502);
    expect(repos).toHaveLength(0);
  });

  it('a big install: every page comes in off, and mention-only is suggested', async () => {
    const { repositories, repos } = makeFakes({});
    const { jobs, calls } = makeJobsSpy();
    const installation = Array.from({ length: 250 }, (_, i) => ({
      id: 1000 + i,
      full_name: `octo/repo-${i}`,
      default_branch: i % 2 === 0 ? 'main' : 'master',
    }));
    const app = await buildTestApp(repositories, {
      jobs,
      githubApp: makeGithubApp({}, {}, { 5: installation }),
    });
    const cookie = await login(app);
    const body = (await sync(app, cookie)).json();
    expect(body.repos).toHaveLength(250);
    expect(body.suggestion).toEqual({ reviewTriggerMode: 'manual' });
    expect(repos.every((r) => !r.enabled)).toBe(true);
    expect(repos.find((r) => r.githubRepoId === 1001)?.defaultBranch).toBe('master');
    expect(calls).toHaveLength(0);
  });

  it('suggests the mode picked before installing — never one it did not sign for this session', async () => {
    const { repositories } = makeFakes({});
    const { jobs } = makeJobsSpy();
    const app = await buildTestApp(repositories, {
      jobs,
      githubApp: makeGithubApp({}, {}, { 5: installationOf(1) }),
    });
    const cookie = await login(app);
    expect((await sync(app, cookie, signed('on_open'))).json().suggestion).toEqual({
      reviewTriggerMode: 'on_open',
    });
    for (const state of [
      'manual', // unsigned
      signInstallState(SECRET, { orgId: ORG_A, userId: 'someone-else' }, 'manual'),
      signInstallState(
        SECRET,
        { orgId: ORG_A, userId: USER_A.userId },
        'manual',
        Date.now() - 2 * 60 * 60_000,
      ), // expired
    ]) {
      // The workspace's default for one repo that fits.
      expect((await sync(app, cookie, state)).json().suggestion).toEqual({
        reviewTriggerMode: 'on_open_and_commit',
      });
    }
  });

  it('start turns the picked repos on with the picked mode; automatic ones index, spaced', async () => {
    const { repositories, repos } = makeFakes({});
    const { jobs, calls } = makeJobsSpy();
    const app = await buildTestApp(repositories, {
      jobs,
      githubApp: makeGithubApp({}, {}, { 5: installationOf(7) }),
    });
    const cookie = await login(app);
    const ids = (await sync(app, cookie)).json().repos.map((r: { id: string }) => r.id);
    const res = await start(app, cookie, { repoIds: ids, reviewTriggerMode: 'on_open' });
    expect(res.statusCode).toBe(200);
    expect(res.json().results).toHaveLength(7);
    expect(res.json()).not.toHaveProperty('slots');
    expect(repos.every((r) => r.enabled && r.reviewTriggerMode === 'on_open')).toBe(true);
    expect(calls.map((c) => c.options?.startAfterSeconds)).toEqual([
      0, 240, 480, 720, 960, 1200, 1440,
    ]);
  });

  it('start mention-only: indexed all the same (the mode only says when it reviews); unpicked and foreign repos untouched', async () => {
    const elsewhere: SeedRepo = {
      id: randomUUID(),
      orgId: ORG_A,
      fullName: 'octo/other-install',
      defaultBranch: 'main',
      githubRepoId: 42,
      installationId: 6,
      enabled: false,
    };
    const { repositories, repos } = makeFakes({ repos: [elsewhere] });
    const { jobs, calls } = makeJobsSpy();
    const app = await buildTestApp(repositories, {
      jobs,
      githubApp: makeGithubApp({}, {}, { 5: installationOf(3) }),
    });
    const cookie = await login(app);
    const [first, , third] = (await sync(app, cookie)).json().repos as Array<{ id: string }>;
    await start(app, cookie, {
      repoIds: [first!.id, third!.id, elsewhere.id],
      reviewTriggerMode: 'manual',
    });
    expect(repos.filter((r) => r.enabled).map((r) => r.id)).toEqual([first!.id, third!.id]);
    expect(repos.find((r) => r.id === first!.id)).toMatchObject({ reviewTriggerMode: 'manual' });
    expect(calls.map((c) => c.data.repoId)).toEqual([first!.id, third!.id]);
    expect(repos.find((r) => r.id === elsewhere.id)).toMatchObject({ enabled: false });
  });

  it('start keeps the choices for repos added later only when asked', async () => {
    const { repositories, defaultsStore } = makeFakes({ repoDefaults: DEFAULTS });
    const { jobs } = makeJobsSpy();
    const app = await buildTestApp(repositories, {
      jobs,
      githubApp: makeGithubApp({}, {}, { 5: installationOf(1) }),
    });
    const cookie = await login(app);
    await sync(app, cookie);
    await start(app, cookie, { repoIds: [], reviewTriggerMode: 'manual' });
    expect(defaultsStore.current).toEqual(DEFAULTS);
    await start(app, cookie, {
      repoIds: [],
      reviewTriggerMode: 'manual',
      saveAsDefaults: true,
      newRepoEnabled: true,
    });
    expect(defaultsStore.current).toEqual({
      ...DEFAULTS,
      reviewTriggerMode: 'manual',
      newRepoEnabled: true,
    });
  });

  it('a repo the install webhook registered moments ago is new again; an old off one stays as is', async () => {
    const webhookAdded: SeedRepo = {
      id: randomUUID(),
      orgId: ORG_A,
      fullName: 'octo/d0',
      defaultBranch: 'main',
      githubRepoId: 8100,
      installationId: 5,
      enabled: false,
      reviewTriggerMode: 'manual',
      createdAt: new Date(),
    };
    const turnedOff: SeedRepo = {
      ...webhookAdded,
      id: randomUUID(),
      fullName: 'octo/d1',
      githubRepoId: 8101,
      createdAt: new Date(Date.now() - 24 * 60 * 60 * 1000),
    };
    const { repositories } = makeFakes({ repos: [webhookAdded, turnedOff] });
    const { jobs } = makeJobsSpy();
    const app = await buildTestApp(repositories, {
      jobs,
      githubApp: makeGithubApp(
        {},
        {},
        {
          5: [
            { id: 8100, full_name: 'octo/d0', default_branch: 'main' },
            { id: 8101, full_name: 'octo/d1', default_branch: 'main' },
          ],
        },
      ),
    });
    const cookie = await login(app);
    const body = (await sync(app, cookie)).json();
    expect(
      body.repos.map((r: { fullName: string; isNew: boolean }) => [r.fullName, r.isNew]),
    ).toEqual([
      ['octo/d0', true],
      ['octo/d1', false],
    ]);
  });

  it('a repo the webhook already turned on is undone, for the owner to decide', async () => {
    const webhookOn: SeedRepo = {
      id: randomUUID(),
      orgId: ORG_A,
      fullName: 'octo/d2',
      defaultBranch: 'main',
      githubRepoId: 8102,
      installationId: 5,
      enabled: true,
      createdAt: new Date(),
    };
    const { repositories, repos, indexStates } = makeFakes({
      repos: [webhookOn],
      indexStates: [{ orgId: ORG_A, repoId: webhookOn.id, status: 'PENDING' }],
      repoDefaults: { ...DEFAULTS, newRepoEnabled: true },
    });
    const { jobs, purged } = makeJobsSpy();
    const app = await buildTestApp(repositories, {
      jobs,
      githubApp: makeGithubApp(
        {},
        {},
        { 5: [{ id: 8102, full_name: 'octo/d2', default_branch: 'main' }] },
      ),
    });
    const cookie = await login(app);
    const body = (await sync(app, cookie)).json();
    expect(body.repos[0]).toMatchObject({ enabled: false, isNew: true });
    expect(body.newRepoEnabled).toBe(true);
    expect(repos[0]).toMatchObject({ enabled: false });
    expect(purged).toEqual([webhookOn.id]);
    expect(indexStates.some((s) => s.repoId === webhookOn.id)).toBe(false);
  });

  it('coming back within minutes (GitHub "configure") never undoes what the owner started', async () => {
    const { repositories, repos } = makeFakes({});
    const { jobs, calls, purged } = makeJobsSpy();
    const installation = installationOf(3);
    const app = await buildTestApp(repositories, {
      jobs,
      githubApp: makeGithubApp({}, {}, { 5: installation }),
    });
    const cookie = await login(app);
    const [first, second] = (await sync(app, cookie)).json().repos as Array<{ id: string }>;
    // Turn two on; leave the third off.
    await start(app, cookie, { repoIds: [first!.id, second!.id], reviewTriggerMode: 'on_open' });
    expect(calls).toHaveLength(2);

    // The owner adds a repo on GitHub and lands back here.
    installation.push({ id: 7999, full_name: 'octo/added', default_branch: 'main' });
    const again = (await sync(app, cookie)).json();
    expect(
      again.repos.map((r: { fullName: string; enabled: boolean; isNew: boolean }) => [
        r.fullName,
        r.enabled,
        r.isNew,
      ]),
    ).toEqual([
      ['octo/added', false, true],
      ['octo/s0', true, false],
      ['octo/s1', true, false],
      ['octo/s2', false, false],
    ]);
    expect(purged).toEqual([]);
    expect(repos.filter((r) => r.enabled)).toHaveLength(2);
  });

  it('a repo indexed from the dashboard is decided too', async () => {
    const { repositories } = makeFakes({});
    const { jobs, purged } = makeJobsSpy();
    const app = await buildTestApp(repositories, {
      jobs,
      githubApp: makeGithubApp({}, {}, { 5: installationOf(2) }),
    });
    const cookie = await login(app);
    const [first] = (await sync(app, cookie)).json().repos as Array<{ id: string }>;
    await app.inject({
      method: 'POST',
      url: `/v1/repos/${first!.id}/reindex`,
      headers: { cookie },
      payload: { enable: true },
    });
    const again = (await sync(app, cookie)).json();
    expect(again.repos[0]).toMatchObject({ id: first!.id, enabled: true, isNew: false });
    expect(again.repos[1]).toMatchObject({ isNew: true }); // still undecided
    expect(purged).toEqual([]);
  });

  it('a GitHub hiccup while checking access is a retryable 502, not "no access"', async () => {
    const { repositories, repos } = makeFakes({});
    const { jobs } = makeJobsSpy();
    const app = await buildTestApp(repositories, {
      jobs,
      githubApp: makeGithubApp(
        {},
        {},
        { 5: [{ id: 11, full_name: 'octo/flaky', default_branch: 'main' }] },
        { 'octo/flaky': 'error' },
      ),
    });
    const cookie = await login(app);
    expect((await sync(app, cookie)).statusCode).toBe(502);
    expect(repos).toHaveLength(0);
  });

  it('only an owner can sync or start', async () => {
    const { repositories } = makeFakes({
      memberships: [{ orgId: ORG_A, githubUserId: 9999, githubLogin: 'member', role: 'member' }],
    });
    const { jobs } = makeJobsSpy();
    const app = await buildTestApp(repositories, {
      jobs,
      githubApp: makeGithubApp({}, {}, { 5: installationOf(1) }),
    });
    const cookie = await login(app, {
      userId: randomUUID(),
      orgId: ORG_A,
      role: 'member',
      githubUserId: 9999,
      githubLogin: 'member',
      githubLogins: ['member'],
    });
    expect((await sync(app, cookie)).statusCode).toBe(403);
    expect(
      (await start(app, cookie, { repoIds: [], reviewTriggerMode: 'manual' })).statusCode,
    ).toBe(403);
  });
});
