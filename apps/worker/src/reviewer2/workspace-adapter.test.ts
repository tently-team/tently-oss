import type { WorkspaceReader } from '@repo/core';
import { describe, expect, it } from 'vitest';
import { WorkspaceAdapter } from './workspace-adapter.js';

function reader(readFileAt?: WorkspaceReader['readFileAt']): WorkspaceReader {
  return {
    async readFile(path) {
      if (path === 'missing.ts') throw new Error('ENOENT');
      return `now: ${path}`;
    },
    async grep() {
      return [];
    },
    ...(readFileAt ? { readFileAt } : {}),
  };
}

describe('WorkspaceAdapter', () => {
  it('reads the current file, and reports a missing one as not existing', async () => {
    const ws = new WorkspaceAdapter(reader());
    expect(await ws.readFile('a.ts')).toEqual({ exists: true, text: 'now: a.ts' });
    expect(await ws.readFile('missing.ts')).toEqual({ exists: false });
  });

  it('reads the old version at the merge-base; a file the base lacks does not exist', async () => {
    const ws = new WorkspaceAdapter(
      reader(async (ref, path) => (path === 'new.ts' ? null : `${ref}: ${path}`)),
      { baseRef: 'base' },
    );
    expect(await ws.readFile('a.ts', { old: true })).toEqual({ exists: true, text: 'base: a.ts' });
    expect(await ws.readFile('new.ts', { old: true })).toEqual({ exists: false });
  });

  it('throws when the old version cannot be read, never calling the file new', async () => {
    const failing = new WorkspaceAdapter(
      reader(async () => {
        throw new Error('fetch failed');
      }),
      { baseRef: 'base' },
    );
    await expect(failing.readFile('a.ts', { old: true })).rejects.toThrow(
      'could not read a.ts as it was before this PR',
    );
    const noHistory = new WorkspaceAdapter(reader(async () => 'x'));
    await expect(noHistory.readFile('a.ts', { old: true })).rejects.toThrow(/not available/);
    const noReader = new WorkspaceAdapter(reader(), { baseRef: 'base' });
    await expect(noReader.readFile('a.ts', { old: true })).rejects.toThrow(/not available/);
  });
});
