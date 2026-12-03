import type { GetModel } from '@repo/llm';
import type { LanguageModel } from 'ai';
import { describe, expect, it, vi } from 'vitest';
import type { RepoFileSource } from './indexer.js';
import {
  type RepoUnit,
  bulkDirectoryUnits,
  collectRepoStructure,
  detectServices,
  heuristicManifest,
  renderStructure,
} from './services.js';

const ZERO_USAGE = {
  inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 0, reasoning: 0 },
  totalTokens: 0,
};

function getModelReturning(object: unknown): GetModel {
  const model = {
    specificationVersion: 'v4',
    provider: 'mock',
    modelId: 'mock',
    supportedUrls: {},
    async doGenerate() {
      return {
        content: [{ type: 'text', text: JSON.stringify(object) }],
        finishReason: { unified: 'stop', raw: undefined },
        usage: ZERO_USAGE,
        warnings: [],
      };
    },
    async doStream() {
      throw new Error('not used');
    },
  };
  return () => model as unknown as LanguageModel;
}

/** An in-memory {@link RepoFileSource} from a { repo-relative path: content } map. */
function sourceWith(files: Record<string, string>): RepoFileSource {
  return {
    list: async () => Object.keys(files),
    read: async (path) => files[path] ?? null,
  };
}

const pkg = (obj: unknown) => JSON.stringify(obj);

/** Mirror of the detector's `MIN_DIR_FILES` floor. */
const MIN = 25;

/** `n` throwaway file paths under `dir`, to push it past the bulk-directory floor. */
function filler(dir: string, n: number): Record<string, string> {
  return Object.fromEntries(Array.from({ length: n }, (_, i) => [`${dir}/f${i}.ts`, '']));
}

/** A representative monorepo: root package, two apps, two packages, one vendored. */
const root = sourceWith({
  'package.json': pkg({ name: 'monorepo-root', devDependencies: { turbo: '^2' } }),
  'apps/api/package.json': pkg({ name: '@repo/api', dependencies: { fastify: '^5' } }),
  'apps/web/package.json': pkg({ name: '@repo/web', dependencies: { next: '^15', react: '^19' } }),
  'packages/reviewer/package.json': pkg({ name: '@repo/reviewer', dependencies: { ai: '^4' } }),
  'packages/core/package.json': pkg({ name: '@repo/core', dependencies: { zod: '^3' } }),
  // Vendored dir must be ignored.
  'node_modules/evil/package.json': pkg({ name: 'evil' }),
  // Non-manifest files share the listing and must be ignored.
  'README.md': '# readme',
  'apps/api/src/index.ts': 'export const x = 1;',
});

