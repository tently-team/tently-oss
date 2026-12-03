import { describe, expect, it } from 'vitest';
import { passRepoGate } from './repo-gate.js';

describe('passRepoGate', () => {
  it('lets work run on a repo that is on', () => {
    expect(passRepoGate({ enabled: true })).toEqual({ ok: true });
  });

  it('stops work on a repo that is off', () => {
    expect(passRepoGate({ enabled: false })).toEqual({ ok: false, why: 'off' });
  });
});
