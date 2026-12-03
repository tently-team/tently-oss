import {
  type CreateRepoInput,
  type Repo,
  type RepoBulkSettings,
  type RepoRepository,
  type RepoSelection,
  type ServiceManifest,
  repoBulkSettingsSchema,
  reviewBranchModeSchema,
  reviewCheckModeSchema,
  reviewTriggerModeSchema,
  serviceManifestSchema,
} from '@repo/core';
import type { DbClient } from '../client.js';
import type { Prisma, Repo as RepoRow } from '../generated/prisma/client.js';

/** Repo repository. Org-scoped like users; RLS applies inside `withOrgScope`. */
export class PgRepoRepository implements RepoRepository {
  constructor(private readonly client: DbClient) {}

  async create(input: CreateRepoInput): Promise<Repo> {
    return this.client.withOrgScope(input.orgId, async (tx) => {
      const row = await tx.repo.create({ data: repoCreateData(input) });
      return mapRepo(row);
    });
  }

  async findById(orgId: string, id: string): Promise<Repo | null> {
    return this.client.withOrgScope(orgId, async (tx) => {
      const row = await tx.repo.findFirst({ where: { orgId, id } });
      return row ? mapRepo(row) : null;
    });
  }

  async findByFullName(orgId: string, fullName: string): Promise<Repo | null> {
    return this.client.withOrgScope(orgId, async (tx) => {
      const row = await tx.repo.findFirst({
        where: { orgId, fullName: { equals: fullName, mode: 'insensitive' } },
        // (org_id, full_name) isn't unique: a deleted-and-recreated or renamed repo
        // can leave two rows with one name. Take the newest, deterministically.
        orderBy: { createdAt: 'desc' },
      });
      return row ? mapRepo(row) : null;
    });
  }

  async findByGithubRepoId(githubRepoId: number): Promise<Repo | null> {
    // Pre-scope lookup: onboarding must know whether a GitHub repo is already
    // connected to *any* org before letting the caller's org claim it, so this
    // spans tenants. Goes through the SECURITY DEFINER `repo_by_github_id`
    // function (bypasses RLS, one row by the globally-unique github_repo_id)
    // rather than a scoped Prisma query. Raw → snake_case row shape.
    const rows = await this.client.db.$queryRaw<RawRepoRow[]>`
      select id, org_id, github_repo_id, full_name, default_branch, installation_id,
             pr_mining_limit, review_branch_mode, review_branch_patterns, review_trigger_mode,
             review_check_mode, review_dependency_prs, enabled, decided_at, created_at
      from repo_by_github_id(${BigInt(githubRepoId)}::bigint)
    `;
    return rows[0] ? mapRawRepo(rows[0]) : null;
  }

  async orgForInstallation(installationId: number): Promise<string | null> {
    // Pre-scope, like findByInstallation: the SECURITY DEFINER
    // `org_for_installation` returns an org id only when exactly one org holds
    // repos under the installation.
    const rows = await this.client.db.$queryRaw<Array<{ org_id: string | null }>>`
      select org_for_installation(${BigInt(installationId)}::bigint) as org_id
    `;
    return rows[0]?.org_id ?? null;
  }

  async findByInstallation(installationId: number, fullName: string): Promise<Repo | null> {
    // Pre-scope lookup: a webhook arrives before any tenant scope is known, and
    // the tenant lives in the repo's `org_id` — recoverable only via the
    // installation id, never the repo owner login. Goes through the
    // SECURITY DEFINER `repo_by_installation` function (bypasses RLS, returns
    // only rows matching the installation) rather than a scoped Prisma query.
    const rows = await this.client.db.$queryRaw<RawRepoRow[]>`
      select id, org_id, github_repo_id, full_name, default_branch, installation_id,
             pr_mining_limit, review_branch_mode, review_branch_patterns, review_trigger_mode,
             review_check_mode, review_dependency_prs, enabled, decided_at, created_at
      from repo_by_installation(${BigInt(installationId)}::bigint, ${fullName})
    `;
    return rows[0] ? mapRawRepo(rows[0]) : null;
  }

  async listByOrg(orgId: string): Promise<Repo[]> {
    return this.client.withOrgScope(orgId, async (tx) => {
      const rows = await tx.repo.findMany({ where: { orgId } });
      return rows.map(mapRepo);
    });
  }

