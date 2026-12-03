import { z } from 'zod';

/**
 * The service manifest — a repo's real services, extracted at index time.
 *
 * A "service" is a semantic slice of the repo (a frontend, a backend API, an
 * agent, a shared package) grounded in *this* repo's actual structure — not a
 * fixed taxonomy. Each service owns a set of path globs; the dashboard groups
 * decisions under the service whose globs contain the decision's scope.
 *
 * Stored per repo (see the `services` column on `Repo`) and refreshed on each
 * index. Pure data/shape — no I/O.
 */

/** One detected service: a named slice of the repo owning a set of path globs. */
export const repoServiceSchema = z.object({
  /** Stable slug used as a grouping key, e.g. `backend-api`. */
  key: z.string().min(1),
  /** Human display name, e.g. "Backend API". */
  label: z.string().min(1),
  /** One-line description of what the service is. */
  description: z.string().default(''),
  /** Path globs this service owns, e.g. `["apps/api/**", "apps/worker/**"]`. */
  globs: z.array(z.string()).default([]),
});
export type RepoService = z.infer<typeof repoServiceSchema>;

/** A repo's full set of detected services. */
export const serviceManifestSchema = z.array(repoServiceSchema);
export type ServiceManifest = z.infer<typeof serviceManifestSchema>;

/**
 * The LLM structured-output shape for service detection — deliberately lenient
 * (no `.min` bounds; some structured-output backends reject constraints, same
 * limitation as `minedDecisionSchema`). The caller normalizes/validates it into
 * a {@link ServiceManifest}.
 */
export const detectedServiceSchema = z.object({
  key: z.string().default(''),
  label: z.string().default(''),
  description: z.string().default(''),
  globs: z.array(z.string()).default([]),
});
export const serviceDetectionResultSchema = z.object({
  services: z.array(detectedServiceSchema).default([]),
});
export type ServiceDetectionResult = z.infer<typeof serviceDetectionResultSchema>;

// ---------------------------------------------------------------------------
// Decision → service matching (pure)
// ---------------------------------------------------------------------------

const WILDCARD = /[*?]/;

/**
 * The concrete leading segments of a glob — everything before the first
 * wildcard. `apps/api/**` → `['apps','api']`; `**` / empty → `[]` (matches
 * nothing here — a repo-wide glob has no service anchor). Mirrors the web tree's
 * `globAnchor` so client grouping and this matcher agree on boundaries.
 */
function anchorSegments(glob: string): string[] {
  const segments: string[] = [];
  for (const seg of glob.split('/').filter(Boolean)) {
    if (WILDCARD.test(seg)) break;
    segments.push(seg);
  }
  return segments;
}

/** True when `prefix` is a (non-empty) leading run of `full`. */
function isPrefix(prefix: string[], full: string[]): boolean {
  if (prefix.length === 0 || prefix.length > full.length) return false;
  return prefix.every((seg, i) => seg === full[i]);
}

/**
 * Resolve the service a decision belongs to from its scope paths — the pure
 * grouping rule the dashboard's Service view uses.
 *
 * A service owns a decision when one of the service's globs is a prefix of (or
 * equal to) the decision's include path — i.e. the decision lives *within* the
 * service. Among matching services the **most specific** (longest anchor) wins,
 * so a nested service beats its container; ties break by key for determinism.
 * Across multiple include paths the decision homes on its **broadest** one
 * (fewest segments), mirroring how the tree homes a decision at its widest
 * scope.
 *
 * Returns `null` for a decision with no include paths, only repo-wide globs, or
 * paths that fall outside every service — the caller buckets those as Repo-wide.
 */
export function serviceKeyForPaths(
  includePaths: readonly string[],
  manifest: ServiceManifest,
): string | null {
  let home: { key: string; pathLen: number; svcLen: number } | null = null;

  for (const path of includePaths) {
    const pathAnchor = anchorSegments(path);
    if (pathAnchor.length === 0) continue; // repo-wide glob — no service

    let best: { key: string; svcLen: number } | null = null;
    for (const svc of manifest) {
      for (const glob of svc.globs) {
        const svcAnchor = anchorSegments(glob);
        if (!isPrefix(svcAnchor, pathAnchor)) continue;
        if (
          best === null ||
          svcAnchor.length > best.svcLen ||
          (svcAnchor.length === best.svcLen && svc.key < best.key)
        ) {
          best = { key: svc.key, svcLen: svcAnchor.length };
        }
      }
    }
    if (!best) continue;

    const candidate = { key: best.key, pathLen: pathAnchor.length, svcLen: best.svcLen };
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
