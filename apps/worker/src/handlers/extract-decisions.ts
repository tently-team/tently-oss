/**
 * `extract-decisions` handler — the learning loop. When
 * a PR merges, mine the ratified decisions it encodes (title/description/review
 * discussion/diff summary) and store them as `PROPOSED`, awaiting ratification.
 *
 * A focused reuse of the shared miner: one merged-PR source, no checkout or code
 * graph needed. Orchestration over injected ports for testability.
 */
import { randomUUID } from 'node:crypto';
import type {
  DecisionRepository,
  Embedder,
  IndexStateRepository,
  JobHandler,
  RepoRepository,
} from '@repo/core';
import { type ExtractDecisionsJob, extractDecisionsJobSchema } from '@repo/core';
import type { GetModel } from '@repo/llm';
import type { GithubPort } from '../github/port.js';
import { mineWithLogging, prProvenance, prSource, storeMinedDecisions } from '../indexer.js';
import type { LoadMiningPrompts } from '../prompts.js';
import { passRepoGate } from './repo-gate.js';

export interface ExtractDecisionsDeps {
  repos: RepoRepository;
  /** Whether the repo has an index; merged PRs are mined only into one that does. */
  indexState: Pick<IndexStateRepository, 'get'>;
  decisions: DecisionRepository;
  /** Cost-tracking model factory the mining call drives. */
  getModel: GetModel;
  embedder: Embedder;
  github: GithubPort;
  loadMiningPrompts: LoadMiningPrompts;
}

export function makeExtractDecisionsHandler(
  deps: ExtractDecisionsDeps,
): JobHandler<ExtractDecisionsJob> {
  return async (job) => {
    const { orgId, repoId, installationId, fullName, prNumber, mergeCommitSha } =
      extractDecisionsJobSchema.parse(job.data);

    // The repo may have been disconnected after this job was enqueued (purge on
    // disconnect races the webhook). With the repo row gone the decision insert
    // below fails on FK — complete without throwing; retrying can never succeed
    // and each retry re-runs paid mining calls.
    const repo = await deps.repos.findById(orgId, repoId);
    if (!repo) {
      console.log(`[extract] ${fullName}#${prNumber}: repo disconnected — skipping mining`);
      return;
    }

    // A repo that was never indexed (a mention-only repo nobody has mentioned
    // yet) has no decision store to add to — and its first index mines its
    // recent merged PRs anyway. Mining every merge across an org's unused repos
    // would only spend model calls.
    const state = await deps.indexState.get(orgId, repoId);
    if (!state || (state.status !== 'READY' && !state.lastIndexedSha)) {
      console.log(`[extract] ${fullName}#${prNumber}: repo not indexed yet — skipping mining`);
      return;
    }

    // Off: nothing is mined.
    const gate = passRepoGate(repo);
    if (!gate.ok) {
      console.log(
        `[extract] ${fullName}#${prNumber}: repository gate (${gate.why}) — skipping mining`,
      );
      return;
    }

    const pr = await deps.github.getMergedPr({ installationId, fullName, prNumber });
    const prompts = await deps.loadMiningPrompts();

    const provenance = prProvenance(fullName, pr);
    // Anchor provenance to the merge commit so the receipt is precise.
    provenance.ref = `https://github.com/${fullName}/commit/${mergeCommitSha}`;

    // One trace id groups this job's mining call with its embed calls in
    // observability backends, matching `index-repo`'s and the reviewer's pattern
    // of one trace id per job spread onto every call it makes.
    const attribution = {
      orgId,
      repoId,
      pr: String(prNumber),
      operation: 'extract-decisions',
      agent: 'indexer' as const,
      traceId: randomUUID(),
    };

    const mined = await mineWithLogging({
      getModel: deps.getModel,
      systemPrompt: prompts.pr,
      source: prSource(pr),
      provenance,
      attribution,
    });

    await storeMinedDecisions({
      decisions: deps.decisions,
      embedder: deps.embedder,
      orgId,
      repoId,
      mined,
      attribution,
      // The learning loop mines a single PR, the noisiest source measured, so it
      // benefits from the judge at least as much as a full index does.
      getModel: deps.getModel,
      judgePrompt: prompts.judge,
    });
  };
}
