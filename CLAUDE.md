# CLAUDE.md — Tently monorepo conventions

Tently is the institutional memory layer for codebases in the agent era: one decision
store, two gates (an MCP write-time hook and a PR review gate). Self-hostable,
multi-tenant, TypeScript end-to-end. This file is the contract every contributor, human
or AI agent, starts from. Read it before writing code, and keep it true when conventions
change.

## Repo layout

```
apps/
  api/     # public REST API + GitHub webhook receiver (Fastify)
  worker/  # background jobs: indexing/mining, PR review, batch classification (pg-boss)
  web/     # dashboard (Next.js)
packages/
  core/    # domain: Decision model, scoring, bundle compiler, interfaces — ZERO I/O
  db/      # Prisma schema, migrations, repository implementations
  reviewer/   # earlier PR reviewers: single-pass loop, and orchestrated
              #   (plan → investigate → synthesize → verify); REVIEWER_MODE selects
  reviewer-2/ # the default agentic PR reviewer — one AI SDK tool loop
  llm/     # model router, prompt files, cost tracking hooks
  codegraph/ # blast-radius code graph (CodeGraph SDK) behind core's CodeGraph port
  email/   # React Email templates + Resend-backed EmailSender (impl of core's port)
  github/  # App auth, webhook parsing, Checks API, comment rendering
  observability/ # shared OpenTelemetry + Sentry bootstrap
  typescript-config/ # shared tsconfig bases (not published)
```

Package names are `@repo/<dir>`. Internal deps use `workspace:*`.

