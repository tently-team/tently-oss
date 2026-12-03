/**
 * GithubPort — the narrow GitHub surface the handlers actually use, behind one
 * interface so tests can fake it wholesale (no Octokit, no network).
 *
 * It bundles the two concerns a handler touches: reads (PR diff + merged-PR
 * content for mining) and writes (Check Run lifecycle + finding comments). The
 * real implementation (`createGithubPort`) is a thin adapter over `@repo/github`
 * — installation Octokit for reads, the `reporting` helpers for writes. No
 * GitHub specifics leak past this file into the handlers.
 */
import type { Finding } from '@repo/core';
import {
  type CheckRunConclusion,
  type CheckRunOutput,
  type GitHubApp,
  type OctokitLike,
  addPrReaction,
  completeCheckRun,
  githubRateLimitResetAt,
  parseRepoTarget,
  postFindingComment,
  postIssueComment,
  startCheckRun,
  updateCheckRun,
  upsertReviewComment,
} from '@repo/github';

/**
 * One blob in a repo tree listing. `sha` is what {@link GithubPort.readBlob}
 * takes, so enumerating and reading need no second path lookup.
 */
export interface TreeEntry {
  /** Repo-relative path. */
  path: string;
  /** Blob SHA. */
  sha: string;
}

/**
 * A recursive tree listing. `truncated` is GitHub's own flag: the Trees API caps
 * a recursive listing (100k entries / 7 MB) and sets it rather than paginating,
 * so the entry list must be treated as partial when it is set.
 */
export interface TreeListing {
  entries: TreeEntry[];
  truncated: boolean;
}

/** A merged PR's mineable content — title, description, discussion, and a diff summary. */
export interface MergedPr {
  number: number;
  title: string;
  body: string;
  /** Issue + review comment bodies, in thread order. */
  comments: string[];
  /** Compact per-file change summary (`path +adds -dels`), not the raw diff. */
  diffSummary: string;
}

/** A merged PR as the PR list returns it: enough to mine it without fetching it again. */
export interface MergedPrSummary {
  number: number;
  title: string;
  body: string;
}

export interface GithubPort {
  /**
   * Resolve a branch to its head commit SHA — what the indexer records as
   * `lastIndexedSha` now that it no longer clones to get it.
   */
  getBranchHead(args: {
    installationId: number;
    fullName: string;
    branch: string;
  }): Promise<string>;

  /**
   * Every blob in the tree at `commitSha`, recursively, in one request. This is
   * what lets the indexer enumerate a repo's markdown without cloning it: paths
   * are all `classifySourceAuthority` needs, so the excluded majority is filtered
   * out before a single byte of content is fetched.
   */
  listTree(args: {
    installationId: number;
    fullName: string;
    commitSha: string;
  }): Promise<TreeListing>;

  /** UTF-8 contents of one blob, by its SHA (from a {@link TreeEntry}). */
  readBlob(args: { installationId: number; fullName: string; sha: string }): Promise<string>;

  /** The unified diff, title, description (body) and author login of a PR under review. */
  getPrDiff(args: {
    installationId: number;
    fullName: string;
    prNumber: number;
  }): Promise<{ title: string; author: string | null; body?: string | null; diff: string }>;

  /**
   * The most recent merged PRs, newest first, capped at `limit` — with the title
   * and body the list already carries, so mining them needs no per-PR fetch.
   */
  listRecentMergedPrs(args: {
    installationId: number;
    fullName: string;
    limit: number;
  }): Promise<MergedPrSummary[]>;

  /**
   * Mineable content for one merged PR. Pass `summary` (from
   * {@link listRecentMergedPrs}) to skip fetching the PR itself — one request
   * per PR, which on a large mine is a real share of the installation's
   * hourly GitHub budget.
   */
  getMergedPr(args: {
    installationId: number;
    fullName: string;
    prNumber: number;
    summary?: MergedPrSummary;
  }): Promise<MergedPr>;

