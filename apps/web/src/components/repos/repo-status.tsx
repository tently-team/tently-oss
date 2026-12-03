import { needsFirstIndex } from '@/components/repos/index-repo-dialog';
import type { IndexPhase, IndexProgress, Repo } from '@/lib/types';
import { cn } from '@/lib/utils';

/** Presentation for a repo's index state — one source for the dot + label. */
export const repoIndexStatus: Record<
  Repo['indexState'],
  { label: string; dot: string; critical?: boolean; warn?: boolean }
> = {
  NOT_INDEXED: { label: 'Not indexed', dot: 'bg-faint' },
  READY: { label: 'Ready', dot: 'bg-success' },
  INDEXING: { label: 'Indexing…', dot: 'bg-drift animate-pulse' },
  PENDING: { label: 'Pending', dot: 'bg-faint' },
  FAILED: { label: 'Failed', dot: 'bg-critical', critical: true },
  DISCONNECTED: { label: 'Disconnected', dot: 'bg-drift', warn: true },
};

/** Where a repository stands, all things considered — what every surface shows. */
export type RepoStatusKey =
  | 'off'
  | 'disconnected'
  | 'failed'
  | 'indexing'
  | 'pending'
  | 'ready'
  | 'not_indexed';

export interface RepoStatusInfo {
  key: RepoStatusKey;
  label: string;
  /** The dot's color class (always shown with the label: never color alone). */
  dot: string;
  tone: 'default' | 'muted' | 'success' | 'warn' | 'critical';
  /** One line on what it means. */
  hint: string;
}

type StatusFields = Pick<Repo, 'enabled' | 'indexState' | 'lastIndexedSha'> &
  Partial<Pick<Repo, 'indexDeferredUntil'>>;

const STATUS: Record<RepoStatusKey, Omit<RepoStatusInfo, 'key'>> = {
  off: {
    label: 'Off',
    dot: 'bg-faint',
    tone: 'muted',
    hint: 'Nothing is reviewed or mined. It keeps its decisions and index.',
  },
  disconnected: {
    label: 'Disconnected',
    dot: 'bg-drift',
    tone: 'warn',
    hint: 'Tently lost access to it on GitHub. Reconnect the app, then retry.',
  },
  failed: {
    label: 'Failed',
    dot: 'bg-critical',
    tone: 'critical',
    hint: 'Its last index failed.',
  },
  indexing: {
    label: 'Indexing…',
    dot: 'bg-drift animate-pulse',
    tone: 'default',
    hint: 'Mining its docs and merged pull requests for decisions.',
  },
  pending: {
    label: 'Pending',
    dot: 'bg-faint',
    tone: 'default',
    hint: 'Queued to index. Indexes run a few at a time.',
  },
  ready: {
    label: 'Ready',
    dot: 'bg-success',
    tone: 'success',
    hint: 'Indexed, and reviewing pull requests.',
  },
  not_indexed: {
    label: 'Not indexed',
    dot: 'bg-faint',
    tone: 'muted',
    hint: 'Tently does nothing on it until it’s indexed.',
  },
};

/**
 * The one answer to "where does this repository stand?" — on or off, the
 * index's state — so the list, the repo header, its settings, the switcher and
 * the add dialog never disagree. Lost access wins (it needs fixing whatever
 * else is true); an off repo is Off, unless it was never indexed (then its
 * first index's state shows); then the index.
 */
export function repoStatus(repo: StatusFields): RepoStatusInfo {
  const key = repoStatusKey(repo);
  const info = { key, ...STATUS[key] };
  if (key === 'pending' && repo.indexDeferredUntil) {
    return {
      ...info,
      label: 'Waiting for GitHub',
      hint: 'GitHub’s rate limit for this installation ran out. The index starts again when it resets.',
    };
  }
  return info;
}

function repoStatusKey(repo: StatusFields): RepoStatusKey {
  if (repo.indexState === 'DISCONNECTED') return 'disconnected';
  if (!repo.enabled) {
    if (!needsFirstIndex(repo)) return 'off';
    if (repo.indexState === 'FAILED') return 'failed';
    if (repo.indexState === 'PENDING') return 'pending';
    return 'not_indexed';
  }
  switch (repo.indexState) {
    case 'FAILED':
      return 'failed';
    case 'INDEXING':
      return 'indexing';
    case 'PENDING':
      return 'pending';
    case 'READY':
      return 'ready';
    default:
      return 'not_indexed';
  }
}

