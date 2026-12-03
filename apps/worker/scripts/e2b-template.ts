/**
 * Build (or rebuild) the `tently-review` E2B templates — one per size tier.
 *
 *   pnpm --filter @repo/worker e2b:template
 *
 * Needs `E2B_API_KEY` (read from the repo-root `.env`). Rebuild only when the
 * pinned CodeGraph version or the toolchain changes — the review server itself
 * is uploaded per review, not baked in (see `src/sandbox/template.ts`).
 */
import { readFileSync } from 'node:fs';
import { Template, defaultBuildLogger } from 'e2b';
import {
  SANDBOX_TIERS,
  TEMPLATE_NAME,
  reviewTemplate,
  templateName,
} from '../src/sandbox/template.js';

const apiKey = process.env.E2B_API_KEY;
if (!apiKey) {
  console.error('E2B_API_KEY is not set');
  process.exit(1);
}

// Pin the sandbox's CodeGraph to the exact version the local backend runs.
const codegraphPkg = JSON.parse(
  readFileSync(new URL('../../../packages/codegraph/package.json', import.meta.url), 'utf8'),
) as { dependencies: Record<string, string> };
const version = codegraphPkg.dependencies['@colbymchenry/codegraph'];
// The resolver's compiler is an npm alias (`typescript-7` → `npm:typescript@x.y.z`).
const tsVersion = codegraphPkg.dependencies['typescript-7']?.replace(/^npm:typescript@/, '');
for (const [name, v] of [
  ['@colbymchenry/codegraph', version],
  ['typescript', tsVersion],
]) {
  if (!v || !/^\d+\.\d+\.\d+$/.test(v)) {
    console.error(`expected an exact ${name} version in @repo/codegraph, got ${v}`);
    process.exit(1);
  }
}

const base = process.env.E2B_TEMPLATE || TEMPLATE_NAME;
// E2B sizes a sandbox per template, so the definition is built once per tier
// (`SANDBOX_TIERS` in src/sandbox/template.ts). `E2B_TEMPLATE_TIER=-large`
// rebuilds just one (use `base` for the base tier).
const only = process.env.E2B_TEMPLATE_TIER;
const tiers = SANDBOX_TIERS.filter(
  (t) => !only || t.suffix === only || (only === 'base' && t.suffix === ''),
);
if (tiers.length === 0) {
  console.error(`no tier matches E2B_TEMPLATE_TIER=${only}`);
  process.exit(1);
}

for (const tier of tiers) {
  const name = templateName(base, tier);
  console.log(
    `building "${name}" (${tier.cpuCount} vCPU, ${tier.memoryMB} MB, repos ≤ ${tier.maxFiles} files) with @colbymchenry/codegraph@${version} + typescript-7@${tsVersion}`,
  );
  const info = await Template.build(reviewTemplate(version!, tsVersion!), name, {
    apiKey,
    cpuCount: tier.cpuCount,
    memoryMB: tier.memoryMB,
    onBuildLogs: defaultBuildLogger(),
  });
  console.log(`built ${info.name} (template ${info.templateId}, build ${info.buildId})`);
}
