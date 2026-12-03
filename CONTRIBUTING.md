# Contributing to Tently

Thanks for helping. Bug reports, fixes, docs and new ideas are all welcome.

## Before you start

- **Small fixes** (typos, clear bugs, docs): open a pull request directly.
- **Anything larger** (a new feature, a schema change, a new dependency, a change to how
  reviews or mining behave): open an issue first so we can agree on the approach before
  you spend time on it.
- **Security issues**: never in a public issue. See [SECURITY.md](SECURITY.md).

## Development setup

You need Node.js 22+, pnpm 10 and Docker.

```sh
docker compose up -d                        # Postgres 16 + pgvector
cp .env.example .env                        # fill what you have; most keys are optional
pnpm install
pnpm --filter @repo/db prisma:migrate       # create roles, tables and RLS policies
pnpm dev                                    # api, worker and dashboard
```

[CLAUDE.md](CLAUDE.md) is the engineering contract for this repo: layout, architecture
rules, the two-role RLS setup, the migration workflow and the testing conventions. It is
written for AI coding agents and humans alike. Read it before your first change.

## Checks

Every pull request must pass:

```sh
pnpm lint          # Biome (lint + format); `pnpm lint:fix` repairs most issues
pnpm typecheck
pnpm test          # unit tests, no network or database
pnpm build
```

Changes that touch the database also run the integration suites against Docker Postgres:

```sh
pnpm --filter @repo/db test:integration       # includes the cross-tenant isolation test
pnpm --filter @repo/worker test:integration
```

## What we look for in a pull request

- **Tests with the change.** Anything in `packages/core` or the reviewers ships with
  fixture-based tests.
- **Tenant isolation holds.** Every query is org-scoped, and a new tenant table gets its
  `org_id`, RLS policy and grants in the same migration, plus coverage in
  `packages/db/test/tenant-isolation.test.ts`.
- **Prompts are code.** A prompt change in `packages/*/prompts` gets a line in that
  directory's `CHANGELOG.md` and, ideally, before/after examples in the PR description.
- **READMEs stay true.** Each package's `README.md` describes how it works; update it in
  the same pull request.
- **Conventional commit titles:** `feat:`, `fix:` or `chore:`, with a scope when the
  change is about one package, e.g. `fix(worker): retry a review after a sandbox timeout`.

## Contributor License Agreement

Tently is offered both as this AGPL-3.0 project and as a hosted service. To keep both
possible, we ask every contributor to sign a Contributor License Agreement once, before
we merge their first pull request. A bot posts the link on your PR; signing takes a
minute. You keep the copyright to your work.

## License

By contributing, you agree that your contribution is licensed under the
[GNU Affero General Public License v3.0](LICENSE), as well as under the terms of the CLA.
