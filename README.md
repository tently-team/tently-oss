# Tently

**Institutional memory for codebases in the agent era.** Tently learns the design
decisions your team already wrote down, in docs, ADRs and merged pull requests, and
checks every change against them. It reviews pull requests for the two problems generic
code reviewers structurally miss:

- **Regressions**: a change quietly breaks a caller outside the diff.
- **Decision drift**: a change violates a design decision the team made deliberately.

It runs *alongside* your existing reviewer, not instead of it, with two gates:

- **PR review gate**: a GitHub App that reviews every pull request and posts a Check Run
  plus inline comments.
- **Write-time hook**: the [`@tently/mcp`](https://github.com/tently-team/tently-mcp)
  server lets coding agents (Claude Code, Cursor, …) search your decisions while they write
  code.

Tently is open source under the [AGPL-3.0](LICENSE). Self-host it with the guide below, or
use the hosted version at [tently.dev](https://tently.dev).

## How it works

**Architecture.** The `api` receives GitHub webhooks, dashboard and MCP traffic; the
`worker` does all slow work; `web` is the dashboard. They share one Postgres, which also
holds the job queue, and each review runs in its own sandbox.

```mermaid
flowchart LR
  gh[GitHub App<br/>webhooks] -->|signed webhook| api
  browser[Dashboard user] --> web[web<br/>Next.js]
  web -->|REST, session cookie| api
  agent[Coding agent<br/>+ @tently/mcp] -->|search decisions<br/>API key| api
  api[api<br/>Fastify] -->|enqueue job| pg[(Postgres 16 + pgvector<br/>decisions, findings, job queue<br/>row-level security per workspace)]
  worker[worker<br/>pg-boss jobs] -->|poll jobs, write findings| pg
  worker --> sandbox[Review sandbox<br/>clone + code graph]
  worker -->|model calls| llm[OpenRouter]
  worker -->|Check Run + inline comments| gh
```

**One pull request review.** Every push is a fresh review: a new sandbox, a new clone,
a new code graph. The agent's findings must pass an evidence filter before anything is
posted.

```mermaid
flowchart LR
  pr[PR opened or pushed] --> api[api<br/>verify signature, dedupe,<br/>find workspace, branch rules]
  api --> q[review-pr job]
  q --> gate[worker<br/>repo on, index ready]
  gate --> sb[sandbox<br/>fetch base + head,<br/>build call graph]
  sb --> agent[reviewer agent<br/>diff, callers, relevant decisions<br/>tools: impact zone, read file,<br/>search decisions, report finding]
  agent --> filter[evidence filter<br/>regressions need a real quote,<br/>drift must cite a decision]
  filter --> post[Check Run + inline comments,<br/>cost recorded, sandbox destroyed]
```

After a review, people steer it from the PR: `/tently accept · dismiss · override · flag`
feeds back into the cited decision, `@tently review <focus>` re-reviews with a focus, and
`@tently <question>` answers from the findings and decisions.

**How decisions are learned.** Decisions are mined from repo docs and merged PRs, read
over the GitHub API without cloning. A decision goes live by itself only from a trusted
source with high confidence; everything else waits for a person.

```mermaid
flowchart LR
  docs[Repo docs<br/>CLAUDE.md, CONTRIBUTING,<br/>ADRs, READMEs] --> miner
  prs[Merged PRs] --> miner[miner<br/>rule, reason, path scope,<br/>confidence; dedupe + embed]
  miner --> trust{trusted source and<br/>high confidence?}
  trust -->|yes| active[ACTIVE<br/>enforced]
  trust -->|no| proposed[PROPOSED]
  proposed -->|a person approves| active
  proposed -->|a person rejects| rejected[REJECTED]
  person[Written or imported<br/>in the dashboard] --> active
```

## Self-hosting

You need Docker, a domain (or `localhost` for a trial run), a GitHub App you create for
your instance, and an [OpenRouter](https://openrouter.ai) API key. Step-by-step:
**[docs/self-hosting.md](docs/self-hosting.md)**.

Every workspace on a self-hosted instance is unlimited: repositories, pull requests,
members and workspaces. You pay only for your own model usage, which the dashboard
tracks per review.

## Development

```sh
docker compose up -d          # Postgres 16 + pgvector
cp .env.example .env          # fill what you have; missing keys degrade gracefully
pnpm install
pnpm --filter @repo/db prisma:migrate
pnpm dev                      # api, worker and dashboard
pnpm build | test | typecheck | lint    # Turborepo, across the graph
```

- **[CLAUDE.md](CLAUDE.md)**: the engineering contract (layout, architecture rules, the
  two-role RLS setup, migrations and tests). Read it before writing code.
- **Every package and app has its own `README.md`** explaining how that piece works.
- **[CONTRIBUTING.md](CONTRIBUTING.md)**: how to propose changes.

## Layout

```
apps/      api (REST + webhooks) · worker (jobs) · web (dashboard)
packages/  core (domain, pure) · db (schema + RLS) · reviewer, reviewer-2 (the agents)
           llm (model router + prompts) · codegraph · github · email · observability
```

## License

[GNU Affero General Public License v3.0](LICENSE). If you run a modified version as a
network service, the AGPL requires you to offer your users its source code. The Tently
name and logo are covered separately; see [TRADEMARKS.md](TRADEMARKS.md).

Security issues: see [SECURITY.md](SECURITY.md). Everything else: open an issue, or write
to info@tently.dev.
