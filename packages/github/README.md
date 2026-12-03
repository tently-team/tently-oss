# @repo/github

GitHub App integration: App authentication, webhook verify/parse/map, and reporting results
back to a PR. This is the concrete adapter that keeps GitHub API specifics out of
`core`/`reviewer` — those depend on interfaces; this package talks to GitHub.

Three modules, all consumed by the API app (which owns the HTTP surface and wires them up):

## App auth (`src/app.ts`)

We are a GitHub **App**, so every repo touch uses a short-lived *installation token* minted
from the App's private key — never stored credentials. That is the "ephemeral source only"
guarantee (CLAUDE.md §6): we clone with a token that expires.

- `loadGitHubConfig(env?)` → `GitHubConfig` from `GITHUB_APP_ID` / `GITHUB_APP_PRIVATE_KEY`
  (`\n` escapes restored) / `GITHUB_WEBHOOK_SECRET`. Throws on a missing var.
- `createGitHubApp(config)` → `GitHubApp` with:
  - `getInstallationOctokit(installationId)` — an installation-scoped Octokit for REST calls.
  - `getInstallationToken(installationId)` — the raw `ghs_…` token plus `httpsUrl(fullName)`
    (a clean `https://github.com/<owner/name>.git`, **no token**) and `authHeader`
    (`Basic base64(x-access-token:<token>)`). Auth rides in an `http.extraHeader` supplied via
    env, so the token never lands in the remote URL, `.git/config`, or a git command's argv.
  - `getRepoReadToken(installationId, fullName)` — same shape, but minted with an explicit
    scope: **one repository, `contents: read`**. Use it wherever the token leaves this process
    (the worker's E2B review sandbox hands it to E2B's egress proxy), so a leak exposes one repo
    read-only rather than the whole installation.
  - `listInstallationRepos(installationId)` — every repo one installation can access, all
    pages, as `AppInstallationRepo[]`.
  - `getInstallationRepo(installationId, fullName)` — one repo as that installation sees it,
    or `null` unless the App is installed on it through exactly that installation (an
    app-authenticated `GET /repos/{o}/{r}/installation`, then `GET /repos/{o}/{r}`: two
    requests at any size; the installation check comes first because an installation token
    can read any public repo).
  - `getRepoPermission(installationId, fullName, username)` — a user's effective permission
    on a repo (`admin`/`maintain`/`write`/`triage`/`read`/`none`; `none` on 404). The API lets
    a user connect only repos they can write to.
  - `listReposForAccount(login)` — finds the App installation for a single GitHub account
    (org or user) login and lists its repositories as `AppInstallationRepo[]`
    (`{ githubRepoId, fullName, defaultBranch, installationId }`, plus `stars` and `private`
    when GitHub's payload carried them — used by the admin console, never persisted). Returns `[]` when the App
    isn't installed for that login. No user token needed.
  - `listInstallationsForAccounts(logins)` — the dashboard's add-repo source: the App's
    installations across *every* account the caller can reach (their personal login plus the
    orgs they belong to), so org-owned installs surface too, and the repos they grant (deduped
    by `githubRepoId`). Each installation (`MatchedInstallation`) carries its `accountType`,
    `repositorySelection` (`all` / `selected`) and `settingsUrl` — the installation's settings
    page on GitHub (`html_url`), where its repos are picked. Both lists are empty when `logins`
    is empty or nothing matches. No user token needed.
  - `listBranches(installationId, fullName)` — a repo's branch names, for the settings
    "Specific branches" picker (`custom` PR-review targeting). Returns `[]` when the repo
    can't be reached.
  - `getCommit(installationId, fullName, ref)` — resolves a commit to `{ sha, message, htmlUrl }`
    (subject line only), for the dashboard's "last indexed commit" link. `null` when unreachable.

Construction is pure; no network happens until you ask for an Octokit or token.

### Rate limits and retries (`src/rate-limit.ts`)

An installation gets a fixed hourly budget (5,000+ requests) and secondary limits on bursts.
`createGitHubApp(config, { requestPolicy })` picks how every request behaves:

- **`patient`** (the worker — jobs have minutes):
  - a rate limit whose stated wait is ≤ `MAX_INLINE_WAIT_S` (60s — GitHub's usual
    secondary-limit `retry-after: 60`) is waited out (a second past it) and retried, at most
    `MAX_INLINE_RETRIES` (2) times;
  - a longer wait fails fast: a spent hourly budget can take up to an hour to reset, past any
    job's budget. `githubRateLimitResetAt(err)` reads when it lifts (`retry-after`, else
    `x-ratelimit-reset` with `x-ratelimit-remaining: 0`, else a minute for a 403/429 saying
    "rate limit"); null for any other error. The indexer re-queues itself for then;
  - a 5xx or network failure on a **read** (GET/HEAD) is retried `MAX_READ_RETRIES` (3)
    times with backoff. Writes never are: a 502 can arrive after GitHub created the check run
    or comment, and a retry would post it twice.
