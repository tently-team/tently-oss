'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import * as api from '../api';
import { useAuth } from '../auth';
import { qk } from './keys';
import { useDataMode } from './mode';

/** The repo columns' own defaults — what a workspace uses until it saves its own. */
export const BUILT_IN_REPO_DEFAULTS: api.RepoDefaults = {
  newRepoEnabled: false,
  reviewTriggerMode: 'on_open_and_commit',
  reviewCheckMode: 'advisory',
  reviewBranchMode: 'default_only',
  reviewBranchPatterns: [],
  reviewDependencyPrs: false,
  prMiningLimit: 100,
};

/**
 * The workspace's defaults for new repositories (settings → Repository defaults).
 * Demo keeps them local to the tab.
 */
export function useRepoDefaults() {
  const mode = useDataMode();
  const { session } = useAuth();
  return useQuery({
    queryKey: qk.repoDefaults(mode, session?.orgId),
    queryFn:
      mode === 'live'
        ? api.getRepoDefaults
        : async () => ({ defaults: BUILT_IN_REPO_DEFAULTS, saved: false }),
    staleTime: mode === 'demo' ? Number.POSITIVE_INFINITY : 30_000,
    gcTime: mode === 'demo' ? Number.POSITIVE_INFINITY : undefined,
  });
}

/** Save the workspace's defaults. They apply to repos added from now on. */
export function useSetRepoDefaults() {
  const mode = useDataMode();
  const { session } = useAuth();
  const queryClient = useQueryClient();
  const key = qk.repoDefaults(mode, session?.orgId);
  return useMutation({
    mutationFn: (defaults: api.RepoDefaults): Promise<api.RepoDefaultsStatus> =>
      mode === 'live' ? api.setRepoDefaults(defaults) : Promise.resolve({ defaults, saved: true }),
    onSuccess: (status) => {
      queryClient.setQueryData(key, status);
      toast.success('Defaults saved', {
        description: 'Repositories you add from now on use them.',
      });
    },
    onError: (error) => {
      toast.error('Could not save the defaults', { description: error.message });
    },
  });
}