/** Whether an index can be retried from here: it failed, or lost access. */
export function canRetryIndex(repo: StatusFields): boolean {
  const key = repoStatus(repo).key;
  return key === 'failed' || key === 'disconnected';
}

/** When a repo that was never indexed will be: its first mention, or its first PR. */
export function notIndexedHint(mode: Repo['reviewTriggerMode']): string {
  return mode === 'manual'
    ? 'Indexes on the first @tently mention'
    : 'Indexes on the first pull request';
}

/** The first 7 characters of a commit sha, the way GitHub shortens it. */
export function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

/** Human labels for each indexing phase — what the worker is doing right now. */
const PHASE_LABEL: Record<IndexPhase, string> = {
  resolving: 'Resolving repository',
  scanning_docs: 'Scanning docs',
  mining_docs: 'Mining docs',
  mining_prs: 'Mining pull requests',
  deduping: 'Deduplicating decisions',
  finalizing: 'Finalizing',
  // Retired — the indexer no longer clones. Kept so a row stamped by a worker
  // that was mid-index across the deploy still renders a label instead of
  // `undefined`. Deliberately worded like `resolving`, since that is the step
  // that replaced it.
  cloning: 'Resolving repository',
};

/** "Mining pull requests · 12/50" — phase label plus a count for countable phases. */
function phaseLabel(progress: IndexProgress): string {
  const base = PHASE_LABEL[progress.phase];
  return progress.current != null && progress.total != null
    ? `${base} · ${progress.current}/${progress.total}`
    : base;
}

const TONE_TEXT: Record<RepoStatusInfo['tone'], string> = {
  default: 'text-foreground',
  muted: 'text-muted-foreground',
  success: 'text-foreground',
  warn: 'text-drift',
  critical: 'text-critical',
};

/**
 * Status dot + label. Pass the `repo` for the full status (off,
 * disconnected, … — `repoStatus`); `state` alone shows the index state only.
 * While INDEXING with a known phase, the label shows the current phase instead
 * of a generic "Indexing…". Pass `showBar` (repo hub) to add a slim progress
 * bar — determinate for countable phases, an indeterminate shimmer otherwise.
 */
export function RepoStatus({
  repo,
  state,
  progress,
  showBar = false,
  className,
}: {
  repo?: StatusFields & Partial<Pick<Repo, 'progress'>>;
  state?: Repo['indexState'];
  progress?: IndexProgress | null;
  showBar?: boolean;
  className?: string;
}) {
  const info = repo ? repoStatus(repo) : null;
  const legacy = repoIndexStatus[state ?? repo?.indexState ?? 'NOT_INDEXED'];
  const phase = progress ?? repo?.progress ?? null;
  const indexing = info ? info.key === 'indexing' : state === 'INDEXING';
  const label = indexing && phase ? phaseLabel(phase) : (info?.label ?? legacy.label);
  const dot = info?.dot ?? legacy.dot;
  const text = info
    ? TONE_TEXT[info.tone]
    : legacy.critical
      ? 'text-critical'
      : legacy.warn
        ? 'text-drift'
        : 'text-foreground';

  const row = (
    <span className={cn('flex items-center gap-2', text, className)} title={info?.hint}>
      <span aria-hidden className={cn('size-1.5 shrink-0 rounded-full', dot)} />
      {label}
    </span>
  );

  if (!showBar || !indexing) return row;

  return (
    <span className="flex flex-col gap-1.5">
      {row}
      <ProgressBar progress={phase} />
    </span>
  );
}

/** Slim bar: determinate when total is known, otherwise an indeterminate sweep. */
function ProgressBar({ progress }: { progress?: IndexProgress | null }) {
  const determinate =
    !!progress && progress.current != null && progress.total != null && progress.total > 0;
  const pct = determinate
    ? Math.min(100, Math.round(((progress.current as number) / (progress.total as number)) * 100))
    : 0;

  // Decorative: the phase label already announces the numeric progress
  // ("Mining pull requests · 12/50"), so the bar itself is hidden from AT.
  return (
    <span
      aria-hidden
      className="block h-1 w-40 max-w-full overflow-hidden rounded-full bg-surface-3"
    >
      {determinate ? (
        <span
          className="block h-full rounded-full bg-drift transition-[width] duration-500 ease-out"
          style={{ width: `${pct}%` }}
        />
      ) : (
        <span className="block h-full w-1/3 animate-index-sweep rounded-full bg-drift" />
      )}
    </span>
  );
}
