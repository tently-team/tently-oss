import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../config.js';
import { buildErrorHandler } from './error-handler.js';

const config = loadConfig({
  NODE_ENV: 'production',
  SESSION_SECRET: 'test-session-secret-at-least-32-chars-long',
});

async function appWith(report: ReturnType<typeof vi.fn>) {
  const app = Fastify();
  app.setErrorHandler(buildErrorHandler(config, report));
  app.get('/v1/boom', async () => {
    throw new Error('database exploded');
  });
  app.get('/v1/teapot', async () => {
    throw Object.assign(new Error('slow down'), { statusCode: 429 });
  });
  await app.ready();
  return app;
}

describe('buildErrorHandler', () => {
  it('reports a 5xx with its route and hides the message from the client', async () => {
    const report = vi.fn();
    const app = await appWith(report);
    const res = await app.inject({ method: 'GET', url: '/v1/boom' });
    expect(res.statusCode).toBe(500);
    expect(res.json().message).toBe('An unexpected error occurred.');
    expect(report).toHaveBeenCalledOnce();
    expect(report.mock.calls[0]?.[0]).toBeInstanceOf(Error);
    expect(report.mock.calls[0]?.[1]).toEqual({ tags: { route: '/v1/boom', method: 'GET' } });
  });

  it('does not report a 4xx', async () => {
    const report = vi.fn();
    const app = await appWith(report);
    const res = await app.inject({ method: 'GET', url: '/v1/teapot' });
    expect(res.statusCode).toBe(429);
    expect(report).not.toHaveBeenCalled();
  });
});

describe('buildErrorHandler upstream errors', () => {
  async function appThrowing(error: Error) {
    const report = vi.fn();
    const app = Fastify();
    app.setErrorHandler(buildErrorHandler(config, report));
    app.get('/v1/upstream', async () => {
      throw error;
    });
    await app.ready();
    const res = await app.inject({ method: 'GET', url: '/v1/upstream' });
    return { res, report };
  }

  it("never passes an upstream 4xx through as the caller's", async () => {
    const ai = Object.assign(new Error('Invalid model: x'), {
      name: 'AI_APICallError',
      statusCode: 400,
    });
    const { res, report } = await appThrowing(ai);
    expect(res.statusCode).toBe(502);
    expect(res.body).not.toContain('Invalid model');
    expect(report).toHaveBeenCalledOnce();
  });

  it('tells the workspace its own key failed, without alerting us', async () => {
    const ai = Object.assign(new Error('Insufficient credits'), {
      name: 'AI_APICallError',
      statusCode: 402,
      llmKeySource: 'org',
    });
    const { res, report } = await appThrowing(ai);
    expect(res.statusCode).toBe(400);
    expect(res.json().message).toMatch(/OpenRouter API key was rejected/);
    expect(report).not.toHaveBeenCalled();
  });

  it('turns an AI SDK error into copy', async () => {
    const ai = Object.assign(new Error('Insufficient credits'), {
      name: 'AI_APICallError',
      statusCode: 402,
    });
    const { res } = await appThrowing(ai);
    expect(res.statusCode).toBe(502);
    expect(res.json().message).toBe(
      "Tently's AI provider is unavailable right now. Try again in a few minutes.",
    );
    expect(res.body).not.toContain('Insufficient');
  });
});
