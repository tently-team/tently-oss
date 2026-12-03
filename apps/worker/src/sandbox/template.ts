/**
 * The E2B templates review sandboxes boot from: Node 22 (the code graph's
 * `node:sqlite` needs ≥ 22.5), git, and the CodeGraph native bundle pinned to
 * the SAME version `@repo/codegraph` depends on, so the sandbox indexes exactly
 * as the local backend does.
 *
 * E2B fixes a sandbox's CPU and RAM per TEMPLATE at build time — `Sandbox.create`
 * cannot resize one. So the same definition is built once per size tier
 * ({@link SANDBOX_TIERS}) and each review picks a tier from the repo's file
 * count ({@link tierForFileCount}).
 *
 * The templates hold only toolchain — no Tently code. The review server itself
 * (`dist/sandbox-server.mjs`) is uploaded per review, so a worker deploy never
 * needs a template rebuild and the server can't drift from the worker that
 * talks to it. Rebuild (`pnpm --filter @repo/worker e2b:template`) only when the
 * CodeGraph version, the toolchain or a tier's size changes.
 */
import { Template } from 'e2b';

/** Base template name; the larger tiers append a suffix (override with `E2B_TEMPLATE`). */
export const TEMPLATE_NAME = 'tently-review';

/** Where the toolchain lives: the server is written here so `require` finds the SDK. */
export const SANDBOX_ROOT = '/opt/tently';
export const SANDBOX_SERVER_PATH = `${SANDBOX_ROOT}/server.mjs`;

export interface SandboxTier {
  /** Appended to the template base name (`''` for the base tier). */
  suffix: string;
  cpuCount: number;
  memoryMB: number;
  /** Largest repo (tracked files) this tier is chosen for. */
  maxFiles: number;
}

/**
 * Size tiers, smallest first. Calibrated on the indexing server's measured peak
 * memory — ~90 MB plus ~80 MB per 1k tracked files (vite 1.8k files → 227 MB,
 * unleash 5.1k → 487 MB) — with ≥ 40% headroom at each tier's `maxFiles`.
 * Indexing is effectively single-threaded (2 vCPU was only 5–8% faster), so
 * tiers grow memory first. 4 vCPU / 8 GB is E2B's per-sandbox ceiling.
 * Every review logs its file count, tier and peak memory so these can be tuned.
 */
export const SANDBOX_TIERS: readonly SandboxTier[] = [
  { suffix: '', cpuCount: 1, memoryMB: 2048, maxFiles: 12_000 },
  { suffix: '-large', cpuCount: 2, memoryMB: 4096, maxFiles: 30_000 },
  { suffix: '-xl', cpuCount: 4, memoryMB: 8192, maxFiles: Number.POSITIVE_INFINITY },
];

/** The template name for a tier under a base name. */
export function templateName(base: string, tier: SandboxTier): string {
  return `${base}${tier.suffix}`;
}

/**
 * Pick the smallest tier for a repo. `null` (count unavailable) takes the base
 * tier — the out-of-memory escalation in `e2b-workspace.ts` is the backstop — and
 * a truncated tree listing (GitHub stops at ~100k entries) takes the largest.
 */
export function tierForFileCount(count: { files: number; truncated: boolean } | null): number {
  if (!count) return 0;
  if (count.truncated) return SANDBOX_TIERS.length - 1;
  const index = SANDBOX_TIERS.findIndex((t) => count.files <= t.maxFiles);
  return index === -1 ? SANDBOX_TIERS.length - 1 : index;
}

/**
 * Build the template definition. Versions are the exact ones `@repo/codegraph`
 * pins: the CodeGraph engine, and TypeScript 7 for the secondary reference
 * resolver it unions in — installed under the same `typescript-7` alias the
 * package imports, and kept out of the per-review server bundle (its native
 * compiler comes from a platform-specific optional dependency).
 */
export function reviewTemplate(codegraphVersion: string, typescriptVersion: string) {
  return (
    Template()
      .fromNodeImage('22')
      // `ca-certificates` so git's HTTPS transport has a trust store.
      .aptInstall(['git', 'ca-certificates'], { noInstallRecommends: true })
      .makeDir(SANDBOX_ROOT, { user: 'root' })
      .runCmd(
        `npm install --prefix ${SANDBOX_ROOT} --omit=dev @colbymchenry/codegraph@${codegraphVersion} typescript-7@npm:typescript@${typescriptVersion}`,
        { user: 'root' },
      )
      // The sandbox runs as `user`, which uploads the server file here per review.
      .runCmd(`chown -R user:user ${SANDBOX_ROOT}`, { user: 'root' })
  );
}
