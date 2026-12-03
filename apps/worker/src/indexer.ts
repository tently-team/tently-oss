/**
 * The indexer — one file: the `index-repo` job handler plus the decision-mining
 * engine it (and `extract-decisions`) run on.
 *
 * `index-repo` is the "we've onboarded this repo" pipeline that runs on install:
 * it transitions the repo's index state INDEXING → READY and mines two
 * provenance sources into decisions — markdown docs and the last N merged PRs.
 * On any failure it marks the state FAILED and rethrows so pg-boss retries.
 *
 * It reads the repo entirely over the **GitHub Git-data API** — one recursive
 * tree request to enumerate paths, then a blob read per surviving document. It
 * does not clone, and it does not build a code graph. Neither earned its cost
 * here: mining reads markdown and nothing else, and the graph built at index
 * time was indexed against a temp clone that was deleted moments later, while
 * the engine keys its index to that path and `review-pr` rebuilds its own graph
 * per review anyway. Cloning and the code graph remain
 * exactly as they were on the review path — see `checkout.ts` / `codegraph.ts`.
 *
 * The mining engine turns a chunk of source text into candidate decisions via a
 * single AI SDK `generateObject` classification call (structured output against
 * a zod schema — no hand-rolled JSON parsing), dedupes by title and by embedding
 * similarity, and persists each through the `DecisionRepository` with its
 * provenance.
 *
 * Two gates keep the store small enough to be worth curating, both measured
 * against an internal labelled set of mined decisions:
 *
 * 1. **Which sources are mined at all.** `collectMarkdown` does not walk every
 *    `*.md`; it keeps only sources teams put ratified rules in on purpose. A
 *    CHANGELOG describes what the software *does*, which a miner faithfully
 *    converts into rules that break nothing and can't be checked against a diff.
 *    A README is read only for its rules/conventions sections.
 * 2. **What may auto-accept.** A candidate becomes an enforced `MINED` decision
 *    only from a *canonical* source at high confidence (`resolveMinedTier`).
 *    Confidence alone was the old gate and it does not work — the score is
 *    self-reported by the same call that proposed the decision.
 *
 * Each candidate also carries an `enforcement` class (`BLOCKING`/`ADVISORY`)
 * that caps the severity of any review finding citing it, so a style rule can
 * never produce a high-severity comment.
 *
 * Everything is orchestration over injected ports (`getModel`, `Embedder`,
 * `DecisionRepository`, GitHub) so the unit test drives the full flow with fakes
 * and no real DB or network. Repo-derived source text is fenced as UNTRUSTED
 * DATA (`wrapUntrusted`) before it reaches the model.
 */
import { randomUUID } from 'node:crypto';
import type {
  CallAttribution,
  Decision,
  DecisionRepository,
  Embedder,
  IndexStateRepository,
  JobHandler,
  LiveIndexPhase,
  MinedDecision,
  ProvenanceKind,
  ProvenanceLink,
  RepoRepository,
  SourceAuthority,
} from '@repo/core';
import {
  AUTO_ACCEPT_CONFIDENCE,
  INDEX_REPO_RETRY,
  type IndexRepoJob,
  JOB_NAMES,
  type JobQueue,
  MAX_DOC_CHARS,
  MAX_INDEX_BUDGET_DEFERRALS,
  MAX_INDEX_RATE_LIMIT_DEFERRALS,
  MAX_PR_MINING_LIMIT,
  MINE_MAX_CANDIDATES_PER_RUN,
  SEMANTIC_DEDUP_THRESHOLD,
  classifyFailure,
  classifySourceAuthority,
  cosine,
  dedupeByTitle,
  estimateIndexTimeoutMs,
  extractDecisionSections,
  indexFailureText,
  indexJobExpireSeconds,
  indexPriority,
  indexRepoJobSchema,
  indexRepoSingletonKey,
  isMineableSource,
  isSectionScopedSource,
  resolveMinedTier,
  stripGeneratedBlocks,
  truncateWithMarker,
} from '@repo/core';
import { githubRateLimitResetAt } from '@repo/github';
import { type GetModel, extractDecisions } from '@repo/llm';
import { captureErrorOnce } from '@repo/observability';
import { mapLimit } from './concurrency.js';
import type { GithubPort, MergedPr } from './github/port.js';
import { STALE_INDEXING_MS } from './handlers/index-on-demand.js';
import { passRepoGate } from './handlers/repo-gate.js';
import { withJobTimeout } from './job-timeout.js';
import { judgeDecisions } from './judge.js';
import type { LoadMiningPrompts, LoadServiceDetectionPrompt } from './prompts.js';
import { redactError } from './redact.js';
import { detectServices } from './services.js';

// ---------------------------------------------------------------------------
// Tuning constants
// ---------------------------------------------------------------------------

/** Hard ceiling on merged PRs mined per run — the payload's own max, so a
 * malformed job can never ask for more than the product allows. */
export const MAX_PR_SOURCES = MAX_PR_MINING_LIMIT;
/** Default ceiling on markdown docs mined per run. */
export const DEFAULT_MAX_MARKDOWN_FILES = 40;
/** Max LLM extraction calls in flight at once during mining (throughput vs cost). */
const MINING_CONCURRENCY = 6;

