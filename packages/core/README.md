# @repo/core

The domain layer. **Zero I/O** — pure types, zod schemas, and the interfaces the outer
packages implement. This is what lets `bench` replay the production reviewer against
fixtures: everything here depends on abstractions, never on Postgres, the network, or the
filesystem.

## What's in here

- **`decision/`** — the `Decision` model as a zod schema (`schema.ts`) plus defaults
  (`defaults.ts`), the `DecisionRepository` interface (`repository.ts`), the mining
  source policy (`sources.ts`), and the mining extraction schemas + text caps
  (`mining.ts`: `minedDecisionSchema`, `MinedDecision`, `truncateWithMarker` — the LLM call
  that consumes them is `@repo/llm`'s `extractDecisions`), and the near-duplicate rule
  (`dedupe.ts`: `normalizeTitle` / `dedupeByTitle` / `cosine` / `findNearDuplicate` /
  `SEMANTIC_DEDUP_THRESHOLD`) — one definition of "these are the same rule", compared on
  **titles** and shared by the worker's miner and the API's create paths so a decision can't
  enter the store twice by arriving through a different door. Its embedder-free half has a
  repository counterpart: `DecisionRepository.findByNormalizedTitles` recalls exact repeats
  without a vector, so dedupe still holds when no embedder is configured. `defaults.ts` also
  holds the curation transitions: `tierOnApproval` (approving a PROPOSED-tier inference makes
  it EXPLICIT; other tiers keep their origin) and `restoredStatus` (restore undoes reject →
  PROPOSED and archive → ACTIVE; null otherwise). `history.ts` builds the compact
  `decision.edited` audit payload (`decisionEditAuditData`: changed fields only, title and
  enforcement before → after, rationale by length, capped paths). The schema is defined once and
  reused three ways (API validation, OpenAPI, DB types) — never hand-write a duplicate TS
  type; infer with `z.infer`.
- **`repo/`** — `services.ts`: the per-repo **service manifest** (`repoServiceSchema` /
  `serviceManifestSchema` — the semantic slices the dashboard groups decisions under, detected
  at index time) plus `serviceKeyForPaths`, the pure rule mapping a decision's scope paths to the
  service that owns them. The LLM detection call lives in `@repo/llm`'s `classifyServices`.
  `index-status.ts`: `indexErrorReason`, what the dashboard may say about a FAILED /
  DISCONNECTED index — the indexer's customer copy as is, a raw (redacted) error only as a
  reason for its kind (timeout, rate limit, AI provider, else generic). Never the raw text.
- **`finding/`** — the `Finding` / `StoredFinding` schemas, the `FindingRepository` port, and
  `PrSummary`: a PR as the review ledger and its findings describe it, with its `lastReview`
  (`prLastReviewSchema`). `prNeedsAttention` is the one rule for the headline status: open
  findings, or a failed last review. A `CLEARED` feedback signal takes a 👍/👎 back.
- **`prompt/`** — `untrusted.ts`: `wrapUntrusted` (+ the `UNTRUSTED_*` fence constants), the
  prompt-injection containment helper. Pure string logic, so the reviewer, the worker's
  miner, and the API's doc-import path all share one implementation (the reviewer re-exports
  it for back-compat).

  A decision carries exactly one classification: **`enforcement`**
  (`BLOCKING`/`ADVISORY`). It is behavioural, not descriptive — it answers "if someone
  violates this, does something break, or is the code just worse?" — and it caps the
  severity of any finding citing the decision (`clampSeverityForEnforcement` in
  `finding/schema.ts`). It defaults to `ADVISORY` everywhere, so a mis-classification
  under-enforces rather than blocking a PR over a style nit. The dashboard is organised
  around it: **Decisions** (`BLOCKING`) and **Patterns** (`ADVISORY`) are two routes over
  one store.

  A descriptive `kind` taxonomy (`BOUNDARY`/`PATTERN`/`NAMING`/`PROCESS`/`OTHER`) used to
  sit beside it and was removed (migration `0028`). Nothing ever branched on the value, and
  it was measured not to predict consequence — most `BOUNDARY` decisions in a real store
  broke nothing, while the genuinely breaking rules were tagged `PATTERN`, and `NAMING` was
  chosen ~1% of the time for rules that landed under `PATTERN` just as often. It cost the
  miner a required guess per candidate and bought no behaviour.

  `sources.ts` is pure path policy shared by the miner: `classifySourceAuthority` (which
  documents are trusted enough to mine, and how far), `resolveMinedTier` (the auto-accept
  gate — canonical source **and** high confidence, never confidence alone), and
  `stripGeneratedBlocks` (drop tool-injected regions before mining). Its docstring carries
  the measurements these thresholds came from.
