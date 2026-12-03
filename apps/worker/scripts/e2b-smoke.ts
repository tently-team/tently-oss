/**
 * Live smoke test of the E2B review sandbox against a real PR — READ-ONLY: it
 * clones, indexes and queries, but posts nothing to GitHub and touches no DB.
 *
 *   pnpm --filter @repo/worker e2b:smoke <owner/repo> <pr> [--compare]
 *
 * Needs `E2B_API_KEY` + the GitHub App env (`GITHUB_APP_ID`,
 * `GITHUB_APP_PRIVATE_KEY`, `GITHUB_WEBHOOK_SECRET`) in the repo-root `.env`,
 * the App installed on the repo, the `tently-review` template built
 * (`e2b:template`) and the worker built (`build`, for the server bundle).
 *
 * It also reads each changed file as it was at the merge-base (`readFileAt`): the clone is
 * blobless, so that is the on-demand blob fetch through E2B's egress proxy.
 *
 * `--compare` runs the same queries on the local backend and diffs the results —
 * the parity check that the sandbox changes WHERE the graph runs, not WHAT it
 * answers.
 */
import type { CodeGraph, WorkspaceReader } from '@repo/core';
import { type OctokitLike, createGitHubApp, loadGitHubConfig, parseRepoTarget } from '@repo/github';
import { createPrCheckout } from '../src/checkout.js';
import { makeCreateCodeGraph } from '../src/codegraph.js';
import { type OpenReviewWorkspace, localReviewWorkspace } from '../src/review-workspace.js';
import { e2bReviewWorkspace } from '../src/sandbox/e2b-workspace.js';
import { createRepoFileCounter } from '../src/sandbox/repo-files.js';

const [fullName, prArg] = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const compare = process.argv.includes('--compare');
const prNumber = Number(prArg);
if (!fullName?.includes('/') || !Number.isInteger(prNumber)) {
  console.error('usage: e2b:smoke <owner/repo> <pr> [--compare]');
  process.exit(1);
}
const apiKey = process.env.E2B_API_KEY;
if (!apiKey) {
  console.error('E2B_API_KEY is not set');
  process.exit(1);
}

const app = createGitHubApp(loadGitHubConfig());
const target = parseRepoTarget(fullName);
const appOctokit = app.app.octokit as unknown as OctokitLike;
const { data: installation } = await appOctokit.request(
  'GET /repos/{owner}/{repo}/installation',
  target,
);
const installationId = (installation as { id: number }).id;
const octokit = (await app.getInstallationOctokit(installationId)) as unknown as OctokitLike;
const { data: pr } = await octokit.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', {
  ...target,
  pull_number: prNumber,
});
const baseRef = (pr as { base: { ref: string } }).base.ref;
console.log(`${fullName}#${prNumber} (base ${baseRef}, installation ${installationId})`);

interface Probe {
  openMs: number;
  headSha: string;
  mergeBase: string;
  changed: string[];
  impact: Record<string, string[]>;
  readFileLines: number;
  grepHits: number;
  /** Each changed file read as it was at the merge-base: line count, "not in base", or the error. */
  oldReads: Record<string, string>;
  queryMs: number;
}

async function probe(label: string, open: OpenReviewWorkspace): Promise<Probe> {
  const t0 = performance.now();
  const ws = await open({ installationId, fullName, prNumber, baseRef, repoId: 'smoke' });
  const openMs = performance.now() - t0;
  try {
    const t1 = performance.now();
    const result = await query(ws.codeGraph, ws.workspace, ws.mergeBase);
    const out = {
      openMs,
      headSha: ws.headSha,
      mergeBase: ws.mergeBase,
      ...result,
      queryMs: performance.now() - t1,
    };
    console.log(
      `\n[${label}] ready in ${(openMs / 1000).toFixed(1)}s, queries in ${(out.queryMs / 1000).toFixed(1)}s`,
    );
    console.log(`  head ${out.headSha.slice(0, 10)}  merge-base ${out.mergeBase.slice(0, 10)}`);
    console.log(`  ${out.changed.length} changed symbol(s): ${out.changed.slice(0, 8).join(', ')}`);
    for (const [sym, callers] of Object.entries(out.impact)) {
      console.log(
        `  impact(${sym}) → ${callers.length} caller(s): ${callers.slice(0, 6).join(', ')}`,
      );
    }
    console.log(`  readFile: ${out.readFileLines} line(s); grep: ${out.grepHits} hit(s)`);
    for (const [file, result] of Object.entries(out.oldReads)) {
      console.log(`  readFileAt(merge-base, ${file}) → ${result}`);
    }
    return out;
  } finally {
    await ws.cleanup();
  }
}

