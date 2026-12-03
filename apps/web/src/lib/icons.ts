import {
  BarChart3,
  BookOpen,
  CheckCheck,
  CircleCheck,
  CircleDollarSign,
  Compass,
  FileWarning,
  FolderCog,
  FolderGit2,
  Gauge,
  GitBranch,
  GitPullRequest,
  History,
  Inbox,
  KeyRound,
  type LucideIcon,
  Mail,
  MailPlus,
  Package,
  Plug,
  Power,
  ScanSearch,
  Settings,
  ShieldAlert,
  SlidersHorizontal,
  Timer,
  TriangleAlert,
  Users,
  Wallet,
  Zap,
} from 'lucide-react';

/**
 * The one icon per product concept. Every label that names a concept — nav
 * items, page and section headings, stat tiles, empty states, editors — takes
 * its icon from here, so "patterns" or "usage" look the same everywhere. Add a
 * concept here before giving it an icon anywhere else. (Finding severities have
 * their own set: `components/severity-icon.tsx`.)
 */
export const ICONS = {
  // Workspace navigation
  overview: Compass,
  repos: FolderGit2,
  usage: Gauge,
  connect: Plug,
  /** Workspace settings (members, invites, keys). */
  members: Users,
  /** A repository's settings. */
  repoSettings: Settings,

  // Settings sections (workspace and repository)
  /** Tently on or off for a repository. */
  power: Power,
  /** Workspace name. */
  general: SlidersHorizontal,
  invites: MailPlus,
  /** Defaults for repositories added later. */
  repoDefaults: FolderCog,
  /** The workspace's own model API key. */
  aiProvider: KeyRound,
  /** Irreversible actions (delete). */
  dangerZone: TriangleAlert,
  /** Which base branches get reviewed. */
  branches: GitBranch,
  /** Which pull request events start a review. */
  reviewTrigger: Zap,
  /** How the Tently check on GitHub concludes. */
  reviewCheck: CircleCheck,
  dependencyUpdates: Package,
  /** How much history (merged PRs) an index learns from. */
  history: History,

  // The store and what reviews produce
  decisions: ShieldAlert,
  patterns: BookOpen,
  /** Proposed decisions/patterns waiting for a human. */
  proposals: Inbox,
  acceptRate: CheckCheck,
  prs: GitPullRequest,
  findings: FileWarning,

  // Usage and spend
  reviews: ScanSearch,
  timeToReview: Timer,
  cost: CircleDollarSign,
  spend: Wallet,
  dailySeries: BarChart3,
  /** Mail addressed to you (invitations you received). */
  contact: Mail,
} satisfies Record<string, LucideIcon>;

export type IconConcept = keyof typeof ICONS;
