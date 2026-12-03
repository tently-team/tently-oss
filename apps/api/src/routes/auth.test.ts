import { describe, expect, it } from 'vitest';
import { safeNextPath } from './auth.js';

describe('safeNextPath (post-login redirect guard)', () => {
  it('keeps a normal in-app path', () => {
    expect(safeNextPath('/invite/abc123')).toBe('/invite/abc123');
    expect(safeNextPath('/settings')).toBe('/settings');
  });

  it('falls back to /overview for anything unsafe or absent', () => {
    expect(safeNextPath(undefined)).toBe('/overview');
    expect(safeNextPath('')).toBe('/overview');
    expect(safeNextPath('//evil.com')).toBe('/overview'); // protocol-relative
    expect(safeNextPath('https://evil.com')).toBe('/overview'); // absolute URL
    expect(safeNextPath('/\\evil.com')).toBe('/overview'); // backslash trick
    expect(safeNextPath('javascript:alert(1)')).toBe('/overview');
    // URL parsing drops a tab or newline: `/\t/evil.com` would be `//evil.com`.
    expect(safeNextPath('/\t/evil.com')).toBe('/overview');
    expect(safeNextPath('/\n/evil.com')).toBe('/overview');
  });

  it('keeps the query, normalized', () => {
    expect(safeNextPath('/onboarding?installation_id=5&state=s')).toBe(
      '/onboarding?installation_id=5&state=s',
    );
  });
});
