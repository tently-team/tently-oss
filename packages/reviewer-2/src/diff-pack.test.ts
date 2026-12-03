import { describe, expect, it } from 'vitest';
import { classifyPath, packDiff, splitDiff } from './diff-pack.js';

function section(path: string, body: string[], opts: { deleted?: boolean } = {}): string {
  return [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    opts.deleted ? '+++ /dev/null' : `+++ b/${path}`,
    '@@ -1,3 +1,3 @@',
    ...body,
  ].join('\n');
}

describe('classifyPath', () => {
  it('sorts changed paths into review kinds', () => {
    expect(classifyPath('pnpm-lock.yaml')).toBe('noise');
    expect(classifyPath('packages/a/dist/index.js')).toBe('noise');
    expect(classifyPath('public/app.min.js')).toBe('noise');
    expect(classifyPath('src/__snapshots__/a.test.ts.snap')).toBe('noise');
    expect(classifyPath('assets/logo.png')).toBe('noise');
    expect(classifyPath('src/a.test.ts')).toBe('test');
    expect(classifyPath('packages/x/__tests__/b.ts')).toBe('test');
    expect(classifyPath('docs/guide.md')).toBe('docs');
    expect(classifyPath('CHANGELOG.md')).toBe('docs');
    expect(classifyPath('package.json')).toBe('config');
    expect(classifyPath('.github/workflows/ci.yml')).toBe('config');
    expect(classifyPath('src/server/build.ts')).toBe('source');
    expect(classifyPath('db/migrations/001_init.sql')).toBe('source');
  });
});

describe('splitDiff', () => {
  it('splits per file and counts added and removed lines', () => {
    const diff = [
      section('src/a.ts', [' keep', '-old()', '+new()', '+more()']),
      section('src/gone.ts', ['-x()'], { deleted: true }),
    ].join('\n');
    const files = splitDiff(diff);
    expect(files.map((f) => [f.path, f.added, f.removed])).toEqual([
      ['src/a.ts', 2, 1],
      ['src/gone.ts', 0, 1],
    ]);
  });

  it('marks a binary patch as noise whatever its name', () => {
    const diff = 'diff --git a/src/x.ts b/src/x.ts\nBinary files a/src/x.ts and b/src/x.ts differ';
    expect(splitDiff(diff)[0]?.kind).toBe('noise');
  });
});

describe('packDiff', () => {
  it('drops noise, puts changed source first and names what it leaves out', () => {
    const diff = [
      section('docs/guide.md', ['+words']),
      section('pnpm-lock.yaml', ['-a: 1', '+a: 2']),
      section('src/new.ts', ['+export const n = 1']),
      section('src/a.test.ts', ['+it()']),
      section('src/old.ts', ['-return x', '+return y']),
    ].join('\n');
    const packed = packDiff(diff, 10_000);
    expect(packed.files.map((f) => f.path)).toEqual([
      'src/old.ts',
      'src/new.ts',
      'src/a.test.ts',
      'docs/guide.md',
    ]);
    expect(packed.text.indexOf('src/old.ts')).toBeLessThan(packed.text.indexOf('src/new.ts'));
    expect(packed.text).not.toContain('+a: 2');
    expect(packed.text).toContain(
      'Lockfiles, generated and binary files, not shown: `pnpm-lock.yaml` (+1 −1)',
    );
  });

  it('keeps files whole and lists the ones past the budget for reading', () => {
    const big = section(
      'src/big.ts',
      Array.from({ length: 50 }, (_, i) => `-line${i}()`),
    );
    const small = section('src/small.ts', ['-a()', '+b()']);
    const docs = section('README.md', ['+hello']);
    const budget = small.length + docs.length + 10;
    const packed = packDiff([big, small, docs].join('\n'), budget + big.length - 5);
    // big fits first; small fits; docs does not.
    expect(packed.omitted.map((f) => f.path)).toEqual(['README.md']);
    expect(packed.text).toContain('read them with read_file_context): `README.md` (+1 −0)');
    expect(packed.text).not.toContain('+hello');
  });

  it('shows the start of the riskiest file when it alone is over budget', () => {
    const hunks = Array.from({ length: 20 }, (_, i) =>
      [`@@ -${i * 10},2 +${i * 10},2 @@`, `-old${i}()`, `+new${i}()`].join('\n'),
    ).join('\n');
    const diff = `diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n${hunks}`;
    const packed = packDiff(diff, 200);
    expect(packed.text).toContain('+new0()');
    expect(packed.text).not.toContain('+new19()');
    expect(packed.text).toContain('[rest of src/a.ts not shown');
    // Cut on a hunk boundary: no half hunk at the end.
    expect(packed.text.split('\n... [rest')[0]?.trimEnd().endsWith('()')).toBe(true);
  });

  it('falls back to a plain clip when the text has no file headers', () => {
    expect(packDiff('x'.repeat(50), 10).text).toBe(`${'x'.repeat(10)}\n... [truncated]`);
  });
});
