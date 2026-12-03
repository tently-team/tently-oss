import type { DecisionScope } from './types';

/**
 * Path-glob scope matcher, copied verbatim from the authoritative implementation
 * in `@repo/db` (`decision-repository.ts`), which is what the reviewer's
 * decision search enforces. The web app doesn't depend on `@repo/db` (a
 * server/Postgres package), so the code is copied here with its tests
 * (`scope-match.test.ts`) to lock parity. Keep the two in sync: if the DB
 * matcher changes, mirror it here.
 *
 * Compile a path glob to an anchored RegExp. Semantics:
 * - `**` matches across path segments (including zero segments, and a trailing
 *   `**` matches everything under a prefix);
 * - `*` matches within a single segment (no `/`);
 * - `?` matches a single non-`/` char.
 */
export function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++; // consume the second `*`
        if (glob[i + 1] === '/') {
          // `**/` spans whole path segments: zero or more `segment/` runs, so
          // `a/**/b` matches `a/b`, `a/x/b`, `a/x/y/b` — but NOT `a/cab` (`b`
          // must be a full segment, not just a suffix). Consume the `/` too.
          i++;
          re += '(?:[^/]+/)*';
        } else {
          // A bare/trailing `**` (e.g. `a/**`) matches everything, `/` included.
          re += '.*';
        }
      } else {
        re += '[^/]*';
      }
    } else if (c === '?') {
      re += '[^/]';
    } else if ('.+^${}()|[]\\/'.includes(c)) {
      re += `\\${c}`;
    } else {
      re += c;
    }
  }
  return new RegExp(`^${re}$`);
}

/** True when `glob` matches the exact `path`. */
export function globMatch(glob: string, path: string): boolean {
  return globToRegExp(glob).test(path);
}

/**
 * How a search path is read. Coding agents name the area they are about to edit
 * as a directory (`packages/reviewer`); PR file paths end in a file name.
 * - `dir`: a trailing `/`, or the repo root (`.`, `./`, empty).
 * - `file`: the last segment has a `.` (`src/a.ts`). A dotted directory
 *   (`.github`, `docs/v1.2`) reads as a file unless it ends in `/`.
 * - `either`: no `.` in the last segment, which is a directory or an
 *   extension-less file (`Makefile`, `bin/cli`). It matches in both senses.
 */
type PathKind = 'file' | 'dir' | 'either';

function pathKind(path: string): PathKind {
  if (path === '' || path === '.' || path.endsWith('/')) return 'dir';
  return path.slice(path.lastIndexOf('/') + 1).includes('.') ? 'file' : 'either';
}

/**
 * True when `glob` can match some path at or under directory `dir`: the glob's
 * leading segments match the directory's segments until the glob runs out, or
 * reaches a `**`. `packages/reviewer/**`, `packages/*\/src/**` and `**\/*.ts` all
 * reach `packages/reviewer`; `packages/core/**` and `*.md` do not.
 */
export function globReachesDir(glob: string, dir: string): boolean {
  const globSegs = glob.split('/');
  const dirSegs = dir.split('/').filter(Boolean);
  for (const [i, seg] of dirSegs.entries()) {
    const g = globSegs[i];
    if (g === undefined) return false; // the glob stops above `dir`
    if (g.includes('**')) return true;
    if (!globToRegExp(g).test(seg)) return false;
  }
  return true;
}

/**
 * A decision's scope matches a set of paths when at least one of the paths is
 * inside it: an `includePaths` glob matches that path and no `excludePaths` glob
 * does (the ratified-exception carve-out wins for that path only). One exempt
 * file in a pull request must not hide the decision from the other files.
 *
 * A directory path matches when an `includePaths` glob reaches anywhere under
 * it, and is vetoed only when an `excludePaths` glob covers the whole directory
 * (probed as `dir/`, so a one-level `dir/*` exclude vetoes it too — a deliberate
 * lean toward the exemption). A path that may be either (see {@link pathKind})
 * is included or excluded when either sense says so, so an exempted
 * extension-less file stays exempted.
 */
export function scopeMatchesPaths(
  scope: Pick<DecisionScope, 'includePaths' | 'excludePaths'>,
  paths: string[],
): boolean {
  if (paths.length === 0) return true;
  return paths.some((raw) => {
    const p = raw.replace(/^\.\//, '');
    const kind = pathKind(p);
    const dir = p.replace(/\/+$/, '').replace(/^\.$/, '');
    const asFile = (g: string) => kind !== 'dir' && globMatch(g, p);
    const asDir = (g: string) => kind !== 'file' && globReachesDir(g, dir);
    const coversDir = (g: string) => kind !== 'file' && globMatch(g, dir ? `${dir}/` : '');
    // Empty includePaths means the decision is unscoped (repo-wide) — it governs
    // every path. Filtering it out here would silently hide global decisions from
    // any path-scoped search, which is exactly the recall failure the MCP gate hit.
    const included =
      scope.includePaths.length === 0 || scope.includePaths.some((g) => asFile(g) || asDir(g));
    const excluded = scope.excludePaths.some((g) => asFile(g) || coversDir(g));
    return included && !excluded;
  });
}