  async upsertByGithubRepoId(input: CreateRepoInput): Promise<Repo> {
    return this.client.withOrgScope(input.orgId, async (tx) => {
      // Idempotent onboarding: insert, or update the mutable fields if this GitHub
      // repo is already registered. The conflict target is the *global* unique on
      // github_repo_id — a same-org re-register updates in place; a different org
      // is blocked upstream (409) and, if it ever reached here, the conflicting
      // row is invisible under RLS → fail closed.
      const row = await tx.repo.upsert({
        where: { githubRepoId: BigInt(input.githubRepoId) },
        create: repoCreateData(input),
        update: {
          fullName: input.fullName,
          defaultBranch: input.defaultBranch,
          installationId: input.installationId == null ? null : BigInt(input.installationId),
          // Only overwrite the remembered budget when the caller specified one.
          ...(input.prMiningLimit === undefined ? {} : { prMiningLimit: input.prMiningLimit }),
          // Same: only touch review config when the caller passed it.
          ...reviewConfigValues(input),
          ...enabledValues(input),
        },
      });
      return mapRepo(row);
    });
  }

  async updateServices(orgId: string, id: string, services: ServiceManifest): Promise<Repo> {
    // Validate before persisting so a malformed manifest never reaches the column.
    const parsed = serviceManifestSchema.parse(services);
    return this.client.withOrgScope(orgId, async (tx) => {
      // Filter on orgId explicitly (fail closed) rather than the bare PK; RLS is
      // the backstop, this is the primary guard.
      const { count } = await tx.repo.updateMany({
        where: { orgId, id },
        data: { services: parsed },
      });
      if (count === 0) throw new Error(`Repo ${id} not found in org ${orgId}`);
      const row = await tx.repo.findFirst({ where: { orgId, id } });
      if (!row) throw new Error(`Repo ${id} not found in org ${orgId}`);
      return mapRepo(row);
    });
  }

  async bulkUpdateSettings(
    orgId: string,
    repos: RepoSelection,
    settings: RepoBulkSettings,
  ): Promise<number> {
    const data = repoBulkSettingsSchema.parse(settings);
    // Patterns only mean something in `custom` mode; any other mode clears them.
    const branchPatterns =
      data.reviewBranchMode === undefined
        ? undefined
        : data.reviewBranchMode === 'custom'
          ? (data.reviewBranchPatterns ?? [])
          : [];
    // Only repos that change: the count is what the dashboard reports.
    const differs = [
      ...(data.reviewTriggerMode === undefined
        ? []
        : [{ reviewTriggerMode: { not: data.reviewTriggerMode } }]),
      ...(data.reviewCheckMode === undefined
        ? []
        : [{ reviewCheckMode: { not: data.reviewCheckMode } }]),
      ...(data.reviewDependencyPrs === undefined
        ? []
        : [{ reviewDependencyPrs: { not: data.reviewDependencyPrs } }]),
      ...(branchPatterns === undefined
        ? []
        : [
            { reviewBranchMode: { not: data.reviewBranchMode } },
            { NOT: { reviewBranchPatterns: { equals: branchPatterns } } },
          ]),
      ...(data.prMiningLimit === undefined ? [] : [{ prMiningLimit: { not: data.prMiningLimit } }]),
    ];
    return this.client.withOrgScope(orgId, async (tx) => {
      // Filter on orgId explicitly (fail closed); RLS is the backstop.
      const { count } = await tx.repo.updateMany({
        where: { orgId, ...(repos === 'all' ? {} : { id: { in: repos } }), OR: differs },
        data: {
          ...(data.reviewTriggerMode === undefined
            ? {}
            : { reviewTriggerMode: data.reviewTriggerMode }),
          ...(data.reviewCheckMode === undefined ? {} : { reviewCheckMode: data.reviewCheckMode }),
          ...(data.reviewDependencyPrs === undefined
            ? {}
            : { reviewDependencyPrs: data.reviewDependencyPrs }),
          ...(branchPatterns === undefined
            ? {}
            : { reviewBranchMode: data.reviewBranchMode, reviewBranchPatterns: branchPatterns }),
          ...(data.prMiningLimit === undefined ? {} : { prMiningLimit: data.prMiningLimit }),
        },
      });
      return count;
    });
  }

  async markDecided(orgId: string, ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return;
    await this.client.withOrgScope(orgId, (tx) =>
      tx.repo.updateMany({
        where: { orgId, id: { in: [...ids] } },
        data: { decidedAt: new Date() },
      }),
    );
  }

  async setEnabled(orgId: string, ids: readonly string[], enabled: boolean): Promise<number> {
    if (ids.length === 0) return 0;
    return this.client.withOrgScope(orgId, async (tx) => {
      const { count } = await tx.repo.updateMany({
        where: { orgId, id: { in: [...ids] }, enabled: !enabled },
        data: { enabled },
      });
      return count;
    });
  }

