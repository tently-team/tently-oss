import type { RepoService } from '@/lib/types';

/**
 * Which service owns a path — the one rule the dashboard groups by, in one place.
 * Mirrors `serviceKeyForPaths` in `@repo/core` (web deliberately doesn't depend on
 * core); the tree, the service picker and anything else that answers "where does
 * this decision live?" must use this, or the picker and the tree will disagree.
 */

const WILDCARD = /[*?]/;

export interface GlobAnchor {
  segments: string[];
  isFile: boolean;
}

/**
 * The concrete prefix of a glob — the segments before the first wildcard.
 * `src/http/**` → folder `src/http`; `src/logging/redact.ts` → file leaf;
 * `**` or an empty glob → null (repo-wide).
 */
export function globAnchor(glob: string): GlobAnchor | null {
  const segments: string[] = [];
  let sawWildcard = false;
  for (const seg of glob.split('/').filter(Boolean)) {
    if (WILDCARD.test(seg)) {
      sawWildcard = true;
      break;
    }
    segments.push(seg);
  }
  if (segments.length === 0) return null;
  // A fully concrete path whose last segment looks like a file name is a leaf.
  const isFile = !sawWildcard && (segments[segments.length - 1] as string).includes('.');
  return { segments, isFile };
}

export interface Anchored {
  glob: string;
  anchor: GlobAnchor;
}

/** Resolve globs to concrete anchors, dropping the repo-wide ones (`**`, ''). */
export function anchorGlobs(globs: string[]): Anchored[] {
  const out: Anchored[] = [];
  for (const glob of globs) {
    const anchor = globAnchor(glob);
    if (anchor) out.push({ glob, anchor });
  }
  return out;
}

/** True when `prefix` is a non-empty leading run of `full`. */
function isSegmentPrefix(prefix: string[], full: string[]): boolean {
  if (prefix.length === 0 || prefix.length > full.length) return false;
  return prefix.every((seg, i) => seg === full[i]);
}

/**
 * Resolve which service (by key) owns a decision, from its anchors matched
 * against the manifest's globs. A service owns the decision when one of its
 * globs is a prefix of (or equal to) an include path; the most specific service
 * wins, and across include paths the decision homes on its broadest one. Returns
 * `null` when no service matches — callers bucket those as Repo-wide.
 */
export function serviceKeyForAnchors(anchored: Anchored[], services: RepoService[]): string | null {
  let home: { key: string; pathLen: number; svcLen: number } | null = null;
  for (const a of anchored) {
    const pathSeg = a.anchor.segments;
    let best: { key: string; svcLen: number } | null = null;
    for (const svc of services) {
      for (const glob of svc.globs) {
        const svcSeg = globAnchor(glob)?.segments ?? [];
        if (!isSegmentPrefix(svcSeg, pathSeg)) continue;
        if (
          best === null ||
          svcSeg.length > best.svcLen ||
          (svcSeg.length === best.svcLen && svc.key < best.key)
        ) {
          best = { key: svc.key, svcLen: svcSeg.length };
        }
      }
    }
    if (!best) continue;
    const candidate = { key: best.key, pathLen: pathSeg.length, svcLen: best.svcLen };
    if (
      home === null ||
      candidate.pathLen < home.pathLen ||
      (candidate.pathLen === home.pathLen && candidate.svcLen > home.svcLen) ||
      (candidate.pathLen === home.pathLen &&
        candidate.svcLen === home.svcLen &&
        candidate.key < home.key)
    ) {
      home = candidate;
    }
  }
  return home?.key ?? null;
}

/**
 * A scope that governs the whole repo: no include paths, or any glob wide enough
 * to have no concrete prefix (`**`). Matches the tree's Repo-wide bucket exactly —
 * one `**` alongside narrower globs still means "everywhere".
 */
export function isRepoWideScope(includePaths: string[]): boolean {
  return includePaths.length === 0 || includePaths.some((glob) => globAnchor(glob) === null);
}

/**
 * The service a scope belongs to. `null` means repo-wide: no include paths, only
 * `**`, or paths no service claims — the same answer the tree groups by.
 */
export function serviceKeyForPaths(includePaths: string[], services: RepoService[]): string | null {
  return serviceKeyForAnchors(anchorGlobs(includePaths), services);
}
