import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { type TsResolver, type TsResolverOptions, createTsResolver } from './ts-resolver.js';

/**
 * Fixture repos are written to a temp dir (the resolver reads from disk, as it
 * does over a real checkout). Each case exercises one edge the recall
 * benchmark showed matters: same-file calls, cross-file relative imports,
 * cross-package workspace imports, non-call references, and the graceful
 * refusals (no TS sources, file cap, missing declaration).
 */

const dirs: string[] = [];
const resolvers: TsResolver[] = [];
afterEach(async () => {
  for (const r of resolvers) await r.close();
  resolvers.length = 0;
  for (const d of dirs) await rm(d, { recursive: true, force: true });
  dirs.length = 0;
});

/** A resolver closed after the test — each one owns a compiler child process. */
function open(opts: TsResolverOptions): TsResolver {
  const resolver = createTsResolver(opts);
  resolvers.push(resolver);
  return resolver;
}

async function fixture(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ts-resolver-'));
  dirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    await mkdir(join(dir, rel, '..'), { recursive: true });
    await writeFile(join(dir, rel), content);
  }
  return dir;
}

function names(hits: { name: string }[]): string[] {
  return hits.map((h) => h.name).sort();
}

describe('createTsResolver', () => {
  it('writes nothing into the checkout and stops the compiler on close', async () => {
    const dir = await fixture({
      'src/a.ts': 'export function a(): void {}\nexport function b(): void { a(); }',
    });
    const resolver = createTsResolver({ cwd: dir });
    expect((await resolver.resolve('a', 'src/a.ts')).hits).toHaveLength(1);
    expect((await readdir(dir)).sort()).toEqual(['src']);
    await resolver.close();
    await resolver.close(); // idempotent
    const after = await resolver.resolve('a', 'src/a.ts');
    expect(after).toEqual({ hits: [], ran: false, note: 'ts resolver closed' });
  });

  it('finds same-file and cross-file (relative .js import) callers', async () => {
    const dir = await fixture({
      'src/math.ts': [
        'export function add(a: number, b: number): number { return a + b; }',
        'export function double(n: number): number { return add(n, n); }',
      ].join('\n'),
      'src/consumer.ts': [
        "import { add } from './math.js';",
        'export function sum3(a: number, b: number, c: number): number {',
        '  return add(add(a, b), c);',
        '}',
      ].join('\n'),
    });

    const outcome = await open({ cwd: dir }).resolve('add', 'src/math.ts');

    expect(outcome.ran).toBe(true);
    expect(names(outcome.hits)).toEqual(['double', 'sum3']);
    expect(outcome.hits.find((h) => h.name === 'sum3')?.filePath).toBe('src/consumer.ts');
  });

  it('resolves cross-package workspace imports by package name', async () => {
    const dir = await fixture({
      'packages/a/package.json': JSON.stringify({ name: '@x/a' }),
      'packages/a/src/index.ts': 'export function greet(): string { return "hi"; }',
      'packages/b/package.json': JSON.stringify({ name: '@x/b' }),
      'packages/b/src/index.ts': [
        "import { greet } from '@x/a';",
        'export function welcome(): string { return greet(); }',
      ].join('\n'),
    });

    const outcome = await open({ cwd: dir }).resolve('greet', 'packages/a/src/index.ts');

    expect(outcome.ran).toBe(true);
    expect(names(outcome.hits)).toEqual(['welcome']);
  });

  it('keeps value uses as REFERENCES, and skips imports, types and doc comments', async () => {
    const dir = await fixture({
      'src/fn.ts': 'export function target(): void {}',
      'src/uses.ts': [
        "import { target } from './fn.js';",
        '/** Wraps {@link target}. */',
        'export const alias = target; // value position: a dependent',
        'export type T = typeof target; // type position',
        'export function realCaller(): void { target(); }',
        'export function register(on: (f: () => void) => void): void { on(target); }',
      ].join('\n'),
    });

    const outcome = await open({ cwd: dir }).resolve('target', 'src/fn.ts');

    expect(outcome.ran).toBe(true);
    expect(outcome.hits.map((h) => `${h.name}:${h.relation}:${h.line}`).sort()).toEqual([
      '(module):REFERENCES:3',
      'realCaller:CALLS:5',
      'register:REFERENCES:6',
    ]);
  });

  it('attributes method callers as Class.method and survives unresolvable externals', async () => {
    const dir = await fixture({
      'src/util.ts': 'export function fmt(s: string): string { return s.trim(); }',
      'src/service.ts': [
        "import { notInstalled } from 'some-external-pkg';", // no node_modules — must not break
        "import { fmt } from './util.js';",
        'export class Service {',
        '  render(s: string): string { return fmt(s) + String(notInstalled); }',
        '}',
      ].join('\n'),
    });

    const outcome = await open({ cwd: dir }).resolve('fmt', 'src/util.ts');

    expect(outcome.ran).toBe(true);
    expect(outcome.hits).toEqual([
      {
        name: 'Service.render',
        filePath: 'src/service.ts',
        kind: 'Method',
        line: 4,
        relation: 'CALLS',
        startLine: 4,
        endLine: 4,
      },
    ]);
  });

  // The engine's true misses, measured by an internal recall study on trpc and
  // this monorepo: calls inside a top-level object literal's method (no named
  // encloser), generator functions, and aliased imports.
  it('keeps module-scope callers — a method of a top-level object literal', async () => {
    const dir = await fixture({
      'src/router.ts': 'export async function getProcedure(p: string) { return p; }',
      'src/handler.ts': [
        "import { getProcedure } from './router.js';",
        'export const jsonHandler = {',
        '  async parse(path: string) {',
        '    return getProcedure(path);',
        '  },',
        '};',
      ].join('\n'),
    });
    const outcome = await open({ cwd: dir }).resolve('getProcedure', 'src/router.ts');
    // `parse` is a property-assigned method: named by its property key.
    expect(outcome.hits).toEqual([
      expect.objectContaining({ name: 'parse', filePath: 'src/handler.ts', line: 4 }),
    ]);
  });

  it('attributes a bare top-level call to (module) with its statement span', async () => {
    const dir = await fixture({
      'src/boot.ts': 'export function boot(): number { return 1; }',
      'src/main.ts': [
        "import { boot } from './boot.js';",
        '',
        'export const started = boot();',
      ].join('\n'),
    });
    const outcome = await open({ cwd: dir }).resolve('boot', 'src/boot.ts');
    // A const initialised by a call runs at module load — module scope, not a
    // function named `started`.
    expect(outcome.hits).toEqual([
      {
        name: '(module)',
        filePath: 'src/main.ts',
        kind: 'Module',
        line: 3,
        relation: 'CALLS',
        startLine: 3,
        endLine: 3,
      },
    ]);
    const bare = await fixture({
      'src/boot.ts': 'export function boot(): void {}',
      'src/main.ts': ["import { boot } from './boot.js';", 'boot();'].join('\n'),
    });
    const top = await open({ cwd: bare }).resolve('boot', 'src/boot.ts');
    expect(top.hits).toEqual([
      {
        name: '(module)',
        filePath: 'src/main.ts',
        kind: 'Module',
        line: 2,
        relation: 'CALLS',
        startLine: 2,
        endLine: 2,
      },
    ]);
  });

  it('resolves callers of a generator function and through an aliased import', async () => {
    const dir = await fixture({
      'src/ping.ts': 'export async function* withPing(n: number) { yield n; }',
      'src/use.ts': [
        "import { withPing as ping } from './ping.js';",
        'export function stream() {',
        '  return ping(1);',
        '}',
      ].join('\n'),
    });
    const outcome = await open({ cwd: dir }).resolve('withPing', 'src/ping.ts');
    expect(outcome.hits).toEqual([expect.objectContaining({ name: 'stream', line: 3 })]);
  });

  it('declarationsIn finds the changed generator function the graph never indexed', async () => {
    const dir = await fixture({
      'src/ping.ts': [
        'export const PING = 1;',
        'export async function* withPing(n: number) {',
        '  yield n;',
        '}',
        'function untouched() {}',
      ].join('\n'),
    });
    const decls = await open({ cwd: dir }).declarationsIn('src/ping.ts', [[3, 3]]);
    expect(decls).toEqual([
      { name: 'withPing', kind: 'Function', startLine: 2, endLine: 4, exported: true },
    ]);
  });

  it('walks anonymous callbacks up to the nearest named encloser', async () => {
    const dir = await fixture({
      'src/fn.ts': 'export function target(n: number): number { return n; }',
      'src/uses.ts': [
        "import { target } from './fn.js';",
        'export function mapAll(ns: number[]): number[] {',
        '  return ns.map((n) => target(n));',
        '}',
      ].join('\n'),
    });

    const outcome = await open({ cwd: dir }).resolve('target', 'src/fn.ts');
    expect(names(outcome.hits)).toEqual(['mapAll']);
  });

  it('refuses to run when there are no TypeScript sources', async () => {
    const dir = await fixture({ 'main.py': 'print("hello")' });
    const outcome = await open({ cwd: dir }).resolve('anything');
    expect(outcome.ran).toBe(false);
    expect(outcome.note).toMatch(/no TypeScript sources/);
  });

  it('refuses a partial index above the file cap', async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 5; i++) files[`src/f${i}.ts`] = `export const v${i} = ${i};`;
    const dir = await fixture(files);

    const outcome = await open({ cwd: dir, maxFiles: 3 }).resolve('v0', 'src/f0.ts');

    expect(outcome.ran).toBe(false);
    expect(outcome.note).toMatch(/exceeds 3 TypeScript files/);
  });

  it('reports a missing declaration instead of guessing', async () => {
    const dir = await fixture({ 'src/a.ts': 'export const x = 1;' });
    const outcome = await open({ cwd: dir }).resolve('nope');
    expect(outcome.ran).toBe(false);
    expect(outcome.note).toMatch(/declaration of nope not found/);
  });

  it('searches all files for the declaration when no file is given', async () => {
    const dir = await fixture({
      'src/deep/impl.ts': 'export function locate(): number { return 1; }',
      'src/caller.ts': [
        "import { locate } from './deep/impl.js';",
        'export function finds(): number { return locate(); }',
      ].join('\n'),
    });

    const outcome = await open({ cwd: dir }).resolve('locate');
    expect(outcome.ran).toBe(true);
    expect(names(outcome.hits)).toEqual(['finds']);
  });
});

