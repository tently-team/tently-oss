'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import * as api from '../api';
import type { CreateInviteInput } from '../api';
import { useAuth } from '../auth';
import { DEMO_WORKSPACES, demoMembers } from '../demo';
import type { Invite, ReceivedInvite, Role } from '../types';
import { useDataMode } from './mode';

/**
 * Workspace / membership / invite hooks. Live hits the API; demo serves the
 * seeded workspaces (one you own, one you only view) with a per-workspace member
 * roster, so switching and role-aware UI are explorable offline. Switching is
 * real (local); the other mutations no-op with a hint rather than faking a write.
 */

const wsKeys = {
  list: (mode: string) => [mode, 'workspaces'] as const,
  members: (mode: string) => [mode, 'workspace-members'] as const,
  invites: (mode: string) => [mode, 'workspace-invites'] as const,
};

/** The workspaces the caller belongs to (the switcher). */
export function useWorkspaces() {
  const mode = useDataMode();
  return useQuery({
    queryKey: wsKeys.list(mode),
    queryFn: () => api.listWorkspaces(),
    enabled: mode === 'live',
    initialData: mode === 'demo' ? DEMO_WORKSPACES : undefined,
    staleTime: 30_000,
  });
}

export function useMembers() {
  const mode = useDataMode();
  const { session } = useAuth();
  return useQuery({
    // Key by the active workspace so each demo workspace has its own roster.
    queryKey: [...wsKeys.members(mode), session?.orgId ?? ''] as const,
    queryFn: () => api.listMembers(),
    enabled: mode === 'live',
    initialData: mode === 'demo' ? demoMembers(session?.orgId, session?.login ?? 'you') : undefined,
    staleTime: 30_000,
  });
}

/** Pending invites — owners only (the API refuses anyone else; don't ask). */
export function useInvites(opts: { enabled?: boolean } = {}) {
  const mode = useDataMode();
  return useQuery({
    queryKey: wsKeys.invites(mode),
    queryFn: () => api.listInvites(),
    enabled: mode === 'live' && opts.enabled !== false,
    initialData: mode === 'demo' ? ([] as Invite[]) : undefined,
    staleTime: 30_000,
  });
}

/** Invites addressed to the current user's email — incoming invitations. */
export function useReceivedInvites() {
  const mode = useDataMode();
  return useQuery({
    queryKey: [mode, 'received-invites'] as const,
    queryFn: () => api.getReceivedInvites(),
    enabled: mode === 'live',
    initialData: mode === 'demo' ? ([] as ReceivedInvite[]) : undefined,
    staleTime: 30_000,
  });
}

/** Decline an invitation addressed to you; it leaves your received list. */
export function useDeclineInvite() {
  const mode = useDataMode();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (token: string) => {
      if (demoBlocked(mode)) throw new Error('demo');
      return api.declineInvite(token);
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: [mode, 'received-invites'] });
      toast.success('Invitation declined');
    },
    onError: (e) => {
      if (msg(e) !== 'demo')
        toast.error('Could not decline the invitation', { description: msg(e) });
    },
  });
}

/** Accept an invite by token, then reload into the joined workspace. */
export function useAcceptInvite() {
  const mode = useDataMode();
  return useMutation({
    mutationFn: async (token: string) => {
      if (demoBlocked(mode)) throw new Error('demo');
      return api.acceptInvite(token);
    },
    onSuccess: () => {
      if (typeof window !== 'undefined') window.location.assign('/overview');
    },
    onError: (e) => {
      if (msg(e) !== 'demo') toast.error('Could not accept invite', { description: msg(e) });
    },
  });
}

/** Guard: demo mutations don't hit a server — tell the user, don't fake it. */
function demoBlocked(mode: string): boolean {
  if (mode === 'demo') {
    toast.info('Sign in to manage workspaces and members.');
    return true;
  }
  return false;
}

/**
 * Switch the active workspace. By default the console reloads on Overview (the
 * old page's ids belong to the other workspace); `stay` reloads the current
 * page instead — onboarding, whose installation is the same in any workspace.
 */
export function useSwitchWorkspace(opts: { stay?: boolean } = {}) {
  const mode = useDataMode();
  const { switchDemoWorkspace } = useAuth();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (orgId: string) => {
      // Demo switching is real (local): flip the active seeded workspace so the
      // role-aware UI (owner vs viewer) is explorable offline. Only live goes
      // through the API.
      if (mode === 'demo') {
        switchDemoWorkspace(orgId);
        return;
      }
      return api.switchWorkspace(orgId);
    },
    onSuccess: () => {
      // The active workspace changed under everything — refetch the world.
      void queryClient.invalidateQueries();
      // Force auth/scope to re-read the session (new role + org). In demo this
      // re-reads the just-persisted active workspace from localStorage.
      if (typeof window === 'undefined') return;
      if (opts.stay) window.location.reload();
      else window.location.assign('/overview');
    },
    onError: (e) => {
      if (msg(e) !== 'demo') toast.error('Could not switch workspace', { description: msg(e) });
    },
  });
}