describe('collectRepoStructure', () => {
  it('finds workspace units with globs and dependency signals, skipping node_modules', async () => {
    const units = await collectRepoStructure(root);
    const byPath = new Map(units.map((u) => [u.path, u]));

    expect(byPath.has('node_modules/evil')).toBe(false);
    expect(byPath.get('apps/api')).toMatchObject({
      glob: 'apps/api/**',
      name: '@repo/api',
      kind: 'node',
      signals: ['http/api framework'],
    });
    expect(byPath.get('apps/web')?.signals).toEqual(['frontend framework']);
    expect(byPath.get('packages/reviewer')?.signals).toEqual(['ai / agent']);
    expect(byPath.get('.')).toMatchObject({ glob: '**', name: 'monorepo-root' });
  });

  it('discovers non-JS units from their own manifests', async () => {
    const polyglot = sourceWith({
      // Go: name comes from `module`, signals from the require block.
      'cmd/server/go.mod': [
        'module github.com/acme/server',
        '',
        'require (',
        '\tgithub.com/gin-gonic/gin v1.9.1',
        '\tgorm.io/gorm v1.25.0',
        ')',
      ].join('\n'),
      'crates/engine/Cargo.toml': '[package]\nname = "engine"\nversion = "0.1.0"\n',
      'services/etl/pyproject.toml': '[project]\nname = "etl"\n',
      'services/legacy/pom.xml': '<project><artifactId>legacy-jar</artifactId></project>',
      'src/Api/Api.csproj': '<Project Sdk="Microsoft.NET.Sdk" />',
    });
    const units = await collectRepoStructure(polyglot);
    const byPath = new Map(units.map((u) => [u.path, u]));

    expect(byPath.get('cmd/server')).toMatchObject({
      name: 'github.com/acme/server',
      kind: 'go',
      signals: ['http/api framework', 'database / orm'],
    });
    expect(byPath.get('crates/engine')).toMatchObject({ name: 'engine', kind: 'rust' });
    expect(byPath.get('services/etl')).toMatchObject({ name: 'etl', kind: 'python' });
    expect(byPath.get('services/legacy')).toMatchObject({ name: 'legacy-jar', kind: 'java' });
    expect(byPath.get('src/Api')).toMatchObject({ name: 'Api', kind: 'dotnet' });
  });

  it('merges two manifests in one directory into a single unit', async () => {
    const dual = sourceWith({
      'apps/gateway/go.mod': 'module github.com/acme/gateway\n',
      'apps/gateway/package.json': pkg({
        name: '@acme/gateway-ui',
        dependencies: { react: '^19' },
      }),
    });
    const units = await collectRepoStructure(dual);
    expect(units).toHaveLength(1);
    expect(units[0]).toMatchObject({
      path: 'apps/gateway',
      kind: 'go, node',
      name: 'github.com/acme/gateway',
      signals: ['frontend framework'],
    });
  });

  it('surfaces a manifest-less source tree as a bulk directory', async () => {
    // The Grafana failure: a Go/server-rendered repo whose real code declares no
    // manifest was invisible, so its decisions all fell to Repo-wide.
    const goRepo = sourceWith({
      'go.mod': 'module github.com/acme/grafana\n',
      'packages/ui/package.json': pkg({ name: '@acme/ui' }),
      ...filler('packages/ui/src', 30),
      ...filler('pkg/services', 40),
      ...filler('public/app', 30),
      ...filler('conf', 3), // too small to be a unit
    });
    const units = await collectRepoStructure(goRepo);
    const byPath = new Map(units.map((u) => [u.path, u]));

    expect(byPath.get('pkg')).toMatchObject({ glob: 'pkg/**', kind: 'files', files: 40 });
    expect(byPath.get('public')).toMatchObject({ glob: 'public/**', kind: 'files', files: 30 });
    expect(byPath.has('conf')).toBe(false);
    // `packages/` holds a unit, so it is reported as a filing directory.
    expect(byPath.get('packages')).toMatchObject({ kind: 'files', contains: 1 });
  });

  it('ignores a manifest nested deeper than the workspace depth cap', async () => {
    // Guards the path-depth filter that replaced the walk's MAX_DEPTH cutoff.
    const deep = sourceWith({
      'a/b/c/d/e/package.json': pkg({ name: 'too-deep' }),
      'apps/api/package.json': pkg({ name: '@repo/api' }),
    });
    const units = await collectRepoStructure(deep);
    expect(units.map((u) => u.path)).toEqual(['apps/api']);
  });

  it('skips build output, vendored trees and dot-directories', async () => {
    const noisy = sourceWith({
      'apps/api/package.json': pkg({ name: '@repo/api' }),
      '.github/actions/changelog/package.json': pkg({ name: 'changelog-action' }),
      '.citools/src/cue/go.mod': 'module cue-tool\n',
      'vendor/github.com/x/y/go.mod': 'module github.com/x/y\n',
      'dist/package.json': pkg({ name: 'built' }),
      ...filler('.github/workflows', 40),
      ...filler('target/debug', 40),
    });
    const units = await collectRepoStructure(noisy);
    expect(units.map((u) => u.path)).toEqual(['apps/api']);
  });
});

describe('bulkDirectoryUnits', () => {
  const unit = (path: string): RepoUnit => ({
    path,
    glob: path === '.' ? '**' : `${path}/**`,
    kind: 'node',
    signals: [],
  });

  it('leaves a directory that is itself a unit to that unit', () => {
    const paths = Object.keys(filler('web', 40));
    expect(bulkDirectoryUnits(paths, [unit('web')])).toEqual([]);
  });

  it('is not suppressed by a root manifest, which spans everything', () => {
    const paths = Object.keys(filler('pkg', 40));
    expect(bulkDirectoryUnits(paths, [unit('.')]).map((u) => u.path)).toEqual(['pkg']);
  });

  it('caps the number of directories, keeping the largest', () => {
    // 30 candidate dirs of increasing size — only the 24 biggest survive.
    const paths = Array.from({ length: 30 }, (_, i) =>
      Object.keys(filler(`d${String(i).padStart(2, '0')}`, MIN + i)),
    ).flat();
    const dirs = bulkDirectoryUnits(paths, []);
    expect(dirs).toHaveLength(24);
    expect(dirs.map((u) => u.path)).not.toContain('d00');
    expect(dirs.map((u) => u.path)).toContain('d29');
    // Output stays sorted by path for a reproducible listing.
    expect(dirs.map((u) => u.path)).toEqual([...dirs.map((u) => u.path)].sort());
  });
});

