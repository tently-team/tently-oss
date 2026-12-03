import { execFile } from 'node:child_process';
import { readFile, readdir } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import type { GrepHit, GrepQuery, ReadRange, WorkspaceReader } from '@repo/core';

const execFileAsync = promisify(execFile);

/** Directories never walked by grep — noise, and never the reviewed source. */
// `.codegraph` holds the code graph's SQLite index — binary, and not repo source.
const IGNORED_DIRS = new Set([
  '.git',
  '.codegraph',
  'node_modules',
  'dist',
  '.turbo',
  '.next',
  'coverage',
]);

/** Default cap so a hot symbol can't flood the agent's context. */
const DEFAULT_MAX_RESULTS = 200;

/** Longest a history read may take, including fetching a blob a blobless clone lacks. */
const GIT_READ_TIMEOUT_MS = 30_000;

/**
 * `WorkspaceReader` over a checked-out repo on disk — the concrete backing for
 * the reviewer's `read_file` / `grep` tools. The worker constructs one per review
 * pointed at the ephemeral clone (source is never persisted — CLAUDE.md §6).
 *
 * grep is intentionally in-process (no ripgrep/`git grep` dependency) so it's
 * deterministic and testable. It exists so the agent can corroborate a low/zero
 * `CodeGraph.impact` result before concluding "no blast radius" (§4.1a).
 */
export class FsWorkspaceReader implements WorkspaceReader {
  private readonly root: string;

  constructor(root: string) {
    this.root = resolve(root);
  }

  async readFile(path: string, range?: ReadRange): Promise<string> {
    const content = await readFile(this.safeResolve(path), 'utf8');
    if (!range) return content;
    // 1-based inclusive.
    return content
      .split('\n')
      .slice(range.startLine - 1, range.endLine)
      .join('\n');
  }

  async grep(query: GrepQuery): Promise<GrepHit[]> {
    const regex = compilePattern(query.pattern);
    const limit = query.maxResults ?? DEFAULT_MAX_RESULTS;
    const globs = query.pathGlobs?.map(globToRegExp);
    const hits: GrepHit[] = [];

    for await (const relPath of this.walk()) {
      if (globs && !globs.some((g) => g.test(relPath))) continue;
      let content: string;
      try {
        content = await readFile(join(this.root, relPath), 'utf8');
      } catch {
        continue; // unreadable/binary — skip
      }
      const lines = content.split('\n');
      for (let i = 0; i < lines.length; i++) {
        if (regex.test(lines[i]!)) {
          hits.push({ path: relPath, line: i + 1, text: lines[i]!.trim() });
          if (hits.length >= limit) return hits;
        }
      }
    }
    return hits;
  }

  /**
   * `git show <ref>:<path>` in the checkout; the path is checked like any read. Null
   * when `ref`'s tree has no such file: `ls-tree` reads trees only, which a blobless
   * clone holds, so that answer needs no network. The blob itself may not be local,
   * and then `git show` fetches it from the remote; that fetch can fail or time out,
   * and the error is thrown rather than reported as a missing file.
   */
  async readFileAt(ref: string, path: string): Promise<string | null> {
    const rel = relative(this.root, this.safeResolve(path)).split(sep).join('/');
    // A ref is a commit-ish, never an option: no leading dash, no spaces or shell syntax.
    if (!/^[\w.~^/][\w./~^-]*$/.test(ref)) throw new Error(`invalid ref: ${ref}`);
    const opts = {
      cwd: this.root,
      maxBuffer: 32 * 1024 * 1024,
      timeout: GIT_READ_TIMEOUT_MS,
      // Never wait on a credential prompt: a read with no access fails instead.
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    };
    const { stdout: entry } = await execFileAsync(
      'git',
      ['--literal-pathspecs', 'ls-tree', ref, '--', rel],
      opts,
    );
    if (!/^\d+ blob /.test(entry)) return null;
    const { stdout } = await execFileAsync('git', ['show', `${ref}:${rel}`], opts);
    return stdout;
  }

  /** Yield repo-relative paths of every non-ignored file under the root. */
  private async *walk(dir = this.root): AsyncGenerator<string> {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        yield* this.walk(abs);
      } else if (entry.isFile()) {
        yield relative(this.root, abs);
      }
    }
  }

  /** Resolve a repo-relative path, refusing anything that escapes the workspace. */
  private safeResolve(path: string): string {
    const abs = resolve(this.root, path);
    if (abs !== this.root && !abs.startsWith(this.root + sep)) {
      throw new Error(`path escapes workspace: ${path}`);
    }
    return abs;
  }
}

/** Compile the query pattern as a regex; fall back to a literal match if invalid. */
function compilePattern(pattern: string): RegExp {
  try {
    return new RegExp(pattern);
  } catch {
    return new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  }
}

/** Minimal glob → RegExp for path filtering: `**` any depth, `*` within a segment, `?` one char. */
function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '*') {
      if (glob[i + 1] === '*') {
        re += '.*';
        i++;
      } else {
        re += '[^/]*';
      }
    } else if (c === '?') {
      re += '[^/]';
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/, '\\$&');
    }
  }
  return new RegExp(`^${re}$`);
}
