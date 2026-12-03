import { describe, expect, it } from 'vitest';
import { blockEnd, findDeclaration } from './code-blocks.js';
import type { CodeGraphPort, WorkspaceHit, WorkspacePort } from './ports.js';
import { ReviewContext } from './review-context.js';
import { FindUsagesTool, MAX_USAGES } from './tools/find-usages.js';
import { ReadSymbolTool } from './tools/read-symbol.js';

const OLD = [
  "import { x } from './x';",
  '',
  'export function resolve(id: string) {',
  "  if (id === '') return null; // empty",
  '  return { id, path: `/${id}` };',
  '}',
  '',
  'function helper() {}',
].join('\n');

const NEW = [
  "import { x } from './x';",
  '',
  'export function resolve(id: string, base = "/") {',
  '  return { id, path: base + id };',
  '}',
].join('\n');

/** A checkout with an old and a new version of each file; grep runs over the new files. */
function workspace(files: Record<string, string>, old: Record<string, string> = {}): WorkspacePort {
  return {
    async readFile(path, opts) {
      const text = (opts?.old ? old : files)[path];
      return text === undefined ? { exists: false } : { exists: true, text };
    },
    async grep({ pattern }) {
      const re = new RegExp(pattern);
      const hits: WorkspaceHit[] = [];
      for (const [path, text] of Object.entries(files))
        text.split('\n').forEach((line, i) => {
          if (re.test(line)) hits.push({ path, line: i + 1, text: line });
        });
      return hits;
    },
  };
}

describe('findDeclaration / blockEnd', () => {
  it('finds a declaration and follows its braces past strings and comments', () => {
    const start = findDeclaration(OLD, 'resolve');
    expect(start).toBe(3);
    expect(blockEnd(OLD, start ?? 0)).toBe(6);
    expect(findDeclaration(OLD, 'missing')).toBeUndefined();
  });

  it('follows indentation where there are no braces', () => {
    const py = ['def load(x):', '    if x:', '        return 1', '    return 2', '', 'y = 3'].join(
      '\n',
    );
    expect(blockEnd(py, findDeclaration(py, 'load') ?? 0)).toBe(4);
  });

  it('ends a one-line declaration at its semicolon', () => {
    expect(blockEnd('export const LIMIT = 10;\nconst other = 1;', 1)).toBe(1);
  });
});

describe('ReadSymbolTool', () => {
  const graph: CodeGraphPort = {
    async impactZone() {
      return { changed: [], neighbors: [], fileCount: 0 };
    },
    async locate(name) {
      return name === 'resolve'
        ? [{ name, kind: 'function', filePath: 'src/a.ts', startLine: 3, endLine: 5 }]
        : [];
    },
  };

  it('shows the old and new body side by side and records both as seen', async () => {
    const context = new ReviewContext('');
    const tool = new ReadSymbolTool(
      workspace({ 'src/a.ts': NEW }, { 'src/a.ts': OLD }),
      context,
      graph,
    );
    const result = await tool.invoke({ name: 'resolve', version: 'both' });
    const content = result.data.content as string;
    expect(content).toContain('## Before this PR: src/a.ts:3-6');
    expect(content).toContain("4\t  if (id === '') return null; // empty");
    expect(content).toContain('## After this PR: src/a.ts:3-5');
    expect(content).toContain('4\t  return { id, path: base + id };');
    expect(content.indexOf('Before')).toBeLessThan(content.indexOf('After'));
    expect(context.unshown('src/a.ts', 3, 5)).toEqual([]);
    expect(context.unshown('old:src/a.ts', 3, 6)).toEqual([]);
  });

  it('says when a symbol did not exist before the PR', async () => {
    const tool = new ReadSymbolTool(
      workspace({ 'src/a.ts': NEW }, { 'src/a.ts': '' }),
      undefined,
      graph,
    );
    const result = await tool.invoke({ name: 'resolve', version: 'old' });
    expect(result.data.content).toContain('was not defined in src/a.ts (new, moved or renamed)');
  });

  it('says it could not read the old version instead of calling the file new', async () => {
    const ws = workspace({ 'src/a.ts': NEW });
    const failing: WorkspacePort = {
      ...ws,
      async readFile(path, opts) {
        if (opts?.old) throw new Error('could not read src/a.ts as it was before this PR');
        return ws.readFile(path, opts);
      },
    };
    const tool = new ReadSymbolTool(failing, undefined, graph);
    const result = await tool.invoke({ name: 'resolve', version: 'both' });
    const content = String(result.data.content);
    expect(content).toContain('## Before this PR: could not read src/a.ts');
    expect(content).not.toContain('did not exist');
    expect(content).toContain('## After this PR: src/a.ts:3-5');
  });

  it('lists the candidates when a name is defined in several files', async () => {
    const many: CodeGraphPort = {
      ...graph,
      async locate(name) {
        return [
          { name, filePath: 'a.ts', startLine: 1, endLine: 2 },
          { name, filePath: 'b.ts', startLine: 5, endLine: 9 },
        ];
      },
    };
    const result = await new ReadSymbolTool(workspace({}), undefined, many).invoke({
      name: 'load',
    });
    expect(result.summary).toContain('defined in 2 places');
    expect(result.data.candidates).toBe('a.ts:1-2; b.ts:5-9');
  });

  it('finds the declaration in the file text when there is no graph', async () => {
    const result = await new ReadSymbolTool(workspace({ 'src/a.ts': OLD })).invoke({
      name: 'helper',
      file: 'src/a.ts',
    });
    expect(result.data.content).toBe('## After this PR: src/a.ts:8-8\n8\tfunction helper() {}');
  });
});

describe('FindUsagesTool', () => {
  const files = {
    'src/b.ts': ['const r = resolve(id);', 'use(r.path);', 'other();'].join('\n'),
    'src/a.test.ts': "expect(resolve('x')).toBe(1);",
    'yarn.lock': 'resolve@1.0.0',
    'src/c.ts': 'resolver();',
  };

  it('returns usage lines with context, production code before tests, never lockfiles', async () => {
    const context = new ReviewContext('');
    const result = await new FindUsagesTool(workspace(files), context).invoke({ name: 'resolve' });
    const content = result.data.content as string;
    expect(result.summary).toBe('resolve: 2 usage(s) in 2 file(s)');
    expect(content.indexOf('## src/b.ts')).toBeLessThan(content.indexOf('## src/a.test.ts (test)'));
    expect(content).toContain('1\tconst r = resolve(id);\n2\tuse(r.path);\n3\tother();');
    expect(content).not.toContain('yarn.lock');
    expect(content).not.toContain('resolver');
    expect(context.saw('use')).toBe(true);
  });

  it('narrows by file and caps a common name with a hint', async () => {
    const lots: Record<string, string> = {};
    for (let i = 0; i < MAX_USAGES + 5; i++)
      lots[`src/f${String(i).padStart(2, '0')}.ts`] = 'go();';
    const capped = await new FindUsagesTool(workspace(lots)).invoke({ name: 'go' });
    expect(capped.summary).toContain(`showing ${MAX_USAGES}. Pass \`file\``);
    const narrowed = await new FindUsagesTool(workspace(lots)).invoke({
      name: 'go',
      file: 'src/f01.ts',
    });
    expect(narrowed.summary).toBe('go: 1 usage(s) in 1 file(s)');
  });
});
