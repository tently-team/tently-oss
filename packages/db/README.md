# @repo/db

The data layer: Prisma schema (`prisma/schema.prisma`), the org-scoped Postgres client, and the repository
implementations of the interfaces declared in `@repo/core`. Application code never writes
raw SQL outside this package.

## Two-role RLS (the important part)

Tenant isolation is enforced by Postgres Row-Level Security, not just by application code:

- **The app connects as `tently_app`** — a `NOSUPERUSER`, `NOBYPASSRLS` role. RLS is
  enforced against it, so isolation actually holds. This is `DATABASE_URL`.
- **Migrations/seeds run as the owner `tently`** (superuser, bypasses RLS by design). This
  is `DATABASE_URL_OWNER`. **Never point the app at the owner role.**
- Tables have `ENABLE` **and** `FORCE ROW LEVEL SECURITY`; policies filter on
  `app_current_org_id()`, which reads the `app.current_org_id` GUC. Unset GUC → NULL →
  zero rows → **fail closed**.

Every scoped read/write goes through `client.withOrgScope(orgId, tx => …)`, which sets the
GUC transaction-locally. Operations that legitimately precede scope (org create, org
lookup, api-key lookup by hash, and webhook repo lookup by installation id) use SECURITY
DEFINER SQL functions — never a raw owner connection from app code.

## Connection pooling (hosted Postgres)

Against a direct Postgres (local Docker) one URL does everything. Against a pooler — Supabase
in prod — the mode matters, and getting it wrong fails in ways that don't look like connection
problems:

- **Transaction mode** (Supabase `:6543`) multiplexes many clients over few backends, so it is
  what `DATABASE_URL` should use. Two properties make it safe: the `@prisma/adapter-pg` driver
  (node-postgres) uses *unnamed* prepared statements, which survive a rotating backend — a
  client with named prepared statements instead fails as a transaction that rolls back **after**
  the caller has already read its `RETURNING` row (a repo insert that vanishes, then an FK
  violation on `repo_index_state`) — and `withOrgScope` sets the org GUC transaction-locally,
  which is exactly the scope transaction mode preserves. pg-boss is fine here too: it polls and
  takes only transaction-scoped advisory locks.
- **Session mode** (Supabase `:5432`) pins one backend per client, so it is the only place
  `LISTEN`/`NOTIFY` works — the index-status SSE stream uses `DATABASE_URL_SESSION` for its
  listener. It is also the right choice for `DATABASE_URL_OWNER` (migrations are one serial
  connection). Budget carefully: the pool size is small (15 by default) and every open
  dashboard tab holds a listener, so nothing else should live here.

One deliberate exception to "app role gets DML only": `tently_app` is granted `CREATE ON
DATABASE` (migration `0011_pgboss_app_grant`). pg-boss shares `DATABASE_URL` and
self-manages its own `pgboss` schema on first start (`CREATE SCHEMA`, then its own job /
partition tables) — and Postgres checks the database-level `CREATE` privilege for
`CREATE SCHEMA` regardless of ownership. This does **not** weaken tenant isolation: the role
stays `NOSUPERUSER` / `NOBYPASSRLS`, gains no rights on tenant tables, and the `pgboss`
schema holds no org-scoped data. See the migration header for the full rationale.

## Decision store

`schema/decisions.ts` + `repositories/decision-repository.ts` implement core's
`DecisionRepository`. The `decisions` table is org- and repo-scoped (same ENABLE + FORCE
RLS policy as the tenancy tables) with the structured sub-objects (`scope`, `exemplars`,
`provenance`, `signals`) as jsonb, an `embedding` `vector(1536)` column
(`EMBEDDING_DIM` — must match the embedding model), and `include_paths` / `exclude_paths`
denormalized from `scope` for filtering.

