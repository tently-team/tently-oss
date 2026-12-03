/**
 * Tenancy domain types — the `org → repo → decision` hierarchy's top levels.
 *
 * These are the shapes the repository interfaces traffic in. They are I/O-free
 * and intentionally free of ORM/DB concerns so `core` stays pure; the `db`
 * package maps its rows onto these.
 */
import { z } from 'zod';
import type { ServiceManifest } from '../repo/services.js';
import type { ReviewBranchMode } from './branch-targeting.js';
import type { ReviewCheckMode } from './review-check.js';
import type { ReviewTriggerMode } from './review-trigger.js';

/** A customer tenant. The root of every scoping decision. */
export interface Org {
  id: string;
  name: string;
  /** GitHub organization/user login this tenant maps to, if installed. */
  githubLogin: string | null;
  createdAt: Date;
}

/** A human who can sign into the dashboard, linked to their GitHub identity. */
export interface User {
  id: string;
  orgId: string;
  githubUserId: number;
  githubLogin: string;
  email: string | null;
  name: string | null;
  company: string | null;
  location: string | null;
  createdAt: Date;
}

/**
 * A user's role in one workspace — the within-tenant authorization axis (RLS is
 * the cross-tenant fence). `owner` ⊃ `member` ⊃ `viewer`:
 * - **owner**: full control — members, invites, repos, settings, delete.
 * - **member**: curate decisions + finding feedback; no workspace administration.
 * - **viewer**: read-only.
 * Multiple owners are allowed; a workspace must always keep ≥1 owner.
 */
export const roleSchema = z.enum(['owner', 'member', 'viewer']);
export type Role = z.infer<typeof roleSchema>;

/** Rank for "does this role satisfy a minimum?" checks. Higher = more power. */
export const ROLE_RANK: Record<Role, number> = { viewer: 0, member: 1, owner: 2 };

/** True when `role` meets or exceeds `min`. */
export function roleAtLeast(role: Role, min: Role): boolean {
  return ROLE_RANK[role] >= ROLE_RANK[min];
}

/**
 * A person's membership in one workspace, keyed by their **GitHub user id** — the
 * stable global identity, so one person can belong to many workspaces without a
 * global `users` table. `(orgId, githubUserId)` is unique.
 */
export interface Membership {
  id: string;
  orgId: string;
  githubUserId: number;
  githubLogin: string;
  role: Role;
  createdAt: Date;
}

/** A workspace the current user belongs to, plus their role — for the switcher. */
export interface UserWorkspace {
  org: Org;
  role: Role;
}

/** A membership joined with the member's identity — for the members list UI. */
export interface WorkspaceMember {
  githubUserId: number;
  githubLogin: string;
  email: string | null;
  role: Role;
  joinedAt: Date;
}

/** How an invite is redeemed: an email invite, or a shareable link. */
export const inviteKindSchema = z.enum(['email', 'link']);
export type InviteKind = z.infer<typeof inviteKindSchema>;

export const inviteStatusSchema = z.enum(['pending', 'accepted', 'revoked', 'expired']);
export type InviteStatus = z.infer<typeof inviteStatusSchema>;

/**
 * An invitation into a workspace. Two kinds share one row:
 * - **email** — sent to `invitedEmail` with the accept link; single-use, may grant
 *   any role. The token in the email is the credential (whoever holds it + is
 *   logged in joins as the role).
 * - **link** — a shareable `token` any logged-in user can redeem, capped at role ≤
 *   member, with optional `maxUses` and `expiresAt`.
 * The `token` is the accept credential for both kinds.
 */
export interface Invite {
  id: string;
  orgId: string;
  role: Role;
  kind: InviteKind;
  /** Set for `email` invites (the recipient address); null for links. */
  invitedEmail: string | null;
  /** Opaque accept token (also the link path segment). */
  token: string;
  invitedByGithubUserId: number;
  status: InviteStatus;
  /** Link invites only: max redemptions (null = unlimited within expiry). */
  maxUses: number | null;
  usedCount: number;
  expiresAt: Date | null;
  createdAt: Date;
}

