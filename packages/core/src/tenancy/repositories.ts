/**
 * Repository interfaces for the tenancy tables.
 *
 * Declared in `core`, implemented in `db`. Every method that reads or writes
 * tenant data takes an explicit `orgId` — the application-level scoping guard.
 * Postgres RLS is the fail-closed backstop; these signatures make the scope
 * impossible to forget at a call site.
 */
import type { ServiceManifest } from '../repo/services.js';
import type { ReviewBranchMode } from './branch-targeting.js';
import type { RepoBulkSettings, RepoSelection } from './repo-settings.js';
import type { ReviewCheckMode } from './review-check.js';
import type { ReviewTriggerMode } from './review-trigger.js';
import type {
  ApiKey,
  Invite,
  InviteKind,
  Membership,
  Org,
  ReceivedInvite,
  Repo,
  Role,
  User,
  UserWorkspace,
  WorkspaceMember,
} from './types.js';

// Note: `User` and `UserRepository` are unchanged from Phase 0 — users stay
// per-org. Cross-workspace membership is keyed on `githubUserId` (the global
// identity) via `MembershipRepository`, so no global-users migration is needed.

export interface CreateOrgInput {
  name: string;
  githubLogin?: string | null;
  /** The account creating it. */
  createdByGithubUserId?: number | null;
}

/** A workspace created with "Create workspace", owned by the account creating it. */
export interface CreateWorkspaceInput {
  name: string;
  githubUserId: number;
  githubLogin: string;
}

export interface UpdateOrgInput {
  name?: string;
}

export interface OrgRepository {
  create(input: CreateOrgInput): Promise<Org>;
  /**
   * Create a workspace and the account's owner membership in it, atomically.
   * Not org-scoped (the workspace doesn't exist yet).
   */
  createWorkspace(input: CreateWorkspaceInput): Promise<Org>;
  /** Not org-scoped: looking an org up *is* how a request establishes its scope. */
  findById(id: string): Promise<Org | null>;
  findByGithubLogin(githubLogin: string): Promise<Org | null>;
  /** Workspace settings (name). Org-scoped. */
  update(orgId: string, patch: UpdateOrgInput): Promise<Org>;
  /** Delete a workspace and everything under it (FK cascade). Org-scoped. */
  remove(orgId: string): Promise<void>;
}

export interface CreateUserInput {
  orgId: string;
  githubUserId: number;
  githubLogin: string;
  email?: string | null;
  name?: string | null;
  company?: string | null;
  location?: string | null;
}

export interface UpdateUserProfileInput {
  githubLogin?: string;
  email?: string | null;
  name?: string | null;
  company?: string | null;
  location?: string | null;
}

export interface UserRepository {
  create(input: CreateUserInput): Promise<User>;
  findById(orgId: string, id: string): Promise<User | null>;
  findByGithubUserId(orgId: string, githubUserId: number): Promise<User | null>;
  listByOrg(orgId: string): Promise<User[]>;
  /** Refresh mutable profile fields (login/email) — called at each login so a
   * user who later sets/changes their primary GitHub email stays current. */
  updateProfile(orgId: string, githubUserId: number, patch: UpdateUserProfileInput): Promise<void>;
}

export interface CreateMembershipInput {
  orgId: string;
  githubUserId: number;
  githubLogin: string;
  role: Role;
}

/**
 * The authorization spine: which GitHub user belongs to which workspace, at what
 * role. `listForUser`/`findForUser` run *before* a request has an org scope (they
 * establish it), so `db` implements them via SECURITY DEFINER functions — never
 * an owner-role connection. The rest are ordinary org-scoped reads/writes.
 */