`search` is hybrid retrieval in one SQL round-trip: Postgres ranks by cosine similarity
(HNSW/`vector_cosine_ops` index) and filters by status, then the pure `scopeMatchesPaths`
glob helper (`**`/`*`/`?`) refines by path — globs have no faithful SQL operator, so that
half is kept pure and unit-tested. A path ending in `/` (or the repo root `.`) is read
as a directory: it matches any decision whose globs reach under it, which is how coding
agents name the area they are about to edit. A path with no `.` in its last segment
(`packages/reviewer`, `Makefile`) may be either, so it is included or excluded when
either reading says so. A dotted directory (`.github`) needs the trailing `/`. `repoId` is optional: supplied it scopes to one repo
(the PR reviewer), omitted it searches org-wide across every repo in the org (the MCP
write-time gate) — org scoping (and RLS) holds either way. Callers supply embeddings; this
layer never computes them. `supersede` writes the new row and flips the old one to `SUPERSEDED` with a lineage
back/forward pointer; `recordFeedback` folds reviewer feedback into the decision's signals.
`remove` is the hard delete: it nulls `supersedes_id`/`superseded_by_id` on both neighbours
(bare uuid columns, no FK to do it) inside the same scoped transaction as the delete.

`findByNormalizedTitles` is dedupe's embedder-free recall: one query matching
`btrim(regexp_replace(lower(title), '[^a-z0-9]+', ' ', 'g'))` against the caller's already-
normalized keys. That SQL is the literal translation of `normalizeTitle` in `@repo/core` — if
one changes, change the other. It exists because with a no-op embedder every vector is zero,
`<=>` yields NaN and vector recall degenerates to an arbitrary page, so exact repeats need a
path that doesn't depend on an embedding at all.

