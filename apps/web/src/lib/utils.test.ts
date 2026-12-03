import { describe, expect, it } from 'vitest';
import { safeInternalPath } from './utils';

describe('safeInternalPath', () => {
  it('passes through normal in-app paths', () => {
    expect(safeInternalPath('/findings')).toBe('/findings');
    expect(safeInternalPath('/settings?repo=abc')).toBe('/settings?repo=abc');
  });

  it('falls back when empty or missing', () => {
    expect(safeInternalPath(null)).toBe('/overview');
    expect(safeInternalPath('')).toBe('/overview');
  });

  it('rejects absolute URLs (open redirect)', () => {
    expect(safeInternalPath('https://evil.example')).toBe('/overview');
    expect(safeInternalPath('javascript:alert(1)')).toBe('/overview');
  });

  it('rejects protocol-relative and backslash tricks', () => {
    expect(safeInternalPath('//evil.example')).toBe('/overview');
    expect(safeInternalPath('/\\evil.example')).toBe('/overview');
  });

  it('rejects a tab or newline the URL parser would drop (/\\t/evil.com is //evil.com)', () => {
    expect(safeInternalPath('/\t/evil.example')).toBe('/overview');
    expect(safeInternalPath('/\n/evil.example')).toBe('/overview');
    expect(safeInternalPath('/%09/evil.example')).toBe('/%09/evil.example');
    expect(safeInternalPath('/\u0000/x')).toBe('/overview');
  });

  it('keeps the query and hash, normalized', () => {
    expect(safeInternalPath('/repos/r1/findings?finding=f1#top')).toBe(
      '/repos/r1/findings?finding=f1#top',
    );
    expect(safeInternalPath('/a/../settings')).toBe('/settings');
  });

  it('honors a custom fallback', () => {
    expect(safeInternalPath(null, '/decisions')).toBe('/decisions');
  });
});
