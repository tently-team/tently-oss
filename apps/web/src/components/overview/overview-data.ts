import type { ApiKeySummary } from '@/lib/api';
import { pageFor } from '@/lib/decisions';
import type { Decision, Finding, Repo, Role } from '@/lib/types';

/**
 * The workspace Overview's derived data, kept pure so it unit-tests without a
 * DOM: where each tile and "see more" link goes (the stores live per repository,
 * so a workspace-wide link points at the repository that needs you most), and
 * the first-run "Get set up" checklist.
 */

/** One repository's review queue, with how many of the loaded proposals sit in it. */
export interface QueueTarget {
  repoId: string;
  repo: string;
  count: number;
  href: string;
}

/**
 * The review queues the proposals sit in, busiest first. A repo's queue opens on
 * its Decisions page when any proposal there can fail a PR, else on Patterns.
 */
export function queueTargets(proposals: Decision[]): QueueTarget[] {
  const byRepo = new Map<string, { repo: string; count: number; blocking: boolean }>();
  for (const d of proposals) {
    const entry = byRepo.get(d.repoId) ?? { repo: d.repo, count: 0, blocking: false };
    entry.count++;
    entry.blocking ||= d.enforcement === 'BLOCKING';
    byRepo.set(d.repoId, entry);
  }
  return [...byRepo.entries()]
    .map(([repoId, e]) => ({
      repoId,
      repo: e.repo,
      count: e.count,
      href: `/repos/${repoId}/${pageFor(e.blocking ? 'BLOCKING' : 'ADVISORY').slug}?tab=queue`,
    }))
    .sort((a, b) => b.count - a.count || a.repo.localeCompare(b.repo));
}