`list` is the dashboard's keyset-paginated read: it filters by repo, `statuses`,
`enforcements`, and a case-insensitive `query` — all pushed into one SQL query
so a page is exact, never a client-side slice. The text filter covers every string the
dashboard renders for a decision, so anything on screen is findable: title, rationale, the
denormalized `include_paths`/`exclude_paths`, and the `provenance` refs/labels (the path a
*repo-wide* decision shows, since it has no include path of its own). Provenance is matched
per array element via `jsonb_array_elements` + `->>`, never as `provenance::text` — serializing
the whole jsonb would also match the JSON keys and the `kind` enum, so `ref`, `label` or `doc`
would match nearly every row. `countByStatus` runs the **same** filter set
(via the shared `decisionFilterConds`) as a `GROUP BY status` aggregate, so the dashboard's
tab badges reflect the whole filtered set regardless of pagination. `PgFindingRepository`
mirrors this: `list`/`countByState` share `findingFilterConds` (repo, `states`/`categories`/
`severities`, ILIKE over title/body). Its `outcomes` (the Overview's accept rate) tallies raised / resolved /
latest-👍 / latest-👎 over every finding in scope, reusing the list's latest-opinion subquery so
the rate always agrees with the votes the rows show (`test/finding-outcomes.test.ts`).

## Findings + repo index state

`schema/findings.ts` + `repositories/finding-repository.ts` implement core's
`FindingRepository`; `schema/indexing.ts` + `repositories/index-state-repository.ts`
implement `IndexStateRepository`. Same ENABLE + FORCE RLS policy on `app_current_org_id()`
as every other tenant table.

- **`findings`** stores what the reviewer posts on a PR: the model's `Finding` fields
  (category/severity/confidence/title/body/`location` jsonb/`impacted_symbol_uids`) plus the
  server-owned identity, PR context (`pr_number`, `commit_sha`, and the nullable `author` /
  `pr_title` captured at review time for the dashboard), `github_comment_id` (set after
  posting), and lifecycle `state` (`POSTED → RESOLVED | DISMISSED`). `decision_id` is
  nullable (`ON DELETE SET NULL`): DRIFT findings cite the decision they violate,
  regressions cite none. Indexed by `(org_id, repo_id, pr_number)`.
- **`finding_feedback`** is one row per reviewer reaction (`signal`, `actor`) — an append-only
  audit trail. `recordFeedback` appends the event, transitions state when the signal implies
  one (`DISMISSED`/`RESOLVED`; thumbs leave it `POSTED`), and — when the finding cites a
  decision — folds the signal into that decision's accept-rate via the **same**
  `applyFeedbackToSignals` math the decision repository uses (thumbs-up/resolved → `accept`,
  thumbs-down/dismissed → `dismiss`), so finding feedback and decision feedback stay
  consistent. Reads (`findById`/`listByPr`/`list`) surface the latest **opinion** as
  `StoredFinding.feedback` (`THUMBS_UP`/`THUMBS_DOWN`/null) via a correlated subquery — one
  scan per finding, no N+1; `DISMISSED`/`RESOLVED` are lifecycle moves and don't surface here,
  and a later `CLEARED` (the dashboard's un-vote, appended like any reaction and folded into no
  decision) reads as null. `setStateMany` is the bulk resolve/dismiss/reopen (one org-scoped
  `updateMany`). The pure `mapFindingRow` / `stateForFeedbackSignal` /
  `feedbackSignalToDecisionFeedback` / `mapPrRow` / `summarizePr` helpers are unit-tested
  without Postgres.
- **PR views** (`listPrs` / `countPrsByAttention` / `getPr`) are built by `prRowsSql`: the
  findings grouped per `(repo_id, pr_number)` **full-joined** to each PR's last `review_runs`
  row (`distinct on`), so a PR reviewed clean or whose review
  failed shows up (a category filter left-joins: only PRs with a finding in it). Runs of a repo
  no longer in `repos` are left out — the ledger outlives a deleted repo, its PRs don't. Needs
  attention = open findings or a failed last review (`NEEDS_ATTENTION`, null-safe so `not` of
  it is the clear set); the list keysets on `(latestActivityAt, prNumber, repoId)`, the later of
  the findings' `updated_at` and the run's `finished_at`, truncated to ms. Org-scoped like the
  rest (`review_runs` has its own RLS policy); `test/findings.test.ts` covers clean, failed,
  retried and deleted-repo PRs and cross-org isolation.
- **`repo_index_state`** is the "have we indexed this repo?" gate and the resumable PR-mining
  cursor: one row per `(org_id, repo_id)` (composite PK), `status`
  (`PENDING → INDEXING → READY | FAILED`), `last_indexed_sha`, `pr_mining_cursor`, `error`.
  `ensure` is an idempotent insert-or-ignore-then-read (race-safe on the first webhook);
  `update` is a partial patch. Both fire a `pg_notify` on the `INDEX_STATUS_CHANNEL`
  (`'index_status'`) channel **inside the same transaction** as the row write (payload
  `{ orgId, repoId, status, error, lastIndexedSha }` via `indexStatusNotifyPayload`, bound as a
  parameter — never interpolated), so it is delivered only on commit. The API's SSE endpoint
  (`GET /v1/repos/events`) is the consumer: it `LISTEN`s on this channel and pushes changes to
  the dashboard, replacing status polling. No trigger/migration — the notify is app-level.
  `reset` deletes the row (no notify): a repo with no row reads as never indexed and is
  indexed when first needed — for one whose index never completed, which would otherwise
  sit as a stale PENDING/FAILED.
  `countIndexing(orgId, exceptRepoId, freshWithinMs)` counts the org's other INDEXING rows
  updated lately (the indexer reserves GitHub budget for them).
  After an indexing storm, `pnpm --filter @repo/db repos:reset-index <org-id|github-login>
  [--mode <trigger>] [--cancel-queued] [--retry-failed] [--verbose] [--apply]`
  (`src/reset-repo-indexes.ts`, dry run without `--apply`) cleans a workspace up: a
  never-indexed PENDING/FAILED repo loses its row ("not indexed"); one indexed before but left
  FAILED, or PENDING with no re-index queued, goes back to READY; an INDEXING row untouched for
  3h with nothing running counts as dead; with `--retry-failed`, a never-indexed FAILED repo
  that reviews on its own is re-queued instead, 240s apart. `--mode` first sets every repo's
  review trigger (e.g. `manual` before a customer re-grants a whole org) and `--cancel-queued`
  first deletes queued background index jobs (`PgBossJobQueue.indexJobsFor` /
  `cancelBackgroundIndexes`; on-demand and running ones stay). A repo with an index queued or
  running is left alone, so a re-run changes nothing; the output counts what it left alone, by
  reason.

## Repository on/off

`repos.enabled` turns a repo on or off (off: the App can see it, nothing runs; repos predating
it are on; `RepoRepository.setEnabled`), and `repos.decided_at` records when an owner last
decided it (onboarding, the switch, Add, Index now — `RepoRepository.markDecided`; NULL = only
registered). There is no limit on how many repos
a workspace indexes.

## Review usage

`repositories/usage-repository.ts` implements core's `UsageRepository` over one tenant table
(ENABLE + FORCE RLS like the rest):

- **`review_runs`** — the usage ledger: one **append-only** row per review attempt, written
  when the attempt ends (`completed | failed | interrupted`), with its tokens and what it
  cost at list price, per part (integer micro-USD): `model_cost_micros` (LLM calls),
  `org_model_cost_micros` (the part of it billed to the workspace's own key, BYOK; NULL on
  older rows), `sandbox_cost_micros` + `sandbox_seconds` (E2B compute). Workspace usage reads
  the all-in sum of **completed** runs (`RUN_COST`), BYOK included; a failed or interrupted
  attempt's spend stays in its row, out of the headline numbers. `error` holds the worker's
  redacted description of why a failed/interrupted attempt ended, for operators reading the
  table — never shown to a workspace. The `id` is the review's trace id (= its Langfuse
  trace), so re-recording is a no-op (`ON CONFLICT DO NOTHING`). The app role has **no
  UPDATE/DELETE** on it (revoked in the migration). No FK to `repos`: usage outlives a
  disconnected repo (`repo_full_name` is a snapshot). Every usage query is one org over a
  bounded window on `review_runs_org_started_idx (org_id, started_at desc, id)`.

