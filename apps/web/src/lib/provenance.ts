/**
 * Resolve a decision's provenance link to an openable URL.
 *
 * A `ProvenanceLink.ref` can be one of several things depending on `kind`:
 * - an absolute URL (already openable — e.g. a full GitHub commit/PR link);
 * - a bare number or `#123` (a PR/issue number, relative to the repo);
 * - a commit SHA;
 * - a repo-relative file path (ADR, rules file, doc).
 *
 * Given the owning repo's `fullName` (`owner/name`) and `defaultBranch`, this
 * derives the best GitHub URL. Returns `null` when the ref isn't addressable, so
 * callers render plain text instead of a dead link.
 */
import type { ProvenanceKind, ProvenanceLink, Repo } from './types';

const GITHUB = 'https://github.com';

/** A 7–40 char hex string — a git commit SHA. */
const SHA_RE = /^[0-9a-f]{7,40}$/i;
/** A PR/issue reference like `#123` or `123`. */
const NUMBER_RE = /^#?(\d+)$/;

function isAbsoluteUrl(ref: string): boolean {
  return /^https?:\/\//i.test(ref);
}

function repoBase(repo: Pick<Repo, 'fullName'>): string {
  return `${GITHUB}/${repo.fullName}`;
}

/** Build a `blob` URL for a repo-relative file path. */
export function githubPathUrl(
  repo: Pick<Repo, 'fullName' | 'defaultBranch'>,
  path: string,
): string {
  const clean = path.replace(/^\/+/, '');
  return `${repoBase(repo)}/blob/${repo.defaultBranch}/${clean}`;
}

/**
 * Resolve one provenance link to a URL, or null when it isn't linkable.
 * `repo` may be undefined (e.g. before the repos query resolves); in that case
 * only already-absolute refs are linkable.
 */
export function provenanceUrl(
  link: Pick<ProvenanceLink, 'kind' | 'ref'>,
  repo: Pick<Repo, 'fullName' | 'defaultBranch'> | undefined,
): string | null {
  const ref = link.ref?.trim();
  if (!ref) return null;
  if (isAbsoluteUrl(ref)) return ref;
  if (!repo) return null;

  const numberMatch = ref.match(NUMBER_RE);

  switch (link.kind) {
    case 'PR':
      if (numberMatch) return `${repoBase(repo)}/pull/${numberMatch[1]}`;
      break;
    case 'ISSUE':
      if (numberMatch) return `${repoBase(repo)}/issues/${numberMatch[1]}`;
      break;
    case 'COMMIT':
      if (SHA_RE.test(ref)) return `${repoBase(repo)}/commit/${ref}`;
      break;
    case 'ADR':
    case 'RULES_FILE':
    case 'DOC':
      // These reference a file in the repo.
      if (looksLikePath(ref)) return githubPathUrl(repo, ref);
      break;
    default:
      break;
  }

  // Fallback: any ref that looks like a file path is linkable as a blob.
  if (looksLikePath(ref)) return githubPathUrl(repo, ref);
  return null;
}

/**
 * A ref that contains a `/` or a file extension is treated as a repo path —
 * but never one with whitespace (those are prose receipts like
 * "412/412 call sites", not addressable paths).
 */
function looksLikePath(ref: string): boolean {
  if (isAbsoluteUrl(ref)) return false;
  if (NUMBER_RE.test(ref)) return false;
  if (/\s/.test(ref)) return false;
  return ref.includes('/') || /\.[a-z0-9]+$/i.test(ref);
}

/** Short human label for the "open in GitHub" affordance, per provenance kind. */
export function provenanceLinkLabel(kind: ProvenanceKind): string {
  switch (kind) {
    case 'PR':
      return 'View pull request';
    case 'COMMIT':
      return 'View commit';
    case 'ISSUE':
      return 'View issue';
    case 'ADR':
    case 'RULES_FILE':
    case 'DOC':
      return 'View file';
    default:
      return 'Open source';
  }
}

// ── Pull requests and findings on GitHub ─────────────────────────────────────

/** A pull request's page on GitHub. */
export function githubPrUrl(fullName: string, prNumber: number): string {
  return `${GITHUB}/${fullName}/pull/${prNumber}`;
}

/** A file (at a line or range) at one commit — what a reviewed line looked like. */
export function githubFileUrl(
  fullName: string,
  sha: string,
  path: string,
  line?: number,
  endLine?: number,
): string {
  const clean = path.replace(/^\/+/, '').split('/').map(encodeURIComponent).join('/');
  const anchor = line ? `#L${line}${endLine && endLine > line ? `-L${endLine}` : ''}` : '';
  return `${GITHUB}/${fullName}/blob/${sha}/${clean}${anchor}`;
}

/**
 * Where a finding lives on GitHub: the review comment Tently posted it as, once
 * posted (`githubCommentId`), else the file at its line on the commit reviewed.
 */
export function findingGithubUrl(
  finding: {
    prNumber: number;
    commitSha: string;
    location: { path: string; line?: number; endLine?: number };
    githubCommentId?: string | null;
  },
  fullName: string,
): string {
  if (finding.githubCommentId) {
    return `${githubPrUrl(fullName, finding.prNumber)}#discussion_r${finding.githubCommentId}`;
  }
  return githubFileUrl(
    fullName,
    finding.commitSha,
    finding.location.path,
    finding.location.line,
    finding.location.endLine,
  );
}