The MCP client (`npx @tently/mcp`) lives in its own repo,
[`tently-team/tently-mcp`](https://github.com/tently-team/tently-mcp). It is a thin client
of the public API: its `Decision` type mirrors the `POST /v1/decisions/search` response,
so change both together.

## Tooling

- **pnpm workspaces + Turborepo.** `pnpm build`, `pnpm test`, `pnpm typecheck`, `pnpm lint`
  at the root run across the graph with caching. Filter one package with
  `pnpm --filter @repo/<pkg> <script>` or `turbo run test --filter @repo/<pkg>`.
- **Biome** is the linter *and* formatter (not ESLint/Prettier). Config in `biome.json`:
  single quotes, trailing commas, 2-space indent, 100 col. Run `pnpm lint:fix` before
  committing. `dist/`, `.next/`, `.turbo/`, `coverage/`, generated Prisma Client
  (`**/src/generated/`) and `prisma/migrations/` are ignored.
- **TypeScript** strict, `NodeNext` modules, `verbatimModuleSyntax` on. ESM everywhere
  (`"type": "module"`). **Import with the `.js` extension** in relative specifiers
  (`./index.js`), even though the source is `.ts` — NodeNext requires it. Use
  `import type` for type-only imports (enforced).
- **Vitest** is the single test runner. Test files are `*.test.ts` colocated in `src/`.
  Build output goes to `dist/`; never let tsc emit into `src/` (outDir/rootDir are set
  per package). If you see `.js`/`.d.ts` files appear under `src/`, a tsconfig is wrong.

## Documentation (READMEs)

- **Every package and app has a `README.md`** at its root explaining *how it works* — its
  job, its public surface, the key concepts a future dev needs, and how to run/test it.
  Write for a new engineer reading it cold. No marketing, no restating the obvious, no
  changelog — signal only.
- Keep the README true when the code changes — a stale README is worse than none. It is
  part of the diff, like tests. The repo-wide picture lives in this file and the root
  `README.md`; per-package READMEs stay scoped to their package.

## Architecture conventions (enforced by review)

1. **No I/O in `core` and the reviewers.** They are pure and hexagonal: they depend on
   interfaces (`Repository`, `JobQueue`, `CodeGraph`, `LlmRouter`, GitHub/reviewer
   adapters), never on Postgres, the network, or the filesystem directly. Concrete
   implementations live in `db`, `worker`, `github`, `llm`. This is what lets tests replay
   the *exact* production reviewer against fixtures by swapping one adapter.

2. **zod-first schemas.** A schema is defined once in zod and reused three ways: it
   validates API input, generates the OpenAPI spec, and types the DB layer. Never
   hand-write a TypeScript type that duplicates a zod schema — infer it with
   `z.infer<typeof schema>`.

3. **Repository-interface pattern.** All data access goes through a repository interface
   declared in `core` and implemented in `db`. Application code never writes raw SQL
   outside `db` (inside `db`, `Prisma.sql` covers what the query API can't express:
   vector search, `count(…) filter`, GROUP BY/HAVING aggregates, tuple keysets). Every
   query is org-scoped: pass `orgId` and filter on it. Postgres RLS is the backstop, not
   the primary guard — a missing `WHERE org_id` must fail closed.

4. **Multi-tenant always.** The hierarchy is `org → repo → decision`. There is no
   un-scoped read of tenant data, ever. New tables that hold tenant data get an
   `org_id` column and an RLS policy in the same migration.

5. **Prompts live in files**, `packages/llm/prompts/*.md` and `packages/reviewer/prompts/*.md`
   (reviewer-2 keeps its prompts in `src/prompts.ts`), with a changelog — never inline
   string literals scattered through code. Prompt changes are code review.

6. **Ephemeral source only.** We clone with a short-lived installation token, process in a
   sandbox, and persist decisions/embeddings/metadata — **never source code**. Don't add a
   table or cache that stores repository file contents. `REVIEW_SANDBOX=e2b` runs each
   review in a disposable E2B microVM (egress locked to `github.com`, the repo-scoped
   read-only clone token held by E2B's proxy, never inside the VM) — use it for any
   deployment that reviews code from more than one tenant. `local` clones into the
   worker's temp dir, for development, tests and single-tenant self-hosting. See
   `apps/worker/README.md`.

7. **Background work goes through `JobQueue`.** Producers (API webhook receiver, reviewer)
   enqueue against the `JobQueue` interface in `core`, never against pg-boss directly. The
   pg-boss implementation (`PgBossJobQueue` in `@repo/db`) is Postgres-backed and shares
   `DATABASE_URL` — no Redis. It implements both `JobQueue` (producer) and `JobWorker`
   (consumer); the worker registers handlers and starts it, the API constructs it
   producer-only. Throwing from a handler triggers pg-boss retry policy. Handlers live in
   `apps/worker/src/handlers/`.

## Migration workflow (packages/db)

- **Prisma** is the ORM and the migration tool. `packages/db/prisma/schema.prisma` is the
  source of truth for table DDL; `prisma.config.ts` (Prisma 7 — no `url` in the schema)
  points the CLI at `DATABASE_URL_OWNER`. It loads the repo-root `.env` itself via `dotenv`,
  so a `prisma` command run locally targets whatever database that file names — check it
  before running a migration.
- **Every migration must work with the old and the new app version running at once.** A
  rolling deploy starts the new containers before the old ones stop, and an old worker may
  still be finishing a review, so both versions read and write the same schema. Expand
  first, contract later: add new tables and columns (nullable or with a default) in one
  release, and remove or rename the old ones only in a later release, after no running
  version uses them. A rename is an add + backfill + remove across releases, never one step.
  The same holds for job payloads: a new field must be optional, since an old worker can
  receive a job the new version enqueued.
- Generate DDL migrations with `pnpm --filter @repo/db exec prisma migrate dev --name <x>`;
  review the emitted SQL (it lands in `packages/db/prisma/migrations/<ts>_<x>/`). Anything
  Prisma cannot express — **RLS policies, FORCE RLS, roles, grants, SECURITY DEFINER
  functions, pgvector/HNSW indexes, CHECK constraints** — is hand-written: generate with
  `--create-only`, edit the SQL, then apply. Never let Prisma "fix drift" by dropping them.
- `pnpm --filter @repo/db prisma:migrate` applies them (`prisma migrate deploy`). A seed
  script populates dev data (`db:seed`).
- `prisma/migrations/0_init` is the **baseline**: the full schema, roles, policies and
  functions in one hand-reviewed file. Verify a change with
  `prisma migrate diff --from-migrations ./prisma/migrations --to-schema ./prisma/schema.prisma`
  (needs `SHADOW_DATABASE_URL` — hosted Postgres won't let the CLI create one).
- The Prisma Client is **generated** into `packages/db/src/generated/prisma` (gitignored);
  `build`, `typecheck` and `test` run `prisma generate` first, so nothing depends on a
  checked-in artifact. It talks to Postgres through the `@prisma/adapter-pg` driver adapter,
  so the pool (and its pooler-safety) is configured in `src/client.ts`.
- Integration tests run against a real Postgres (Docker locally, service container in CI),
  not a mock. Cross-tenant isolation has a dedicated test (`test/tenant-isolation.test.ts`)
  that must stay green. Run it with `pnpm --filter @repo/db test:integration`.

### Two-role RLS setup (critical)

- **The app connects as `tently_app`** — a NOSUPERUSER, NOBYPASSRLS login role. RLS is
  enforced against it, so tenant isolation actually holds. This is `DATABASE_URL`.
- **Migrations/seeds run as the owner** (`tently`, a superuser that bypasses RLS by
  design). This is `DATABASE_URL_OWNER`. Never point the app at the owner role.
- Tables have `ENABLE` **and** `FORCE ROW LEVEL SECURITY`. Policies filter on
  `app_current_org_id()` (reads the `app.current_org_id` GUC). Unset GUC → NULL → zero
  rows → fail closed.
- Every scoped read/write goes through `client.withOrgScope(orgId, tx => …)`, which sets
  the GUC transaction-locally. Operations that legitimately precede scope (org create,
  org lookup by id/login, api-key lookup by hash) go through SECURITY DEFINER SQL
  functions — never by connecting as the owner from app code.
- **Prisma + RLS gotcha:** Prisma has no knowledge of policies, so `schema.prisma` looks
  identical for an RLS-protected table and an open one. The safety comes from the migration
  SQL plus `withOrgScope`; a new tenant table needs its `org_id`, its policy and its grants
  hand-written in the same migration, and `test/tenant-isolation.test.ts` must cover it.
  Run the integration suite as `tently_app`, never as the owner — a superuser bypasses RLS,
  so the isolation test would pass vacuously.

## Testing conventions

- Anything touching the reviewers or `core` ships with **fixture-based tests**: recorded
  diffs and decisions under `__fixtures__/`. Treat them as shared assets, not throwaway
  test data.
- Unit tests are pure and fast (no network/db). DB and reviewer-integration tests are
  explicit and may require Docker Postgres — keep them separate from the default unit run.
- Tests are the exit criterion for a task, not an afterthought. A task isn't done until its
  acceptance command passes.

## Telemetry

- LLM traffic goes through `@repo/llm` (`buildLlmRouter`), which reaches **OpenRouter** via
  the **Vercel AI SDK** (`ai`) and `@openrouter/ai-sdk-provider` (`anthropic/*` slugs). Two
  shapes, one provider + one cost middleware: single-shot callers (mining, decision
  extraction, indexing) use `router.complete` (`LlmRouter` in `@repo/core`, backed by
  `generateText`); the reviewer's agentic loop drives `generateText` directly on a model
  from `buildLlmRouter(...).getModel(tier, attribution)`. Every model handed out is wrapped
  with a `wrapLanguageModel` middleware that tags the call (org/repo/PR), computes cost from
  `@repo/core`'s price table, and records a trace event to a `CostSink`. Langfuse is one
  sink; an in-memory metrics sink is always layered in. Don't call a provider SDK directly
  outside `llm`. Model tiers (`classification`, `judge`) map to slugs via `llm.config.json`
  — pick a tier, never a slug. (Embeddings use the `openai` SDK against OpenRouter — the AI
  SDK embedding path can't force the `float` encoding some providers require.)
- No `OPENROUTER_API_KEY` → `buildLlmRouter` returns a `NoopLlmRouter` and `getModel`
  returns a no-op model (empty completions, zero cost) so the app still boots.
- `OPENROUTER_API_KEY_FALLBACK` (optional, a second OpenRouter account with the same
  settings): instance-wide calls move to it when the primary key is out of credits or
  rejected — never on a 429 (`failover.ts`); a workspace's own key never falls back to the
  instance key.
- Shared OTel + Sentry bootstrap lives in `@repo/observability` (`initObservability`).
  OTel spans and Sentry errors in api/worker. Both no-op when their env keys are absent
  (`SENTRY_DSN`, `OTEL_EXPORTER_OTLP_ENDPOINT`). Sentry sees failed jobs and API 5xx because
  they are reported explicitly (`captureError`); its `beforeSend` drops request bodies and
  LLM payloads — never let a prompt, diff or token reach it.

## Local dev

- Copy `.env.example` to `.env` and fill what you have. Missing hosted-service keys
  degrade gracefully; `DATABASE_URL` (Docker Postgres) is the one you need for db/worker work.
- `docker compose up -d` (see `docker-compose.yml`) brings up Postgres 16 + pgvector.
- LLM tracing is optional: set `LANGFUSE_BASE_URL` and the Langfuse key pair in `.env` to
  record traces to Langfuse Cloud or your own Langfuse; leave them blank and telemetry
  no-ops.

## Commits and pull requests

- Commit and PR titles start with `feat:`, `fix:` or `chore:`, with a scope when the
  change is about one package or app: `fix(llm): …`, `feat(web): …`.
- See `CONTRIBUTING.md` for the checks a pull request must pass.
