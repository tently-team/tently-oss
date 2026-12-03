'use client';

import { useInfiniteQuery } from '@tanstack/react-query';
import * as api from '../api';
import { useAuth } from '../auth';
import { useDataMode } from './mode';

/** A few events so the Activity tab is explorable in demo. */
const DEMO_ACTIVITY: api.ActivityEvent[] = [
  {
    id: 'demo-a1',
    actor: { githubUserId: 1, login: 'demo-user' },
    action: 'decision.approved',
    subjectType: 'decision',
    subjectId: 'dec_101',
    subjectLabel: 'Background work goes through the JobQueue port',
    data: {},
    createdAt: new Date(Date.now() - 2 * 3600_000).toISOString(),
  },
  {
    id: 'demo-a2',
    actor: { githubUserId: 1, login: 'demo-user' },
    action: 'member.role_changed',
    subjectType: 'member',
    subjectId: '2',
    subjectLabel: 'alice',
    data: { from: 'viewer', to: 'member' },
    createdAt: new Date(Date.now() - 26 * 3600_000).toISOString(),
  },
  {
    id: 'demo-a3',
    actor: { githubUserId: 1, login: 'demo-user' },
    action: 'invite.created',
    subjectType: 'invite',
    subjectId: 'inv_1',
    subjectLabel: 'bob@example.com',
    data: { role: 'viewer', kind: 'email' },
    createdAt: new Date(Date.now() - 3 * 86400_000).toISOString(),
  },
];

/** The workspace's activity log (owners), paged. */
export function useActivity(subjectType?: string) {
  const mode = useDataMode();
  const orgId = useAuth().session?.orgId ?? '';
  return useInfiniteQuery({
    queryKey: [mode, 'activity', orgId, subjectType ?? 'all'] as const,
    queryFn: ({ pageParam }) =>
      mode === 'live'
        ? api.listActivity({ subjectType, cursor: pageParam ?? undefined })
        : Promise.resolve({
            events: DEMO_ACTIVITY.filter((e) => !subjectType || e.subjectType === subjectType),
            nextCursor: null,
          }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    staleTime: 30_000,
  });
}
