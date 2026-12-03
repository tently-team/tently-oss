import type { ErrorEvent } from '@sentry/node';
import { describe, expect, it } from 'vitest';
import { MAX_TEXT_CHARS, scrubBreadcrumb, scrubEvent, trimText } from './sentry.js';

const redact = (text: string) => text.replace(/sk-or-v1-\w+/g, 'sk-***');

describe('scrubEvent', () => {
  it('drops request bodies, cookies and credential headers', () => {
    const event = scrubEvent({
      type: undefined,
      request: {
        data: '{"diff":"secret source"}',
        cookies: { session: 'abc' },
        headers: { Authorization: 'Bearer x', 'X-Hub-Signature-256': 'sha', 'user-agent': 'ua' },
      },
    } as ErrorEvent);
    expect(event.request?.data).toBeUndefined();
    expect(event.request?.cookies).toBeUndefined();
    expect(event.request?.headers).toEqual({ 'user-agent': 'ua' });
  });

  it('drops LLM request/response payloads wherever they sit in extra and contexts', () => {
    const event = scrubEvent({
      type: undefined,
      extra: {
        jobId: 'job-1',
        error: { statusCode: 402, requestBodyValues: { messages: ['source code'] } },
      },
      contexts: { APICallError: { url: 'https://openrouter.ai', responseBody: '{"error":{}}' } },
    } as ErrorEvent);
    expect(event.extra).toEqual({
      jobId: 'job-1',
      error: { statusCode: 402, requestBodyValues: '[dropped]' },
    });
    expect(event.contexts).toEqual({
      APICallError: { url: 'https://openrouter.ai', responseBody: '[dropped]' },
    });
  });

  it('masks secrets in the message and exception values when given a redactor', () => {
    const event = scrubEvent(
      {
        type: undefined,
        message: 'key sk-or-v1-abc123 rejected',
        exception: { values: [{ type: 'Error', value: 'auth failed for sk-or-v1-def456' }] },
      } as ErrorEvent,
      redact,
    );
    expect(event.message).toBe('key sk-*** rejected');
    expect(event.exception?.values?.[0]?.value).toBe('auth failed for sk-***');
  });

  it('leaves secrets alone without a redactor', () => {
    const event = scrubEvent({ type: undefined, message: 'sk-or-v1-abc' } as ErrorEvent);
    expect(event.message).toBe('sk-or-v1-abc');
  });

  it('keeps a trace context object intact', () => {
    const event = scrubEvent({
      type: undefined,
      contexts: { trace: { trace_id: 't', span_id: 's', data: { a: 1 } } },
    } as ErrorEvent);
    expect(event.contexts?.trace?.data).toEqual({ a: 1 });
  });
});

describe('trimText', () => {
  it('drops the model output an AI SDK parse error quotes', () => {
    expect(
      trimText(
        'JSON parsing failed: Text: [{"evidence":"const SECRET_ALGO = 1"}].\nError message: x',
      ),
    ).toBe('JSON parsing failed: [payload dropped]');
    expect(trimText('Type validation failed: Value: {"code":"secret"}')).toBe(
      'Type validation failed: [payload dropped]',
    );
  });

  it('caps long text', () => {
    const out = trimText('a'.repeat(1_000));
    expect(out).toBe(`${'a'.repeat(MAX_TEXT_CHARS)}… [truncated]`);
  });

  it('leaves short ordinary text alone, redacting when asked', () => {
    expect(trimText('clone failed')).toBe('clone failed');
    expect(trimText('key sk-or-v1-abc rejected', redact)).toBe('key sk-*** rejected');
  });
});

describe('scrubBreadcrumb', () => {
  it('trims a console line and drops its raw arguments', () => {
    const crumb = scrubBreadcrumb(
      {
        category: 'console',
        message: 'mining failed: JSON parsing failed: Text: secret code',
        data: {
          arguments: ['mining failed: JSON parsing failed: Text: secret code'],
          logger: 'console',
        },
      },
      redact,
    );
    expect(crumb.message).toBe('mining failed: JSON parsing failed: [payload dropped]');
    expect(crumb.data).toEqual({ logger: 'console' });
  });
});
