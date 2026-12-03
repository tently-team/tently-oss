# @repo/llm

The one place model + embedding traffic is built. **Every LLM call in the product goes
through here**, so model selection, cost attribution, and telemetry live in exactly one
place. Nothing else calls a provider SDK directly.

## Layout

```
src/
  index.ts        public barrel (the only surface other packages import)
  config.ts       LlmConfig + resolution (env → llm.config.json → default)
  config-file.ts  llm.config.json loading, zod validation, secret guard
  factory.ts      buildLlmRouter + buildEmbedder — the composition root
  model.ts        OpenRouter provider + buildLanguageModel + cost middleware + noop model
  embeddings.ts   LocalEmbedder (Transformers.js, default) + OpenRouterEmbedder + NoopEmbedder
  org-key.ts      BYOK: cachedOrgKeyResolver (per-org TTL cache) + lazyLanguageModel
  cost.ts         CostSink family + LlmTraceEvent
```

## How it works

The provider is the **Vercel AI SDK** (`ai`) reaching OpenRouter through
`@openrouter/ai-sdk-provider` (`anthropic/*` slugs). `model.ts` is the single place model
traffic is built: `buildLanguageModel()` resolves a tier to a slug, builds the OpenRouter
model (with `usage: { include: true }` and, for `anthropic/*` when `LLM_PROMPT_CACHE` is on,
prompt caching), and wraps it with a `wrapLanguageModel` **cost-tracking middleware**. The
middleware records one attributed `LlmTraceEvent` per generate call — so cost/telemetry is a
property of the model, and every caller records identically without knowing about sinks.

**Prompt caching** uses two explicit `cache_control` breakpoints, set by the middleware on
the resolved prompt:

- **The system message.** A content-addressed entry that independent calls with the same
  system prompt share.
- **The last part of the last message.** Each step of a tool loop then reads the previous
  step's whole conversation from cache and writes only its new tail.

The breakpoint goes on the last *part*, not the whole message: a message-level marker would
be copied to every parallel tool result and could exceed Anthropic's limit of 4 breakpoints.
The provider-level automatic `cache_control` flag is still sent. On its own it did not move
forward on the route our traffic takes (OpenRouter → Amazon Bedrock). Each step cached only
the system prompt, so a long review paid full price for its growing history on every step.

`buildLlmRouter()` returns `{ getModel, metrics, configured, platformConfigured, flush }`:

- `getModel(tier, attribution)` — a cost-tracking AI SDK `LanguageModel`. Callers drive it
  with the AI SDK directly: `generateText` for the reviewer's agent loop, `generateObject`
  for the indexer's structured decision mining. There is no separate single-shot router
  seam — one factory, one model type.
- Without `OPENROUTER_API_KEY` → `getModel` returns a no-op model: empty completions at zero
  cost, never throws, so the app boots in local dev / CI (an agent loop over it terminates
  on the first, empty turn).
- **Bring your own key.** Pass `resolveOrgApiKey: (orgId) => Promise<string | null>` (the
  worker/api build it with `@repo/core`'s `createOrgApiKeyResolver` over the db repository +
  cipher). Then `getModel(tier, { orgId, … })` returns a *lazy* spec-v4 model: on each
  `doGenerate`/`doStream` it resolves the org's key (cached per org for 60s, concurrent
  lookups deduped, failures not cached and propagated) and delegates to a model built on a
  provider for that key — else the platform provider, else the no-op model. Calls without an
  `orgId` always use the platform key. So `configured` is true when the platform key is set
  **or** a resolver is given (BYOK orgs work without a platform key); `platformConfigured`
  reports the platform key alone. Every trace event carries `keySource: 'org' | 'platform'`
  (Langfuse tag `key:org`/`key:platform`) so customer-billed traffic is separable.

`extractDecisions` (`mining.ts`) is the shared decision-extraction call: one `generateObject`
over a chunk of source text (fenced with `@repo/core`'s `wrapUntrusted`, validated against
`minedResultSchema`) → validated `MinedDecision[]`. It never throws — a bad batch reports via
`onError` and returns `[]`. Both the worker's miner and the API's doc-import route run it, so
extraction behaviour is identical across them.

