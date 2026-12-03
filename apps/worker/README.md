# apps/worker

Background job processor. Runs the pg-boss consumer and executes the handlers for the slow,
off-request work: repo indexing, PR review, and decision mining/extraction. This is the
layer that wires Tently's pure parts (`core`, `reviewer`) to the real world (git, the code
graph, Postgres, GitHub, the `@repo/llm` model factory).

## Lifecycle

`main.ts` is the process entrypoint: it calls `startWorker()`, then blocks consuming jobs
until `SIGINT`/`SIGTERM`, on which it stops cleanly. `startWorker()` (`index.ts`) constructs
the `PgBossJobQueue` from `@repo/db`, registers handlers, and starts it as a consumer (the
API constructs the same queue producer-only).

**Shutdown drains.** On `SIGTERM` the worker marks itself not-ready, stops fetching jobs,
and lets the running ones finish (`WorkerHandle.stop` → `PgBossJobQueue.stop({ drainMs })`,
which is pg-boss's graceful-stop timeout). The drain time is the job timeout plus one minute
(`drainMsFor`), so a deploy never cuts short a review that is still within its budget. If
jobs are still running when it runs out, the worker aborts a shutdown signal: an in-flight
review destroys its sandbox, sets its check to "Interrupted, retrying" (still in progress,
not failed) and throws `JobInterruptedError` so pg-boss retries it on the next worker; 30s
later pg-boss fails whatever is left. The worker's `stop_grace_period` in `selfhost/compose.yml` must
exceed drain + 30s, or Docker kills the process mid-drain. A force-kill or power loss runs
no cleanup at all — the sandbox's own timeout is the backstop there.

Producers (the API webhook receiver, the reviewer) enqueue against the `JobQueue` interface
in `@repo/core` — **never** against pg-boss directly. Throwing from a handler triggers
pg-boss's retry policy; the handlers lean on this (see "gates" below).

**Failures reach Sentry explicitly.** pg-boss catches what a handler throws, so Sentry's
crash hooks never see a failed job. `registerJobHandlers` wraps each handler in
`reportJobFailures` (`report-failures.ts`): it reports the error (tags `job`, `org_id`;
extra `jobId`), then rethrows so the retry policy is unchanged. Deliberate retry signals —
`JobInterruptedError` (a deploy stopped the job) — are not reported. Each job runs in its own
Sentry isolation scope, so its events carry only its own log lines. Two failures a job
survives are reported too: a failed mining batch (once per job, `captureErrorOnce`) and a
review that gave up waiting for sandbox capacity. A no-op without `SENTRY_DSN`; see
`packages/observability/README.md` for what is scrubbed before sending.

`startWorker` always registers the demo handlers (they exercise the enqueue→retry path).
It then tries to build the real handler deps from the environment and register the three
real handlers; if that fails because hosted-service config is missing (GitHub App keys,
`DATABASE_URL`), it logs and continues demo-only, so local dev still boots.

## The handlers

Keyed by `JOB_NAMES` from `@repo/core`:

- **`index-repo`** (`indexer.ts`) — runs on install. Sets the repo's index state
  to `INDEXING`, resolves the default branch's head, then **mines** two provenance sources
  into decisions — markdown docs and the last `prMiningLimit` merged PRs — via a single AI
  SDK `generateObject` classification call per source (structured output against a zod
  schema, `getModel('classification')`), dedupes them, embeds them, and stores them via the
  `DecisionRepository`. Before finishing it **detects the repo's services** (`services.ts`):
  `collectRepoStructure` finds the repo's units, `@repo/llm`'s `classifyServices` groups them
  into a semantic `ServiceManifest` (frontend / backend / agent / shared package), and
  `repos.updateServices` persists it — the grouping the dashboard's Service view uses.
  Best-effort: a detection failure never fails the index, and an unconfigured/unhelpful model
  falls back to a structural (per-unit) manifest.

  **GitHub budget.** A run reads the tree (1 request), up to 40 docs (1 each), the PR list,
  and two requests per mined PR (files, comments) — the list's own title/body are passed to
  `getMergedPr`, so the PR itself isn't refetched (`indexRequestEstimate`). The worker's
  GitHub App is `patient` (`@repo/github`): short rate limits are waited out inline, a long
  one fails fast. Then:
  - **Before spending anything**, the run reads the installation's budget (`GET /rate_limit`,
    free). If what's left can't cover the run plus `REVIEW_REQUEST_HEADROOM` (300 requests
    for that hour's reviews), it defers straight away — an index that runs out midway is
    re-run from the start, re-mining (and re-paying for) everything. These waits count in
    `budgetDeferrals`, up to `MAX_INDEX_BUDGET_DEFERRALS` (48, about two days): they spend
    nothing, so an org's backlog drains at what its budget allows instead of failing.
  - If a request still hits the limit midway (a doc read included — it rethrows rather than
    finishing READY with docs missing), the index **re-queues itself for just after the
    reset** (plus up to a minute of jitter) with `rateLimitDeferrals + 1`, and sets the repo
    back to `PENDING`, not `FAILED`. Progress ticks are closed and drained first, so a
    still-running mining call can't paint progress over the waiting row. After
    `MAX_INDEX_RATE_LIMIT_DEFERRALS` (6) waits it fails like any other error.
  - The `index-repo` queue is `stately` (`@repo/db`), so a reindex clicked while one waits,
    or two producers enqueueing the same repo, collapse into one job.

  **Priority and concurrency.** An index a review or mention is waiting on
  (`trigger: 'on_demand'`, see `review-pr` below) runs at `INDEX_PRIORITY.onDemand`, ahead of
  background indexes; a deduped on-demand enqueue raises the repo's queued background index
  instead, and makes it due now. Deferrals keep the priority. `INDEX_CONCURRENCY` (default 2,
  max 4) indexes run at once, so one workspace's long index or backlog doesn't hold the only
  slot while another workspace's first index waits.

  The budget check reserves room for the workspace's other indexes running at the same time
  (`IndexStateRepository.countIndexing`, fresh INDEXING rows): two that each fit alone would
  both run out midway and start over.

  **Lost access.** A GitHub 401/403/404 that isn't a rate limit is checked with
  `GithubPort.canReachRepo`: a repo the installation can no longer reach (access removed, repo
  deleted) is marked `DISCONNECTED` and the job finishes without retrying; a reachable one
  fails as usual. A repo marked `DISCONNECTED` while its index ran (access removed on GitHub)
  stays so: the index writes neither READY nor FAILED over it. An INDEXING row with no
  progress for over an hour (`STALE_INDEXING_MS`) is a dead index, and a review or mention
  queues a new one.

  A **unit** is either a package manifest — `package.json`, `go.mod`, `Cargo.toml`,
  `pyproject.toml`, `pom.xml`, `*.csproj`, `composer.json`, `Gemfile` — or a *bulk directory*:
  a top-level directory holding ≥25 files that declares no manifest at all. That second pass
  is what makes detection work outside the JS world. A `package.json`-only sweep of a Go
  monorepo (Grafana) found 25 npm packages and none of the 21 `apps/*` modules, `pkg/` or
  `public/`, so every decision scoped to the actual system fell through the manifest matcher
  into "Repo-wide" — one useless group of 39. Dependency-derived role signals cover npm and
  Go; the other ecosystems contribute their name and `lang` tag only.
  Finishes by setting `READY` with the indexed SHA and a PR-mining cursor. Any failure flips
  the state to `FAILED` and rethrows so pg-boss retries.

  **It does not clone, and it does not build a code graph.** The repo is read over the
  GitHub Git-data API through a single `RepoFileSource` (`githubRepoSource`): one recursive
  tree request enumerates every path, each consumer's path-only filter discards the
  majority, and only the survivors are fetched as blobs. Both consumers — markdown mining
  and service detection — share that one instance, and its listing is memoized, so the repo
  is enumerated once per index however many readers it grows. A whole-repo clone is replaced
  by ~1 + *n* requests, where *n* is the number of files actually read. Neither the clone nor
  the graph earned its cost here: mining reads markdown and manifests, nothing else, and the
  graph built at index time was indexed against a temp clone deleted moments later, while
  the engine keys its index to that path and `review-pr` rebuilds its own graph per review
  regardless. Cloning (`checkout.ts`) and the code graph
  (`codegraph.ts`) are unchanged and still used by the **review** path.

  **Two gates decide what reaches the store**, both measured against
  an internal labelled set of mined decisions:

  - **Source authority.** `collectMarkdown` does *not* walk every `*.md`. It classifies
    each path via `classifySourceAuthority` (`@repo/core`) into `CANONICAL` (`CLAUDE.md`,
    `CONTRIBUTING.md`, `.cursorrules`, `docs/adr/**`), `SUPPORTING` (general `docs/**`), or
    `EXCLUDED`, and mines only the first two — canonical first, so a `maxFiles` cap trims
    prose rather than the rulebook. Changelogs, `examples/**`, agent skill files, and
    in-flight `*-plan.md`/`*-audit.md`/`*-progress.md` docs are skipped outright: they
    describe what the software *does*, and a miner converts that into rules that break
    nothing and can't be checked against a diff. A **README is section-scoped**
    (`isSectionScopedSource` + `extractDecisionSections`): only its `## Rules`,
    `## Conventions`, `## Principles` (etc.) sections are read, because mining one whole
    was measured as noise while excluding it outright lost real rules — this repo's
    `packages/core/README.md` states "No imports of `pg`, `openai`, `fs`" under `## Rules`
    and nowhere else. A README with no such section yields nothing and costs no call. Machine-generated regions
    (`<!-- tool:start -->…<!-- tool:end -->`) are stripped first, and a document left empty
    by that strip is dropped — an injected-boilerplate `CLAUDE.md` has no decisions in it,
    however authoritative its filename.
  - **Auto-accept.** A candidate becomes an enforced `MINED`/`ACTIVE` decision only when it
    comes from a `CANONICAL` source **and** scores at or above `AUTO_ACCEPT_CONFIDENCE`
    (0.8) — `resolveMinedTier` in `@repo/core`. Everything else stays `PROPOSED` for human
    curation regardless of score, because confidence is self-reported by the same model call
    that proposed the decision and clusters high.

  Each candidate also carries an **`enforcement`** class — `BLOCKING` (violating it breaks
  something) or `ADVISORY` (the code is just worse), defaulting to `ADVISORY` when the model
  is unsure. It caps the severity of any review finding citing that decision
  (`clampSeverityForEnforcement`), so a "files under 300 lines" rule met by a 305-line file
  cannot surface as a HIGH finding.

- **The repository gate** (`handlers/repo-gate.ts`, `passRepoGate`) — every job that works on a
  repo passes it first: the repo is **on**. Off: `review-pr` ends its check neutral ("Tently is
  off for this repository"); `mention` answers an off repo before classifying it (no model
  spend); `extract-decisions` mines nothing; the indexer never takes away an index a repo has
  (a refused re-index puts it back to READY) and puts a never-indexed one back to "not
  indexed". There is no limit on how many repos a workspace indexes.

- **`review-pr`** (`handlers/review-pr.ts`) — the PR review gate. **Gates** first on the repo
  still existing (a repo disconnected after enqueue completes cleanly without retrying —
  every write would fail on FK, so retries only waste clone + LLM spend), then on the
  repository gate (above) — before any index is asked for — then on the repo having a
  **usable index** (`hasUsableIndex`: READY, or indexed before and being re-indexed —
  a re-index never holds reviews up). A repo without one — a mention-only repo's first
  `@tently review`, a repo never indexed — is **indexed on demand**
  (`handlers/index-on-demand.ts`, ahead of background indexes) and the review **waits**: the
  check says "Indexing this repository first" (once — not every look, which would spend the
  GitHub budget the index waits for), and the job re-queues itself every ~minute with
  `indexWaitSince`, so waiting spends none of its retries. It gives up with a neutral check after `INDEX_WAIT_LIMIT_MS` (45 min) or when the index fails
  after it asked; an index that failed within `FAILED_INDEX_COOLDOWN_MS` (1h) isn't re-run (a
  repeating failure would re-mine on every push); a `DISCONNECTED` repo gets a neutral "can't
  reach this repository" check at once. Once past the gates
  it stamps a 👀 reaction on the PR (`GithubPort.addPrReaction`, best-effort — never fails the
  review) as a "review underway" signal alongside the in-progress Check Run, then opens a
  **review workspace** — checks out the head commit and indexes the code graph, locally or in
  an E2B sandbox (see [Review sandbox](#review-sandbox-review_sandbox)) — and fetches the PR
  diff. Which `@repo/reviewer`
  implementation runs next is picked by `REVIEWER_MODE` (`resolveReviewerMode`, default
  `'orchestrated'`): `'loop'` runs the original single `generateText` pass on the `judge` tier
  (no triage gate, no separate verification pass) directly over the raw diff; `'orchestrated'`
  (default) first builds the deterministic `ReviewPreamble` (`buildReviewPreamble`) then runs
  `runOrchestratedReview` (plan → investigate → synthesize → evidence gate → verify — see
  `@repo/reviewer`'s README for the full flow). Both paths run over the same injected adapters
  (`getModel`, the workspace's code graph and `WorkspaceReader`, and the org/repo-scoped
  decision store for opt-in drift)
  and post through the same path: persists each finding via the `FindingRepository` — stamping
  the PR `author` + `title` (read, with the description reviewer-2 gets as the author's stated
  intent, from the single PR-object fetch `getPrDiff` already makes, no extra API call) for the
  dashboard — posts it as a PR review comment, and wraps the whole run in a GitHub Check Run
  whose conclusion reflects the outcome, honoring the repo's `reviewCheckMode` (`conclusionFor`):
  a clean PR is `success`; in `advisory` mode (the default) findings conclude `neutral` and
  never block; in `blocking` mode a HIGH/CRITICAL finding concludes `action_required` (gating a
  required check). A review that errors concludes `failure` with copy for what went wrong
  (`failure-copy.ts`, by `classifyFailure` kind) and the job id as a support reference — never
  the raw error, which stays in `review_runs.error`, logs and Sentry. A
  failure retrying can't fix — too large ("skipped": `neutral` in advisory mode, but
  `action_required` in blocking mode, since GitHub passes a required check on `neutral`), the
  workspace's own OpenRouter key failing, or a moderation refusal — finishes without throwing,
  so it doesn't retry. The copy never promises a
  retry (the handler can't tell its last attempt). The Check Run is customer-facing: it carries the
  verdict, the findings and the duration — never model usage or spend, which stay internal
  (the `review: cost` log line and Langfuse).

- **`extract-decisions`** (`handlers/extract-decisions.ts`) — the learning loop. On a PR
  merge, mines the ratified decisions the PR encodes (title/description/review
  discussion/diff summary) and stores them anchored to the merge commit — auto-accepting
  high-confidence ones as `MINED` and leaving the rest `PROPOSED` (see `index-repo` above).
  A focused reuse of the mining engine exported from `indexer.ts` — no checkout or code graph
  needed. Gates on repo
  existence like `review-pr` (a disconnected repo completes without mining — each retry
  would re-run paid LLM calls only to fail on the FK), and on the repo having an index: a
  never-indexed repo (a mention-only repo nobody has mentioned) is skipped — its first index
  mines its recent merged PRs anyway.

- **`mention`** (`handlers/mention.ts`) — the worker side of the `@tently …` conversational
  trigger. The API enqueues this for any authorized mention (having already checked write
  access and resolved the PR head). The handler **classifies** the comment text into
  `review` / `answer` / `ignore` (`classifyMention`, one cheap `classification`-tier call),
  then dispatches: `review` → `purgeForPr`, open the check run, and enqueue a `review-pr` job
  for the resolved head carrying that `checkRunId` — so every attempt of the review updates
  one check instead of opening its own (reusing the whole pipeline, bypassing the
  trigger/branch gates; a leading "review" verb is stripped so only real steering rides along
  as the review `instruction`); `answer` → run the
  responder (`respondToMention`) over the PR's prior findings + decision store — **no
  checkout** — and post the prose reply via `GithubPort.postPrComment`; `ignore` → no-op. An
  answer on a repo with no usable index indexes it on demand, replies once that it's indexing,
  and re-queues the mention with `intent: 'answer'` (not classified again) until the index is
  ready — the same wait, limit and failure cooldown as `review-pr`; it replies, too, when the
  repo can't be indexed at all. A `review` request closes the checks of the queued reviews it
  replaces (`purgeForPr` returns them), so a review that was waiting for the index doesn't stay
  "in progress" on the PR. If a
  model call fails in a way no retry fixes — the workspace's own key, a moderation refusal —
  it posts one reply saying so (`mentionFailureReply`) instead of leaving only the 👀 and
  retrying; a provider outage still fails the job, so pg-boss's retries can still answer. It
  is the one handler that both consumes and **produces** jobs, so `registerJobHandlers` hands
  it the pg-boss queue as a `JobQueue` producer (`review-pr` gets it too, to wait for
  sandbox capacity — see [Review sandbox](#review-sandbox-review_sandbox)).

Every source-touching handler honors **ephemeral source only** (CLAUDE.md §6): it clones
with a short-lived installation token into an `mkdtemp` dir (or a disposable sandbox) and
`cleanup()`s it in a `finally`. Nothing is persisted but decisions, embeddings, and metadata.

## Review sandbox (`REVIEW_SANDBOX`)

`review-pr` never touches a checkout directly: it asks an `OpenReviewWorkspace`
(`review-workspace.ts`) for a `ReviewWorkspace` — `{ headSha, mergeBase, codeGraph,
workspace, cleanup }` — so every reviewer mode runs unchanged on either backend.

- **`local`** (default; dev, tests, `bench`) — `localReviewWorkspace`: `createPrCheckout`
  into the worker's temp dir, the code graph built in process, an `FsWorkspaceReader` over it.
- **`e2b`** — `e2bReviewWorkspace` (`sandbox/e2b-workspace.ts`): the clone and the graph run
  inside a disposable E2B microVM, so untrusted repo content (and the native tree-sitter
  parser that reads it) never shares a process with the DB, LLM and GitHub App secrets.
  Per review it:
  1. mints a token scoped to **one repo, `contents: read`** (`GitHubApp.getRepoReadToken`);
  2. creates the sandbox from the `tently-review` template with **egress locked to
     `github.com`**, and the token set as an `Authorization` header **on E2B's egress proxy**
     (`network.rules`) — it is never an env var, file or argv inside the VM;
  3. runs the same blobless clone + merge-base steps as `createPrCheckout`, then the size cap
     (measured after checkout, when the blobs actually exist);
  4. uploads the bundled review server (`dist/sandbox-server.mjs`) and starts it. The server
     (`sandbox/rpc-server.ts` + `server-main.ts`) wraps the **same** `SdkCodeGraph` and
     `FsWorkspaceReader` the local backend uses, so graph answers cannot drift between
     backends. Its URL is private (`allowPublicTraffic: false` → E2B demands the traffic
     token) and it also checks a per-sandbox bearer secret;
  5. indexes, and hands back `RemoteCodeGraph` / `RemoteWorkspaceReader` (`sandbox/remote.ts`)
     — the `@repo/core` ports over HTTPS, every result validated against `sandbox/protocol.ts`.

  Reading a file as it was at the merge-base (`readFileAt`, behind reviewer-2's "before this
  PR" reads) works on the blobless clone: whether the file existed comes from the trees, which
  are local, and the old blob is fetched on demand through the same proxy (30 s cap). A fetch
  that fails is an error the reviewer sees as "could not read", never as "the file was new".

  `cleanup` kills the sandbox; its own timeout (job timeout + 1 min, capped at the plan's 1 h)
  reaps it if the worker dies first. `REVIEW_SANDBOX=e2b` without `E2B_API_KEY` fails the
  boot rather than silently falling back to `local`.

- **Concurrency.** On `e2b` the worker runs **20 reviews at once** (`REVIEW_CONCURRENCY`
  overrides; `local` stays at 1, since there the clone and graph run in-process). pg-boss v10
  has no concurrency option, so the review queue gets 20 pollers (`register(..., {
  concurrency })`). A review is one sandbox and only light work in the worker (model calls,
  a query embedding, a few DB reads), so the ceiling is E2B's concurrent-sandbox limit — 20
  on our plan. Production runs one worker container, but during a deploy the old worker
  drains while the new one already takes jobs, so the two can briefly want more sandboxes
  than the plan allows.

- **Waiting for capacity.** E2B refuses a create over the limit (429) or with no room to
  place it (503) instead of queuing it. `e2b-workspace.ts` turns both into
  `SandboxBusyError` (declared in `review-workspace.ts` — the handler never imports the E2B
  SDK). The `review-pr` handler does not wait while holding one of the 20 slots: it puts the
  same job (same `checkRunId`, plus `capacityWaitSince`) back on the queue with a ~30–45s
  delay, sets the check to "Waiting for review capacity", and returns without throwing, so
  no pg-boss retry is spent. After 30 minutes of waiting (`CAPACITY_WAIT_LIMIT_MS`) it fails
  the check with a clear message and stops.

The templates (`sandbox/template.ts`) hold only toolchain — Node 22, git, and the CodeGraph
native bundle plus TypeScript 7 (`typescript-7`, for the engine's secondary reference
resolver; its native compiler comes from a platform package npm installs), both pinned to
`@repo/codegraph`'s exact versions and kept out of the per-review server bundle. The server is uploaded per review,
so a worker deploy never needs a template rebuild; rebuild only when CodeGraph or the
toolchain changes (`pnpm --filter @repo/worker e2b:template`).

Measured on a replay of a vitejs/vite PR (`e2b:smoke --compare`): workspace ready in ~15–21 s on E2B
vs ~10 s locally (sandbox create + clone ~8 s, server start + index ~7 s), ~0.4 s per graph
query round trip, and **identical** head/merge-base, changed symbols, impact callers, reads
and grep hits to the local backend.

**Sandbox size tiers.** E2B fixes CPU/RAM per *template* at build time, so the same definition
is built once per tier (`SANDBOX_TIERS` in `sandbox/template.ts`) and each review picks one
from the repo's tracked-file count at the base branch (`createRepoFileCounter` — one recursive
Git Trees call; file count, not GitHub's history-inclusive `size`, is what memory tracks):

| template | size | chosen for |
| --- | --- | --- |
| `tently-review` | 1 vCPU / 2 GB | ≤ 12k files, or count unavailable |
| `tently-review-large` | 2 vCPU / 4 GB | ≤ 30k files |
| `tently-review-xl` | 4 vCPU / 8 GB (E2B's per-sandbox max) | larger, or a truncated tree listing |

Calibration (1 vCPU / 2 GB vs 2 vCPU / 4 GB on the same PR): indexing is effectively
single-threaded, so the second vCPU bought only ~5–8%; the server's peak memory is ~90 MB +
~80 MB per 1k files — every tier keeps ≥ 40% headroom at its ceiling.

| repo | files | ready (1/2 vs 2/4) | server peak RSS | VM memory used |
| --- | --- | --- | --- | --- |
| vitejs/vite (fork) | 1.8k | 15.8 s vs 14.9 s | 227 MB | 356 MB of 2 GB |
| Unleash/unleash (fork) | 5.1k (246 MB) | 31.6 s vs 29.1 s | 487 MB | 576 MB of 2 GB |

**Out-of-memory step-up.** If the review server dies *while indexing* (a server that is gone
after a failed `index` was killed under it — the OOM signature), the sandbox is killed and the
review retried **once** on the next tier (`SandboxCapacityError`). This happens inside the
backend, before `openWorkspace` returns, so **GitHub never hears about the first attempt** —
the Check Run fails only if the larger tier fails too. An error the live server *reported*
(e.g. a parse failure) is not a sizing problem and is not retried on a bigger box.

Every review logs `template`, `files` and `peakRssMb` (the server plus its child processes,
summed) on `review: e2b workspace ready`, the lifetime peak again on `review: e2b workspace
done` (it includes the TypeScript 7 compiler, started on the first caller query — ~1.1 GB
summed on a 5.1k-file repo, ~0.3 GB on vite's 1.8k), and a `warn`
on a step-up — the data to re-tune the tier ceilings from.

## Resource / cost guards

A hostile or merely enormous repo must not run up unbounded compute or LLM spend. The
guards are layered and every truncation/skip is **logged, never silent**:

- **Usage ledger** (`review-pr`, `deps.usage` = `PgUsageRepository`): every review attempt
  is recorded on `review_runs` with its spend from `deps.traceUsage` (`completed` / `failed` /
  `interrupted`); a sandbox-busy re-queue drops its trace's spend and records nothing. There
  is no PR allowance: reviews never pause for a limit. A mention's classify + answer calls
  share one trace; it is taken when the mention ends and logged as `mention: cost` (not a
  review, so no `review_runs` row — Langfuse holds the per-call detail). The cost is all-in:
  model spend from the trace and review sandbox time (the E2B workspace reports each
  sandbox's lifetime and tier on kill via `onSandboxStopped` — an out-of-memory tier that was
  replaced counts too — priced by core's `sandboxCostUsd`). The completed run is recorded
  after cleanup so the sandbox's full lifetime is in it. Recording is best-effort — a ledger
  outage never fails or re-runs a posted review. Old jobs without the optional `requestedAt`
  fall back to the start time for time-to-review.
- **Per-job wall-clock timeout** (`job-timeout.ts`): `withJobTimeout` races a handler's work
  against a deadline; on timeout it aborts the work's `AbortSignal`, deletes the ephemeral
  clone (review-pr — index-repo holds none), marks the index state `FAILED` (index-repo),
  and throws `JobTimeoutError` so pg-boss retries. JavaScript can't cancel the abandoned
  work, so `review-pr` wraps every model it uses with `@repo/llm`'s `withAbortSignal` (its
  calls abort with the job) and checks the signal before posting; with `settleMs` the
  rejection waits (5 s at most) for that work to stop, so the failed attempt's `review_runs`
  row carries every finished call's spend (a call aborted mid-request reports no usage,
  though OpenRouter may still bill its partial tokens). When the stopped work fails,
  the rejection is the deadline's `JobTimeoutError` / `JobInterruptedError`, even if the
  work's own error (one the abort or cleanup caused) came first. Work that succeeds inside
  the window keeps its result — it already finished (a review posted and recorded itself),
  so failing it would only re-run it. Applied to the heavy `index-repo` and
  `review-pr` handlers. Default 15 min, overridable via `WORKER_JOB_TIMEOUT_MS` (read in
  `deps.ts`). `index-repo` additionally scales its budget up by the mine size
  (`estimateIndexTimeoutMs`) so a large `prMiningLimit` (up to 1000 PRs) gets the wall-clock
  it needs.
- **Clone timeout + size cap** (`checkout.ts`, **review path only**): an overall wall-clock
  budget across all git steps (`DEFAULT_CHECKOUT_TIMEOUT_MS`, 5 min) plus a post-fetch
  on-disk size cap (`DEFAULT_MAX_CHECKOUT_BYTES`, ~2 GiB) that aborts before handing a giant
  tree to the graph. The indexer no longer clones, so none of this applies to it; its
  equivalent bound is GitHub's own truncation of a recursive tree listing, which
  `githubMarkdownSource` logs and mines through.
- **Mining caps**: markdown files per run (`DEFAULT_MAX_MARKDOWN_FILES`, 40) and merged PRs
  (`MAX_PR_SOURCES`, 1000 — the `prMiningLimit` payload ceiling; the per-repo count is
  user-chosen, default 100); per-source char cap with a truncation marker (`MAX_DOC_CHARS`,
  `MINE_MAX_SOURCE_CHARS`, `TRUNCATION_MARKER`); `maxTokens` on every extraction call
  (`MINE_MAX_TOKENS`); and a ceiling on candidate decisions persisted per run
  (`MINE_MAX_CANDIDATES_PER_RUN`, 200). The source-authority filter above is also a cost
  guard, and the cheapest one: an excluded path costs neither a file read nor an extraction
  call.
- **Deterministic extraction**: the `classification` tier pins `temperature: 0`
  (`LLM_TEMPERATURE_CLASSIFICATION` in `@repo/llm`). Mining fills a fixed schema — sampling
  diversity only makes the same document yield different decisions run to run, which lets
  marginal candidates cross the auto-accept threshold on luck and makes the mining benchmark
  unreproducible.

## Design: injected deps, testable handlers

Each handler is written as **orchestration over injected ports** — a `deps` object of
interfaces and small functions — behind a factory (`make<Name>Handler(deps)`). The real
adapters are assembled once in `buildHandlerDeps(env)` (`deps.ts`): the GitHub App +
token-based `checkout` (`checkout.ts`), the `getModel` factory + embedder from `@repo/llm`
(which degrade to no-ops without a key; with `LLM_KEY_ENCRYPTION_KEY` set the factory also
gets a bring-your-own-key resolver over `org_llm_keys`, so every call attributed to an
`orgId` bills that workspace's own OpenRouter key when it has one), the Postgres repositories
from `@repo/db`, and the `createCodeGraph` factory (`codegraph.ts`). The narrow GitHub surface the handlers use —
PR reads plus Check Run / comment writes — sits behind one `GithubPort` (`github/port.ts`).

Because everything is injected, the unit tests drive each handler end-to-end with **fakes**
— no real git, code graph, DB, or network. In particular `checkout` is injected, so a test
hands the handler a pre-populated temp dir instead of cloning. This is the same seam that
lets `bench` replay the production reviewer against fixtures.

Prompts live in files (CLAUDE.md §5) and are loaded by the worker (which, unlike `core`/
`reviewer`, is allowed I/O): the review prompts from `@repo/reviewer`'s `prompts/`
(`review-system.md` for `'loop'` mode; `plan-system.md`/`investigate-system.md`/
`synthesize-system.md`/`verify-system.md` for `'orchestrated'` mode — `loadReviewPrompts`
loads all five unconditionally), and the **mining** prompts (`mine-markdown.md`, `mine-pr.md`,
`mine-judge.md`) from `@repo/llm` (`loadMiningPrompts`, re-exported from `prompts.ts`). The
mining prompts moved into `@repo/llm` so the worker's repo miner, the API's doc-import route,
and the bench all run the *same* prompt — no copies. The loaders are injected too, so tests
pass static strings.

`preparePrompt` (also in `@repo/llm`) strips two things from every prompt file before it
becomes a system prompt: the leading `<!-- … -->` file-doc header, and any trailing
`## Changelog` section. Both are for a human reading the `.md` in review, and both were being
shipped to the model on every call — a changelog is worse than dead weight, since it narrates
*rejected* instructions the model cannot distinguish from live ones. The mining prompts'
version history lives in `@repo/llm`'s `prompts/CHANGELOG.md`; the strip is the backstop
against it creeping back inline.

Both mining prompts are deliberately kept **above ~4,096 tokens**, guarded by a test.
Anthropic will not cache a prompt prefix shorter than that on Haiku, and the cache
breakpoint sits on the system message — so a prompt under the floor is re-sent at full price
on every extraction call (measured: `cached: 0` on all 17 calls of one index run, ~49% of
its input tokens). Crossing the floor makes a *longer*, more detailed prompt cheaper per run
than a short one, which is why the precision material was added rather than trimmed.

## Layout

- `indexer.ts` — the `index-repo` handler **and** its mining engine in one file: source
  shaping (document collection, PR/provenance), the `generateObject` extraction call, dedupe
  → embed → store. Documents come from a `MarkdownSource` (`list` paths / `read` one), whose
  production implementation `githubMarkdownSource` is backed by the Git-data API — so
  `collectMarkdown` holds the measured source-selection rules and knows nothing about
  transport, and its tests run against an in-memory map. The extraction itself lives in
  `@repo/llm` (`extractDecisions`, so the API's doc-import path runs the same call); the
  schemas/caps in `@repo/core` (`decision/mining.ts`) and the dedupe rule too
  (`decision/dedupe.ts` — `dedupeByTitle`, `findNearDuplicate`, `SEMANTIC_DEDUP_THRESHOLD`),
  so the dashboard's create paths call a rule "already stored" on exactly the same terms. `indexer.ts` re-exports
  `extractDecisions`/`MinedDecision`/`truncateWithMarker` and wraps the call in
  `mineWithLogging` (worker-side redacted logging). Its
  `mineWithLogging`/`storeMinedDecisions` are reused by `extract-decisions`.
- `handlers/` — `review-pr.ts`, `extract-decisions.ts`, plus `demo.ts` (the enqueue→retry
  template).
- `deps.ts` — `buildHandlerDeps()` (composition root) + `registerJobHandlers()`.
- `links.ts` — `?ws=<orgId>` on every dashboard link Tently posts.
- `review-workspace.ts` — the `ReviewWorkspace` seam `review-pr` runs on, the `local`
  backend, and `resolveReviewSandbox` (`REVIEW_SANDBOX`).
- `sandbox/` — the `e2b` backend: `e2b-workspace.ts` (sandbox lifecycle, clone, tier
  step-up), `template.ts` (the E2B template + size tiers), `repo-files.ts` (the file count
  that picks a tier), `protocol.ts` (RPC contract), `rpc-server.ts` +
  `server-main.ts` (the in-sandbox server, bundled by `scripts/build-sandbox-server.mjs`),
  `remote.ts` (the worker-side `CodeGraph` / `WorkspaceReader` proxies).
- `checkout.ts` — token-based ephemeral clone helpers, with clone timeout + size cap.
  `PrCheckout` (base + head, merge-base resolution) backs `review-pr`; `Checkout` (plain
  default-branch clone) has no caller since the indexer stopped cloning.
- `failure-copy.ts` — what a customer is told when a job fails: Check Run output per
  `classifyFailure` kind (`reviewFailureOutput`, with the job id as a support reference) and
  the `@tently` reply for a key/moderation failure (`mentionFailureReply`). Never the raw
  error — it names our providers and internals, and an AI SDK parse error quotes model
  output, which quotes the customer's code.
- `redact.ts` — `redactSecrets` (tokens, keys), and `describeFailure` / `redactError`, which
  also drop the model output an AI SDK error quotes (`withoutModelPayload`) — it quotes
  customer code, which never lands in `review_runs.error` or logs.
- `report-failures.ts` — `reportJobFailures`: reports a handler's failures to Sentry, then rethrows.
- `job-timeout.ts` — `withJobTimeout` per-job wall-clock guard (`JobTimeoutError`, env override).
- `codegraph.ts` — `CreateCodeGraph` factory over `@repo/codegraph`'s `SdkCodeGraph`. Used by
  `review-pr` only; the indexer builds no graph.
- `github/port.ts` — the `GithubPort` (reads + reporting) over `@repo/github`. `getBranchHead`
  / `listTree` / `readBlob` are the Git-data reads the indexer uses in place of a clone.
- `prompts.ts` — the review-prompt loader; re-exports `@repo/llm`'s shared mining loaders.
- `workspace/fs-workspace-reader.ts` — `WorkspaceReader` over the checkout, for the reviewer.
- `index.ts` / `main.ts` — `startWorker()` and process lifecycle.

## Dev / test

Needs Postgres (pg-boss is Postgres-backed, shares `DATABASE_URL`).

```
docker compose up -d
pnpm --filter @repo/worker dev
pnpm --filter @repo/worker test              # unit — pure, fakes only, no services
pnpm --filter @repo/worker test:integration  # gated: real Postgres (pg-boss) + real git
pnpm --filter @repo/worker e2b:template      # (re)build the E2B templates, one per size tier
                                             # (E2B_TEMPLATE_TIER=-large for one) — needs E2B_API_KEY
pnpm --filter @repo/worker e2b:smoke acme/repo 12 --compare
                                             # live, READ-ONLY: clone + index + query a real
                                             # PR in E2B, diff against the local backend
```

`build` (and `dev`) also bundle the in-sandbox server into `dist/sandbox-server.mjs`; the
`e2b` backend refuses to start without it. `dev` bundles once at startup — restart it after
changing anything under `src/sandbox/`.

Unit tests are colocated (`src/**/*.test.ts`) and use fakes for every port. Gated
integration tests live under `test/` (`job-queue.test.ts` for pg-boss, `checkout.integration.test.ts`
for the real git checkout against a local bare repo).