  async remove(orgId: string, id: string): Promise<void> {
    await this.client.withOrgScope(orgId, async (tx) => {
      await tx.repo.deleteMany({ where: { orgId, id } });
    });
  }
}

/** Insert payload shared by `create` and the `upsert` create branch. */
function repoCreateData(input: CreateRepoInput): Prisma.RepoUncheckedCreateInput {
  return {
    orgId: input.orgId,
    githubRepoId: BigInt(input.githubRepoId),
    fullName: input.fullName,
    defaultBranch: input.defaultBranch,
    installationId: input.installationId == null ? null : BigInt(input.installationId),
    ...(input.prMiningLimit === undefined ? {} : { prMiningLimit: input.prMiningLimit }),
    ...reviewConfigValues(input),
    ...enabledValues(input),
  };
}

/** On/off when the caller set it. */
function enabledValues(input: CreateRepoInput) {
  return input.enabled === undefined ? {} : { enabled: input.enabled };
}

/**
 * Insert/update values for the review-config columns (branch targeting, trigger
 * mode, check mode, dependency PRs), each included only when the caller supplied it — so an
 * onboarding write (which omits them) leaves the DB defaults, and an upsert never
 * clobbers an existing config unless asked to.
 */
function reviewConfigValues(input: CreateRepoInput) {
  return {
    ...(input.reviewBranchMode === undefined ? {} : { reviewBranchMode: input.reviewBranchMode }),
    ...(input.reviewBranchPatterns === undefined
      ? {}
      : { reviewBranchPatterns: input.reviewBranchPatterns }),
    ...(input.reviewTriggerMode === undefined
      ? {}
      : { reviewTriggerMode: input.reviewTriggerMode }),
    ...(input.reviewCheckMode === undefined ? {} : { reviewCheckMode: input.reviewCheckMode }),
    ...(input.reviewDependencyPrs === undefined
      ? {}
      : { reviewDependencyPrs: input.reviewDependencyPrs }),
  };
}

export function mapRepo(row: RepoRow): Repo {
  return {
    id: row.id,
    orgId: row.orgId,
    githubRepoId: Number(row.githubRepoId),
    fullName: row.fullName,
    defaultBranch: row.defaultBranch,
    installationId: row.installationId == null ? null : Number(row.installationId),
    prMiningLimit: row.prMiningLimit,
    reviewBranchMode: reviewBranchModeSchema.parse(row.reviewBranchMode),
    reviewBranchPatterns: row.reviewBranchPatterns,
    reviewTriggerMode: reviewTriggerModeSchema.parse(row.reviewTriggerMode),
    reviewCheckMode: reviewCheckModeSchema.parse(row.reviewCheckMode),
    reviewDependencyPrs: row.reviewDependencyPrs,
    services: serviceManifestSchema.parse(row.services ?? []),
    enabled: row.enabled,
    decidedAt: row.decidedAt,
    createdAt: row.createdAt,
  };
}

// Raw-row shape returned by the SECURITY DEFINER functions (snake_case columns),
// as opposed to Prisma's camelCase model mapping. bigint columns arrive as JS
// bigints through $queryRaw, exactly as they do through the model API.
interface RawRepoRow {
  id: string;
  org_id: string;
  github_repo_id: bigint;
  full_name: string;
  default_branch: string;
  installation_id: bigint | null;
  pr_mining_limit: number;
  review_branch_mode: string;
  review_branch_patterns: string[];
  review_trigger_mode: string;
  review_check_mode: string;
  review_dependency_prs: boolean;
  enabled: boolean;
  decided_at: Date | null;
  created_at: Date;
}

function mapRawRepo(row: RawRepoRow): Repo {
  return {
    id: row.id,
    orgId: row.org_id,
    githubRepoId: Number(row.github_repo_id),
    fullName: row.full_name,
    defaultBranch: row.default_branch,
    installationId: row.installation_id == null ? null : Number(row.installation_id),
    prMiningLimit: row.pr_mining_limit,
    reviewBranchMode: reviewBranchModeSchema.parse(row.review_branch_mode),
    reviewBranchPatterns: row.review_branch_patterns,
    reviewTriggerMode: reviewTriggerModeSchema.parse(row.review_trigger_mode),
    reviewCheckMode: reviewCheckModeSchema.parse(row.review_check_mode),
    reviewDependencyPrs: row.review_dependency_prs,
    // Pre-scope lookups (onboarding/webhook) don't need the manifest; the
    // SECURITY DEFINER functions don't select it. Callers that need services
    // re-read via the org-scoped findById.
    services: [],
    enabled: row.enabled,
    decidedAt: row.decided_at,
    createdAt: row.created_at,
  };
}
