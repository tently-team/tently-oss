import type { Workspace, WorkspaceMember } from './types';

/**
 * Seeded workspaces for the offline demo session — one you own, one you only
 * view — so the switcher and the role-aware UI are fully explorable without the
 * API. Shared by the auth layer (which workspace is active + your role in it)
 * and the workspace query (the switcher's list), so the two never drift.
 */
/** The workspace a fresh demo session lands in (the one you own). */
const OWNED_WORKSPACE: Workspace = {
  id: 'demo',
  name: 'Acme Inc',
  githubLogin: null,
  createdAt: '2026-01-15T10:00:00.000Z',
  role: 'owner',
};

/** A workspace you only view — so read-only role gating is exercisable. */
const EXTERNAL_WORKSPACE: Workspace = {
  id: 'demo-viewer-ws',
  name: 'External Audits',
  githubLogin: null,
  createdAt: '2026-05-01T10:00:00.000Z',
  role: 'viewer',
};

export const DEMO_WORKSPACES: Workspace[] = [OWNED_WORKSPACE, EXTERNAL_WORKSPACE];

export const DEFAULT_DEMO_ORG_ID = OWNED_WORKSPACE.id;

/** Resolve a demo workspace by id, falling back to the default (owned) one. */
export function demoWorkspaceById(id: string | undefined): Workspace {
  return DEMO_WORKSPACES.find((w) => w.id === id) ?? OWNED_WORKSPACE;
}

/**
 * The demo members list, seeded per workspace so switching workspaces shows a
 * different roster (and your own role differs: owner in Acme, viewer in the
 * external one). `login` is the current demo user, injected as the "you" row.
 */
export function demoMembers(orgId: string | undefined, login: string): WorkspaceMember[] {
  const you = (role: WorkspaceMember['role'], joinedAt: string): WorkspaceMember => ({
    githubUserId: 0,
    githubLogin: login,
    email: null,
    role,
    joinedAt,
  });

  if (orgId === EXTERNAL_WORKSPACE.id) {
    // External Audits — you're a viewer here; someone else owns it.
    return [
      {
        githubUserId: 2001,
        githubLogin: 'carol',
        email: 'carol@example.com',
        role: 'owner',
        joinedAt: '2026-05-01T10:00:00.000Z',
      },
      {
        githubUserId: 2002,
        githubLogin: 'dave',
        email: 'dave@example.com',
        role: 'member',
        joinedAt: '2026-05-14T16:20:00.000Z',
      },
      you('viewer', '2026-05-20T11:00:00.000Z'),
    ];
  }

  // Acme Inc — you own it.
  return [
    you('owner', '2026-01-15T10:00:00.000Z'),
    {
      githubUserId: 1001,
      githubLogin: 'alice',
      email: 'alice@example.com',
      role: 'member',
      joinedAt: '2026-06-10T14:00:00.000Z',
    },
    {
      githubUserId: 1002,
      githubLogin: 'bob',
      email: 'bob@example.com',
      role: 'viewer',
      joinedAt: '2026-07-01T09:30:00.000Z',
    },
  ];
}