/** A pending email invite addressed to the current user — an incoming invitation. */
export interface ReceivedInvite {
  token: string;
  role: Role;
  orgId: string;
  orgName: string;
  invitedByGithubUserId: number;
  expiresAt: Date | null;
  createdAt: Date;
}

/** A repository under an org that we review / mine decisions from. */
export interface Repo {
  id: string;
  orgId: string;
  githubRepoId: number;
  /** `owner/name` slug. */
  fullName: string;
  defaultBranch: string;
  /**
   * GitHub App installation id that grants access to this repo. Needed to mint
   * short-lived clone/API tokens. Null until onboarding records it (older repos
   * predating the onboarding flow may still be null).
   */
  installationId: number | null;
  /** How many recent merged PRs the last/next index job mines. Default 100, max 1000. */
  prMiningLimit: number;
  /**
   * Which base branches trigger a PR review. `default_only` (the default) reviews
   * only PRs into `defaultBranch`; `all` reviews every branch; `custom` reviews the
   * default branch plus any branch matching `reviewBranchPatterns`. Gates review
   * only — extraction/indexing ignore it. See `shouldReviewBase`.
   */
  reviewBranchMode: ReviewBranchMode;
  /** Glob patterns for `custom` mode (e.g. `release/*`); empty otherwise. */
  reviewBranchPatterns: string[];
  /**
   * On which PR events an automatic review fires. `on_open_and_commit` (the
   * default) reviews on open/reopen and every pushed commit; `on_open` reviews
   * only on open/reopen; `manual` never auto-reviews (a `@tently review` mention
   * triggers it). Composes with `reviewBranchMode` — both must permit for an
   * automatic review. See `shouldReviewOnEvent`.
   */
  reviewTriggerMode: ReviewTriggerMode;
  /**
   * How the review's GitHub Check Run concludes. `advisory` (the default) never
   * blocks — clean is `success`, findings are `neutral`; `blocking` concludes
   * `action_required` on a HIGH/CRITICAL finding (gating a required check).
   */
  reviewCheckMode: ReviewCheckMode;
  /**
   * Whether dependency-update PRs (Dependabot, Renovate, …) auto-review. Off by
   * default; a `@tently review` mention reviews one regardless. See
   * `isDependencyUpdatePr`.
   */
  reviewDependencyPrs: boolean;
  /**
   * The repo's detected services — the semantic slices (frontend, backend,
   * agent, shared package) the dashboard groups decisions under. Extracted at
   * index time and refreshed on each reindex; empty until first indexed.
   */
  services: ServiceManifest;
  /**
   * On: Tently reviews it (per `reviewTriggerMode`), mines merged PRs and
   * indexes it. Off: the App can see it, nothing runs.
   */
  enabled: boolean;
  /**
   * When an owner last decided the repo (onboarding, the on/off switch, Add,
   * Index now). Null = only registered — by onboarding's sync or the install
   * webhook — and still theirs to decide.
   */
  decidedAt: Date | null;
  createdAt: Date;
}

/** Org-scoped credential for programmatic API access. Secret is never stored raw. */
export interface ApiKey {
  id: string;
  orgId: string;
  name: string;
  /** Short non-secret prefix shown in the UI to identify the key (e.g. `adr_live_ab12`). */
  prefix: string;
  /** SHA-256 hash of the full key; the raw key is shown once at creation and never persisted. */
  hashedKey: string;
  createdAt: Date;
  lastUsedAt: Date | null;
  revokedAt: Date | null;
  /**
   * Who minted the key. A key with a creator authenticates only while that
   * person is still a member of the workspace (`api_key_by_hash` checks), and its
   * creator may revoke it. Null on keys minted before creators were recorded:
   * those stay owner-managed and are not tied to anyone's membership.
   */
  createdByGithubUserId: number | null;
  createdByLogin: string | null;
}
