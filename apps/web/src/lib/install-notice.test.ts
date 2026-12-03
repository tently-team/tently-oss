import { beforeEach, describe, expect, it } from 'vitest';
import {
  forgetInstallRequest,
  installNotice,
  pendingInstallRequest,
  rememberInstallRequest,
  repoSetSignature,
} from './install-notice';

const notice = (query: string) => installNotice(new URLSearchParams(query));

describe('installNotice', () => {
  it('says nothing when the URL carries no install result', () => {
    expect(notice('')).toBeNull();
    expect(notice('tab=x')).toBeNull();
  });

  it('a quiet install: added, none indexing', () => {
    expect(notice('installed=200&indexing=0')).toMatchObject({
      tone: 'success',
      title: 'Added 200 repositories',
      description: expect.stringContaining('@tently review'),
    });
  });

  it('an indexed install, whole or in part', () => {
    expect(notice('installed=1&indexing=1')).toMatchObject({
      title: 'Added 1 repository',
      description: expect.stringContaining('Indexing now'),
    });
    expect(notice('installed=7&indexing=3')?.description).toContain('3 are indexing now');
    // An older API redirect without `indexing` indexed everything it added.
    expect(notice('installed=2')?.description).toContain('Indexing now');
  });

  it('nothing new, a pending request, and a refused installation', () => {
    expect(notice('installed=0&indexing=0')).toMatchObject({ title: 'No new repositories' });
    expect(notice('install=requested')).toMatchObject({ tone: 'info', title: 'Install requested' });
    expect(notice('error=installation_not_accessible')).toMatchObject({
      tone: 'error',
      description: expect.stringContaining('push to'),
    });
  });

  it('a setup that failed half-way is an error, never "nothing new"', () => {
    expect(notice('error=setup_failed&installed=0')).toMatchObject({
      tone: 'error',
      title: 'Connecting repositories didn’t finish',
    });
    expect(notice('error=setup_failed&installed=12')?.description).toContain(
      'after 12 repositories were added',
    );
  });
});

describe('a pending install request', () => {
  beforeEach(() => window.localStorage.clear());

  it('is remembered until the repositories change', () => {
    expect(pendingInstallRequest(['a', 'b'])).toBeNull();
    rememberInstallRequest(['a', 'b'], 1_000);
    // Same repos (any order): still waiting.
    expect(pendingInstallRequest(['b', 'a'])).toEqual({
      at: 1_000,
      repos: repoSetSignature(['a', 'b']),
    });
    // An owner approved it and a repo arrived: forgotten for good.
    expect(pendingInstallRequest(['a', 'b', 'c'])).toBeNull();
    expect(pendingInstallRequest(['a', 'b'])).toBeNull();
  });

  it('can be dismissed, and survives unreadable storage', () => {
    rememberInstallRequest([], 5);
    forgetInstallRequest();
    expect(pendingInstallRequest([])).toBeNull();
    window.localStorage.setItem('tently:install-requested', '{not json');
    expect(pendingInstallRequest([])).toBeNull();
  });

  it('signatures differ when the set does', () => {
    expect(repoSetSignature(['a'])).not.toBe(repoSetSignature(['b']));
    expect(repoSetSignature([])).toBe(`0:${(5381).toString(36)}`);
  });
});