export interface MembershipRepository {
  /** Idempotent on `(orgId, githubUserId)` — re-accepting an invite is a no-op. */
  upsert(input: CreateMembershipInput): Promise<Membership>;
  /** Every workspace the GitHub user belongs to, with role — pre-scope (switcher + auth). */
  listForUser(githubUserId: number): Promise<UserWorkspace[]>;
  /** The user's membership in one workspace, or null — the pre-scope authorization check. */
  findForUser(orgId: string, githubUserId: number): Promise<Membership | null>;
  /** Members of a workspace joined with identity, for the members list (org-scoped). */
  listMembers(orgId: string): Promise<WorkspaceMember[]>;
  updateRole(orgId: string, githubUserId: number, role: Role): Promise<void>;
  remove(orgId: string, githubUserId: number): Promise<void>;
  /** Count members holding a role — guards the ≥1-owner invariant. */
  countByRole(orgId: string, role: Role): Promise<number>;
  count(orgId: string): Promise<number>;
}

export interface CreateInviteInput {
  orgId: string;
  role: Role;
  kind: InviteKind;
  invitedEmail?: string | null;
  token: string;
  invitedByGithubUserId: number;
  maxUses?: number | null;
  expiresAt?: Date | null;
}

export interface InviteRepository {
  create(input: CreateInviteInput): Promise<Invite>;
  /** Global lookup by token (pre-scope): inspect an invite before accepting it. */
  findByToken(token: string): Promise<Invite | null>;
  /** Pending email invites addressed to `email`, across all workspaces (pre-scope).
   * The email MUST come from the authenticated session, never the request. */
  listForEmail(email: string): Promise<ReceivedInvite[]>;
  listPending(orgId: string): Promise<Invite[]>;
  revoke(orgId: string, id: string): Promise<void>;
  /**
   * Decline a pending email invite addressed to `email` (pre-scope, like
   * accept). Returns the inviting workspace's id, or null when nothing matched
   * (wrong address, not pending, a link invite). `email` MUST come from the
   * session, never the request.
   */
  decline(token: string, email: string): Promise<string | null>;
  /**
   * Redeem a token as the given GitHub identity, atomically: validates the invite
   * (status/expiry/target/uses), upserts the membership, and advances the invite
   * (targeted → accepted; link → used_count++). Pre-scope (the accepter isn't a
   * member yet). Throws {@link InviteAcceptError} when the invite refuses
   * (invalid/used/expired/mismatched/exhausted); anything else is a real failure.
   *
   * `accepterEmail` is the accepter's GitHub-verified email (or null). An email
   * invite only redeems when it matches the `invited_email` it was sent to — bind
   * the token to its address, don't trust a bearer. Must come from a trusted
   * server-side source (the session), never a request value. Link invites ignore it.
   */
  accept(
    token: string,
    githubUserId: number,
    githubLogin: string,
    accepterEmail: string | null,
  ): Promise<Membership>;
}

export interface CreateRepoInput {
  orgId: string;
  githubRepoId: number;
  fullName: string;
  defaultBranch: string;
  /** GitHub App installation id granting access; recorded during onboarding. */
  installationId?: number | null;
  /** Recent merged PRs to mine on index. Omitted → DB default (100). */
  prMiningLimit?: number;
  /** PR review branch-targeting mode. Omitted → DB default (`default_only`). */
  reviewBranchMode?: ReviewBranchMode;
  /** Glob patterns for `custom` mode. Omitted → DB default (empty). */
  reviewBranchPatterns?: string[];
  /** When automatic reviews fire. Omitted → DB default (`on_open_and_commit`). */
  reviewTriggerMode?: ReviewTriggerMode;
  /** How the review Check Run concludes. Omitted → DB default (`advisory`). */
  reviewCheckMode?: ReviewCheckMode;
  /** Auto-review dependency-update PRs. Omitted → DB default (`false`). */
  reviewDependencyPrs?: boolean;
  /** On or off. Omitted → left as is on update, the DB default (on) on insert. */
  enabled?: boolean;
}