describe('renderStructure', () => {
  it('renders each unit as a listing line', () => {
    const out = renderStructure([
      {
        path: 'apps/api',
        name: '@repo/api',
        glob: 'apps/api/**',
        kind: 'node',
        signals: ['http/api framework'],
      },
    ]);
    expect(out).toBe(
      '- path: apps/api/**; name: @repo/api; lang: node; signals: http/api framework',
    );
  });

  it('reports size and nesting for a bulk directory', () => {
    const out = renderStructure([
      { path: 'apps', glob: 'apps/**', kind: 'files', signals: [], files: 1449, contains: 22 },
    ]);
    expect(out).toBe('- path: apps/**; lang: files; files: 1449; contains: 22 units');
  });
});

describe('heuristicManifest', () => {
  it('makes one service per unit and drops the repo-root package', () => {
    const manifest = heuristicManifest([
      { path: '.', name: 'root', glob: '**', kind: 'node', signals: [] },
      { path: 'apps/api', name: '@repo/api', glob: 'apps/api/**', kind: 'node', signals: [] },
    ]);
    expect(manifest).toEqual([
      { key: 'apps-api', label: 'apps/api', description: '@repo/api', globs: ['apps/api/**'] },
    ]);
  });

  it('drops a filing directory but keeps a package that nests another', () => {
    const manifest = heuristicManifest([
      // `apps/` only files the modules below it — never the answer for a decision inside them.
      { path: 'apps', glob: 'apps/**', kind: 'files', signals: [], files: 900, contains: 1 },
      { path: 'apps/api', glob: 'apps/api/**', kind: 'go', signals: [] },
      // A real package that happens to contain another: both stay, specificity decides.
      { path: 'pkg/plugins', glob: 'pkg/plugins/**', kind: 'go', signals: [] },
      { path: 'pkg/plugins/codegen', glob: 'pkg/plugins/codegen/**', kind: 'go', signals: [] },
    ]);
    expect(manifest.map((s) => s.globs[0])).toEqual([
      'apps/api/**',
      'pkg/plugins/**',
      'pkg/plugins/codegen/**',
    ]);
  });
});

describe('detectServices', () => {
  it('uses the LLM classification when it returns services', async () => {
    const manifest = await detectServices({
      source: root,
      getModel: getModelReturning({
        services: [{ key: 'backend', label: 'Backend', description: '', globs: ['apps/api/**'] }],
      }),
      systemPrompt: 'detect',
    });
    expect(manifest).toEqual([
      { key: 'backend', label: 'Backend', description: '', globs: ['apps/api/**'] },
    ]);
  });

  it('falls back to the structural manifest when the model returns nothing', async () => {
    const manifest = await detectServices({
      source: root,
      getModel: getModelReturning({ services: [] }),
      systemPrompt: 'detect',
    });
    // Every non-root, non-container unit becomes a service via the heuristic.
    expect(manifest.map((s) => s.globs[0])).toEqual(
      expect.arrayContaining([
        'apps/api/**',
        'apps/web/**',
        'packages/reviewer/**',
        'packages/core/**',
      ]),
    );
    expect(manifest.some((s) => s.globs[0] === '**')).toBe(false);
  });

  it('returns [] for a repo with no units at all, without calling the model', async () => {
    const empty = sourceWith({ 'README.md': '# no manifests here', 'main.go': 'package main' });
    const getModel = vi.fn(getModelReturning({ services: [] }));
    expect(await detectServices({ source: empty, getModel, systemPrompt: 'd' })).toEqual([]);
    expect(getModel).not.toHaveBeenCalled();
  });
});
