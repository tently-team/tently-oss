import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FsWorkspaceReader } from './fs-workspace-reader.js';

describe('FsWorkspaceReader', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ws-'));
  const reader = new FsWorkspaceReader(dir);

  beforeAll(() => {
    writeFileSync(join(dir, 'a.ts'), 'export function target() {}\nconst x = 1;\ntarget();\n');
    mkdirSync(join(dir, 'sub'));
    writeFileSync(join(dir, 'sub', 'b.ts'), 'import { target } from "../a.js";\ntarget();\n');
    mkdirSync(join(dir, 'node_modules'));
    writeFileSync(join(dir, 'node_modules', 'noise.ts'), 'target();\n');
  });

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('reads a whole file', async () => {
    expect(await reader.readFile('a.ts')).toContain('export function target');
  });

  it('reads a 1-based inclusive line range', async () => {
    expect(await reader.readFile('a.ts', { startLine: 2, endLine: 3 })).toBe(
      'const x = 1;\ntarget();',
    );
  });

  it('greps across the tree, skipping node_modules, with correct paths and 1-based lines', async () => {
    const hits = await reader.grep({ pattern: 'target\\(\\)' });
    // a.ts matches on line 1 (`function target()`) and line 3 (`target();`);
    // sub/b.ts on line 2. node_modules is skipped.
    const uniquePaths = [...new Set(hits.map((h) => h.path))].sort();
    expect(uniquePaths).toEqual(['a.ts', join('sub', 'b.ts')]);
    expect(hits.some((h) => h.path.includes('node_modules'))).toBe(false);
    // The call site on line 3 is found (1-based).
    expect(hits.some((h) => h.path === 'a.ts' && h.line === 3)).toBe(true);
  });

  it('restricts grep by path glob', async () => {
    const hits = await reader.grep({ pattern: 'target', pathGlobs: ['sub/*.ts'] });
    expect(hits.every((h) => h.path.startsWith('sub'))).toBe(true);
  });

  it('caps results at maxResults', async () => {
    const hits = await reader.grep({ pattern: 'target', maxResults: 1 });
    expect(hits).toHaveLength(1);
  });

  it('reads a file as it was at a commit', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'ws-git-'));
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: repo });
    git('init', '-q');
    writeFileSync(join(repo, 'a.ts'), 'old\n');
    git('add', '.');
    git('commit', '-qm', 'one');
    writeFileSync(join(repo, 'a.ts'), 'new\n');
    const historic = new FsWorkspaceReader(repo);
    expect(await historic.readFileAt('HEAD', 'a.ts')).toBe('old\n');
    expect(await historic.readFile('a.ts')).toBe('new\n');
    // Not in that commit (added later, or a directory): null, not an error.
    writeFileSync(join(repo, 'later.ts'), 'x\n');
    expect(await historic.readFileAt('HEAD', 'later.ts')).toBeNull();
    mkdirSync(join(repo, 'dir'));
    writeFileSync(join(repo, 'dir', 'f.ts'), 'x\n');
    git('add', '.');
    git('commit', '-qm', 'two');
    expect(await historic.readFileAt('HEAD', 'dir')).toBeNull();
    expect(await historic.readFileAt('HEAD~1', 'later.ts')).toBeNull();
    expect(await historic.readFileAt('HEAD', 'later.ts')).toBe('x\n');
    // A ref that is not a commit is a failed read, not a missing file.
    await expect(historic.readFileAt('no-such-ref', 'a.ts')).rejects.toThrow();
    await expect(historic.readFileAt('HEAD', '../x.ts')).rejects.toThrow();
    await expect(historic.readFileAt('HEAD; rm -rf /', 'a.ts')).rejects.toThrow();
    await expect(historic.readFileAt('--output=/tmp/x', 'a.ts')).rejects.toThrow('invalid ref');
    rmSync(repo, { recursive: true, force: true });
  });

  it('refuses a path that escapes the workspace', async () => {
    await expect(reader.readFile('../../etc/passwd')).rejects.toThrow(/escapes workspace/);
  });
});
