'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import * as api from '../api';
import { useOptionalAuth } from '../auth';
import type { Repo } from '../types';
import { qk } from './keys';
import { useDataMode } from './mode';
import { activationSummary } from './repos';

/**
 * Onboarding after installing the GitHub app (`/onboarding`): bring the
 * installation's repos in (new ones off) and turn on the ones the owner picks.
 * Demo has no installation: it offers the demo repos as if just installed.
 */
export function useOnboardingSync(installationId: number | null, state: string | null) {
  const mode = useDataMode();
  const orgId = useOptionalAuth()?.session?.orgId;
  const queryClient = useQueryClient();
  return useQuery({
    queryKey: [mode, 'onboarding', orgId ?? '', installationId, state],
    enabled: installationId !== null,
    queryFn: async (): Promise<api.OnboardingSync> => {
      if (mode === 'live') return api.syncInstallation(installationId as number, state);
      const repos = queryClient.getQueryData<Repo[]>(qk.repos(mode, orgId)) ?? [];
      return {
        installationId: installationId as number,
        repos: repos.map((r) => ({
          id: r.id,
          fullName: r.fullName,
          enabled: false,
          isNew: true,
          reviewTriggerMode: r.reviewTriggerMode,
          indexStatus: null,
        })),
        inaccessible: 0,
        newRepoEnabled: false,
        suggestion: { reviewTriggerMode: 'on_open_and_commit' },
      };
    },
    // Syncing writes (registers repos); run it once per visit, not on focus.
    staleTime: Number.POSITIVE_INFINITY,
    refetchOnWindowFocus: false,
    retry: false,
  });
}

/** Index the picked repos; the toast says what started and what was left off. */
export function useStartOnboarding() {
  const mode = useDataMode();
  const orgId = useOptionalAuth()?.session?.orgId;
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: Parameters<typeof api.startOnboarding>[0]) =>
      mode === 'live'
        ? api.startOnboarding(input)
        : Promise.resolve({
            results: input.repoIds.map((id) => ({
              id,
              enabled: true,
              indexing: true,
            })),
          }),
    onSuccess: ({ results }) => {
      if (results.length === 0) {
        toast.success('All set', {
          description: 'Index repositories from this page whenever you’re ready.',
        });
        return;
      }
      const summary = activationSummary(results, true);
      const show = summary.ok ? toast.success : toast.warning;
      show(summary.title, summary.description ? { description: summary.description } : undefined);
    },
    onError: (error) => {
      toast.error('Could not index the repositories', { description: error.message });
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: qk.repos(mode, orgId) });
      void queryClient.invalidateQueries({ queryKey: qk.repoDefaults(mode, orgId) });
    },
  });
}