describe('createTsResolver on JavaScript', () => {
  it('resolves callers in ES-module JavaScript and skips minified bundles', async () => {
    const dir = await fixture({
      'lib/util.js': 'export function fmt(s) { return s.trim(); }',
      'lib/esm.mjs': "import { fmt } from './util.js';\nexport function show(x) { return fmt(x); }",
      'lib/app.min.js': "import { fmt } from './util.js';\nfunction x(){return fmt(1)}",
    });
    const outcome = await open({ cwd: dir }).resolve('fmt', 'lib/util.js');
    expect(outcome.hits.map((h) => `${h.filePath}:${h.name}`)).toEqual(['lib/esm.mjs:show']);
  });

  // A known limit, pinned so it is not mistaken for coverage: the compiler's
  // reference finder does not follow `module.exports = { fmt }` into
  // `require()` consumers (verified from the export key too). CommonJS callers
  // stay graph-only.
  it('does not see CommonJS require() consumers', async () => {
    const dir = await fixture({
      'lib/util.js': 'function fmt(s) { return s.trim(); }\nmodule.exports = { fmt };',
      'lib/cjs.js': "const { fmt } = require('./util');\nfunction legacy(x) { return fmt(x); }",
    });
    const outcome = await open({ cwd: dir }).resolve('fmt', 'lib/util.js');
    expect(outcome.hits).toEqual([]);
  });
});

describe('createTsResolver with same-named callers', () => {
  it('keeps every same-named caller in one file (three `parse` handlers)', async () => {
    const dir = await fixture({
      'src/router.ts': 'export function getProc(p: string) { return p; }',
      'src/content.ts': [
        "import { getProc } from './router.js';",
        'export const json = { parse(p: string) { return getProc(p); } };',
        'export const form = { parse(p: string) { return getProc(p); } };',
        'export const octet = { parse(p: string) { return getProc(p); } };',
      ].join('\n'),
    });
    const outcome = await open({ cwd: dir }).resolve('getProc', 'src/router.ts');
    expect(outcome.hits.map((h) => `${h.name}@${h.line}`)).toEqual([
      'parse@2',
      'parse@3',
      'parse@4',
    ]);
  });
});