/**
 * Confidence at/above which a mined decision may auto-accept as enforced `MINED`
 * — necessary but no longer sufficient. The gate also requires a **canonical**
 * source; see `resolveMinedTier` in `@repo/core`. Re-exported here because the
 * mining tests and `extract-decisions` both reference it.
 */
export { AUTO_ACCEPT_CONFIDENCE };
/**
 * The title-cosine threshold two decisions must clear to count as the same rule.
 * Defined in `@repo/core` so the API's create paths dedupe by the same rule;
 * re-exported here because the mining tests reference it.
 */
export { SEMANTIC_DEDUP_THRESHOLD };

/** Skip trivially small docs (badges-only READMEs, etc.). */
const MIN_DOC_CHARS = 120;
/**
 * Document reads in flight at once. The old filesystem walk read one file at a
 * time; over the API each read is a request, so they overlap — well under
 * GitHub's concurrent-request guidance.
 */
const DOC_READ_CONCURRENCY = 8;

// The extraction schemas, size caps, and the `truncateWithMarker` helper now live
// in `@repo/core` (pure), and the `extractDecisions` LLM call in `@repo/llm`, so
// the API's doc-import path runs the same extraction. Re-exported so
// `./indexer.js` remains the import site for judge/handlers/tests.
export type { MinedDecision };
export { truncateWithMarker, extractDecisions };

// ---------------------------------------------------------------------------
// Mining sources — repo markdown + merged PRs → text chunks + provenance
// ---------------------------------------------------------------------------

export interface MarkdownDoc {
  /** Repo-relative path. */
  path: string;
  content: string;
  /** How far this source is trusted — drives the auto-accept gate. */
  authority: SourceAuthority;
}

/**
 * Read access to a repo's files, without a working tree.
 *
 * The indexer reads a repo over the GitHub API rather than a clone, so file
 * access sits behind this interface: `list` enumerates every path (cheap — one
 * tree request), `read` fetches one file's contents (a request each). That split
 * is what makes path-only filtering pay off, since anything the caller rejects
 * on its path costs neither a read nor an LLM call.
 *
 * Two consumers share it — {@link collectMarkdown} for decision mining and
 * `collectRepoStructure` for service detection — so pass them the *same*
 * instance and the tree is listed once for both.
 */
export interface RepoFileSource {
  /** Repo-relative paths of every file in the tree. */
  list(): Promise<string[]>;
  /** UTF-8 contents of one path, or null when it can't be read. */
  read(path: string): Promise<string | null>;
}

/**
 * Collect the markdown worth mining from a repo.
 *
 * This is **not** a sweep of every `*.md`. Source is the strongest predictor of
 * mined-decision quality we have measured (see `classifySourceAuthority` in
 * `@repo/core` for the numbers), so it keeps only sources that are places teams
 * put ratified rules on purpose — canonical rulebooks and general `docs/**`
 * prose — and skips changelogs, samples, and in-flight planning docs entirely.
 * Canonical sources are yielded first so a `maxFiles` cap can never spend its
 * budget on supporting prose while the actual rulebook goes unmined.
 *
 * A README is a special case: read, but only for the sections a team files rules
 * under (`## Rules`, `## Conventions`, …). Mining one whole was measured as pure
 * noise, yet excluding it wholesale lost real decisions — this repo's own
 * `packages/core/README.md` states "No imports of `pg`, `openai`, `fs`" under a
 * `## Rules` heading and nowhere else. A README with no such section yields
 * nothing and costs no extraction call.
 *
 * Machine-generated regions are stripped before the content is returned, and a
 * document that is *entirely* generated is dropped — a `CLAUDE.md` that is
 * nothing but injected tool boilerplate has no decisions in it, however
 * authoritative its filename.
 */
