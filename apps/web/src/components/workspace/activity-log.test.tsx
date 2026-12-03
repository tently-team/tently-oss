import type { ActivityEvent } from '@/lib/api';
import { describe, expect, it } from 'vitest';
import { describeActivity } from './activity-log';

const event = (over: Partial<ActivityEvent>): ActivityEvent => ({
  id: 'e',
  actor: { githubUserId: 1, login: 'octo' },
  action: 'decision.approved',
  subjectType: 'decision',
  subjectId: 'd1',
  subjectLabel: 'Use the JobQueue port',
  data: {},
  createdAt: new Date().toISOString(),
  ...over,
});

describe('describeActivity', () => {
  it('reads as a sentence after the actor', () => {
    expect(describeActivity(event({}))).toBe('approved the decision “Use the JobQueue port”');
    expect(
      describeActivity(
        event({
          action: 'member.role_changed',
          subjectType: 'member',
          subjectLabel: 'alice',
          data: { from: 'viewer', to: 'member' },
        }),
      ),
    ).toBe('changed the role of “alice” (viewer → member)');
    expect(describeActivity(event({ action: 'member.left', subjectLabel: 'octo' }))).toBe(
      'left the workspace',
    );
  });

  it('falls back to the raw action for one it doesn’t know', () => {
    expect(describeActivity(event({ action: 'repo.exploded', subjectLabel: null }))).toBe(
      'repo.exploded',
    );
  });
});
