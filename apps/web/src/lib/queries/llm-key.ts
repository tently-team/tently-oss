'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import * as api from '../api';
import { useAuth } from '../auth';
import { qk } from './keys';
import { useDataMode } from './mode';

/**
 * The workspace's own model API key (bring your own key) for the settings page.
 * Live reads/writes `/v1/workspaces/active/llm-key`; the status is `null` when
 * the server has BYOK turned off. Demo keeps a local-only fake status (starts on
 * Tently's key) so the set → replace → remove flow is explorable offline — the
 * typed key never leaves the browser tab.
 */

const NO_KEY: api.LlmKeyStatus = {
  configured: false,
  provider: null,
  lastFour: null,
  updatedAt: null,
};

export function useLlmKey() {
  const mode = useDataMode();
  const { session } = useAuth();
  return useQuery({
    queryKey: qk.llmKey(mode, session?.orgId),
    queryFn: mode === 'live' ? api.getLlmKey : async () => NO_KEY,
    staleTime: mode === 'demo' ? Number.POSITIVE_INFINITY : 30_000,
    gcTime: mode === 'demo' ? Number.POSITIVE_INFINITY : undefined,
  });
}

/** Set or replace the key. Live validates it with OpenRouter server-side. */
export function useSetLlmKey() {
  const mode = useDataMode();
  const { session } = useAuth();
  const queryClient = useQueryClient();
  const key = qk.llmKey(mode, session?.orgId);
  return useMutation({
    mutationFn: (apiKey: string): Promise<api.LlmKeyStatus> =>
      mode === 'live'
        ? api.setLlmKey(apiKey)
        : Promise.resolve({
            configured: true,
            provider: 'openrouter',
            lastFour: apiKey.trim().slice(-4),
            updatedAt: new Date().toISOString(),
          }),
    onSuccess: (status) => {
      queryClient.setQueryData(key, status);
      toast.success('API key saved', {
        description: 'Reviews and indexing for this workspace now use your key.',
      });
    },
    onError: (error) => {
      toast.error('Could not save key', { description: error.message });
    },
  });
}

/** Remove the key — the workspace falls back to Tently's key. */
export function useRemoveLlmKey() {
  const mode = useDataMode();
  const { session } = useAuth();
  const queryClient = useQueryClient();
  const key = qk.llmKey(mode, session?.orgId);
  return useMutation({
    mutationFn: () => (mode === 'live' ? api.removeLlmKey() : Promise.resolve()),
    onSuccess: () => {
      queryClient.setQueryData(key, NO_KEY);
      toast.success('API key removed', { description: "This workspace now uses Tently's key." });
    },
    onError: (error) => {
      toast.error('Could not remove key', { description: error.message });
    },
    onSettled: () => {
      if (mode === 'live') void queryClient.invalidateQueries({ queryKey: key });
    },
  });
}