export async function collectMarkdown(
  source: RepoFileSource,
  opts: { maxFiles?: number } = {},
): Promise<MarkdownDoc[]> {
  const maxFiles = opts.maxFiles ?? DEFAULT_MAX_MARKDOWN_FILES;
  const found: MarkdownDoc[] = [];
  let skippedByAuthority = 0;
  let skippedAsGenerated = 0;
  let readmeWithoutSections = 0;

  const all = await source.list();
  // Authority is decided from the path alone, so an excluded source costs no
  // read — and, more importantly, no extraction call.
  const mineable: string[] = [];
  for (const path of all) {
    if (!path.toLowerCase().endsWith('.md')) continue;
    if (!isMineableSource(path)) {
      skippedByAuthority += 1;
      continue;
    }
    mineable.push(path);
  }
  // Sorted so a run is reproducible regardless of the order the listing arrived
  // in; the authority sort below is stable, so this also fixes the tie-break
  // between two sources of equal authority when `maxFiles` has to cut.
  mineable.sort();

  const read = await mapLimit(mineable, DOC_READ_CONCURRENCY, async (path) => ({
    path,
    raw: await source.read(path),
  }));

  for (const { path, raw } of read) {
    if (raw === null) continue;

    const stripped = stripGeneratedBlocks(raw);
    if (stripped.length > 0 && stripped.length < raw.trim().length) {
      console.warn(`[worker] markdown ${path}: stripped machine-generated block(s)`);
    }

    // A README is *preferentially* read for its rules sections — that is where
    // the signal concentrates, and skipping the installation steps and module
    // descriptions around them is both cheaper and cleaner. But a README
    // without such a section is read whole rather than skipped: on a project
    // whose only documentation is a README, the alternative is mining nothing
    // at all. The downstream gates carry that risk — a README-sourced rule is
    // SUPPORTING (never auto-accepts) and has to survive the judge.
    let content = stripped;
    if (isSectionScopedSource(path)) {
      const sections = extractDecisionSections(stripped);
      if (sections.length > 0) {
        content = sections;
      } else {
        readmeWithoutSections += 1;
      }
    }

    if (content.length < MIN_DOC_CHARS) {
      if (stripped.length >= MIN_DOC_CHARS) skippedAsGenerated += 1;
      continue;
    }

    found.push({
      path,
      content: truncateWithMarker(content, MAX_DOC_CHARS, `markdown ${path}`),
      authority: classifySourceAuthority(path),
    });
  }

  // Canonical first, so the cap trims supporting prose rather than the rulebook.
  found.sort((a, b) => authorityRank(b.authority) - authorityRank(a.authority));
  const docs = found.slice(0, maxFiles);

  if (skippedByAuthority > 0) {
    console.warn(
      `[worker] markdown mining skipped ${skippedByAuthority} non-decision source(s) (README/changelog/samples/in-flight docs)`,
    );
  }
  if (readmeWithoutSections > 0) {
    console.warn(
      `[worker] ${readmeWithoutSections} README(s) had no rules/conventions section; mined whole (never auto-accepted)`,
    );
  }
  if (skippedAsGenerated > 0) {
    console.warn(
      `[worker] markdown mining skipped ${skippedAsGenerated} document(s) left empty after stripping generated blocks`,
    );
  }
  if (found.length > docs.length) {
    console.warn(
      `[worker] markdown mining capped at ${maxFiles} files; skipped ${found.length - docs.length} more (lowest authority first)`,
    );
  }
  return docs;
}

/** Sort key: canonical sources outrank supporting ones. */
function authorityRank(authority: SourceAuthority): number {
  return authority === 'CANONICAL' ? 2 : authority === 'SUPPORTING' ? 1 : 0;
}

/**
 * A {@link RepoFileSource} backed by the GitHub Git-data API — the indexer's
 * replacement for cloning the repo just to read a handful of files.
 *
 * One recursive tree request enumerates every path in the repo; each caller's
 * path-only filter then discards the majority, and only the survivors are
 * fetched as blobs. Note that no source ever reaches disk, which keeps the
 * ephemeral-source rule (CLAUDE.md §6) trivially satisfied on this path.
 *
 * The tree listing carries each path's blob SHA, so `read` needs no second
 * lookup — but it does mean `list` must run before `read`. `list` is memoized on
 * the first call, so the two consumers (markdown mining and service detection)
 * share one tree request and `read` is safe regardless of which ran first.
 */
export function githubRepoSource(args: {
  github: GithubPort;
  installationId: number;
  fullName: string;
  commitSha: string;
}): RepoFileSource {
  const { github, installationId, fullName, commitSha } = args;
  const shaByPath = new Map<string, string>();
  let listed: Promise<string[]> | null = null;

  const fetchTree = async (): Promise<string[]> => {
    const { entries, truncated } = await github.listTree({
      installationId,
      fullName,
      commitSha,
    });
    for (const entry of entries) shaByPath.set(entry.path, entry.sha);
    if (truncated) {
      // GitHub caps a recursive listing rather than paginating it, so the tail
      // of a very large repo is simply absent. Use what we got — loudly, because
      // the gap is silent otherwise and looks like a repo with fewer files than
      // it has.
      console.warn(
        `[worker] ${fullName}: GitHub truncated the tree listing at ${entries.length} entries; using the files it returned`,
      );
    }
    return [...shaByPath.keys()];
  };

  return {
    list() {
      // Memoized: both consumers call this, and the tree costs a request.
      listed ??= fetchTree();
      return listed;
    },

    async read(path) {
      // Tolerate `read` before `list` — the SHA map is only populated by the
      // listing, so make sure it has happened rather than returning a spurious
      // null.
      await this.list();
      const sha = shaByPath.get(path);
      if (sha === undefined) return null;
      try {
        return await github.readBlob({ installationId, fullName, sha });
      } catch (err) {
        // A spent rate limit isn't one unreadable file: every read after it fails
        // too, and swallowing them would finish the index READY with docs
        // missing. Let the handler defer the whole index instead.
        if (githubRateLimitResetAt(err)) throw err;
        // One unreadable file must not fail the index — the filesystem walk this
        // replaced swallowed a failed read the same way.
        console.warn(`[worker] read failed for ${path}: ${redactError(err)}`);
        return null;
      }
    },
  };
}

/**
 * Provenance for a markdown doc. `RULES_FILE` is reserved for canonical sources
 * (the rulebook files and ADRs); everything else is a plain `DOC`, so the
 * provenance kind and the authority classification can never disagree.
 */
