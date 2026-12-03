import type { ReviewBranchMode, ReviewCheckMode, ReviewTriggerMode } from '@/lib/types';
import {
  Asterisk,
  AtSign,
  GitBranch,
  GitCommitHorizontal,
  GitPullRequest,
  Info,
  ListFilter,
  type LucideIcon,
  ShieldAlert,
} from 'lucide-react';

/** The review-trigger choices, shared by the repo settings, "all repositories" and install pickers. */
export const TRIGGER_MODES: {
  value: ReviewTriggerMode;
  label: string;
  icon: LucideIcon;
  describe: string;
}[] = [
  {
    value: 'on_open_and_commit',
    label: 'On open and every commit',
    icon: GitCommitHorizontal,
    describe: 'Review when a PR opens and re-review on every new commit. Recommended.',
  },
  {
    value: 'on_open',
    label: 'On open only',
    icon: GitPullRequest,
    describe: 'Review once when a PR opens or reopens; skip pushes to an open PR.',
  },
  {
    value: 'manual',
    label: 'Manual only',
    icon: AtSign,
    describe: 'Never review automatically — only when someone comments “@tently review”.',
  },
];

/** The trigger choice for `mode`. */
export function triggerMode(mode: ReviewTriggerMode) {
  return TRIGGER_MODES.find((m) => m.value === mode) ?? TRIGGER_MODES[0]!;
}

/** The branch-targeting choices; `describe` takes the default branch's name. */
export const BRANCH_MODES: {
  value: ReviewBranchMode;
  label: string;
  icon: LucideIcon;
  describe: (b: string) => string;
}[] = [
  {
    value: 'default_only',
    label: 'Default branch only',
    icon: GitBranch,
    describe: (b) => `Review pull requests into ${b} only. Recommended for most repos.`,
  },
  {
    value: 'all',
    label: 'All branches',
    icon: Asterisk,
    describe: () => 'Review pull requests into every branch.',
  },
  {
    value: 'custom',
    label: 'Specific branches',
    icon: ListFilter,
    describe: (b) => `Review pull requests into ${b} plus the branches you list below.`,
  },
];

/** How the review's GitHub check concludes. */
export const CHECK_MODES: {
  value: ReviewCheckMode;
  label: string;
  icon: LucideIcon;
  describe: string;
}[] = [
  {
    value: 'advisory',
    label: 'Advisory (never blocks)',
    icon: Info,
    describe: 'Findings are informational — the check never blocks a merge. Recommended.',
  },
  {
    value: 'blocking',
    label: 'Blocking on high severity',
    icon: ShieldAlert,
    describe:
      'A high- or critical-severity finding marks the check “action required”, gating merges where the Tently check is required.',
  },
];

/** Branch patterns as typed (comma- or newline-separated) → the list saved. */
export function parsePatterns(text: string): string[] {
  return text
    .split(/[\n,]/)
    .map((p) => p.trim())
    .filter((p) => p !== '');
}
