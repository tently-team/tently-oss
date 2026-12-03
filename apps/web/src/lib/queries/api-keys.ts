'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import * as api from '../api';
import { useOptionalAuth } from '../auth';
import type { Role } from '../types';
import { qk } from './keys';
import { useDataMode } from './mode';

/**
 * API keys (MCP auth) for the Connect page. Live reads/writes through
 * `/v1/keys`, which lists the keys the caller can manage: every key for an
 * owner, your own for anyone else. Demo serves mock keys filtered the same way
 * and fabricates a realistic-looking secret locally — and, a few seconds after a
 * create, a first use — so the create → connect → revoke flow is explorable
 * offline.
 */

const HOUR = 3_600_000;

/** Mock keys for demo mode: yours, a teammate's, a legacy one, and revoked ones. */
export function demoKeys(login: string, role: Role, now = Date.now()): api.ApiKeySummary[] {
  const all: api.ApiKeySummary[] = [
    {
      id: 'key_demo_laptop',
      name: 'MacBook Pro',
      createdAt: '2026-06-18T14:22:00.000Z',
      revokedAt: null,
      lastFour: '4a7f',
      lastUsedAt: new Date(now - 2 * HOUR).toISOString(),
      createdByLogin: login,
    },
    {
      id: 'key_demo_alice',
      name: 'Cursor',
      createdAt: '2026-07-02T09:40:00.000Z',
      revokedAt: null,
      lastFour: 'e21d',
      lastUsedAt: new Date(now - 3 * 24 * HOUR).toISOString(),
      createdByLogin: 'alice',
    },
    {
      id: 'key_demo_ci',
      name: 'CI · GitHub Actions',
      createdAt: '2026-05-02T09:10:00.000Z',
      revokedAt: '2026-06-30T12:00:00.000Z',
      lastFour: '9c1b',
      lastUsedAt: '2026-06-29T22:15:00.000Z',
      createdByLogin: null,
    },
    {
      id: 'key_demo_old',
      name: 'Old laptop',
      createdAt: '2026-03-11T08:00:00.000Z',
      revokedAt: '2026-06-18T14:20:00.000Z',
      lastFour: '07aa',
      lastUsedAt: null,
      createdByLogin: login,
    },
  ];
  // The server's visibility rule: owners see every key, anyone else their own —
  // and a viewer can't mint one, so the demo viewer has none.
  if (role === 'owner') return all;
  return role === 'viewer' ? [] : all.filter((k) => k.createdByLogin === login);
}

/** Fabricate a realistic-looking raw key for demo-mode reveals (never real). */
function fakeDemoKey(): string {
  const rand = Array.from(
    { length: 24 },
    () => 'abcdefghijklmnopqrstuvwxyz0123456789'[Math.floor(Math.random() * 36)],
  ).join('');
  return `tently_sk_${rand}`;
}

function summaryFromCreated(created: api.CreatedApiKey, login: string | null): api.ApiKeySummary {
  return {
    id: created.id,
    name: created.name,
    createdAt: created.createdAt,
    revokedAt: null,
    lastFour: created.key.slice(-4),
    lastUsedAt: null,
    createdByLogin: login,
  };
}

/**
 * The keys the caller can manage — metadata only, never secrets. Pass
 * `awaitingFirstUse` (a just-created key's id) to poll until that key
 * authenticates its first request, which is how the page learns the agent is
 * connected.
 */
export function useApiKeys({ awaitingFirstUse }: { awaitingFirstUse?: string | null } = {}) {
  const mode = useDataMode();
  const session = useOptionalAuth()?.session;
  return useQuery({
    queryKey: qk.apiKeys(mode),
    queryFn:
      mode === 'live'
        ? api.listApiKeys
        : async () => demoKeys(session?.login ?? 'you', session?.role ?? 'viewer'),
    staleTime: mode === 'demo' ? Number.POSITIVE_INFINITY : 30_000,
    gcTime: mode === 'demo' ? Number.POSITIVE_INFINITY : undefined,
    refetchInterval: (query) => {
      if (mode !== 'live' || !awaitingFirstUse) return false;
      const key = query.state.data?.find((k) => k.id === awaitingFirstUse);
      return key && !key.lastUsedAt && !key.revokedAt ? 4_000 : false;
    },
  });
}

/** How long a demo key "waits" before the pretend agent connects. */
const DEMO_FIRST_USE_MS = 6_000;

/**
 * Mint a key. The raw secret rides back on the mutation result exactly once —
 * the caller must surface it immediately (it is never retrievable again).
 */
export function useCreateApiKey() {
  const mode = useDataMode();
  const login = useOptionalAuth()?.session?.login ?? null;
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (name?: string): Promise<api.CreatedApiKey> =>
      mode === 'live'
        ? api.createApiKey(name)
        : Promise.resolve({
            id: `key_demo_${Date.now()}`,
            name: name ?? null,
            key: fakeDemoKey(),
            createdAt: new Date().toISOString(),
          }),
    onSuccess: (created) => {
      queryClient.setQueryData<api.ApiKeySummary[]>(qk.apiKeys(mode), (prev) => [
        summaryFromCreated(created, login),
        ...(prev ?? []),
      ]);
      if (mode === 'live') {
        void queryClient.invalidateQueries({ queryKey: qk.apiKeys('live') });
        return;
      }
      // Demo: pretend the agent picks the key up a few seconds later, so the
      // "Waiting for first use… → Connected" state is explorable offline.
      setTimeout(() => {
        queryClient.setQueryData<api.ApiKeySummary[]>(qk.apiKeys('demo'), (prev) =>
          prev?.map((k) =>
            k.id === created.id && !k.revokedAt
              ? { ...k, lastUsedAt: new Date().toISOString() }
              : k,
          ),
        );
      }, DEMO_FIRST_USE_MS);
    },
    onError: (error) => {
      toast.error('Could not create key', { description: error.message });
    },
  });
}

/** Revoke (permanently disable) a key — optimistic, with rollback. */
export function useRevokeApiKey() {
  const mode = useDataMode();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => (mode === 'live' ? api.revokeApiKey(id) : Promise.resolve()),
    onMutate: async (id) => {
      await queryClient.cancelQueries({ queryKey: qk.apiKeys(mode) });
      const previous = queryClient.getQueryData<api.ApiKeySummary[]>(qk.apiKeys(mode));
      queryClient.setQueryData<api.ApiKeySummary[]>(qk.apiKeys(mode), (prev) =>
        prev?.map((k) =>
          k.id === id ? { ...k, revokedAt: k.revokedAt ?? new Date().toISOString() } : k,
        ),
      );
      return { previous };
    },
    onError: (error, _id, context) => {
      if (context?.previous) queryClient.setQueryData(qk.apiKeys(mode), context.previous);
      toast.error('Could not revoke key', { description: error.message });
    },
    onSuccess: () => {
      toast.success('Key revoked', { description: 'It can no longer authenticate.' });
    },
    onSettled: () => {
      if (mode === 'live') void queryClient.invalidateQueries({ queryKey: qk.apiKeys('live') });
    },
  });
}