export function markdownProvenance(path: string): ProvenanceLink {
  const kind: ProvenanceKind = classifySourceAuthority(path) === 'CANONICAL' ? 'RULES_FILE' : 'DOC';
  return { kind, ref: path, label: path };
}

/** The text fed to the markdown miner for one doc. */
export function markdownSource(doc: MarkdownDoc): string {
  return `File: ${doc.path}\n\n${doc.content}`;
}

/** Provenance for a merged PR. `ref` links the PR when a URL is available. */
export function prProvenance(fullName: string, pr: { number: number }): ProvenanceLink {
  return {
    kind: 'PR',
    ref: `https://github.com/${fullName}/pull/${pr.number}`,
    label: `PR #${pr.number}`,
  };
}

/** The text fed to the PR miner: title, description, discussion, and diff summary. */
export function prSource(pr: MergedPr): string {
  const parts: string[] = [`Pull request #${pr.number}: ${pr.title}`];
  if (pr.body.trim()) parts.push(`Description:\n${pr.body.trim()}`);
  if (pr.comments.length > 0) {
    parts.push(`Discussion:\n${pr.comments.map((c) => `- ${c.trim()}`).join('\n')}`);
  }
  if (pr.diffSummary.trim()) parts.push(`Changed files:\n${pr.diffSummary.trim()}`);
  return truncateWithMarker(parts.join('\n\n'), MAX_DOC_CHARS, `PR #${pr.number}`);
}

// ---------------------------------------------------------------------------
// Mining engine — source text → candidate decisions → dedupe → persist
// ---------------------------------------------------------------------------

// `extractDecisions` (the one classification call) lives in `@repo/llm` and is
// re-exported above. Its worker call sites pass an `onError` that logs the exact
// redacted line the miner has always emitted (see `mineWithLogging`).

/**
 * Wrap the shared `extractDecisions` so a failed batch is logged with the
 * worker's redaction — never silent, so an all-batches-fail run doesn't look like
 * a clean zero-decision index. Every worker mining call goes through this. The
 * job still succeeds, so the first failure per job also goes to Sentry (a dead
 * LLM key would otherwise only show up as an empty index).
 */
export function mineWithLogging(
  args: Omit<Parameters<typeof extractDecisions>[0], 'onError'>,
): ReturnType<typeof extractDecisions> {
  return extractDecisions({
    ...args,
    onError: (err, provenance) => {
      console.warn(
        `[worker] mining extraction failed for ${provenance.kind} ${provenance.ref}: ${redactError(
          err,
        )}`,
      );
      captureErrorOnce('mining-extraction', err, { tags: { stage: 'mining' } });
    },
  });
}

/** Keep the first occurrence of each normalized title. Re-exported for the tests. */
export { dedupeByTitle };

/**
 * Dedupe `mined` by title, embed each survivor, semantically de-duplicate
 * (in-batch and against the existing store), and persist. A candidate with
 * `confidence >= AUTO_ACCEPT_CONFIDENCE` is stored as an enforced `MINED`
 * decision (→ ACTIVE); a lower-confidence one stays `PROPOSED`. A no-op (returns
 * `[]`) when there is nothing to store, so we never make an empty embed call.
 */