`classifyServices` (`services.ts`) is the shared **service-detection** call: one
`generateObject` over a repo's structure listing (the units, their ecosystem, size and
dependency signals the worker collects, fenced with `wrapUntrusted`, validated against
`serviceDetectionResultSchema`)
→ a normalized `ServiceManifest` (slugged keys, de-duped, empty/label-less entries dropped). Like
`extractDecisions` it never throws — a bad/empty response (or a no-op model) returns `[]`, and the
worker falls back to a structural manifest. The dashboard groups decisions under these services.
Labels are deliberately **the repo's own names** — `apps/api` is "API", not "Backend API" —
because the Service view is how someone finds the part of the repo they work in, and a renamed
slice is harder to recognize than the directory it came from. What a service *does* belongs in
`description`. The prompt reads the polyglot listing the worker builds — a `lang` tag per unit,
manifest-less bulk directories with a file count, `contains` markers on filing directories —
and copies paths from it rather than inventing them. Its version history is
`prompts/CHANGELOG.md`.

The **mining prompts** live here too (`prompts/mine-markdown.md`, `mine-pr.md`, `mine-judge.md`,
plus `detect-services.md` for service detection and `import-doc-addendum.md` for doc import,
CLAUDE.md §5), loaded via `loadMiningPrompts` / `loadMiningPrompt(name)` /
`loadServiceDetectionPrompt` and cleaned by `preparePrompt` (strips the file-doc header + trailing
changelog). One home, so the worker's repo miner, the API's doc-import route, and the bench all run
byte-identical prompts — doc import appends `import-doc-addendum.md` on top of `mine-markdown.md`,
which asks for two extra fields: `sourceQuote` (the excerpt each candidate came from) and
`serviceKey` (which detected service the rule governs, picked from a manifest the route appends).
Both default to `''` in `minedDecisionSchema`, so the prompts that don't ask for them are unaffected.

## Configuration — `llm.config.json`

Model tuning lives in **`llm.config.json` at the repo root**, not in `.env`: which model
each tier uses, sampling temperature, reasoning effort, context windows, prompt caching,
and the embedding backend.

It is committed on purpose. These values change what the product *does* — pinning a
temperature or moving a tier to a different model measurably changes the reviewer's
findings and the miner's output, and benchmark numbers are pinned
to them. That makes a change here the same kind of change as a prompt edit: something a
reviewer should see in a diff, with the reasoning written next to the value. Spread
across `.env` they were invisible, and they drifted — a local `.env` ran the judge at an
effort level the checked-in `.env.example` disagreed with, and nothing surfaced it.

**Secrets never go in it.** `OPENROUTER_API_KEY` and the Langfuse keys stay in `.env`;
`assertNoSecrets` fails the load if anything credential-shaped appears in the file, rather
than trusting the convention.

Precedence is **environment → `llm.config.json` → built-in default**, per value, so a
single deploy can still diverge without a code change. A missing file is not an error —
everything falls back to the built-in defaults. A malformed one *is*: it throws, because a
typo'd tier name that silently reverts the judge to a provider default is exactly the
invisible drift the file exists to prevent.

One subtlety the schema encodes: `null` means "send no parameter" and is distinct from
omitting the key, which inherits the default. The classification tier depends on it —
Haiku 4.5 rejects the `effort` parameter outright, so that tier must send none.

Call sites pick a **tier** (`classification` or `judge`), never a model slug — the tier →
slug mapping is config (`LLM_MODEL_CLASSIFICATION`, `LLM_MODEL_JUDGE`). Swapping a model is
a config change; swapping the provider is contained to `model.ts`.

**Sampling temperature is per tier**, applied by the same middleware. Both tiers pin **0**
in `llm.config.json`. Extraction and judgment both fill a fixed rubric or schema, where
there is one correct answer and sampling diversity only buys non-determinism — the same
document yielding different decisions run to run, or a review that flags a finding on one
run and misses it on the next. Measured on the mining judge: the same 25 candidates at
temperature 1.0 and at 0 produced the same aggregate score but *different individual
verdicts*, and repeated runs at 0 were near-identical while 1.0 was not. A temperature the
caller sets explicitly always wins over the tier default.

