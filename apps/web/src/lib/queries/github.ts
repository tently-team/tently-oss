'use client';

import { useQuery } from '@tanstack/react-query';
import * as api from '../api';
import { qk } from './keys';
import { useDataMode } from './mode';

/**
 * GitHub App onboarding data for the add-repo picker. Live-only: a demo
 * session can't list installations, so the dialog shows a sign-in hint
 * instead of running these.
 */

/** The Tently App's installations and the repos they grant. Refetches on every
 * focus, so coming back from GitHub (a tab of its own) shows newly granted repos. */
export function useGithubAccess(open: boolean) {
  const mode = useDataMode();
  return useQuery({
    queryKey: qk.githubRepos(),
    queryFn: api.getGithubAccess,
    enabled: open && mode === 'live',
    staleTime: 0,
    refetchOnWindowFocus: 'always',
  });
}

/** Where to send the user to install/configure the App on GitHub. */
export function useGithubAppInfo(open: boolean) {
  const mode = useDataMode();
  return useQuery({
    queryKey: qk.githubApp(),
    queryFn: api.getGithubAppInfo,
    enabled: open && mode === 'live',
    staleTime: 5 * 60_000,
  });
}
