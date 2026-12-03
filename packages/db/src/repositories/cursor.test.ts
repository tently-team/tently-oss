import { describe, expect, it } from 'vitest';
import { decodeCursor, encodeCursor } from './cursor.js';

describe('encodeCursor / decodeCursor', () => {
  it('round-trips a (updatedAt, id) tuple', () => {
    const cursor = {
      updatedAt: new Date('2026-07-12T10:20:30.500Z'),
      id: '11111111-1111-1111-1111-111111111111',
    };
    const decoded = decodeCursor(encodeCursor(cursor));
    expect(decoded).not.toBeNull();
    expect(decoded!.id).toBe(cursor.id);
    expect(decoded!.updatedAt.toISOString()).toBe(cursor.updatedAt.toISOString());
  });

  it('produces an opaque base64url token (no reserved url chars)', () => {
    const token = encodeCursor({
      updatedAt: new Date('2026-01-01T00:00:00Z'),
      id: '22222222-2222-2222-2222-222222222222',
    });
    expect(token).not.toMatch(/[+/=]/);
  });

  it('returns null for a malformed token', () => {
    expect(decodeCursor('not-base64-!!!@@@')).toBeNull();
  });

  it('returns null when the separator is missing', () => {
    const token = Buffer.from('no-separator-here', 'utf8').toString('base64url');
    expect(decodeCursor(token)).toBeNull();
  });

  it('returns null when the timestamp is unparseable', () => {
    const token = Buffer.from('not-a-date|abc', 'utf8').toString('base64url');
    expect(decodeCursor(token)).toBeNull();
  });

  it('returns null when the id is empty', () => {
    const token = Buffer.from('2026-01-01T00:00:00Z|', 'utf8').toString('base64url');
    expect(decodeCursor(token)).toBeNull();
  });
});