export async function storeMinedDecisions(args: {
  decisions: DecisionRepository;
  embedder: Embedder;
  orgId: string;
  repoId: string;
  mined: MinedDecision[];
  /** Parent trace propagated to all embedding calls in this run. */
  attribution?: CallAttribution;
  /**
   * Judge pass over the deduped candidates. Both must be supplied for it to run;
   * omitting them (as the focused unit tests do) skips it and stores what the
   * miner produced.
   */
  getModel?: GetModel;
  judgePrompt?: string;
}): Promise<Decision[]> {
  const { decisions, embedder, orgId, repoId, attribution } = args;

  let unique = dedupeByTitle(args.mined);
  if (unique.length === 0) return [];
  if (unique.length > MINE_MAX_CANDIDATES_PER_RUN) {
    console.warn(
      `[worker] mining produced ${unique.length} candidate decisions; capping at ${MINE_MAX_CANDIDATES_PER_RUN} (dropping ${unique.length - MINE_MAX_CANDIDATES_PER_RUN})`,
    );
    unique = unique.slice(0, MINE_MAX_CANDIDATES_PER_RUN);
  }

  // Judge after title-dedupe (so it never spends tokens on duplicates) and
  // before embedding (so rejects cost no embedding either). It only removes and
  // reclassifies; a judge failure keeps everything rather than failing the index.
  if (args.getModel && args.judgePrompt) {
    unique = await judgeDecisions({
      getModel: args.getModel,
      systemPrompt: args.judgePrompt,
      candidates: unique,
      attribution: { ...attribution, orgId, repoId },
    });
    if (unique.length === 0) return [];
  }

  // Two embeddings per candidate: title+rationale (stored, for retrieval) and
  // title-only (drives dedupe — rationale prose dilutes the "same decision?"
  // signal). Both are local (free) by default.
  const storeTexts = unique.map((d) => `${d.title}\n\n${d.rationale}`.trim());
  const [storeRes, titleRes] = await Promise.all([
    embedder.embed({
      texts: storeTexts,
      attribution: { ...attribution, orgId, repoId, operation: 'mine-embed' },
    }),
    embedder.embed({
      texts: unique.map((d) => d.title),
      attribution: { ...attribution, orgId, repoId, operation: 'mine-dedupe' },
    }),
  ]);

  type Candidate = { d: MinedDecision; store: number[] | null; title: number[] | null };
  const candidates: Candidate[] = unique
    .map((d, i) => ({
      d,
      store: storeRes.embeddings[i] ?? null,
      title: titleRes.embeddings[i] ?? null,
    }))
    // Highest-confidence first so the survivor of a cluster is the most-trusted one.
    .sort((a, b) => b.d.confidence - a.d.confidence);

  // (a) Within this run: drop a candidate whose title duplicates one already kept.
  const kept: Candidate[] = [];
  let intraDropped = 0;
  for (const c of candidates) {
    const isDup =
      c.title !== null &&
      kept.some((k) => k.title !== null && cosine(c.title!, k.title) >= SEMANTIC_DEDUP_THRESHOLD);
    if (isDup) {
      intraDropped += 1;
      continue;
    }
    kept.push(c);
  }

  // (b) Against the store: skip a candidate near-identical to an existing
  // ACTIVE/PROPOSED decision (re-index without purge, or extract-decisions
  // appending to a populated store). Recall via the stored vector, confirm on
  // title-only against the matched decisions' titles.
  const survivors: Candidate[] = [];
  let existingDropped = 0;
  for (const c of kept) {
    let isDup = false;
    if (c.store !== null && c.title !== null) {
      const hits = await decisions.search({
        orgId,
        repoId,
        queryEmbedding: c.store,
        statuses: ['ACTIVE', 'PROPOSED'],
        limit: 3,
      });
      if (hits.length > 0) {
        const { embeddings } = await embedder.embed({
          texts: [c.d.title, ...hits.map((h) => h.decision.title)],
          attribution: { ...attribution, orgId, repoId, operation: 'mine-dedupe' },
        });
        const [candTitle, ...hitTitles] = embeddings;
        isDup =
          candTitle !== undefined &&
          hitTitles.some((h) => cosine(candTitle, h) >= SEMANTIC_DEDUP_THRESHOLD);
      }
    }
    if (isDup) {
      existingDropped += 1;
      continue;
    }
    survivors.push(c);
  }

  if (intraDropped + existingDropped > 0) {
    console.warn(
      `[worker] semantic dedupe dropped ${intraDropped} in-batch + ${existingDropped} vs existing near-duplicate decision(s) (repo ${repoId})`,
    );
  }

  const stored: Decision[] = [];
  let autoAccepted = 0;
  for (const { d, store } of survivors) {
    // Auto-accept needs a canonical source *and* high confidence — see
    // `resolveMinedTier`. Confidence alone auto-accepted ~35%-precision
    // decisions, because the score is self-reported by the same model call that
    // proposed the decision.
    const tier = resolveMinedTier({ authority: d.authority, confidence: d.confidence });
    if (tier === 'MINED') autoAccepted += 1;
    const decision = await decisions.create({
      orgId,
      repoId,
      input: {
        title: d.title,
        rationale: d.rationale,
        tier,
        enforcement: d.enforcement,
        scope: { includePaths: d.includePaths, excludePaths: [], modules: [] },
        exemplars: [],
        provenance: [d.provenance],
        signals: { confidence: d.confidence },
      },
      embedding: store ?? null,
    });
    stored.push(decision);
  }
  if (stored.length > 0) {
    console.log(
      `[worker] stored ${stored.length} decision(s) for repo ${repoId}: ${autoAccepted} auto-accepted (canonical source), ${stored.length - autoAccepted} proposed for review`,
    );
  }
  return stored;
}

// ---------------------------------------------------------------------------
// index-repo job handler
// ---------------------------------------------------------------------------

export interface IndexRepoDeps {
  indexState: IndexStateRepository;
  decisions: DecisionRepository;
  /** Cost-tracking model factory the mining `generateObject` call drives. */
  getModel: GetModel;
  embedder: Embedder;
  /**
   * Also the *source* of the repo's documents: the indexer reads markdown over
   * the Git-data API instead of cloning, so this is the only repo access it has.
   */
  github: GithubPort;
  loadMiningPrompts: LoadMiningPrompts;
  /**
   * Repo store: the repository gate (`handlers/repo-gate.ts` — an index runs
   * only for a repo that is on) and persisting the detected service manifest at
   * the end of a run. Optional: when absent, both are skipped (the index still
   * succeeds) — lets lightweight tests omit it.
   */
  repos?: RepoRepository;
  /** Loads the service-detection system prompt. Detection is skipped if absent. */
  loadServiceDetectionPrompt?: LoadServiceDetectionPrompt;
  /** Flushes buffered LLM/embedding telemetry after this job. */
  flushTelemetry?: () => Promise<void>;
  /** Cap on markdown docs mined per run (keeps LLM cost bounded). */
  maxMarkdownFiles?: number;
  /** Per-job wall-clock budget floor (from `WORKER_JOB_TIMEOUT_MS`); a large mine
   * scales above it via {@link estimateIndexTimeoutMs}. */
  jobTimeoutMs?: number;
  /**
   * Re-queues the index when GitHub's rate limit is spent, for after it resets.
   * Without it a rate limit fails the index like any other error.
   */
  jobs?: Pick<JobQueue, 'enqueue'>;
}