- **`fail-fast`** (the default; the API): every request runs once. A webhook delivery has 10
  seconds — waiting there only turns a rate limit into a timed-out delivery.

Neither uses `@octokit/plugin-throttling` / `plugin-retry` (both turned off in `octokitFor`):
throttling's queues are module-wide under one id, so every installation in a process would
share one (10 concurrent requests, writes 1/s), and retry retries writes.

## Webhooks (`src/webhooks.ts`) — pure, no I/O

The verify / parse / map steps are independent so the API route can reject a bad signature
before doing any work.

- `verifyWebhookSignature(secret, rawBody, signature)` — constant-time HMAC-SHA256 check of
  `X-Hub-Signature-256` against the **raw** body. Returns `false` (never throws) on a
  missing/malformed signature. `signWebhookPayload(secret, body)` computes the header (used
  by producers and tests).
- `parseWebhookEvent(eventName, payload)` → a narrowed `ParsedWebhookEvent` or `null`.
  Handles `pull_request` (`opened`/`synchronize`/`reopened`/`closed`),
  `installation` / `installation_repositories` (normalized to added/removed repos, plus the
  installation's `accountLogin`), and
  `pull_request_review_comment` (action `created`) — a **reply** to one of Tently's finding
  comments, narrowed to a `finding_command` event (`{ installationId, fullName, commentId,
  inReplyToId, body, commenterLogin }`). Only replies (`in_reply_to_id` present) parse; the
  `inReplyToId` matches a finding's stored `githubCommentId`. It also handles `issue_comment`
  (action `created`) on a PR carrying a `@tently` mention, narrowed to a `mention` event
  (`{ installationId, fullName, prNumber, commentId, commenterLogin, instruction }`) — the
  **conversational trigger**. Only PR comments (`issue.pull_request` present) that mention the
  bot parse, and comments authored by a **bot** (`comment.user.type === 'Bot'`, including
  Tently's own replies) are ignored — the loop guard that stops the agent triggering itself.
  Every field is runtime-guarded — the body is untrusted input.
- `parseFindingCommand(body)` → `'accept' | 'override' | 'dismiss' | 'flag' | null`.
  Recognizes `@tently <cmd>` (or the older `/tently <cmd>`) at the start of a review-comment body (case-insensitive,
  whitespace-tolerant); anything else is `null`. The API maps the command to a finding
  state + feedback signal and applies it (see `apps/api`).
- `parseMention(body)` → `Mention | null`. Non-null when the body contains a `@tently`
  mention anywhere (case-insensitive); the broad entry point for the conversational trigger.
  It does **not** decide intent (review vs. question) — the worker's classifier does. The
  returned `instruction` is the rest of the comment (token stripped, whitespace collapsed) —
  what the commenter addressed to the bot (e.g. "why did you flag this?" or "review the
  migrations"), carried on the `mention` job for the worker to classify + dispatch.
- `webhookEventToJobs(event, resolve)` → `JobEnvelope[]` (`[]` = ignored). Pure mapping to
  background jobs whose payloads validate against the `@repo/core` job schemas:
  - PR opened/synchronize/reopened → `review-pr`, **unless** a gate excludes it: the
    repo's **trigger mode** must fire on this action (see below), its branch targeting
    must select the PR's base branch, **and** a dependency-update PR is reviewed only when
    the repo turned `reviewDependencyPrs` on (else `[]`)
  - PR closed **and merged** → `extract-decisions` (always; the review gates don't affect
    mining)
  - nothing at all for a repo that is off (`RepoScope.enabled === false`)
  - `installation` / `installation_repositories` → `[]`: granting repos on GitHub never
    starts an index by itself (re-granting 200 repos must not index 200 repos). The API syncs
    these events against the repos it knows instead (`apps/api`, `installation-sync.ts`).
  - `finding_command` / `mention` / everything else → `[]` (feedback
    commands are applied synchronously by the API; a `mention` needs a PR-API lookup + actor
    authorization, so the API route builds and enqueues its `mention` job itself)

  The webhook can't supply our org/repo UUIDs, a repo's default branch, or its review config,
  so the caller passes a `RepoScopeResolver`
  (`(installationId, fullName) => RepoScope | undefined`) — the DB lookup the API owns. The
  `RepoScope.reviewConfig` feeds `@repo/core`'s `shouldReviewBase(baseRef, defaultBranch,
  config)`: `default_only` reviews only the default branch, `all` every branch, `custom` the
  default branch plus configured globs. The `RepoScope.triggerMode` feeds
  `shouldReviewOnEvent(action, mode)`: `on_open_and_commit` fires on open/reopen + every
  commit, `on_open` skips `synchronize`, `manual` fires on none (only a `@tently review`
  mention triggers those). `RepoScope.reviewDependencyPrs` (off by default) feeds the
  dependency gate: with it off, a PR that `isDependencyUpdatePr` matches (by the parsed
  `authorLogin` / `headRef` / `headInRepo`) is skipped; a `@tently review` mention still
  reviews it. `skipsDependencyPr(event, scope)` says when that switch alone stopped a review,
  so the API can post a completed neutral check (a required Tently check would otherwise
  leave the PR waiting forever). The
  default branch is always reviewable. `webhookEventToJob(event,
  resolve)` is the single-job convenience (first job or `null`) for the common one-repo PR
  case.

## Reporting (`src/reporting.ts`) — pure render + I/O wrappers

- **Check Runs**: `createCheckRun` / `updateCheckRun`, with `startCheckRun` (→ `in_progress`)
  and `completeCheckRun` (→ `completed` + conclusion) helpers for a PR head sha.
- **Finding → comment**: `renderFindingComment(finding)` is **pure** (`Finding`/`StoredFinding`
  → markdown: title, severity + confidence, sourced body, decision citation for DRIFT,
  impacted symbols for REGRESSION) and snapshot-tested. `postFindingComment(octokit, args)`
  is the only I/O — it renders then posts a PR review comment anchored at the finding's
  location, returning the GitHub comment id. `postIssueComment(octokit, args)` posts a
  top-level PR **conversation** comment — the surface the mention responder replies on.
- **Upserted comments**: `upsertReviewComment` finds Tently's comment by a hidden marker
  (`REVIEW_COMMENT_MARKER` by default) and updates it in place. A caller may pass its own
  `marker`, so a notice upserts its own comment and never overwrites the review comment.
- **Reactions**: `addPrReaction(octokit, args)` stamps a reaction (default 👀 `eyes`) on a PR
  via the issue-reactions endpoint — the "review underway" indicator the worker sets when a
  review starts. `addReviewCommentReaction(octokit, args)` reacts on a PR **review comment** —
  used to acknowledge a reviewer's applied `/tently` command (e.g. 👍 for accept).
  `addIssueCommentReaction(octokit, args)` reacts on an **issue comment** — the surface a
  `@tently` mention arrives on (👀 received / 👎 denied). All are best-effort: callers ignore
  failures.
- **Mention lookups**: `getPullRequest(octokit, args)` resolves a PR's `headSha` + `baseRef`
  (an `issue_comment` payload lacks them). `getCollaboratorPermission(octokit, args)` returns
  the commenter's permission level (a failed/unknown lookup → `'none'`), and
  `canTriggerReview(permission)` is the pure gate — write access or above may spend agent work.

The posting wrappers take a structural `OctokitLike` (`{ request(route, params) }`) and call
`octokit.request(...)` rather than `.rest.*`, so any Octokit flavor works and tests can mock it.

## Running

```bash
pnpm --filter @repo/github test        # vitest, pure unit tests (no network)
pnpm --filter @repo/github typecheck
```

Tests use recorded webhook fixtures under `src/__fixtures__/`; signature verification is
tested with a locally-computed HMAC. No test hits the network — token minting and REST calls
are exercised only against mocks, so real API behavior is validated when the API app wires
this up.