  /**
   * The installation's REST budget right now (`GET /rate_limit`, which doesn't
   * count against it): what's left, the hourly total, and when it resets.
   */
  getRateLimit(args: { installationId: number }): Promise<{
    remaining: number;
    limit: number;
    resetAt: Date;
  }>;

  /**
   * Whether the installation can still reach the repo (`GET /repos/{owner}/{repo}`).
   * False when GitHub answers 401/403/404 — the App lost access, or the repo is
   * gone; a rate limit or any other error propagates rather than read as "gone".
   */
  canReachRepo(args: { installationId: number; fullName: string }): Promise<boolean>;

  /** Stamp 👀 on the PR to signal a review is underway. Best-effort — callers ignore failures. */
  addPrReaction(args: {
    installationId: number;
    fullName: string;
    prNumber: number;
  }): Promise<void>;

  /** Open an in-progress Check Run for the head commit; returns its id. */
  startCheckRun(args: {
    installationId: number;
    fullName: string;
    headSha: string;
    output?: CheckRunOutput;
  }): Promise<{ checkRunId: number }>;

  /** Update the readable in-progress status shown in GitHub's Checks panel. */
  updateCheckRun(args: {
    installationId: number;
    fullName: string;
    checkRunId: number;
    output: CheckRunOutput;
  }): Promise<void>;

  /** Post a top-level PR conversation comment (the conversational reply); returns its id. */
  postPrComment(args: {
    installationId: number;
    fullName: string;
    prNumber: number;
    body: string;
  }): Promise<{ githubCommentId: string }>;

  /** Post one finding as a review comment; returns the created comment id. */
  postFinding(args: {
    installationId: number;
    fullName: string;
    prNumber: number;
    headSha: string;
    finding: Finding;
    /** Resolved title of the cited decision (DRIFT); shown instead of the UUID. */
    decisionTitle?: string | null;
  }): Promise<{ githubCommentId: string }>;

  /**
   * Post (or update, on re-runs) the single aggregated review comment — all
   * findings in one PR conversation comment. Returns its id.
   */
  postReviewComment(args: {
    installationId: number;
    fullName: string;
    prNumber: number;
    body: string;
    /** Which marked comment to upsert; defaults to the review comment's marker. */
    marker?: string;
  }): Promise<{ githubCommentId: string }>;

  /** Close the Check Run with a conclusion + summary panel. */
  completeCheckRun(args: {
    installationId: number;
    fullName: string;
    checkRunId: number;
    conclusion: CheckRunConclusion;
    output?: CheckRunOutput;
  }): Promise<void>;
}