/** Where "all findings" goes: the repo with the most open findings, else the only repo. */
export function findingsHref(findings: Finding[], repos: Repo[]): string {
  const open = new Map<string, number>();
  for (const f of findings)
    if (f.state === 'POSTED') open.set(f.repoId, (open.get(f.repoId) ?? 0) + 1);
  const busiest = [...open.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  const repoId = busiest ?? (repos.length === 1 ? repos[0]?.id : undefined);
  return repoId ? `/repos/${repoId}/findings` : '/repos';
}

/** A repo-scoped page when there is only one repository, else the repositories hub. */
export function soleRepoHref(repos: Repo[], segment: string): string {
  const only = repos.length === 1 ? repos[0] : undefined;
  return only ? `/repos/${only.id}/${segment}` : '/repos';
}

/** Has an index to review against: it finished one at least once. */
export function isIndexed(repo: Repo): boolean {
  return repo.indexState === 'READY' || !!repo.lastIndexedSha;
}

// ── First-run checklist ──────────────────────────────────────────────────────

export type SetupStepId = 'install' | 'index' | 'review' | 'firstPr' | 'connect' | 'invite';

export interface SetupStep {
  id: SetupStepId;
  title: string;
  /** What to do next, what's happening, or (done) what it means. */
  detail: string;
  done: boolean;
  /** Where it's done. Absent when there's nothing to click (e.g. ask an owner). */
  link?: { href: string; label: string; external?: boolean };
  /** The install step opens the Add repository dialog instead of a link. */
  addRepo?: boolean;
  /** A repository indexing now — the step shows its progress. */
  indexing?: Repo;
}

export interface SetupInput {
  repos: Repo[];
  /** Proposed decisions waiting in the workspace (the exact count). */
  proposed: number;
  /** The busiest review queue, when there are proposals. */
  queueHref: string | null;
  /** Any pull request reviewed yet. */
  reviewedPr: boolean;
  /** The API keys the caller can see (their own, or all for an owner). */
  keys: ApiKeySummary[];
  /** Owners only: whether teammates joined or were invited. Null = not an owner (no step). */
  teamInvited: boolean | null;
  role: Role;
  /** Live data: GitHub links are real (demo repos are fictional). */
  live: boolean;
}

/** The checklist, in order. Each step ticks from live data, never from a click. */
export function setupSteps(input: SetupInput): SetupStep[] {
  const { repos, role } = input;
  const owner = role === 'owner';
  const indexed = repos.find(isIndexed);
  const indexing =
    repos.find((r) => r.indexState === 'INDEXING') ?? repos.find((r) => r.indexState === 'PENDING');

  const steps: SetupStep[] = [];

  steps.push({
    id: 'install',
    title: 'Install the GitHub app',
    done: repos.length > 0,
    detail:
      repos.length > 0
        ? `${repos.length} ${repos.length === 1 ? 'repository' : 'repositories'} connected.`
        : owner
          ? 'Install Tently on your GitHub account or organization, and pick the repositories it can see.'
          : 'Ask a workspace owner to install the Tently GitHub app.',
    addRepo: repos.length === 0 && owner,
  });

  steps.push({
    id: 'index',
    title: 'Index a repository',
    done: !!indexed,
    indexing: indexed ? undefined : indexing,
    detail: indexed
      ? `${indexed.name} is indexed.`
      : indexing
        ? `Indexing ${indexing.name}: Tently is reading its docs and merged pull requests.`
        : owner
          ? 'Adding a repository doesn’t index it. Open Repositories and choose Index on one.'
          : 'Ask a workspace owner to index a repository.',
    link: !indexed && !indexing && owner ? { href: '/repos', label: 'Repositories' } : undefined,
  });

  const reviewDone = !!indexed && input.proposed === 0;
  steps.push({
    id: 'review',
    title: 'Review the proposed decisions',
    done: reviewDone,
    detail: reviewDone
      ? 'Queue clear. Review enforces the decisions you approved.'
      : input.proposed > 0
        ? `${input.proposed} waiting. ${
            role === 'viewer'
              ? 'Members approve the ones the team follows.'
              : 'Approve the ones your team follows: review only enforces approved decisions.'
          }`
        : 'Indexing proposes decisions from your history. You approve the ones the team follows.',
    link:
      input.proposed > 0 && input.queueHref
        ? { href: input.queueHref, label: 'Review queue' }
        : undefined,
  });

  steps.push({
    id: 'firstPr',
    title: 'Get a pull request reviewed',
    done: input.reviewedPr,
    detail: input.reviewedPr
      ? 'Reviews show up under each repository’s Pull requests.'
      : 'Open a pull request on an indexed repository (or comment @tently review on one). Tently reviews it and comments on GitHub.',
    link:
      input.reviewedPr || !indexed
        ? undefined
        : input.live
          ? {
              href: `https://github.com/${indexed.fullName}/pulls`,
              label: 'Open on GitHub',
              external: true,
            }
          : { href: `/repos/${indexed.id}/prs`, label: 'Pull requests' },
  });

  const activeKeys = input.keys.filter((k) => !k.revokedAt);
  const connected = activeKeys.some((k) => k.lastUsedAt);
  steps.push({
    id: 'connect',
    title: 'Connect your coding agent',
    done: connected,
    detail: connected
      ? 'Your agent checks decisions while it writes code.'
      : activeKeys.length > 0
        ? 'Key created. Waiting for the first request from your agent.'
        : role === 'viewer'
          ? 'See how the MCP server works. Ask an owner to make you a member to create a key.'
          : 'Create an API key and add the Tently MCP server to Claude Code, Cursor or another agent.',
    link: connected ? undefined : { href: '/connect', label: 'Connect' },
  });

  if (input.teamInvited !== null) {
    steps.push({
      id: 'invite',
      title: 'Invite your team',
      done: input.teamInvited,
      detail: input.teamInvited
        ? 'Your team reviews decisions with you.'
        : 'Members curate decisions and connect their own agents. Viewers can read along.',
      link: input.teamInvited ? undefined : { href: '/settings?tab=invites', label: 'Invite' },
    });
  }

  return steps;
}