async function query(graph: CodeGraph, workspace: WorkspaceReader, mergeBase: string) {
  const { changedSymbols } = await graph.detectChanges(mergeBase);
  const changed = changedSymbols.map((c) => `${c.symbol.filePath}:${c.symbol.name}`).sort();
  const impact: Record<string, string[]> = {};
  for (const c of changedSymbols.slice(0, 3)) {
    const r = await graph.impact({
      uid: c.symbol.uid,
      name: c.symbol.name,
      filePath: c.symbol.filePath,
      direction: 'upstream',
      maxDepth: 1,
    });
    impact[c.symbol.name] = r.impacted.map((i) => `${i.symbol.filePath}:${i.symbol.name}`).sort();
  }
  const first = changedSymbols[0]?.symbol;
  const readFileLines = first
    ? (await workspace.readFile(first.filePath, { startLine: 1, endLine: 40 })).split('\n').length
    : 0;
  const grepHits = first
    ? (await workspace.grep({ pattern: first.name, maxResults: 50 })).length
    : 0;
  // "Before this PR" reads. The clone is blobless, so a changed file's old blob is not
  // local: it is fetched on demand (in E2B, through the egress proxy that holds the token).
  const oldReads: Record<string, string> = {};
  const files = [...new Set(changedSymbols.map((c) => c.symbol.filePath))].slice(0, 5);
  for (const file of [...files, 'tently-smoke-never-existed.txt']) {
    if (!workspace.readFileAt) break;
    const t = performance.now();
    try {
      const text = await workspace.readFileAt(mergeBase, file);
      oldReads[file] =
        `${text === null ? 'not in base' : `${text.split('\n').length} line(s)`} (${Math.round(performance.now() - t)}ms)`;
    } catch (error) {
      oldReads[file] = `FAILED: ${(error as Error).message.slice(0, 160)}`;
      process.exitCode = 1;
    }
  }
  return { changed, impact, readFileLines, grepHits, oldReads };
}

const e2b = await probe(
  'e2b',
  e2bReviewWorkspace({
    app,
    apiKey,
    template: process.env.E2B_TEMPLATE || undefined,
    countRepoFiles: createRepoFileCounter(app),
    sandboxTimeoutMs: 10 * 60_000,
  }),
);

if (compare) {
  const local = await probe(
    'local',
    localReviewWorkspace(createPrCheckout(app), makeCreateCodeGraph()),
  );
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  const untimed = (reads: Record<string, string>) =>
    Object.entries(reads).map(([file, r]) => [file, r.replace(/ \(\d+ms\)$/, '')]);
  const checks = {
    headSha: same(e2b.headSha, local.headSha),
    mergeBase: same(e2b.mergeBase, local.mergeBase),
    changedSymbols: same(e2b.changed, local.changed),
    impact: same(e2b.impact, local.impact),
    readFile: e2b.readFileLines === local.readFileLines,
    grep: e2b.grepHits === local.grepHits,
    readFileAt: same(untimed(e2b.oldReads), untimed(local.oldReads)),
  };
  console.log('\nparity (e2b vs local):');
  for (const [k, ok] of Object.entries(checks)) console.log(`  ${ok ? '✓' : '✗'} ${k}`);
  if (!Object.values(checks).every(Boolean)) process.exitCode = 1;
}