The **agentic loop** and **structured output** are the caller's concern: the reviewer drives
`generateText` on `getModel(...)` with tools that `execute` against its ports (the SDK owns
the loop — see `@repo/reviewer`), and the indexer drives `generateObject` for one-shot
classification (see `apps/worker/src/indexer.ts`).

## Embeddings

`buildEmbedder()` returns an `Embedder` (the interface from `@repo/core`) for turning text
into vectors — used to embed decisions at mining time and to embed a diff's intent at review
time for `search_decisions`. The backend is chosen by `LLM_EMBEDDING_PROVIDER`:

- `local` (**default**) → `LocalEmbedder`. Runs a small open-source sentence model
  (`Xenova/bge-small-en-v1.5`, 384 native dims) **in process** via Transformers.js — no API
  key, no network at call time, zero cost. The model is loaded lazily on first `embed` (the
  loader is injectable for tests, so unit tests never download a model) and memoized. This is
  the default precisely so mining/search don't depend on a hosted embeddings provider —
  OpenRouter's embedding coverage is thin and BYOK routing proved fragile.
- `openrouter` → `OpenRouterEmbedder`. `openai` SDK pointed at OpenRouter, injectable client
  for tests, cost recorded to a `CostSink` (tier `'embedding'`). `embed()` batches all `texts`
  into one call, sorts the response by `index`, returns one vector per input **in order**, and
  forces `encoding_format: 'float'` (the SDK's base64 default is rejected by some providers).
  Falls back to a zero-vector `NoopEmbedder` when `OPENROUTER_API_KEY` is absent, so the app
  still boots.

**Query vs document embeddings.** `EmbedRequest.kind` marks which retrieval side a text is
on. BGE models are retrieval-asymmetric: documents embed raw, but search queries should carry
BGE's query instruction prefix (`"Represent this sentence for searching relevant passages: "`)
— skipping it is a documented recall hit. `LocalEmbedder` applies the prefix automatically
when `kind: 'query'` and the model id looks like a BGE model; documents (`kind` omitted) and
non-BGE models are unaffected, so stored vectors never need re-indexing. Query-side callers:
the API's `/v1/decisions/search` and the reviewer's `search_decisions` tool. Symmetric
text↔text comparisons (mining title dedup) stay on the document side.

**Dimension / zero-padding.** `dimension` comes from config (`LLM_EMBEDDING_DIM`, default
**1536** to match the decisions `vector(1536)` column). A local model whose native dimension
is *smaller* (bge-small = 384) is **zero-padded** up to `dimension` — padding with zeros is
exact for cosine similarity (it changes neither dot products nor norms), so the column stays
1536 with no migration. A vector *larger* than `dimension` is a **hard error** (no silent
truncation), as is a wrong count of returned vectors.

**Cost / tokens.** Local embedding is free (`costUsd: 0`, tokens estimated from characters so
the call is still observable). For the OpenRouter path, cost is
`inputTokens / 1M × LLM_EMBEDDING_PRICE_PER_MILLION`; the provider's `prompt_tokens` is used
when present, else estimated (~4 chars/token) so cost is never silently zero.

## Cost + telemetry

The cost-tracking middleware (`model.ts`) takes each call's cost from what **OpenRouter
billed** (`providerMetadata.openrouter.usage.cost`, `costSource: 'provider'`); only when the
provider reports none does it estimate from `@repo/core`'s price table (`'estimate'`: cache
reads at the reduced rate, cache writes at the 1.25x premium). Cache reads and writes are read
from the AI SDK's usage breakdown. It records an attributed `LlmTraceEvent` (org/repo/PR,
operation, stage) to a `CostSink`:

- `InMemoryCostSink` — always layered in, for metrics, scripts and tests. Each event carries
  the full prompt and response, so a long-lived process bounds it: `buildLlmRouter({
  metricsMaxEvents })` (the worker passes 0).