export interface RepoRepository {
  create(input: CreateRepoInput): Promise<Repo>;
  findById(orgId: string, id: string): Promise<Repo | null>;
  /**
   * Org-scoped lookup by `owner/name`, case-insensitive (GitHub slugs are).
   * Scopes the MCP client's decision search to the repo it is editing.
   */
  findByFullName(orgId: string, fullName: string): Promise<Repo | null>;
  /**
   * Global (pre-scope) lookup by GitHub App installation id + `owner/name`.
   * Powers webhook scope resolution: a repo is onboarded into whichever org the
   * installing user belongs to — not necessarily an org whose `githubLogin`
   * matches the repo owner — so the tenant can only be recovered from the
   * installation id recorded at onboarding, never from the repo owner login.
   * Returns the repo (carrying its `orgId`) regardless of org so the caller can
   * establish that org as the request scope.
   */
  findByInstallation(installationId: number, fullName: string): Promise<Repo | null>;
  /**
   * Global (pre-scope) lookup by GitHub repo id. A GitHub repo maps to exactly
   * one org, so onboarding uses this to reject a second org claiming a repo that
   * is already connected elsewhere. Returns the repo (carrying its `orgId`)
   * regardless of org, or null when unclaimed.
   */
  findByGithubRepoId(githubRepoId: number): Promise<Repo | null>;
  /**
   * Global (pre-scope) lookup: the one workspace holding repos under this GitHub
   * App installation, or null when none does or more than one does. Registers a
   * repo granted on GitHub after install. Returns the org id only.
   */
  orgForInstallation(installationId: number): Promise<string | null>;
  listByOrg(orgId: string): Promise<Repo[]>;
  /**
   * Idempotent onboarding write, keyed on `(orgId, githubRepoId)`: inserts the
   * repo or updates its mutable fields (`fullName`/`defaultBranch`/`installationId`/
   * `prMiningLimit`/branch-targeting) if it already exists. Each optional field is
   * only overwritten when provided. Re-registering the same repo is a no-op upsert.
   */
  upsertByGithubRepoId(input: CreateRepoInput): Promise<Repo>;
  /**
   * Replace a repo's detected service manifest (org-scoped). Called at the end
   * of an index run with the services extracted from the checkout. Returns the
   * updated repo.
   */
  updateServices(orgId: string, id: string, services: ServiceManifest): Promise<Repo>;
  /**
   * Set review settings on many of the org's repos in one write (org-scoped):
   * every repo, or the given ids (ids outside the org are ignored). Returns how
   * many repos changed — one already on every given setting isn't counted.
   */
  bulkUpdateSettings(
    orgId: string,
    repos: RepoSelection,
    settings: RepoBulkSettings,
  ): Promise<number>;
  /**
   * Turn repos on or off (org-scoped; ids outside the org are ignored). Off only
   * stops the work; nothing is deleted. Returns how many changed.
   */
  setEnabled(orgId: string, ids: readonly string[], enabled: boolean): Promise<number>;
  /**
   * Record that an owner decided these repos (org-scoped; other ids ignored):
   * onboarding no longer offers a recently registered one as new.
   */
  markDecided(orgId: string, ids: readonly string[]): Promise<void>;
  /** Remove a repo from the org (org-scoped). No-op if it does not exist. */
  remove(orgId: string, id: string): Promise<void>;
}

export interface CreateApiKeyInput {
  orgId: string;
  name: string;
  prefix: string;
  hashedKey: string;
  /** The member minting it (see `ApiKey.createdByGithubUserId`). */
  createdBy?: { githubUserId: number; login: string };
}

export interface ApiKeyRepository {
  create(input: CreateApiKeyInput): Promise<ApiKey>;
  findById(orgId: string, id: string): Promise<ApiKey | null>;
  listByOrg(orgId: string): Promise<ApiKey[]>;
  /** Global lookup by hash for auth; returns the key regardless of org so the
   * caller can then establish that org as the request scope. Null for a revoked
   * key, and for one whose creator is no longer a member of its workspace. */
  findByHashedKey(hashedKey: string): Promise<ApiKey | null>;
  revoke(orgId: string, id: string): Promise<void>;
}

/** Why an invite refused to redeem — the `accept_invite` SQL function's RAISE reasons. */
export type InviteRefusal =
  | 'not_found'
  | 'not_pending'
  | 'expired'
  | 'email_mismatch'
  | 'exhausted';

/** An invite that refused to redeem, with the reason (the caller shows copy for it). */
export class InviteAcceptError extends Error {
  constructor(readonly reason: InviteRefusal) {
    super(`invite refused: ${reason}`);
    this.name = 'InviteAcceptError';
  }
}