/** Build the real {@link GithubPort} from the authenticated GitHub App. */
export function createGithubPort(app: GitHubApp): GithubPort {
  const octokitFor = (installationId: number) =>
    // `InstallationOctokit` is structurally an `OctokitLike` (has `.request`).
    app.getInstallationOctokit(installationId) as unknown as Promise<OctokitLike>;

  return {
    async getBranchHead({ installationId, fullName, branch }) {
      const octokit = await octokitFor(installationId);
      const { owner, repo } = parseRepoTarget(fullName);
      // `/branches/{branch}` over `/git/ref/heads/{branch}`: Octokit percent-encodes
      // the path param, which the ref endpoint rejects for a branch containing a
      // slash (`release/v1`) while this one accepts it.
      const res = await octokit.request('GET /repos/{owner}/{repo}/branches/{branch}', {
        owner,
        repo,
        branch,
      });
      const sha = (res.data as { commit?: { sha?: string } }).commit?.sha;
      if (!sha) throw new Error(`branch ${branch} of ${fullName} has no head commit`);
      return sha;
    },

    async listTree({ installationId, fullName, commitSha }) {
      const octokit = await octokitFor(installationId);
      const { owner, repo } = parseRepoTarget(fullName);
      const res = await octokit.request('GET /repos/{owner}/{repo}/git/trees/{tree_sha}', {
        owner,
        repo,
        tree_sha: commitSha,
        recursive: '1',
      });
      const data = res.data as {
        tree?: Array<{ path?: string; type?: string; sha?: string }>;
        truncated?: boolean;
      };
      const entries: TreeEntry[] = [];
      for (const node of data.tree ?? []) {
        // `blob` only — `tree` entries are directories and `commit` entries are
        // submodule pointers, neither of which has contents to read here.
        if (node.type !== 'blob' || !node.path || !node.sha) continue;
        entries.push({ path: node.path, sha: node.sha });
      }
      return { entries, truncated: data.truncated === true };
    },

    async readBlob({ installationId, fullName, sha }) {
      const octokit = await octokitFor(installationId);
      const { owner, repo } = parseRepoTarget(fullName);
      const res = await octokit.request('GET /repos/{owner}/{repo}/git/blobs/{file_sha}', {
        owner,
        repo,
        file_sha: sha,
        headers: { accept: 'application/vnd.github.raw' },
      });
      // With the raw media type GitHub returns the bytes directly, but the JSON
      // shape (`{ content, encoding: 'base64' }`) is what comes back if that
      // accept header is dropped or overridden upstream — handle both rather than
      // storing "[object Object]" as a document's contents.
      const data = res.data as unknown;
      if (typeof data === 'string') return data;
      const blob = data as { content?: string; encoding?: string };
      if (typeof blob.content === 'string' && blob.encoding === 'base64') {
        return Buffer.from(blob.content, 'base64').toString('utf8');
      }
      throw new Error(`unexpected blob payload for ${fullName}@${sha}`);
    },

    async getPrDiff({ installationId, fullName, prNumber }) {
      const octokit = await octokitFor(installationId);
      const { owner, repo } = parseRepoTarget(fullName);
      const meta = await octokit.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', {
        owner,
        repo,
        pull_number: prNumber,
      });
      const diff = await octokit.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', {
        owner,
        repo,
        pull_number: prNumber,
        headers: { accept: 'application/vnd.github.v3.diff' },
      });
      const prData = meta.data as {
        title?: string;
        body?: string | null;
        user?: { login?: string } | null;
      };
      const title = prData.title ?? `PR #${prNumber}`;
      // The PR object already carries its author and description — no extra API call.
      const author = prData.user?.login ?? null;
      // With the diff media type Octokit returns the raw patch as `data`.
      return { title, author, body: prData.body ?? null, diff: String(diff.data) };
    },

    async listRecentMergedPrs({ installationId, fullName, limit }) {
      const octokit = await octokitFor(installationId);
      const { owner, repo } = parseRepoTarget(fullName);
      const merged: MergedPrSummary[] = [];
      // Closed PRs newest-first; keep only merged ones until we have `limit`.
      const perPage = Math.min(100, Math.max(1, limit));
      for (let page = 1; merged.length < limit && page <= 10; page++) {
        const res = await octokit.request('GET /repos/{owner}/{repo}/pulls', {
          owner,
          repo,
          state: 'closed',
          sort: 'updated',
          direction: 'desc',
          per_page: perPage,
          page,
        });
        const items = res.data as Array<{
          number: number;
          merged_at: string | null;
          title?: string;
          body?: string | null;
        }>;
        if (items.length === 0) break;
        for (const pr of items) {
          if (pr.merged_at) {
            merged.push({ number: pr.number, title: pr.title ?? '', body: pr.body ?? '' });
          }
          if (merged.length >= limit) break;
        }
      }
      return merged;
    },

    async getRateLimit({ installationId }) {
      const octokit = await octokitFor(installationId);
      const res = await octokit.request('GET /rate_limit', {});
      const core = (
        res.data as { resources: { core: { remaining: number; limit: number; reset: number } } }
      ).resources.core;
      return { remaining: core.remaining, limit: core.limit, resetAt: new Date(core.reset * 1000) };
    },

    async canReachRepo({ installationId, fullName }) {
      const { owner, repo } = parseRepoTarget(fullName);
      try {
        const octokit = await octokitFor(installationId);
        await octokit.request('GET /repos/{owner}/{repo}', { owner, repo });
        return true;
      } catch (err) {
        const status = (err as { status?: unknown } | null)?.status;
        const noAccess = status === 401 || status === 403 || status === 404;
        if (noAccess && !githubRateLimitResetAt(err)) return false;
        throw err;
      }
    },

    async getMergedPr({ installationId, fullName, prNumber, summary }) {
      const octokit = await octokitFor(installationId);
      const { owner, repo } = parseRepoTarget(fullName);
      const data: { title?: string; body?: string | null } =
        summary ??
        ((
          await octokit.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', {
            owner,
            repo,
            pull_number: prNumber,
          })
        ).data as { title?: string; body?: string | null });
      const files = await octokit.request('GET /repos/{owner}/{repo}/pulls/{pull_number}/files', {
        owner,
        repo,
        pull_number: prNumber,
        per_page: 100,
      });
      const issueComments = await octokit.request(
        'GET /repos/{owner}/{repo}/issues/{issue_number}/comments',
        { owner, repo, issue_number: prNumber, per_page: 100 },
      );

      const fileRows = files.data as Array<{
        filename: string;
        additions: number;
        deletions: number;
      }>;
      const comments = (issueComments.data as Array<{ body?: string | null }>)
        .map((c) => c.body ?? '')
        .filter((b) => b.trim().length > 0);

      return {
        number: prNumber,
        title: data.title || `PR #${prNumber}`,
        body: data.body ?? '',
        comments,
        diffSummary: fileRows
          .map((f) => `${f.filename} +${f.additions} -${f.deletions}`)
          .join('\n'),
      };
    },

    async addPrReaction({ installationId, fullName, prNumber }) {
      const octokit = await octokitFor(installationId);
      await addPrReaction(octokit, { ...parseRepoTarget(fullName), prNumber, content: 'eyes' });
    },

    async startCheckRun({ installationId, fullName, headSha, output }) {
      const octokit = await octokitFor(installationId);
      const run = await startCheckRun(octokit, {
        ...parseRepoTarget(fullName),
        headSha,
        ...(output ? { output } : {}),
      });
      return { checkRunId: run.id };
    },

    async updateCheckRun({ installationId, fullName, checkRunId, output }) {
      const octokit = await octokitFor(installationId);
      await updateCheckRun(octokit, {
        ...parseRepoTarget(fullName),
        checkRunId,
        status: 'in_progress',
        output,
      });
    },

    async postPrComment({ installationId, fullName, prNumber, body }) {
      const octokit = await octokitFor(installationId);
      return postIssueComment(octokit, { ...parseRepoTarget(fullName), prNumber, body });
    },

    async postFinding({ installationId, fullName, prNumber, headSha, finding, decisionTitle }) {
      const octokit = await octokitFor(installationId);
      return postFindingComment(octokit, {
        ...parseRepoTarget(fullName),
        prNumber,
        headSha,
        finding,
        decisionTitle,
      });
    },

    async postReviewComment({ installationId, fullName, prNumber, body, marker }) {
      const octokit = await octokitFor(installationId);
      return upsertReviewComment(octokit, {
        ...parseRepoTarget(fullName),
        prNumber,
        body,
        ...(marker ? { marker } : {}),
      });
    },

    async completeCheckRun({ installationId, fullName, checkRunId, conclusion, output }) {
      const octokit = await octokitFor(installationId);
      await completeCheckRun(octokit, {
        ...parseRepoTarget(fullName),
        checkRunId,
        conclusion,
        ...(output ? { output } : {}),
      });
    },
  };
}