- `TraceUsageSink` (`router.usage`) — always layered in: per-trace **counters only** (calls,
  tokens, cost and its BYOK part `orgCostUsd`, key sources) keyed by `attribution.traceId`.
  The worker `take`s a review's totals when it ends and records them on `review_runs`, and a
  mention's when it ends and logs them (`mention: cost`); traces nobody takes are evicted
  after 2h idle, so memory stays bounded. Exact per review even when another call on the same
  PR (a mention) runs concurrently.
- `LangfuseCostSink` — added when `LANGFUSE_*` keys are present; no-ops otherwise. Langfuse
  is where platform spend across every operation (reviews, indexing, mining, extraction,
  mentions, imports) is read: each trace's `userId` is the org id, and BYOK calls carry the
  `key:org` tag so they can be filtered out of platform spend.
- `MultiCostSink` — fans out to several sinks.

**A failed call says whose key it used.** The middleware marks the error with its
`keySource` (`markLlmKeySource` in `@repo/core`) before rethrowing, so `classifyFailure` can
tell a workspace's own OpenRouter key failing (`llm_org_key` — theirs to fix) from ours
(`llm_unavailable`).

**Backup key (`failover.ts`).** With `OPENROUTER_API_KEY_FALLBACK` set, every *platform*
model is `failoverLanguageModel(primary, backup)` — the same slug and settings on two
OpenRouter providers — placed **under** the cost middleware, so callers see one model and
cost/`keySource` tracking is unchanged.

- A key failure from our key — 402 (credits) or 401/403 (auth; not a moderation 403) —
  retries the same call on the backup at once and opens a process-wide `PrimaryKeyBreaker`:
  later calls skip our key for 5 min, then try it again. While it's open, a backup that
  fails *its* key check sends the call back to our key first (and a success closes it).
- **A 429 never fails over**: OpenRouter's 429s are mostly the upstream provider congested,
  which the backup would hit too, and the AI SDK's retries ride them out. Failing over on
  them would spend the backup's credit in normal traffic — and, with an unhealthy backup,
  turn a blip into an outage.
- Anything else — 400, 5xx/network (shared OpenRouter infrastructure), a moderation refusal
  (the backup would refuse the same content) — rethrows. A stream fails over only if it fails
  to start.
- A workspace's own key (BYOK) is never failed over: its models are built without one.
- `buildLlmRouter({ onKeyFailover })` is called once per trip (closed → open), not per
  in-flight call; the api and worker log it and report it to Sentry
  (`reportLlmKeyFailover`). `failoverConfigured` says whether it's on.
- A backup-served call is still `keySource: 'platform'` but its trace event carries
  `keyAccount: 'backup'` (Langfuse tag `key-account:backup`), so what the backup account
  paid — and whether it carries routine traffic — is visible. Generate calls only: the cost
  middleware records no event for a stream (whichever key served it), and nothing streams.
- **`checkFallbackKey`** — the worker runs it at start (in the background): `GET /key`
  (free) for validity and the key's own spend cap, then a 1-token call per model slug,
  which proves the backup *account* has credit (402) and can route each model under its
  settings (404 "No endpoints found"). A problem is logged and reported
  (`reportLlmBackupKeyProblem`). The account balance needs a management key, so it isn't read.
- The backup must be a **separate account with its own billing** (a second key on the same
  account runs out of credit at the same moment) and the **same account settings** as ours —
  data policy, provider allow-list, BYOK — or it can't route our models. Its prompt cache
  starts cold, so its first calls cost more.

`withAbortSignal(model, signal)` (`abort.ts`) hands every call on a model a job's abort
signal: an in-flight request aborts and later calls fail before reaching the provider. The
review handler wraps its models with it, so a timed-out review stops spending.

**Langfuse target is configurable** via `LANGFUSE_BASE_URL`, so self-hosting instead of
cloud is env-only — no code change: point `LANGFUSE_BASE_URL` and the key pair at
Langfuse Cloud or your own Langfuse deployment.

## Dev

```
pnpm --filter @repo/llm test        # runs against a mock provider/model, no network
pnpm --filter @repo/llm typecheck
```
