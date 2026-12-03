import { needsFirstIndex } from '@/components/repos/index-repo-dialog';
import type { Repo } from '@/lib/types';

/**
 * Where a repository stands, as the Repositories page filters and sorts it:
 * - `attention`: something to fix — its index failed or the App lost it (an
 *   off repo only when it's disconnected);
 * - `active`: on — reviewing, or indexing;
 * - `paused`: off, keeping its index and decisions;
 * - `not_indexed`: never indexed — waiting for Index.
 */
export type RepoStage = 'attention' | 'active' | 'paused' | 'not_indexed';

export function repoStage(repo: Repo): RepoStage {
  if (needsFirstIndex(repo)) return 'not_indexed';
  if (!repo.enabled) return repo.indexState === 'DISCONNECTED' ? 'attention' : 'paused';
  if (repo.indexState === 'FAILED' || repo.indexState === 'DISCONNECTED') return 'attention';
  return 'active';
}

/** The status filter's tabs, in order. */
export const STAGE_FILTERS: { value: RepoStage | 'all'; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'active', label: 'Active' },
  { value: 'paused', label: 'Paused' },
  { value: 'not_indexed', label: 'Not indexed' },
  { value: 'attention', label: 'Needs attention' },
];

export type RepoSort = 'status' | 'name' | 'name_desc' | 'owner';

export const REPO_SORTS: { value: RepoSort; label: string; description: string }[] = [
  {
    value: 'status',
    label: 'Status',
    description: 'Needs attention, active, paused, then not indexed',
  },
  { value: 'name', label: 'Name (A–Z)', description: 'By repository name' },
  { value: 'name_desc', label: 'Name (Z–A)', description: 'By repository name, reversed' },
  { value: 'owner', label: 'Account', description: 'Grouped by GitHub account, then name' },
];

/** Status order: what needs a look first, what never ran last. */
const STAGE_RANK: Record<RepoStage, number> = {
  attention: 0,
  active: 1,
  paused: 2,
  not_indexed: 3,
};

/** The GitHub account a repo lives under (`owner` of `owner/name`). */
export function repoOwner(repo: Pick<Repo, 'fullName'>): string {
  return repo.fullName.split('/')[0] ?? repo.fullName;
}

const byText = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: 'base' });
const byName = (a: Repo, b: Repo) => byText(a.name, b.name) || byText(a.fullName, b.fullName);

/** A sorted copy. Ties fall back to the name, so the order is stable. */
export function sortRepos(repos: readonly Repo[], sort: RepoSort): Repo[] {
  const sorted = [...repos];
  switch (sort) {
    case 'status':
      return sorted.sort(
        (a, b) => STAGE_RANK[repoStage(a)] - STAGE_RANK[repoStage(b)] || byName(a, b),
      );
    case 'name':
      return sorted.sort(byName);
    case 'name_desc':
      return sorted.sort((a, b) => byName(b, a));
    case 'owner':
      return sorted.sort((a, b) => byText(repoOwner(a), repoOwner(b)) || byName(a, b));
  }
}

export function isRepoSort(value: unknown): value is RepoSort {
  return REPO_SORTS.some((s) => s.value === value);
}