- **`tenancy/`** — `Org`/`Repo`/`User`/`ApiKey` types and their repository interfaces.
  Every tenant-scoped method takes an explicit `orgId` (see `repositories.ts`); the
  signature makes the scope impossible to forget, and Postgres RLS is the fail-closed
  backstop. `branch-targeting.ts` holds the PR-review branch config
  (`repoBranchConfigSchema`, `default_only`/`all`/`custom`) and the pure
  `shouldReviewBase(baseRef, defaultBranch, config)` gate the webhook mapper calls to decide
  whether a PR into a given base branch is reviewed (the default branch is always reviewable).
  `dependency-prs.ts` holds `isDependencyUpdatePr({ authorLogin, headRef, headInRepo })` — a
  known update bot (Dependabot, Renovate, …), or a `dependabot/` / `renovate/` head branch in
  the repo itself (never a fork's, which anyone can name) — which
  the mapper uses to skip those PRs unless the repo turned `reviewDependencyPrs` on.
  `repo-settings.ts` holds what a bulk change may set on many repos at once
  (`repoBulkSettingsSchema`: trigger mode, check mode, dependency PRs, branch mode + patterns
  together, PR budget) and the selection (`repoSelectionSchema`: `'all'` or ids). It also holds
  the workspace's **defaults for new repositories** (`repoDefaultsSchema`,
  `BUILT_IN_REPO_DEFAULTS` = the repo columns' own defaults, `newRepoSettings(defaults)` = what a
  newly registered repo is created with, the `OrgRepoDefaultsRepository` port). Defaults are
  copied onto a repo when it's registered, never read at review time; `newRepoEnabled` says
  whether a repo granted on GitHub later starts on. `suggestOnboardingMode` is the review mode
  onboarding pre-fills after an install (picked before installing, else mention-only for more
  than `ONBOARDING_QUIET_REPOS` new repos, else the default).
- **`errors/`** — `failure.ts`: `classifyFailure(err)` → `{ kind, retryable }`, what went
  wrong in terms a customer can be told (`llm_unavailable`, `llm_org_key`, `llm_refused`
  — OpenRouter's moderation 403, `timeout`, `too_large`, `github_access`, `internal`; a GitHub
  rate limit is `internal`, not an access problem). `ORG_KEY_FAILURE_MESSAGE` /
  `LLM_REFUSED_MESSAGE` are the shared copy for surfaces with no link to give. Structural (error `name`, `statusCode`/`status`,
  walking `cause`/`lastError`/`errors`), so it needs no provider SDK. `markLlmKeySource` —
  called by `@repo/llm` on a failed call — is how a workspace's own (BYOK) key failing is told
  apart from ours. Raw error text never reaches a customer; callers show copy per kind.
- **`llm/`** — the `LlmRouter` seam (`types.ts`) every model call goes through, including
  tool-calling (`ToolDefinition`/`ToolCall`/`toolCalls`/`finishReason`), and the price
  table + `computeCostUsd` (`pricing.ts`). Call sites pick a `ModelTier`
  (`classification`/`judge`), never a model slug.
  `org-key.ts` is bring-your-own-key: the zod schemas (`openRouterApiKeySchema`,
  `setOrgLlmKeyBodySchema`, `orgLlmKeyStatusSchema`), the `OrgLlmKeyRepository` (ciphertext
  only) and `SecretCipher` ports, and `createOrgApiKeyResolver`, which composes them into the
  `(orgId) => key | null` resolver `@repo/llm`'s `buildLlmRouter` takes (a row that fails to
  decrypt resolves to null → platform key).
- **`jobs/`** — the `JobQueue` (producer) and `JobWorker` (consumer) interfaces for
  background work. Implemented by `PgBossJobQueue` in `@repo/db`. The optional
  `deferredIndexStarts` says when indexes waiting out GitHub's rate limit are due (a fake
  queue can leave it out). `payloads.ts` holds each
  job's zod payload and its retry policy (`REVIEW_PR_RETRY`, `INDEX_REPO_RETRY`, …); a new
  payload field is always optional, since an old worker can receive a job a new producer
  enqueued.
- **`usage/`** — review usage, so a self-hosted install can watch what its reviews spend.
  `schema.ts` holds the `/v1/usage` zod schemas and the `UsageRepository` port (`recordRun`
  plus the window aggregates). `math.ts` is the pure arithmetic: `usageWindows`
  (UTC-day-aligned current + previous window), micro-dollar conversion, `combineKeySources`.
  `pricing.ts` prices the non-model part of a review: E2B sandbox compute
  (`E2B_VCPU_SECOND_USD`, `E2B_GIB_SECOND_USD`, `sandboxCostUsd` — E2B's own formula; it has
  no per-sandbox cost API). A review's cost is model + sandbox.
- **`audit/`** — the workspace activity log: `auditActionSchema` (every action as
  `<subject>.<verb>`), `auditSubjectTypeSchema`, `recordAuditEventSchema` / `auditEventSchema`
  and the `AuditEventRepository` port. Backs Settings → Activity and a decision's history.

## Rules

- No imports of `pg`, `openai`, `fs`, etc. If you reach for I/O, it belongs in `db`,
  `llm`, `github`, or `worker` — behind an interface declared here.
- Schemas are the source of truth. Add a zod schema, infer the type from it.

## Dev

```
pnpm --filter @repo/core test       # pure unit tests, no infra
pnpm --filter @repo/core typecheck
```
