'use client';

import { useAuth } from '@/lib/auth';
import type { Role } from '@/lib/types';
import type { ReactNode } from 'react';

/**
 * Central capability model — the single place that maps "what a user can do" to a
 * minimum role. The server is the real enforcer (403); this drives the UI
 * (disable/hide) so the two stay consistent.
 *
 * SCALING: add a new capability by adding one line to CAPABILITIES, then gate the
 * UI with `usePermissions().can('...')`, `<Can I="...">`, or a nav item's
 * `requires`. Nothing else to wire.
 */

/** Every gated action on the platform, namespaced by area. */
export type Capability =
  // curation — members and up (viewers are read-only)
  | 'decisions.curate'
  | 'findings.feedback'
  | 'keys.create' // mint (and revoke) your own MCP API key
  // workspace administration — owners only
  | 'decisions.delete' // permanently delete a decision (archiving is member-level)
  | 'repos.manage' // connect / reindex / disconnect
  | 'keys.manage' // see and revoke every API key in the workspace
  | 'llmKey.manage' // set / remove the workspace's own model API key (BYOK)
  | 'workspace.manage' // rename / delete workspace
  | 'members.manage' // change role / remove
  | 'invites.manage'; // create / revoke invites

/** Minimum role each capability requires. */
const CAPABILITIES: Record<Capability, Role> = {
  'decisions.curate': 'member',
  'findings.feedback': 'member',
  'keys.create': 'member',
  'decisions.delete': 'owner',
  'repos.manage': 'owner',
  'keys.manage': 'owner',
  'llmKey.manage': 'owner',
  'workspace.manage': 'owner',
  'members.manage': 'owner',
  'invites.manage': 'owner',
};

/** Higher = more power. Mirrors @repo/core's ROLE_RANK (web doesn't dep core). */
const ROLE_RANK: Record<Role, number> = { viewer: 0, member: 1, owner: 2 };

export function roleAtLeast(role: Role, min: Role): boolean {
  return ROLE_RANK[role] >= ROLE_RANK[min];
}

export interface Permissions {
  role: Role;
  /** True when the current role satisfies the capability's minimum. */
  can: (capability: Capability) => boolean;
}

/** The caller's role + a `can()` check. Defaults to the least-privileged role. */
export function usePermissions(): Permissions {
  const { session } = useAuth();
  const role: Role = session?.role ?? 'viewer';
  return {
    role,
    can: (capability) => roleAtLeast(role, CAPABILITIES[capability]),
  };
}

/**
 * Conditional render by capability. Renders `children` when allowed, else
 * `fallback` (default: nothing).
 *
 *   <Can I="members.manage"><MemberActions/></Can>
 */
export function Can({
  I,
  children,
  fallback = null,
}: {
  I: Capability;
  children: ReactNode;
  fallback?: ReactNode;
}) {
  const { can } = usePermissions();
  return <>{can(I) ? children : fallback}</>;
}