/** A GitHub `HttpError` refusing the request outright: 401, 403 or 404. */
function isGithubAccessError(err: unknown): boolean {
  const status = (err as { status?: unknown } | null)?.status;
  return status === 401 || status === 403 || status === 404;
}

/** Spread over the minute after a reset, so deferred indexes don't all fire at once. */
const RATE_LIMIT_JITTER_S = 60;

/**
 * GitHub requests an index leaves for the installation's reviews: an index
 * that would spend the whole budget starves that hour's reviews.
 */
export const REVIEW_REQUEST_HEADROOM = 300;

/**
 * GitHub requests one index run makes, at most: branch head + tree, one per
 * doc, up to 10 pages of the PR list, and two per mined PR (files, comments).
 */
export function indexRequestEstimate(prs: number, docs: number): number {
  return 2 + docs + 10 + 2 * prs;
}

export function makeIndexRepoHandler(deps: IndexRepoDeps): JobHandler<IndexRepoJob> {
  return async (job) => {
    const data = indexRepoJobSchema.parse(job.data);
    const { orgId, repoId, installationId, fullName, defaultBranch, prMiningLimit } = data;

    // The repository gate: a repo that is off isn't indexed.
    if (deps.repos) {
      const repo = await deps.repos.findById(orgId, repoId);
      if (!repo) return;
      const gate = passRepoGate(repo);
      if (!gate.ok) {
        console.warn(`[worker] index of ${fullName} skipped: repository gate (${gate.why})`);
        const state = await deps.indexState.get(orgId, repoId);
        if (state?.lastIndexedSha) {
          // Refusing a re-index never takes away the index the repo has.
          if (state.status !== 'READY') {
            await deps.indexState.update(orgId, repoId, {
              status: 'READY',
              error: null,
              progress: null,
            });
          }
        } else if (state) {
          // Off, never indexed: "not indexed" again, not stuck pending.
          await deps.indexState.reset(orgId, repoId);
        }
        return;
      }
    }

    // Give the job whichever is larger: the configured budget (15-min default or
    // `WORKER_JOB_TIMEOUT_MS`) or what this many PRs need — so a 1000-PR mine
    // doesn't hit the ceiling, while small mines keep the standard budget.
    const jobTimeoutMs = Math.max(deps.jobTimeoutMs ?? 0, estimateIndexTimeoutMs(prMiningLimit));

    // One trace id per job, shared by every markdown/PR mining call below (up to
    // ~90 calls at MINING_CONCURRENCY=6, all reusing the same markdown-or-PR
    // system prompt). Without it each call hashes to a different OpenRouter
    // sticky-routing endpoint and never sees another call's prompt cache write —
    // same failure mode `@repo/llm`'s `buildLanguageModel` already works around
    // for the reviewer via `session_id`, just never wired up here. Pinning this
    // lets the shared system prompt cache-hit at ~0.1x input price across the run
    // instead of paying full price on every extraction call.
    const attribution = {
      orgId,
      repoId,
      operation: 'mine',
      agent: 'indexer' as const,
      traceId: randomUUID(),
    };

    // Fire-and-forget phase snapshot for the dashboard's live indicator. Cosmetic
    // relative to the index, so it never awaits on the mining hot path and never
    // lets a progress write fail the job. Writes are tracked in `pendingProgress`
    // and drained before the terminal READY, so a late tick can't commit after
    // `progress` is cleared (which would leave a stale READY+progress row).
    const pendingProgress: Promise<void>[] = [];
    // Set when the run ends (READY, PENDING, FAILED). Mining calls can still be
    // in flight then — `mapLimit` doesn't stop its other runners when one
    // rejects — and their ticks must not paint progress over the final state.
    let progressClosed = false;
    const reportPhase = (
      phase: LiveIndexPhase,
      current: number | null = null,
      total: number | null = null,
    ): void => {
      if (progressClosed) return;
      pendingProgress.push(
        deps.indexState.setProgress(orgId, repoId, { phase, current, total }).catch(() => {}),
      );
    };
    const closeProgress = async (): Promise<void> => {
      progressClosed = true;
      await Promise.allSettled(pendingProgress);
    };

    /**
     * Re-queue this index for just after GitHub's rate limit resets, and show
     * the repo as waiting (PENDING), not broken. False when it can't: no queue
     * wired, or it already waited its limit — {@link MAX_INDEX_BUDGET_DEFERRALS}
     * times before starting (`budget`: nothing spent yet, so a backlog may wait
     * long), {@link MAX_INDEX_RATE_LIMIT_DEFERRALS} after hitting the limit
     * mid-run. A queued index for the repo already waiting absorbs this one (the
     * queue's `stately` policy), which is fine: it runs the same index.
     */
    const deferUntil = async (
      resetAt: Date,
      why: string,
      kind: 'budget' | 'rate_limit',
    ): Promise<boolean> => {
      const counter = kind === 'budget' ? 'budgetDeferrals' : 'rateLimitDeferrals';
      const cap = kind === 'budget' ? MAX_INDEX_BUDGET_DEFERRALS : MAX_INDEX_RATE_LIMIT_DEFERRALS;
      const deferrals = data[counter] ?? 0;
      if (!deps.jobs || deferrals >= cap) return false;
      const startAfterSeconds =
        Math.max(0, Math.ceil((resetAt.getTime() - Date.now()) / 1000)) +
        Math.floor(Math.random() * RATE_LIMIT_JITTER_S) +
        1;
      // Sent while this job is still `active`: the stately queue keeps one job
      // per key *per state*, so this `created` one lands — unless an index of
      // the repo is already queued (null), which then runs in its place.
      const deferredId = await deps.jobs.enqueue(
        JOB_NAMES.indexRepo,
        { ...data, [counter]: deferrals + 1 },
        {
          ...INDEX_REPO_RETRY,
          // Keeps its place: an index a review is waiting on stays ahead.
          priority: indexPriority(data.trigger),
          startAfterSeconds,
          expireInSeconds: indexJobExpireSeconds(prMiningLimit),
          singletonKey: indexRepoSingletonKey(repoId),
        },
      );
      await closeProgress();
      await deps.indexState.update(orgId, repoId, {
        status: 'PENDING',
        error: null,
        progress: null,
      });
      console.warn(
        deferredId === null
          ? `[worker] index of ${fullName} ${why}; an index of it is already queued, which takes over`
          : `[worker] index of ${fullName} ${why}; re-queued to start in ${startAfterSeconds}s (${kind} deferral ${deferrals + 1}/${cap})`,
      );
      return true;
    };

    /** Whether the repo was marked DISCONNECTED while this index ran. */
    const disconnectedMeanwhile = async () =>
      (await deps.indexState.get(orgId, repoId).catch(() => null))?.status === 'DISCONNECTED';

    /** Whether the repo is reachable; a failed check counts as reachable (retry as usual). */
    const canReach = () => deps.github.canReachRepo({ installationId, fullName }).catch(() => true);

    try {
      await withJobTimeout({
        label: `index-repo ${fullName}`,
        timeoutMs: jobTimeoutMs,
        onTimeout: async () => {
          // Nothing to clean up — this path holds no clone and no temp dir.
          await closeProgress();
          await deps.indexState
            .update(orgId, repoId, {
              status: 'FAILED',
              error: `index-repo timed out after ${jobTimeoutMs}ms`,
              progress: null,
            })
            .catch(() => {});
        },
        work: async () => {
          await deps.indexState.ensure(orgId, repoId);

          // Spend nothing if the installation's GitHub budget can't cover this
          // run: an index that runs out midway is re-run from the start, mining
          // (and paying the model for) everything again. Best-effort — if the
          // budget can't be read, the run goes ahead.
          let budget: Awaited<ReturnType<GithubPort['getRateLimit']>> | null = null;
          try {
            budget = await deps.github.getRateLimit({ installationId });
          } catch {
            // Unreadable budget: go ahead (the run defers if it hits the limit).
          }
          // Indexes already running in this workspace draw on the same budget:
          // reserve room for them too, or two that each fit alone both run out
          // midway and start over.
          const runningAlongside = await deps.indexState
            .countIndexing(orgId, repoId, STALE_INDEXING_MS)
            .catch(() => 0);
          const needed =
            indexRequestEstimate(
              Math.min(prMiningLimit, MAX_PR_SOURCES),
              deps.maxMarkdownFiles ?? DEFAULT_MAX_MARKDOWN_FILES,
            ) *
              (1 + runningAlongside) +
            REVIEW_REQUEST_HEADROOM;
          if (
            budget &&
            budget.remaining < needed &&
            needed <= budget.limit &&
            budget.resetAt.getTime() > Date.now() &&
            (await deferUntil(
              budget.resetAt,
              `needs ~${needed} GitHub requests, ${budget.remaining} left`,
              'budget',
            ))
          ) {
            return;
          }

          await deps.indexState.update(orgId, repoId, {
            status: 'INDEXING',
            error: null,
            progress: { phase: 'resolving', current: null, total: null },
          });

          try {
            // The head of the default branch: what the mined index reflects, and
            // the tree the documents below are read from. Resolved over the API —
            // the indexer needs no working tree, so it never clones one.
            const headSha = await deps.github.getBranchHead({
              installationId,
              fullName,
              branch: defaultBranch,
            });

            // One source for the whole run: markdown mining and service detection
            // both read from it, and its tree listing is memoized, so the repo is
            // enumerated once no matter how many consumers it grows.
            const repoFiles = githubRepoSource({
              github: deps.github,
              installationId,
              fullName,
              commitSha: headSha,
            });

            const prompts = await deps.loadMiningPrompts();
            const mined: MinedDecision[] = [];

            // (a) Markdown docs in the repo, read over the Git-data API.
            reportPhase('scanning_docs');
            const docs = await collectMarkdown(repoFiles, {
              maxFiles: deps.maxMarkdownFiles ?? DEFAULT_MAX_MARKDOWN_FILES,
            });
            let docsDone = 0;
            reportPhase('mining_docs', 0, docs.length);
            const mdResults = await mapLimit(docs, MINING_CONCURRENCY, async (doc) => {
              const r = await mineWithLogging({
                getModel: deps.getModel,
                systemPrompt: prompts.markdown,
                source: markdownSource(doc),
                provenance: markdownProvenance(doc.path),
                authority: doc.authority,
                attribution,
              });
              reportPhase('mining_docs', ++docsDone, docs.length);
              return r;
            });
            for (const r of mdResults) mined.push(...r);

            // (b) The last `prMiningLimit` merged PRs, hard-capped at MAX_PR_SOURCES.
            const prLimit = Math.min(prMiningLimit, MAX_PR_SOURCES);
            if (prMiningLimit > MAX_PR_SOURCES) {
              console.warn(
                `[worker] prMiningLimit=${prMiningLimit} exceeds MAX_PR_SOURCES=${MAX_PR_SOURCES}; capping (${fullName})`,
              );
            }
            const prsToMine = await deps.github.listRecentMergedPrs({
              installationId,
              fullName,
              limit: prLimit,
            });
            const oldestPrMined = prsToMine.length
              ? Math.min(...prsToMine.map((pr) => pr.number))
              : null;
            let prsDone = 0;
            reportPhase('mining_prs', 0, prsToMine.length);
            const prResults = await mapLimit(prsToMine, MINING_CONCURRENCY, async (summary) => {
              const pr = await deps.github.getMergedPr({
                installationId,
                fullName,
                prNumber: summary.number,
                summary,
              });
              const r = await mineWithLogging({
                getModel: deps.getModel,
                systemPrompt: prompts.pr,
                source: prSource(pr),
                provenance: prProvenance(fullName, pr),
                attribution,
              });
              reportPhase('mining_prs', ++prsDone, prsToMine.length);
              return r;
            });
            for (const r of prResults) mined.push(...r);

            reportPhase('deduping');
            await storeMinedDecisions({
              decisions: deps.decisions,
              embedder: deps.embedder,
              orgId,
              repoId,
              mined,
              attribution,
              getModel: deps.getModel,
              judgePrompt: prompts.judge,
            });

            // Detect the repo's services and persist the manifest the dashboard
            // groups decisions under. Reads through the same `repoFiles` source as
            // the mining above — the tree is already listed, so this costs only
            // the manifest blobs. Best-effort: a detection failure must never fail
            // an otherwise-successful index — the Service view falls back to path
            // grouping when the manifest is empty. Skipped when repos/prompt
            // aren't wired (lightweight tests).
            if (deps.repos && deps.loadServiceDetectionPrompt) {
              try {
                const systemPrompt = await deps.loadServiceDetectionPrompt();
                const services = await detectServices({
                  source: repoFiles,
                  getModel: deps.getModel,
                  systemPrompt,
                  attribution: { ...attribution, operation: 'detect-services' },
                  onError: (err) =>
                    console.warn(`[worker] service detection ${fullName}: ${redactError(err)}`),
                });
                await deps.repos.updateServices(orgId, repoId, services);
              } catch (err) {
                console.warn(`[worker] service detection ${fullName}: ${redactError(err)}`);
              }
            }

            reportPhase('finalizing');
            // Drain every in-flight progress write so none lands after we clear
            // `progress` below (which would leave a stale READY + progress row).
            await closeProgress();
            // Access was removed while this ran (the webhook marked the repo
            // DISCONNECTED and dropped its jobs): leave that standing.
            if (await disconnectedMeanwhile()) return;
            await deps.indexState.update(orgId, repoId, {
              status: 'READY',
              lastIndexedSha: headSha,
              prMiningCursor: oldestPrMined,
              error: null,
              progress: null,
            });
          } catch (err) {
            // GitHub's hourly budget for this installation is spent (other repos
            // indexing, reviews, a retried run). Retrying now can only fail the
            // same way, so wait for the reset instead of failing the index.
            const resetAt = githubRateLimitResetAt(err);
            if (resetAt && (await deferUntil(resetAt, "hit GitHub's rate limit", 'rate_limit')))
              return;
            // GitHub refused the repo (401/403/404, not a rate limit) and it
            // really is out of reach — access removed, or the repo is gone.
            // Retrying can't help: show it disconnected and finish the job.
            if (!resetAt && isGithubAccessError(err) && !(await canReach())) {
              await closeProgress();
              await deps.indexState.update(orgId, repoId, {
                status: 'DISCONNECTED',
                error: 'Tently no longer has access to this repository on GitHub.',
                progress: null,
              });
              // It keeps its repository slot: only removing the repo (or turning
              // it off when it has no index) gives a slot back.
              console.warn(
                `[worker] index of ${fullName}: GitHub access lost — marked disconnected`,
              );
              return;
            }
            await closeProgress();
            // Failing because access was removed mid-run: it's DISCONNECTED
            // already, and retrying can't succeed.
            if (await disconnectedMeanwhile()) return;
            await deps.indexState.update(orgId, repoId, {
              status: 'FAILED',
              // Tagged with its kind: the dashboard turns that into the reason
              // (core's `indexErrorReason`); the message itself is never shown.
              error: indexFailureText(classifyFailure(err).kind, redactError(err)),
              progress: null,
            });
            throw err;
          }
        },
      });
    } finally {
      await deps.flushTelemetry?.().catch(() => undefined);
    }
  };
}
