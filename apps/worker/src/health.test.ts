import { afterEach, describe, expect, it } from 'vitest';
import { type HealthServerHandle, startHealthServer } from './health.js';

describe('health server', () => {
  let handle: HealthServerHandle | undefined;

  afterEach(async () => {
    await handle?.close();
    handle = undefined;
  });

  it('serves liveness on /health regardless of readiness', async () => {
    handle = await startHealthServer({ port: 0 });
    const res = await fetch(`http://127.0.0.1:${handle.port}/health`);
    expect(res.status).toBe(200);
    expect((await res.json()).status).toBe('ok');
  });

  it('gates /ready on setReady', async () => {
    handle = await startHealthServer({ port: 0 });

    const notReady = await fetch(`http://127.0.0.1:${handle.port}/ready`);
    expect(notReady.status).toBe(503);

    handle.setReady(true);
    const ready = await fetch(`http://127.0.0.1:${handle.port}/ready`);
    expect(ready.status).toBe(200);
    expect((await ready.json()).status).toBe('ready');
  });

  it('404s unknown paths', async () => {
    handle = await startHealthServer({ port: 0 });
    const res = await fetch(`http://127.0.0.1:${handle.port}/nope`);
    expect(res.status).toBe(404);
  });
});
