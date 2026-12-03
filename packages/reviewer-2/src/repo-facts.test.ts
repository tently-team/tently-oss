import { describe, expect, it } from 'vitest';
import type { WorkspaceHit, WorkspacePort } from './ports.js';
import {
  MAX_NAME_HITS,
  exportsName,
  isSourceHit,
  publicSymbols,
  removedNames,
  removedNamesStillUsed,
  repoSupport,
} from './repo-facts.js';

/** A checkout made of in-memory files; grep runs the regex over every line. */
function workspace(files: Record<string, string>): WorkspacePort & { greps: number } {
  const ws = {
    greps: 0,
    async readFile(path: string) {
      const text = files[path];
      return text === undefined ? { exists: false } : { exists: true, text };
    },
    async grep(query: { pattern: string; maxResults?: number }) {
      ws.greps++;
      const re = new RegExp(query.pattern);
      const hits: WorkspaceHit[] = [];
      for (const [path, text] of Object.entries(files)) {
        text.split('\n').forEach((line, i) => {
          if (re.test(line)) hits.push({ path, line: i + 1, text: line });
        });
      }
      return hits.slice(0, query.maxResults ?? hits.length);
    },
  };
  return ws;
}

const DIFF = [
  'diff --git a/src/store.ts b/src/store.ts',
  '--- a/src/store.ts',
  '+++ b/src/store.ts',
  '-  const rows = db.where({ archivedAt: null, ownerId });',
  '+  const rows = db.where({ ownerId });',
  '-  // legacyCommentOnly is gone',
  '-  return "feature_tags"',
  '+  return "feature_labels"',
].join('\n');

describe('removedNames', () => {
  it('lists names only on removed lines, skipping comments and common words, longest first', () => {
    const names = removedNames(DIFF);
    expect(names).toEqual(['feature_tags', 'archivedAt']);
    expect(names).not.toContain('ownerId'); // still on an added line
    expect(names).not.toContain('legacyCommentOnly'); // comment
    expect(names).not.toContain('return'); // syntax
  });
});

describe('removed-name noise', () => {
  it('skips plain lowercase words, keeping specific names and quoted ones', () => {
    const diff = [
      '-  const child = hook(component);',
      "-  load('archived', legacy_id, userId2);",
    ].join('\n');
    expect(removedNames(diff).sort()).toEqual(['archived', 'legacy_id', 'userId2']);
  });

  it('ignores a deleted block comment and words inside prose strings', () => {
    const diff = [
      '-  /*',
      '-  Valid patterns - [ example, example.anything ]',
      '-  */',
      '-  throw new Error("Enter valid domain please");',
      '-  const legacyDomainRegex = /x/;',
      '+  throw new Error("Enter a valid domain");',
    ].join('\n');
    expect(removedNames(diff)).toEqual(['legacyDomainRegex']);
  });

  it('skips lockfiles, vendored code, docs, tests and minified lines', () => {
    const hit = (path: string, text = 'use(x)') => ({ path, line: 1, text });
    expect(isSourceHit(hit('src/a.ts'))).toBe(true);
    expect(isSourceHit(hit('yarn.lock'))).toBe(false);
    expect(isSourceHit(hit('.yarn/releases/yarn.cjs'))).toBe(false);
    expect(isSourceHit(hit('docs/guide.md'))).toBe(false);
    expect(isSourceHit(hit('src/a.test.ts'))).toBe(false);
    expect(isSourceHit(hit('apps/web/playwright/x.ts'))).toBe(false);
    expect(isSourceHit(hit('src/a.ts', 'x'.repeat(401)))).toBe(false);
    expect(isSourceHit(hit('src/a.ts', '  // uses x'))).toBe(false);
    expect(isSourceHit(hit('.github/workflows/ci.yml'))).toBe(false);
  });
});

describe('removedNamesStillUsed', () => {
  it('points at code that still uses a removed name', async () => {
    const ws = workspace({
      'src/store.ts': 'const rows = db.where({ ownerId });',
      'src/tags.ts': 'db("feature_tags").where({ archivedAt: null });',
    });
    const section = await removedNamesStillUsed(DIFF, ws);
    expect(section).toContain('NAMES THIS PR REMOVED THAT THE CODE STILL USES');
    expect(section).toContain('`archivedAt`: src/tags.ts:1');
    expect(section).toContain('`feature_tags`: src/tags.ts:1');
    expect(ws.greps).toBe(1);
  });

  it('leaves out a name used too widely to point at anything', async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i <= MAX_NAME_HITS; i++) files[`src/f${i}.ts`] = 'use(archivedAt);';
    expect(await removedNamesStillUsed(DIFF, workspace(files))).toBeUndefined();
  });

  it('says nothing when the workspace cannot search', async () => {
    expect(await removedNamesStillUsed(DIFF, { readFile: async () => ({ exists: false }) })).toBe(
      undefined,
    );
  });
});

describe('exportsName', () => {
  it('recognises declarations and export lists', () => {
    expect(exportsName('export async function load() {}', 'load')).toBe(true);
    expect(exportsName('export const load = 1', 'load')).toBe(true);
    expect(exportsName('export { a, load as b }', 'load')).toBe(true);
    expect(exportsName('function load() {}', 'load')).toBe(false);
    expect(exportsName('export const loader = 1', 'load')).toBe(false);
  });
});

describe('publicSymbols', () => {
  it('marks exported symbols of a published package, not of a private one', async () => {
    const ws = workspace({
      'packages/lib/package.json': '{"name":"lib"}',
      'packages/lib/src/a.ts': 'export function resolve() {}\nfunction helper() {}',
      'apps/web/package.json': '{"name":"web","private":true}',
      'apps/web/b.ts': 'export function page() {}',
    });
    const set = await publicSymbols(
      {
        changed: [
          { name: 'resolve', filePath: 'packages/lib/src/a.ts' },
          { name: 'helper', filePath: 'packages/lib/src/a.ts' },
          { name: 'page', filePath: 'apps/web/b.ts' },
        ],
        neighbors: [],
        fileCount: 2,
      },
      ws,
    );
    expect([...set]).toEqual(['packages/lib/src/a.ts::resolve']);
  });
});

describe('repoSupport', () => {
  it("summarises the root's and each changed package's runtime facts", async () => {
    const section = await repoSupport(
      ['packages/lib/src/a.ts'],
      workspace({
        'package.json': '{"engines":{"node":">=18"},"type":"module","packageManager":"pnpm@9"}',
        '.nvmrc': '20\n',
        'tsconfig.json':
          '{ // base\n "compilerOptions": { "target": "ES2022", "module": "NodeNext" } }',
        'packages/lib/package.json': '{"name":"lib","peerDependencies":{"react":"^18"}}',
      }),
    );
    expect(section).toContain('engines node >=18; type module; package manager pnpm@9');
    expect(section).toContain('Node version file: 20');
    expect(section).toContain('target ES2022, module NodeNext');
    expect(section).toContain('`lib`: published; peer deps react');
  });

  it('says nothing for a repo without manifests', async () => {
    expect(await repoSupport(['a.ts'], workspace({}))).toBeUndefined();
  });
});
