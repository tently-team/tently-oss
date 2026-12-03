import { describe, expect, it } from 'vitest';
import { installUrlsFor, signInstallState, verifyInstallState } from './install-state.js';

const SECRET = 'x'.repeat(40);
const WHO = { orgId: 'org-1', userId: 'user-1' };
const NOW = Date.parse('2026-10-18T12:00:00Z');

describe('install state', () => {
  it('round-trips a mode for the session it was signed for', () => {
    const state = signInstallState(SECRET, WHO, 'manual', NOW);
    expect(verifyInstallState(SECRET, WHO, state, NOW + 30 * 60_000)).toBe('manual');
  });

  it('refuses another session, another secret, a changed mode, an old or malformed state', () => {
    const state = signInstallState(SECRET, WHO, 'manual', NOW);
    expect(verifyInstallState(SECRET, { ...WHO, userId: 'user-2' }, state, NOW)).toBeNull();
    expect(verifyInstallState(SECRET, { ...WHO, orgId: 'org-2' }, state, NOW)).toBeNull();
    expect(verifyInstallState('y'.repeat(40), WHO, state, NOW)).toBeNull();
    expect(verifyInstallState(SECRET, WHO, state.replace('manual', 'on_open'), NOW)).toBeNull();
    expect(verifyInstallState(SECRET, WHO, state, NOW + 61 * 60_000)).toBeNull();
    for (const bad of [undefined, '', 'manual', 'manual.1.2.3', 'never.1.abc']) {
      expect(verifyInstallState(SECRET, WHO, bad, NOW)).toBeNull();
    }
  });

  it('builds one signed install link per mode', () => {
    const urls = installUrlsFor('https://github.com/apps/tently/installations/new', SECRET, WHO);
    for (const mode of ['manual', 'on_open', 'on_open_and_commit'] as const) {
      const state = new URL(urls[mode]).searchParams.get('state') ?? undefined;
      expect(verifyInstallState(SECRET, WHO, state)).toBe(mode);
    }
  });
});