Read side: `totals` (median + p90 via `percentile_cont`) / `daily` (zero-filled in TS by
`fillDays`) / `byRepo` / `listPrs` (keyset on `(lastReviewedAt, prNumber, repoId)`). Every
read takes `UsageWindow.repoId` to narrow to one repository (a repo's Usage tab). Issues come
from `findings` (`findings_org_created_idx`), deduped per `(repo, pr, fingerprint)`.

**Scale.** `pnpm --filter @repo/db bench:usage` (local DB only — it refuses any other host)
seeds a production-shaped dataset and times every query through the app role. On 5M runs +
2M findings across 2,000 orgs, with workspaces' rows interleaved on disk:

| Query | Typical workspace | Whale (500k runs, 10% of all rows) |
|---|---|---|
| totals / daily, 30d · 90d | ~1 ms | ~26–33 ms · ~85–95 ms |
| one repo's tab, 30d · 90d | ~1 ms | ~8–12 ms · ~22–68 ms |
| byRepo / PR list, 30d · 90d | ~1 ms | ~115 ms · ~320–380 ms |
| record a run | ~3 ms | ~3 ms |

`review_runs_org_started_idx` carries every column the aggregates read as trailing key
columns (index-only scans — without them the whale's 90-day totals read ~89k scattered heap
pages and take ~330 ms); key columns rather than `INCLUDE` so Prisma can express it. byRepo
and the PR list still read names/titles from the heap. When a real workspace pushes a page
past ~100 ms p95, add a daily rollup (per org/repo/day counts, cost sums and cost/latency
buckets) recomputed by a scheduled job; partition `review_runs` by month only once it nears
the server's RAM.

## Layout

- `prisma/schema.prisma` — the source of truth for table DDL. Models are PascalCase with
  camelCase fields `@map`ped onto the snake_case columns the migrations created, so index
  and constraint names stay byte-identical to what is deployed. `decisions.embedding` is
  `Unsupported("vector(1536)")`: Prisma can neither read nor write it, so it is handled with
  raw SQL in the decision repository.
- `prisma.config.ts` — Prisma 7 config: schema + migrations paths, the seed command, and the
  datasource (`DATABASE_URL_OWNER`, falling back to `DATABASE_URL`) plus an optional
  `SHADOW_DATABASE_URL`. Prisma 7 no longer reads `.env` itself, so this file loads the repo
  root `.env` via dotenv.
- `src/generated/prisma/` — the generated Prisma Client. **Gitignored**; `build`, `typecheck`
  and `test` all run `prisma generate` first.
- `client.ts` — `createClient`, `DbClient`, `withOrgScope`, `OrgScopedTx`, `ORG_SCOPE_GUC`.
  Builds `PrismaClient` over the `@prisma/adapter-pg` driver adapter (Prisma 7 requires an
  adapter for SQL databases), which is also where the pool size and the pooler-safety
  properties live.
- `repositories/` — `Pg*Repository` implementations of the `@repo/core` interfaces. Most use
  the Prisma model API; the vector search, the dashboard list/count filters, the PR
  aggregates and the atomic last-owner guard use `Prisma.sql` (parameterized) because the
  query API cannot express them.
- `embedding.ts` — `EMBEDDING_DIM`, pinned to the `vector(1536)` column.
- `secret-cipher.ts` — `AesGcmSecretCipher` (`@repo/core`'s `SecretCipher`): AES-256-GCM,
  `v1:<iv>:<tag>:<ct>` (base64 parts), fresh IV per write. `createSecretCipher(b64)` builds it
  from `LLM_KEY_ENCRYPTION_KEY` (null when unset, throws when not 32 bytes). Used for the
  bring-your-own-key table `org_llm_keys` (one row per org; `PgOrgLlmKeyRepository` stores and
  returns **ciphertext only** — decryption happens in the model-key resolver). The table is a
  normal tenant table: `org_id` PK, ENABLE + FORCE RLS, `org_llm_keys_tenant_isolation`
  policy and `tently_app` grants hand-written in `0_init`,
  covered by `test/tenant-isolation.test.ts`.
- `repositories/org-repo-defaults-repository.ts` — `PgOrgRepoDefaultsRepository`, the
  workspace's defaults for new repositories (`org_repo_defaults`, one row per org; no row reads
  as core's `BUILT_IN_REPO_DEFAULTS`). Same tenant-table shape as `org_llm_keys` (RLS + grants, plus CHECKs for the PR budget range and
  "custom needs a pattern"); `put` keeps branch patterns only in `custom` mode. Covered by
  `test/tenant-isolation.test.ts`.
- `repositories/audit-event-repository.ts` — `PgAuditEventRepository` (core's
  `AuditEventRepository`): the workspace activity log, `audit_events`. Newest first, keyset-paged on `(created_at, id)`,
  filterable by subject. A tenant table (RLS + policy) that is **append-only** for
  `tently_app` — SELECT and INSERT granted, UPDATE/DELETE revoked; rows go with their
  workspace through the FK cascade. CHECKs keep `action`/`subject_type` to their shape and
  `data` under 8 KB. Covered by `test/audit-events.test.ts` and `test/tenant-isolation.test.ts`.
- `0_init` indexes a PR's latest run (`review_runs`) for the PR views.
- `jobs/pg-boss-queue.ts` — `PgBossJobQueue`, the Postgres-backed `JobQueue`/`JobWorker`
  (shares `DATABASE_URL`, no Redis). `purgeForRepo(repoId)` deletes pending
  (`created`/`active`/`retry`) `index-repo`/`review-pr` jobs targeting a repo — used when a
  repo is disconnected — via a targeted `DELETE` on `pgboss.job` (pg-boss exposes no query
  API), over its own small `pg` pool. **`singletonKey` only dedupes on a non-`standard`
  queue**, so `QUEUE_POLICIES` sets the queues that need one (`index-repo` → `stately`: one
  queued + one active per key); `ensureQueue` creates them with it and moves an existing
  `standard` queue over (`updateQueue` — new jobs take the queue's policy). `priority`
  passes through (pg-boss fetches highest first); a send deduped by `singletonKey` with a
  `priority` instead raises the queued job under that key to it and makes it due now — only
  when it was lower, so an on-demand job waiting out a rate limit keeps its wait. Covered by
`test/job-queue.test.ts`.
  The raise merges the new send's data into the queued job (an index's
  `trigger: 'on_demand'` keeps it raised when it re-queues itself) and moves its start earlier
  only when it was spaced out, not when its handler put it off (`HANDLER_DEFERRAL_KEYS`: an
  index waiting for GitHub's budget stays waiting). `purgeForPr` returns the reviews it removed
  (installation, repo, check run) so callers can close their checks. `deferredIndexStarts(ids)`
  reads when those same put-off indexes are due (`start_after`, by singleton key) — the
  dashboard's "Waiting for GitHub — resumes 3:40 PM".
- `prisma/migrations/` — the migration history, applied in lexical order.

## Migrations

```
pnpm --filter @repo/db exec prisma migrate dev --name <x>                # DDL from schema
pnpm --filter @repo/db exec prisma migrate dev --create-only --name <x>  # then hand-edit
pnpm --filter @repo/db prisma:migrate                                   # apply (owner role)
pnpm --filter @repo/db prisma:studio                                    # browse
```

### The baseline, and what Prisma must never regenerate

`prisma/migrations/0_init/migration.sql` is the baseline: the whole schema in one
hand-reviewed file. It is the **only** definition of everything `schema.prisma` cannot
express, and all of it is load-bearing:

- `ENABLE` + `FORCE ROW LEVEL SECURITY` and one tenant-isolation policy per tenant table.
- The `tently_app` login role (NOSUPERUSER, NOBYPASSRLS) and its grants.
- `create_org(name, login, created_by)`: the
  org with its creator (`orgs.created_by_github_user_id`) in one insert, pre-scope.
  `PgOrgRepository.create` goes through it, and so does `createWorkspace`, which then adds the
  creator's owner membership under the new org's scope in the same transaction. Covered by
  `test/workspaces.test.ts`.
- The SECURITY DEFINER pre-scope lookups: `app_current_org_id`, `create_org`, `org_by_id`,
  `org_by_github_login`, `api_key_by_hash`, `repo_by_installation`, `repo_by_github_id`,
  `membership_for_user`, `workspaces_for_user`, `invite_by_token`, `invites_for_email`,
  `accept_invite`, and `decline_invite` (a pending email
  invite, for the address it was sent to, becomes `declined`). (`org_for_installation` — the
  one workspace holding an installation's repos, or NULL, for registering a repo granted
  later — is one more.) `api_key_by_hash` also refuses a key whose recorded creator
  (`created_by_github_user_id`) is no longer a member of the key's workspace, so removing
  someone retires the keys they minted; keys with no recorded creator are unaffected.
  Covered by `test/api-keys.test.ts`.
- The `vector` extension, the `vector(1536)` column and its HNSW index
  (`vector_cosine_ops`, `m=16`, `ef_construction=64`).
- The three `invites` CHECK constraints.

A fresh database gets the whole schema by applying the file; later changes are new
migrations next to it. Prisma diffs the *migration history* (replayed into a shadow database)
against `schema.prisma`, so these objects do not read as drift — but a schema edit that
touches one of them will generate a `DROP`. Check every generated migration, and verify the
history still matches the schema with:

```
SHADOW_DATABASE_URL=postgresql://tently:tently@localhost:5432/prisma_shadow \
  pnpm --filter @repo/db exec prisma migrate diff \
    --from-migrations ./prisma/migrations --to-schema ./prisma/schema.prisma --exit-code
```

(Exit 0 = no difference. A hosted Postgres won't let the CLI create a shadow database, hence
the explicit local one.)

## Testing

Unit tests are pure (row mapping, cursors, glob/scope matching, the notify payload) and need
no database. The integration suites need a real Postgres with the migrations applied, and
**must run as `tently_app`** — the owner is a superuser, which bypasses RLS, so
`test/tenant-isolation.test.ts` would pass without proving anything:

```
# one-time: a database built from the migration history
createdb tently_test && DATABASE_URL_OWNER=postgresql://tently:tently@localhost:5432/tently_test \
  pnpm --filter @repo/db prisma:migrate

DATABASE_URL=postgresql://tently_app:tently_app@localhost:5432/tently_test \
  pnpm --filter @repo/db test:integration
```
