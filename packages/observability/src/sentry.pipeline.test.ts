/**
 * The scrubbing and scoping as Sentry really applies them: a real `Sentry.init`
 * (default integrations, so linked `cause`s and console breadcrumbs included)
 * with a transport that captures events instead of sending them.
 */
import type { ErrorEvent } from '@sentry/node';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  Sentry,
  captureError,
  captureErrorOnce,
  closeSentry,
  initSentry,
  reportLlmBackupKeyProblem,
  reportLlmKeyFailover,
  withErrorScope,
} from './sentry.js';

const events: ErrorEvent[] = [];

beforeAll(() => {
  initSentry({
    service: 'pipeline-test',
    dsn: 'https://public@o0.ingest.sentry.io/0',
    redact: (text) => text.replace(/sk-or-v1-\w+/g, 'sk-***'),
    transport: () => ({
      send: async (envelope) => {
        for (const [header, payload] of envelope[1]) {
          if (header.type === 'event') events.push(payload as ErrorEvent);
        }
        return {};
      },
      flush: async () => true,
    }),
  });
});

afterAll(() => closeSentry());

beforeEach(() => {
  events.length = 0;
});

async function sent(): Promise<ErrorEvent[]> {
  await Sentry.flush(2_000);
  return events;
}

/** An AI SDK parse error as `generateObject` throws it: the model output in its message. */
function jsonParseError(output: string): Error {
  const err = new Error(`JSON parsing failed: Text: ${output}.\nError message: Unexpected token`);
  err.name = 'AI_JSONParseError';
  return err;
}

describe('Sentry pipeline', () => {
  it('drops model output from the error and every linked cause', async () => {
    // Built at runtime: the event's stack frames carry this file's source lines
    // (ContextLines), so a literal would show up there and prove nothing.
    const secret = ['SECRET', 'ALGO'].join('_');
    const output = `[{"title":"x","evidence":"const ${secret} = rotate(key)"}]`;
    const err = new Error('synthesize failed', { cause: jsonParseError(output) });
    await withErrorScope({ job: 'review-pr' }, async () => captureError(err));

    const [event] = await sent();
    const values = event?.exception?.values ?? [];
    expect(values.map((v) => v.type)).toEqual(['AI_JSONParseError', 'Error']);
    expect(JSON.stringify(event)).not.toContain(secret);
    expect(values[0]?.value).toBe('JSON parsing failed: [payload dropped]');
  });

  it("keeps each job's log lines to its own events", async () => {
    let releaseA!: () => void;
    const aMayFail = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    const jobA = withErrorScope({ job: 'index-repo', org_id: 'org-a' }, async () => {
      console.info('org-a: cloning acme/api');
      await aMayFail;
      captureError(new Error('index failed'));
    });
    const jobB = withErrorScope({ job: 'review-pr', org_id: 'org-b' }, async () => {
      console.info('org-b: reviewing globex/web#7');
      releaseA();
    });
    await Promise.all([jobA, jobB]);

    const [event] = await sent();
    expect(event?.tags).toMatchObject({ job: 'index-repo', org_id: 'org-a' });
    const crumbs = (event?.breadcrumbs ?? []).map((b) => b.message);
    expect(crumbs).toContain('org-a: cloning acme/api');
    expect(crumbs.join('\n')).not.toContain('org-b');
    for (const b of event?.breadcrumbs ?? []) expect(b.data?.arguments).toBeUndefined();
  });

  it('reports a repeated failure once per job', async () => {
    const job = () =>
      withErrorScope({ job: 'index-repo' }, async () => {
        for (let i = 0; i < 5; i++) captureErrorOnce('mining', new Error('402 out of credits'));
      });
    await job();
    await job();
    expect(await sent()).toHaveLength(2);
  });

  it('masks secrets and caps long exception text', async () => {
    captureError(new Error(`bad key sk-or-v1-abcdef ${'x'.repeat(1_000)}`));
    const [event] = await sent();
    const value = event?.exception?.values?.[0]?.value ?? '';
    expect(value.startsWith('bad key sk-*** ')).toBe(true);
    expect(value.endsWith('… [truncated]')).toBe(true);
  });

  it('reports a key failover as one warning issue per reason, tagged for alerts', async () => {
    // Noticed inside one org's job, but a platform-key problem isn't that org's.
    await withErrorScope({ job: 'review-pr', org_id: 'org-a' }, async () => {
      reportLlmKeyFailover({
        reason: 'credits',
        status: 402,
        model: 'anthropic/claude-sonnet-5.5',
      });
    });
    reportLlmKeyFailover({ reason: 'credits', status: 402, model: 'anthropic/claude-haiku-4.5' });
    const [first, second] = await sent();
    expect(first?.level).toBe('warning');
    expect(first?.message).toBe('Platform LLM key failed over to the backup key (credits)');
    expect(first?.tags).toMatchObject({ llm_failure: 'credits', llm_status: '402' });
    expect(first?.fingerprint).toEqual(['llm-key-failover', 'credits']);
    expect(second?.fingerprint).toEqual(first?.fingerprint);
    expect(first?.tags).not.toHaveProperty('org_id');
    expect(first?.tags).not.toHaveProperty('job');
  });

  it('reports an unusable backup key', async () => {
    reportLlmBackupKeyProblem({
      problem: 'model_unavailable',
      detail: 'anthropic/claude-sonnet-5.5',
    });
    const [event] = await sent();
    expect(event?.message).toBe('Backup LLM key is not usable (model_unavailable)');
    expect(event?.tags).toMatchObject({ llm_failure: 'backup_model_unavailable' });
  });
});