export function useCreateWorkspace() {
  const mode = useDataMode();
  return useMutation({
    mutationFn: async (name: string) => {
      if (demoBlocked(mode)) throw new Error('demo');
      return api.createWorkspace(name);
    },
    onSuccess: () => {
      if (typeof window !== 'undefined') window.location.assign('/overview');
    },
    onError: (e) => {
      if (msg(e) !== 'demo') toast.error('Could not create workspace', { description: msg(e) });
    },
  });
}

export function useUpdateWorkspace() {
  const mode = useDataMode();
  const queryClient = useQueryClient();
  const { refreshSession } = useAuth();
  return useMutation({
    mutationFn: async (name: string) => {
      if (demoBlocked(mode)) throw new Error('demo');
      return api.updateWorkspace(name);
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: wsKeys.list('live') });
      // The top bar, Save's dirty check and the delete confirmation read the
      // session's name.
      void refreshSession();
      toast.success('Workspace renamed');
    },
    onError: (e) => {
      if (msg(e) !== 'demo') toast.error('Could not update workspace', { description: msg(e) });
    },
  });
}

export function useDeleteWorkspace() {
  const mode = useDataMode();
  return useMutation({
    mutationFn: async () => {
      if (demoBlocked(mode)) throw new Error('demo');
      return api.deleteWorkspace();
    },
    onSuccess: () => {
      if (typeof window !== 'undefined') window.location.assign('/overview');
    },
    onError: (e) => {
      if (msg(e) !== 'demo') toast.error('Could not delete workspace', { description: msg(e) });
    },
  });
}

export function useUpdateMemberRole() {
  const mode = useDataMode();
  const queryClient = useQueryClient();
  const { refreshSession } = useAuth();
  return useMutation({
    mutationFn: async (v: { githubUserId: number; role: Role; login?: string; self?: boolean }) => {
      if (demoBlocked(mode)) throw new Error('demo');
      return api.updateMemberRole(v.githubUserId, v.role);
    },
    onSuccess: (_data, v) => {
      void queryClient.invalidateQueries({ queryKey: wsKeys.members('live') });
      toast.success(
        v.self ? `You’re now a ${v.role}` : `${v.login ?? 'Member'} is now a ${v.role}`,
      );
      // Your own role drives what the console shows you (permissions).
      if (v.self) {
        void queryClient.invalidateQueries();
        void refreshSession();
      }
    },
    onError: (e) => {
      if (msg(e) !== 'demo') toast.error('Could not change role', { description: msg(e) });
    },
  });
}

export function useRemoveMember() {
  const mode = useDataMode();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (v: { githubUserId: number; self: boolean }) => {
      if (demoBlocked(mode)) throw new Error('demo');
      return api.removeMember(v.githubUserId);
    },
    onSuccess: (_data, v) => {
      // Leaving the active workspace re-points the session server-side; hard-reload
      // so auth/scope pick up the new active workspace instead of 403-ing.
      if (v.self) {
        if (typeof window !== 'undefined') window.location.assign('/overview');
        return;
      }
      void queryClient.invalidateQueries({ queryKey: wsKeys.members('live') });
    },
    onError: (e) => {
      if (msg(e) !== 'demo') toast.error('Could not remove member', { description: msg(e) });
    },
  });
}

export function useCreateInvite() {
  const mode = useDataMode();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: CreateInviteInput) => {
      if (demoBlocked(mode)) throw new Error('demo');
      return api.createInvite(input);
    },
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: wsKeys.invites('live') }),
    onError: (e) => {
      if (msg(e) !== 'demo') toast.error('Could not create invite', { description: msg(e) });
    },
  });
}

export function useRevokeInvite() {
  const mode = useDataMode();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      if (demoBlocked(mode)) throw new Error('demo');
      return api.revokeInvite(id);
    },
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: wsKeys.invites('live') }),
    onError: (e) => {
      if (msg(e) !== 'demo') toast.error('Could not revoke invite', { description: msg(e) });
    },
  });
}

function msg(e: unknown): string {
  return e instanceof Error ? e.message : 'Request failed.';
}
