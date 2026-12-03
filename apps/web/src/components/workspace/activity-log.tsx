'use client';

import { EmptyState } from '@/components/empty-state';
import { GhAvatar } from '@/components/gh-avatar';
import { RelativeTime } from '@/components/relative-time';
import { SettingsCard } from '@/components/settings/settings-ui';
import { Button } from '@/components/ui/button';
import { Select } from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import type { ActivityEvent } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { useActivity } from '@/lib/queries/activity';
import { History } from 'lucide-react';
import { useState } from 'react';

const SUBJECTS = [
  { value: 'all', label: 'Everything' },
  { value: 'decision', label: 'Decisions' },
  { value: 'member', label: 'Members' },
  { value: 'invite', label: 'Invitations' },
  { value: 'api_key', label: 'API keys' },
  { value: 'repo', label: 'Repositories' },
  { value: 'workspace', label: 'Workspace' },
] as const;

type Subject = (typeof SUBJECTS)[number]['value'];

const VERBS: Record<string, string> = {
  'decision.created': 'created the decision',
  'decision.imported': 'imported the decision',
  'decision.edited': 'edited the decision',
  'decision.approved': 'approved the decision',
  'decision.rejected': 'rejected the decision',
  'decision.archived': 'archived the decision',
  'decision.restored': 'restored the decision',
  'decision.deleted': 'deleted the decision',
  'member.role_changed': 'changed the role of',
  'member.removed': 'removed',
  'member.left': 'left the workspace',
  'member.joined': 'joined the workspace',
  'invite.created': 'invited',
  'invite.revoked': 'revoked the invitation for',
  'invite.declined': 'declined the invitation for',
  'api_key.created': 'created the API key',
  'api_key.revoked': 'revoked the API key',
  'repo.added': 'added',
  'repo.indexed': 'indexed',
  'repo.enabled': 'turned on',
  'repo.disabled': 'turned off',
  'repo.deleted': 'deleted',
  'repo.settings_changed': 'changed the settings of',
  'workspace.renamed': 'renamed the workspace to',
  'workspace.defaults_changed': 'changed the repository defaults',
  'workspace.llm_key_changed': 'changed the AI provider key',
};

/** "viewer → member", when the event carries a from/to. */
function change(e: ActivityEvent): string | null {
  const { from, to } = e.data as { from?: unknown; to?: unknown };
  return typeof from === 'string' && typeof to === 'string' ? `${from} → ${to}` : null;
}

/** Self-explaining actions say nothing after the verb. */
const NO_SUBJECT = new Set(['member.left', 'member.joined', 'workspace.defaults_changed']);

export function describeActivity(e: ActivityEvent): string {
  const verb = VERBS[e.action] ?? e.action;
  const subject = NO_SUBJECT.has(e.action) ? '' : (e.subjectLabel ?? '');
  const delta = e.action === 'workspace.renamed' ? null : change(e);
  return [verb, subject && `“${subject}”`, delta && `(${delta})`].filter(Boolean).join(' ');
}

/**
 * Settings → Activity: who changed what in the workspace — curation, members,
 * invitations, keys, repositories, workspace — newest first. Owners only (the
 * API refuses anyone else).
 */
export function ActivityLog() {
  const { session } = useAuth();
  const [subject, setSubject] = useState<Subject>('all');
  const activity = useActivity(subject === 'all' ? undefined : subject);
  const events = activity.data?.pages.flatMap((p) => p.events) ?? [];
  const live = session?.mode === 'live';

  return (
    <SettingsCard
      concept="history"
      title="Activity"
      description="Who changed what in this workspace. Kept for the life of the workspace."
    >
      <div className="flex items-center justify-between gap-3 border-b border-border px-5 py-3">
        <label htmlFor="activity-filter" className="text-[13px] text-muted-foreground">
          Show
        </label>
        <Select
          id="activity-filter"
          value={subject}
          onChange={setSubject}
          options={SUBJECTS.map((s) => ({ value: s.value, label: s.label }))}
          className="w-44"
        />
      </div>
      {activity.isPending ? (
        <div className="space-y-3 px-5 py-4">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-5 w-full" />
          ))}
        </div>
      ) : activity.isError ? (
        <EmptyState
          className="m-5"
          title="Couldn’t load the activity"
          body={activity.error instanceof Error ? activity.error.message : 'Request failed.'}
          action={
            <Button variant="outline" size="sm" onClick={() => void activity.refetch()}>
              Try again
            </Button>
          }
        />
      ) : events.length === 0 ? (
        <EmptyState
          className="m-5"
          icon={<History className="size-7" />}
          title="Nothing yet"
          body="Approvals, role changes, invitations and other changes show up here."
        />
      ) : (
        <ol className="divide-y divide-border">
          {events.map((e) => (
            <li key={e.id} className="flex items-start gap-3 px-5 py-3">
              <GhAvatar
                login={e.actor?.login ?? 'tently'}
                hotlink={live && e.actor !== null}
                size={24}
                className="mt-0.5 size-6"
              />
              <p className="min-w-0 flex-1 text-[13px] leading-relaxed text-foreground">
                <span className="font-medium">{e.actor?.login ?? 'Tently'}</span>{' '}
                <span className="text-muted-foreground">{describeActivity(e)}</span>
              </p>
              <RelativeTime iso={e.createdAt} className="shrink-0 text-[12px] text-faint" />
            </li>
          ))}
        </ol>
      )}
      {activity.hasNextPage ? (
        <div className="border-t border-border px-5 py-3 text-center">
          <Button
            variant="ghost"
            size="sm"
            disabled={activity.isFetchingNextPage}
            onClick={() => void activity.fetchNextPage()}
          >
            {activity.isFetchingNextPage ? 'Loading…' : 'Show older'}
          </Button>
        </div>
      ) : null}
    </SettingsCard>
  );
}
