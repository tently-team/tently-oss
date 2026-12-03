# apps/api

The public REST API and GitHub webhook receiver. Fastify, zod-typed end to end.

Behind a single HTTPS reverse proxy, set `API_TRUST_PROXY_HOPS=1` so secure session
cookies recognize the forwarded HTTPS connection. The default `0` ignores forwarded
headers. Enable this only when the API port is private and every connection passes
through that proxy; `selfhost/compose.yml` provides that setup with Caddy.

## How it works

`buildApp()` (`app.ts`) assembles the Fastify instance **without listening** — that's the
seam tests drive with `app.inject`. `server.ts` is the only place that calls `.listen`;
`index.ts` is the process entrypoint.

zod is the validator *and* serializer for every schema'd route
(`fastify-type-provider-zod`), and the OpenAPI plugin registers first so it captures those
schemas into the generated spec. A schema defined in `@repo/core` thus validates input,
types the handler, and documents the endpoint — one definition, three uses.

## Layout

- `plugins/` — cross-cutting setup registered before routes:
  - `openapi.ts` — OpenAPI/Swagger generation (registers first).
  - `session.ts` — session/cookie handling. Server-side sessions are
    Postgres-backed (connect-pg-simple on `DATABASE_URL`, the app role) so they survive
    api restarts and are shared across instances; the `session` table and its app-role
    grants are owned by migration `0008_session_store` (auth infra — no `org_id`, no RLS).
    Falls back to the in-memory store under `NODE_ENV=test` or when `DATABASE_URL` is unset.
    Cookie is `tently_session`: httpOnly, sameSite lax, secure in prod, 7-day rolling maxAge.
  - `security.ts` — transport hardening (helmet, CORS, rate limit, CSRF); see below.
    Registered **after** `session` (its rate-limit key and CSRF check read the cookie)
    and **before** the routes.
  - `db.ts` — decorates the app with the `@repo/db` repositories (`orgs`, `users`, `repos`,
    `apiKeys`, `decisions`, `findings`, `indexState`).
  - `jobs.ts` — constructs the `JobQueue` **producer-only** (the worker owns consumption).
  - `embedder.ts` — decorates the `@repo/llm` embedder (text→vector for decision search and
    for embedding manually-created/imported decisions; a zero-vector no-op when
    `OPENROUTER_API_KEY` is absent).
  - `llm.ts` — decorates `app.getModel` (the `@repo/llm` model factory) used by the doc-import
    extraction route; a no-op model when `OPENROUTER_API_KEY` is absent (import then finds
    nothing rather than failing). Also decorates `app.secretCipher` (from
    `LLM_KEY_ENCRYPTION_KEY`) and, when it and the DB are configured, gives the factory the
    per-org key resolver so a BYOK workspace's import bills its own key.
- `routes/` — `health`, `auth` (GitHub OAuth login), `jobs`, `webhooks`, `decisions` (MCP
  search), `keys` (API-key management), `dashboard` (the session-authed dashboard surface),
  `events` (the SSE index-status stream), `audit` (the activity log), `usage` (review usage
  and spend), `workspaces`, `llm-key`, `repo-defaults`, and `example` (template).
- `auth/` — `github-oauth.ts` (OAuth flow) and `provisioning.ts` (org/user provisioning).
- `lib/` — `error-handler.ts` (the global error handler), `delivery-dedup.ts` (in-memory
  webhook idempotency), `audit.ts` (`recordAudit`, best-effort activity-log writes),
  `last-workspace.ts` (the `tently_ws` cookie a sign-in reopens), `finding-commands.ts` (maps a reviewer's `/tently` reply command
  to a finding state + feedback signal + ack reaction), `api-key.ts` (raw-key generation +
  the single SHA-256 hash both the key routes and the search auth path share), and
  `doc-text.ts` (extract text from an uploaded PDF/Word/text/Markdown file for decision
  import). Doc import runs the **shared** mining prompt (`mine-markdown.md` from `@repo/llm`,
  via `loadMiningPrompt`) plus the import-only `import-doc-addendum.md` — no duplicated prompt.
  The route appends the repo's detected service manifest to that prompt — fenced with
  `wrapUntrusted`, since its labels are written from repo contents — and resolves the
  `serviceKey` the model picks back to that service's real globs, so an imported decision lands
  under a service instead of falling into "Repo-wide".
  `decision-dedupe.ts` is the one dedupe entry point every create path shares: an exact
  normalized-title lookup for the whole candidate list (embedder-free, so it still holds with
  no `OPENROUTER_API_KEY`), then bounded-concurrency pgvector recall confirmed on titles via
  `@repo/core`'s `findNearDuplicate`. It also hands back the candidate title vectors, so the
  routes can collapse twins *within* one request without re-embedding.
- `config.ts` — env loading/validation.

Each of `db` / `jobs` / `embedder` / `getModel` accepts an `override` so `buildApp({ deps })`
can inject fakes; that's the seam `webhooks.test.ts` / `decisions.test.ts` / `dashboard.test.ts`
drive with `app.inject`, no Postgres/pg-boss/OpenRouter required.

## Endpoints (Wave 3)

### `POST /webhooks/github` — GitHub App webhook receiver

Verify → parse → enqueue. The `X-Hub-Signature-256` HMAC is computed over the **exact
bytes** GitHub sent, so the route registers a **plugin-scoped** `application/json`
content-type parser (`parseAs: 'string'`) that keeps the raw body on `request.body`; the
default object parser would discard those bytes and break verification. Other routes keep
normal JSON parsing because the parser is encapsulated inside this `register`.

Flow: `verifyWebhookSignature(secret, rawBody, header)` → dedup by `X-GitHub-Delivery` →
`parseWebhookEvent(event, JSON)` → `webhookEventToJobs(event, resolver)`, then each job is
enqueued via the `JobQueue` producer with an explicit retry policy (`enqueueOptionsFor`):
`review-pr` gets 10 backed-off minute-scale retries because its handler deliberately throws
until the repo finishes indexing (pg-boss's 2-quick-retries default would dead-letter the
job and the PR would silently never be reviewed); index/extract get 3 delayed retries for
transient flakes (`INDEX_REPO_RETRY` for index — the dashboard's connect/reindex paths use it
too, so a failed index no longer retries instantly into the same failure). Before enqueueing a `review-pr`, queued reviews of the **same PR** are
purged (`JobQueue.purgeForPr`) — a new head SHA supersedes them, and reviewing a stale
commit is wasted LLM spend (in-flight reviews are left to finish; they can't be cancelled).
Responses: `202` (event understood; body
`{ enqueued, skipped }`), `200` (a **redelivered** `X-GitHub-Delivery` already handled;
body `{ duplicate: true, enqueued: 0 }`, nothing re-enqueued), `204` (signature valid but
event/action ignored), `401` (bad signature), `400` (non-JSON body), `503`
(`GITHUB_WEBHOOK_SECRET` unset or DB unconfigured).

Idempotency is **best-effort, in-memory** (`lib/delivery-dedup.ts`): a per-instance TTL/LRU
set keyed on the delivery id, remembered only after a successful handling so a genuine
failure GitHub retries isn't swallowed. It's per-instance and non-durable — the production
upgrade is a durable `webhook_deliveries` unique index (or Redis SET), which the call site
takes without change.

**Finding feedback commands.** A `pull_request_review_comment` (action `created`) that
**replies** to one of Tently's inline finding comments parses to a `finding_command` event
(its `inReplyToId` is the parent comment id). The route handles it synchronously — no job,
since it's a couple of org-scoped DB writes: `parseFindingCommand(body)` recognizes
`/tently accept|override|dismiss|flag`; `findByGithubCommentId(orgId, inReplyToId)` correlates
the reply to its finding; then `lib/finding-commands.ts` maps the command to its effect,
applied via `recordFeedback` (folds into the cited decision's accept-rate, §2.6) + `setState`,
and acked on GitHub with a reaction on the reply comment. The mapping:

| Command    | Finding state       | Feedback signal | Ack | Meaning                          |
| ---------- | ------------------- | --------------- | --- | -------------------------------- |
| `accept`   | `RESOLVED`          | `THUMBS_UP`     | 👍  | right, and addressed             |
| `dismiss`  | `DISMISSED`         | `THUMBS_DOWN`   | 👎  | not a real issue                 |
| `override` | `DISMISSED`         | `THUMBS_DOWN`   | 🚀  | proceeding despite the finding   |
| `flag`     | `POSTED` (no move)  | `THUMBS_DOWN`   | 👀  | flagged for attention, unresolved |

Fully fail-safe: a non-command reply, an unknown finding, or an unresolved org all ack
`2xx` (`204` when nothing was applied, `202 { enqueued: 0, skipped: 0 }` when applied) — never
an error. The GitHub reaction is best-effort (a failure is logged, not propagated). This
closes the §2.6 feedback loop (execution-plan P7).

**Conversational trigger (`@tently …`).** An `issue_comment` (action `created`) on a PR whose
body mentions the bot parses to a `mention` event and is handled by `applyMention`. Because
the `issue_comment` payload lacks the PR head/base and can come from anyone, the GitHub I/O
lives here, not in the pure mapper: the route (1) authorizes the commenter via
`getCollaboratorPermission` + `canTriggerReview` — **write access or above only**, else it
acks 👎 and enqueues nothing; (2) resolves the repo's tenant scope; (3) resolves the PR's
`headSha`/`baseRef` via `getPullRequest`; (4) enqueues a `mention` job carrying the comment
text (`instruction`), coordinates, and head; (5) acks 👀 (received) on the comment.

A mention is *explicit human intent*, so — unlike the `pull_request` path, which fires on every
PR in every installed repo and must stay silent — a mention we accept but cannot act on
**explains itself on the PR**: 👎 plus one short comment naming the cause (`replyToMention`).
Two dead ends do this: the repo not resolving to a tenant scope, and the PR head not being
readable. The first is nearly always *drift*, not a missing install — repos are keyed by
`(installationId, fullName)`, and **both** halves change when a repo is renamed or transferred,
after which the stored row matches nothing and every trigger goes quiet; the comment says so and
points at reconnecting the repo. The authorization denial deliberately stays reaction-only, so an
outsider cannot use the bot as a megaphone. The **worker** then classifies the intent
(`review` / `answer` / `ignore`) and dispatches — a review reuses the `review-pr` pipeline
(bypassing the repo's trigger + branch gates; the human asked directly, with any steering text
carried as the review `instruction`), an answer posts a prose reply over prior findings +
decisions, and chatter is dropped (see `apps/worker`). Fail-safe: no GitHub App, an
unregistered repo, an unauthorized commenter, or a GitHub error all ack `2xx` (`204` nothing
enqueued, `202 { enqueued: 1 }` on success) — never an error. Requires the App to subscribe to
the **Issue comment** event — which GitHub only offers once the App holds **Issues: Read** —
plus **Metadata: Read** for the collaborator permission check. A permission bump needs
re-accepting on each installation before GitHub delivers the event.

**Per-repo review settings** (`PATCH /v1/repos/:id/settings`, owner-gated) cover four knobs:
`reviewBranchMode`/`reviewBranchPatterns` (branch targeting), `reviewTriggerMode`
(`on_open_and_commit` | `on_open` | `manual`), `reviewCheckMode` (`advisory` | `blocking`
— how the review's Check Run concludes: advisory never blocks, blocking marks a HIGH/CRITICAL
finding `action_required`), and `reviewDependencyPrs` (default `false` — Dependabot/Renovate
PRs are skipped unless it's on; the webhook posts a completed neutral "Dependency update, not
reviewed" check so a required Tently check still passes, and a `@tently review` mention still
reviews one). Each is
optional in the body, so a save touching one knob leaves the others untouched.

The **tenant-scope resolver** maps a GitHub repo to `{ orgId, repoId, defaultBranch }`. It
recovers the tenant from the webhook's GitHub App **installation id** plus the repo full
name (`RepoRepository.findByInstallation`), *not* the repo owner login: a repo is onboarded
into whichever org the installing user belongs to — the org keyed to their personal login —
which need not match the repo owner (e.g. a repo under an org the user was merely granted
access to), so the owner login is not a reliable key. Repos are registered through the
dashboard onboarding flow (`POST /v1/repos`, below), which records their `installationId`; a
registered repo resolves here, and anything unregistered is skipped (counted in `skipped`,
logged) rather than enqueued, degrading safely. A review for a new head SHA purges the PR's
queued reviews first and closes the checks they had opened ("Superseded by a newer commit"),
so none stays "queued" on an old commit.

**Installation events** (`installation`, `installation_repositories`) enqueue no review:
`lib/installation-sync.ts` applies them. A repo granted later that no workspace has is
registered in the workspace holding the installation's other repos (`orgForInstallation` —
only when exactly one does; otherwise onboarding's sync registers it), with the workspace's
defaults, **off** — unless the workspace's new repos start on, when it is turned on like the
dashboard's switch (a spaced background index if it reviews on its own). The names and
default branches come from one paginated installation listing, so a large grant fits
GitHub's webhook timeout. GitHub sends this event as it redirects to the setup callback, so
onboarding's sync treats a repo it registered in the last 15 minutes (nothing indexed) as new:
whatever it started is undone and the owner decides. A re-granted repo gets its
installation id and name refreshed — only under the installation it was registered with, or
another installation of the same GitHub account (a reinstall), so a repo transferred to
another account stays with its first workspace untouched — and a disconnected one comes back
(READY if it had an index, otherwise "not indexed"). A removed repo has its queued jobs purged
and shows DISCONNECTED; its decisions stay. A known repo is never indexed here:
re-granting a whole org must not index it.

### `POST /v1/decisions/search` — MCP write-time decision search

The endpoint the public MCP client calls ([`@tently/mcp`](https://github.com/tently-team/tently-mcp), `SEARCH_DECISIONS_PATH`). Its `Decision` type mirrors this response — keep the two in step. Auth is an org-scoped API key via
`Authorization: Bearer <key>`: the raw key is SHA-256'd and looked up
(`ApiKeyRepository.findByHashedKey`), yielding the owning org (the request scope). Body
(zod) `{ query, repoId?, repos?, paths?, limit? }`. `repos` lists candidate `owner/name` slugs
in preference order (the MCP client sends its checkout's `origin`, then `upstream`); the first one
connected to the org (`RepoRepository.findByFullName`) becomes the repo filter. When none is
connected, or a value isn't a slug, the search runs org-wide (never a 400), and `repoId` wins
when both are sent. The query is embedded via the `@repo/llm` embedder and handed to
`DecisionRepository.search({ orgId, queryEmbedding, paths, statuses: ['ACTIVE'], repoId? })`. Returns `{ decisions: [{ id, title, rationale, similarity }] }`.
`401` when the key is missing/invalid/revoked, `503` when the DB is unconfigured.
**`repoId` is optional:** omitted (the MCP `search_decisions` shape) it searches **org-wide**
across every repo in the key's org; supplied (the PR reviewer's shape) it scopes to that one
repo. Org scoping (and RLS) holds either way — a foreign org's decisions never appear.

### `GET /v1/auth/github/callback` — sign-in

After the OAuth code exchange, `provisionUser` finds or creates the account's personal
workspace (anyone with a GitHub account may sign in). The callback also
reads every verified email on the GitHub account into the session, so email invites addressed
to any of them can be accepted.

**Every failure lands on the login page**, never raw JSON on the API's domain: GitHub's Cancel
(`error=access_denied`, no `code`) redirects to `/login?error=oauth_cancelled`, a missing or
mismatched OAuth state (a second tab, Back) to `/login?error=oauth_state`, and a failed token
exchange (a stale or reused code, GitHub down) to `/login?error=oauth_failed` — all keeping
`next`, so retrying resumes where the sign-in started. `next` itself is resolved like a browser would (tabs and newlines dropped) and kept
only on this origin (`safeNextPath`).

**Which workspace a sign-in opens.** `lib/last-workspace.ts` keeps the workspace a browser last
used in a long-lived cookie, `tently_ws` (httpOnly; set on sign-in, switch, create and invite
accept). The callback opens it when the account is still a member, else the personal
workspace — so a team member lands back in the team, not in an empty personal workspace. The
cookie only names a workspace; membership is checked before it's used.

### `POST` / `GET` / `DELETE /v1/keys` — API-key management

Session-cookie authed (mirrors the dashboard routes: `authorize`, `401` without a session,
`503` when the DB is unconfigured), org-scoped. These provision the org-scoped keys the MCP
write-time gate authenticates with. A key authorizes only `POST /v1/decisions/search` — a read
of the workspace's ACTIVE decisions — so **members** mint their own; **owners** see and revoke
every key; viewers mint none. Each key records its creator (`created_by_github_user_id`,
`created_by_login`) and authenticates only while that person is still a member
(`api_key_by_hash`), so removing someone retires their keys. Keys from before creators were
recorded have none: owner-only, and tied to nobody's membership.

- `POST /v1/keys` (member+) → body `{ name? }` (defaults to `default`). Mints a raw key
  (`tently_` + 32 random bytes as hex) in `lib/api-key.ts`, stores only its SHA-256 hash
  (`ApiKeyRepository.create`, via the same `hashApiKey` the search route looks up) plus a
  non-secret last-four display suffix and the caller as creator, and returns
  `201 { id, name, key, createdAt }` — the raw `key` is shown **exactly once** and is never
  re-fetchable.
- `GET /v1/keys` (viewer+) → `{ keys: [{ id, name, createdAt, revokedAt, lastFour, lastUsedAt,
  createdByLogin }] }`: every key for an owner, the caller's own otherwise. `lastUsedAt` is
  stamped on each successful search auth (best-effort). Never returns the raw key or the hash.
- `DELETE /v1/keys/:id` → `204`; `404` for a key in another org; `403` for someone else's key
  (or a creator-less one) unless the caller is an owner. Anyone may revoke a key they minted,
  even after being demoted to viewer. Sets `revoked_at` (`ApiKeyRepository.revoke`); the search
  auth path rejects any key with it set.
- A key follows its creator's membership, not a one-way retirement: someone removed and later
  invited back finds their old keys working again. Revoke them if that's not wanted.

### `GET` / `POST /v1/workspaces` — workspaces

`routes/workspaces.ts`. `GET` lists the caller's memberships (`{ workspaces }`). `POST` (any
signed-in user) creates one through `OrgRepository.createWorkspace`, which writes the caller's
owner membership with the workspace in one transaction, and makes it active; a 20-membership
cap per user guards it against abuse. Sign-up records the personal workspace's creator
(`provisionUser` → `createdByGithubUserId`, in the same insert). `DELETE
/v1/workspaces/active` refuses the personal workspace (`409 { code: 'personal_workspace' }`):
sign-in would only make it again.

### Invitations you received — preview, accept, decline

`GET /v1/invites/:token` previews an invite before joining: the workspace, role and kind, plus
`invitedBy` (the inviter's login, while they're a member), `alreadyMember`, and `emailMismatch`
(an email invite for an address the session hasn't verified on GitHub — accepting would be
refused, so the page says so first). An expired or used-up invite answers `404` with that
reason. `POST /v1/invites/:token/decline` declines an email invite addressed to one of the
session's verified emails (SECURITY DEFINER `decline_invite`, bound like accepting) → `204`, and
it leaves the received list. `GET /v1/invites/received` matches on the session's verified
emails too — not the user row, which exists only in the personal workspace, so the list is
the same from any workspace.

### `GET /v1/audit` — the workspace activity log

`routes/audit.ts`, core's `audit/schema.ts`. Newest first, keyset-paged (`cursor`), filterable by
`subjectType` / `subjectId`. The whole log is owners-only (Settings → Activity); one decision's
history (`subjectType=decision&subjectId=…`) is readable by any member. Routes record events
with `lib/audit.ts` `recordAudit(app, request, caller, { action, subjectType, subjectId,
subjectLabel, data })` — best-effort (a failed write is logged, never returned), never secrets
(a key's name and last four, not the key). Recorded today: decision curation and edits; role
changes, removals, leaving and joining; invites created, revoked and declined; API keys created
and revoked; repositories added, indexed, switched on/off, reconfigured and deleted; workspace
rename, repository defaults and the AI provider key. The table is append-only for the app
role.

### `GET` / `PUT /v1/workspaces/active/repo-defaults` — defaults for new repositories

`routes/repo-defaults.ts`. Viewer reads `{ defaults, saved }` (`saved: false` = the built-in
defaults); owner `PUT`s a full `repoDefaultsSchema`. New repos take them when registered
(`lib/repo-defaults.ts` → core's `newRepoSettings`): `POST /v1/repos` for a repo new to the
workspace (a `prMiningLimit` sent with it still wins), and onboarding's sync (the review mode
is set when the owner starts). Saving never changes
existing repos. Without the store wired (`repositories.repoDefaults`) new repos take the
built-ins and these routes answer 503.

### `GET` / `PUT` / `DELETE /v1/workspaces/active/llm-key` — bring your own key

`routes/llm-key.ts`. The workspace's own OpenRouter key; when set, every model call for the
workspace (worker reviews/indexing/mentions/extraction and this API's doc import) bills it
instead of `OPENROUTER_API_KEY`. `503` for all three when `LLM_KEY_ENCRYPTION_KEY` is unset
(`app.secretCipher` is null).

- `GET` (viewer) → `{ configured, provider, lastFour, updatedAt }` — never the key.
- `PUT` (owner) → body `{ apiKey }` (zod: `sk-or-…`). Validated live with
  `GET https://openrouter.ai/api/v1/key` (`lib/openrouter-key.ts`; injectable as
  `deps.validateLlmKey`): `400` when OpenRouter rejects it, `502` when it can't be reached.
  Then AES-256-GCM encrypted and upserted; returns the status.
- `DELETE` (owner) → `204`; the workspace falls back to the platform key.

Running model factories pick a change up within the resolver cache TTL (60s).

### `GET /v1/usage`, `/v1/usage/prs` — review usage and spend

`routes/usage.ts`, viewer floor. `/v1/usage?days=7|30|90[&repoId=]` is the Usage page in one
round trip (totals for the window and the previous one, zero-filled daily series, per-repo),
its reads run concurrently; `repoId` narrows everything to one repository. `/v1/usage/prs` is
the keyset-paginated PR table (same `repoId`). Cost is what completed reviews cost, all-in
(model + review sandbox), exposed only as totals — never the split, and never failed
attempts. `USAGE_COST_VISIBILITY`: `all` (default) or `none`, which nulls every cost field
**server-side**. The webhook receiver stamps `requestedAt` on `review-pr` and `mention` jobs
(time to review starts there).

### Dashboard API (`routes/dashboard.ts`) — session-cookie authed

The surface `apps/web` wires to. Every endpoint reads the tenant from
`request.session.user` (set by the OAuth callback): **`401` without a session**, and a
decision/finding in another org reads as **`404`** (never leaked). `503` when the DB is
unconfigured. `requireUser(request)` is the shared guard. Responses reuse `@repo/core`'s
`decisionSchema` / `storedFindingSchema` directly, so the shapes stay zod-first.

- `GET /v1/auth/me` (in `routes/auth.ts`, session-authed) → `{ userId, orgId, githubUserId,
  githubLogin, orgName, orgLogin: string|null, role }`. Looks the org up by the session's
  `orgId` (`OrgRepository.findById`) for the display name.
- `GET /v1/repos` → `{ repos: [{ id, fullName, defaultBranch, prMiningLimit, reviewBranchMode,
  reviewBranchPatterns, services, indexState: { status, lastIndexedSha, prMiningCursor,
  updatedAt } | null }] }`. Joins `RepoRepository.listByOrg` with `IndexStateRepository.get` per
  repo. `services` is the repo's detected service manifest (empty until indexed) — the grouping
  the dashboard's decisions Service view uses.
- `GET /v1/repos/events` (`routes/events.ts`) → a **Server-Sent Events** stream that pushes
  index-status changes so the dashboard doesn't poll `GET /v1/repos`. Emits `event:
  index-status` frames whose `data` is `{ repoId, status, error, lastIndexedSha }` for the
  caller's org, plus a heartbeat comment every ~25s. Each connection holds its own dedicated
  `pg` client on `DATABASE_URL_SESSION` (falling back to `DATABASE_URL`) running
  `LISTEN index_status` — never the RLS app pool, and never a transaction-mode pooler, which
  hands each statement a different backend so the `LISTEN` never receives the `NOTIFY`; see
  the pooling note in `packages/db/README.md`. It filters by `orgId` in
  app code — the notify is fired inside the same transaction as every `PgIndexStateRepository`
  write (`ensure`/`update`) in `@repo/db`, so it lands only on commit. The response is
  hijacked (`reply.hijack()`) to escape Fastify serialization/send-timeouts, and its CORS
  headers are written onto the raw response (the credentialed `EventSource` needs the origin
  reflected). The connection is torn down on client disconnect; on any DB error the stream
  ends and the browser `EventSource` auto-reconnects. On shutdown a `preClose` hook ends
  every open stream — a hijacked response is invisible to `app.close()`, which would
  otherwise wait on them until the container is force-killed. Consume with `new EventSource(url, {
  withCredentials: true })`; sanity-check the pipe locally against Docker Postgres with e.g.
  `curl -N --cookie 'tently_session=…' http://localhost:3001/v1/repos/events`.
- `GET /v1/github/repos` → `{ repos: [{ githubRepoId, fullName, defaultBranch,
  installationId, alreadyAdded, claimedElsewhere }], installations: [{ id, login, accountType,
  repositorySelection, settingsUrl }] }`. The add-repo picker: takes the account logins the
  session captured at login (`user.githubLogins` — the caller's personal login plus the orgs
  they belong to), asks `GitHubApp.listInstallationsForAccounts(logins)` for the Tently App's
  installations across all of them and the repos they grant (no user token — App-level
  installation lookup + installation token), and cross-checks each repo against
  `RepoRepository.listByOrg` for `alreadyAdded`. This is what surfaces org-owned installs, not
  just the user's personal one. `installations` (by account name) carry each one's settings
  page on GitHub (`settingsUrl`), so the dashboard links straight to where that account's
  repos are picked — GitHub's install page would show its account chooser, whose "Configure"
  never comes back unless repo access is saved. `503` when the GitHub App isn't configured;
  empty lists when there are no logins or the App isn't installed there.
- `POST /v1/repos` → body `{ githubRepoId, fullName, defaultBranch, installationId }`;
  returns the persisted `{ id, githubRepoId, fullName, defaultBranch, installationId }` with
  `201`. The body comes from the browser, so with a GitHub App configured the repo must be
  under that installation (`GitHubApp.getInstallationRepo`, two requests at any size) and the
  signed-in user must have write access to it on GitHub (`writableRepoIds`: write, maintain or
  admin); its name and default branch are taken from GitHub. Otherwise `403`. **Adds only**: a
  new repo comes in off with the workspace's defaults, no index state and no job —
  indexing it is `POST /v1/repos/:id/reindex` with `enable` (below). Idempotent:
  `RepoRepository.upsertByGithubRepoId` (keyed on `(orgId, githubRepoId)`) brings an existing
  repo's name, branch and installation up to date and nothing else. `503` when the DB or job
  queue is unconfigured.
- `GET /v1/github/setup?installation_id=&setup_action=&state=` — the App's **Setup URL**,
  where GitHub sends the browser after an install or a change of repos. Registers nothing: an
  owner is sent to the dashboard's `/onboarding?installation_id=&state=` (signed out: through
  `/login?next=` to it; `setup_action=request` — an owner still has to approve the install —
  to `/repos?install=requested`). Installed while a workspace they only belong to is active,
  the session moves to one they own (their personal workspace first) and continues there;
  only someone who owns no workspace lands on `/overview?error=owner_required`.
- `POST /v1/onboarding/installations/:installationId/sync` (owner), body `{ state? }` —
  onboarding step 1 (`lib/installation-onboarding.ts`). Reads every page of the installation's
  repos, refreshes the ones already connected (their settings, state and on/off untouched), and
  brings new ones in **off**, with the workspace's defaults — only those **the signed-in user
  can write to** on GitHub (one permission lookup per new repo, ten at a time; the installation
  id is a parameter anyone can type, and the sign-in org list misses orgs that restrict OAuth
  apps), never one another workspace has. None at all → `403 { code:
  'installation_not_accessible' }`; GitHub or database failure — a failed permission lookup
  included (only a 404 means no access) → `502` (Sentry), which the page offers to retry. Nothing is
  reviewed or indexed. Returns the installation's repos (`isNew` for the ones this install
  brought in — also a repo the install webhook registered in the last 15 minutes that no owner
  has decided since, whatever it started undone; `repos.decided_at` is set by onboarding start,
  the on/off switch, Add and Index now, so coming back from GitHub's "configure" never undoes
  the owner's choices), `inaccessible`, `claimedElsewhere` (repos on the installation already
  connected to another workspace — they stay there; the page says so), `newRepoEnabled`, and a
  suggested review mode (core's `suggestOnboardingMode`): the `state` picked before installing
  (signed for this session, `lib/install-state.ts` — an unsigned or foreign one is ignored),
  else mention-only for more than 10 new repos, else the workspace default.
  Idempotent.
- `POST /v1/onboarding/start` (owner), body `{ installationId, repoIds, reviewTriggerMode,
  saveAsDefaults?, newRepoEnabled? }` — step 2. The picked repos of that installation (other
  ids ignored) get the review mode and are **indexed**, whatever the mode (it only says when
  Tently reviews): each is turned on with a background index spaced
  `BACKGROUND_INDEX_SPACING_SECONDS` apart (`turnReposOn` with `index`; a repo with no
  installation stays off, `skipped: 'not_connected'`). `newRepoEnabled` sets whether repos
  granted later start on. `saveAsDefaults` (default false; the dashboard no longer sends it —
  the Index dialog asks for each repo's mode) keeps the mode as the workspace's default.
  Returns `{ results }`.
- `DELETE /v1/repos/:id` (delete from Tently) → `204`; `404` for a repo in another org. Purges the
  repo's pending `index-repo`/`review-pr`/`extract-decisions` jobs (`JobQueue.purgeForRepo`,
  when a queue is wired) then `RepoRepository.remove`, org-scoped — the FK cascade wipes the
  repo's decisions, findings, and index state. Webhooks for a disconnected repo stop resolving
  a tenant scope, so no new jobs are enqueued; a job that slips through the race window is
  caught worker-side (handlers gate on repo existence and complete without retrying).
- `PATCH /v1/repos/:id/settings` (owner) → body `{ mode: 'default_only'|'all'|'custom',
  patterns: string[] }` (validated against `@repo/core`'s `repoBranchConfigSchema`; `custom`
  requires ≥1 pattern); returns `{ id, reviewBranchMode, reviewBranchPatterns }`. Sets the
  repo's **PR review branch targeting** — which base branches trigger a review (see the
  webhook receiver / `shouldReviewBase`). Patterns are cleared unless `mode` is `custom`.
  Persists through `RepoRepository.upsertByGithubRepoId`; no reindex (targeting only affects
  future PR webhooks). `404` for a repo in another org.
- `PATCH /v1/repos/enabled` (owner) → body `{ repoIds: 'all' | uuid[], enabled }`; returns
  `{ results: [{ id, enabled, indexing, skipped? }] }`. Turns repos on or off. On is for repos
  past their first index: one still waiting for it (`needsFirstIndex` in
  `lib/repo-activation.ts` — no `lastIndexedSha`, not READY or INDEXING, and no index state or
  switched off; the dashboard applies the same rule) is left as it is (`skipped:
  'not_indexed'`) — indexing is its own step, which asks for the review mode — so the switch
  never starts a first index behind the owner's back. Otherwise (`turnReposOn`) the repo comes
  on, and one without an index gets a background index if it reviews on its own, spaced
  `BACKGROUND_INDEX_SPACING_SECONDS` apart. Off: the repo's queued jobs are purged and an
  index that was only waiting undone (READY if the repo has an index, otherwise "not
  indexed"); its decisions stay. The web client sends more than 1000 ids in batches.
- `POST /v1/repos/index` (owner) → body `{ repoIds: uuid[] (1–1000), reviewTriggerMode,
  prMiningLimit? }`; returns `{ results }` like the switch. The Repositories page's bulk
  **Index**: the given repos still waiting for their first index (`needsFirstIndex`; others,
  and other workspaces' ids, are ignored) get the review mode and PR budget and are indexed
  like onboarding's picks (`turnReposOn` with `index`), in the order given, each a background
  index spaced `BACKGROUND_INDEX_SPACING_SECONDS` apart.
- `GET /v1/repos` also returns each repo's `enabled`, and reads every repo's
  index state in one query. Also `installationId` (find its settings page — "Reconnect on
  GitHub" — in `GET /v1/github/repos`'s `installations`), and on `indexState`: `error`, the
  reason a FAILED / DISCONNECTED index stopped in customer copy (core's `indexErrorReason`:
  the indexer's own copy passes, a raw error maps to a reason by its kind — never the raw
  text), and `deferredUntil`, when a PENDING index that put itself off for GitHub's rate limit
  is due (`JobQueue.deferredIndexStarts`, read from pg-boss for the pending repos only;
  best-effort — `null` if the queue can't say).
- `POST /v1/repos/:id/reindex`, body `{ prMiningLimit?, enable?, reviewTriggerMode? }`, queues
  the index on demand; an off repo without `enable` → `409 { error, code: 'repo_off' }`. **A
  first index** sends `enable: true` and the chosen `reviewTriggerMode`: the off repo is turned
  on, then the mode is set — the dashboard's Index dialog (after `POST /v1/repos` for a repo not
  in Tently yet). PR webhooks for an off repo enqueue nothing.
- `PATCH /v1/repos/settings` (owner) → body `{ repoIds: 'all' | uuid[], settings: {
  reviewTriggerMode?, reviewCheckMode?, reviewDependencyPrs?, reviewBranchMode?,
  reviewBranchPatterns?, prMiningLimit? } }` (`repoBulkSettingsSchema`, at least one setting;
  branch patterns only with a mode); returns `{ updated }`, the repos that changed (one already
  on the settings isn't counted). Review settings on every repo of the workspace (or the listed
  ones; ids from another org are ignored) in a single org-scoped write — the dashboard's
  "Review mode" and the defaults tab's "Apply to all". No reindex.
- `POST /v1/repos/:id/reindex` also indexes a repo that was never indexed (it has no index
  state yet: a mention-only repo nobody has mentioned) — the dashboard's "Index now". It
  creates the missing row first, so a repo without access still gets its `409` + DISCONNECTED.
  A reindex someone clicked for runs at on-demand priority (`INDEX_PRIORITY.onDemand`,
  `trigger: 'on_demand'`), ahead of background indexes.
- `GET /v1/repos/:id/branches` → `{ branches: string[] }` — the repo's branch names on GitHub,
  for the "Specific branches" picker. Best-effort: no App configured, no installation, or a
  GitHub error all return `[]` (the UI falls back to free-text). `404` for a repo in another
  org.
- `GET /v1/repos/:id/commit/:sha` → `{ commit: { sha, message, htmlUrl } | null }` — resolves a
  commit sha to its subject line, so the dashboard shows the last indexed commit as a readable
  link. Best-effort (`null` on any failure). `404` for a repo in another org.
- `GET /v1/decisions?repoId?&status?&limit?&cursor?` → `{ decisions: Decision[], nextCursor?
  }`. Org-wide, keyset-paginated on `(updatedAt, id)` via `DecisionRepository.list`.
- `GET /v1/decisions/:id` → `Decision` (404 if not in the org).
- `PATCH /v1/decisions/:id` → body `{ status?: 'approve'|'reject'|'archive'|'restore', title?,
  rationale?, scope?, enforcement?, exemplars? }`; the action maps to `ACTIVE`/`REJECTED`/
  `ARCHIVED` and edits pass through `DecisionRepository.update`. Approving ratifies a
  PROPOSED-tier row as `EXPLICIT` (core's `tierOnApproval`; other tiers keep their origin).
  `restore` undoes curation (core's `restoredStatus`): `REJECTED` → `PROPOSED` (back to the
  review queue — it was never enforced), `ARCHIVED` → `ACTIVE`; any other status is `409`.
  Returns the updated `Decision`. Every decision mutation records its history in the audit
  log: `decision.created`/`imported` (one per created row; `/batch` takes an optional
  `source: 'manual'|'import'`), `edited` (only changed fields, compact — core's
  `decisionEditAuditData`: title/enforcement before → after, rationale by length, capped
  paths), `approved`/`rejected`/`archived`/`restored` (`{ from, to, tier? }`) and `deleted`
  (title kept as the label). Members read one decision's history with
  `GET /v1/audit?subjectType=decision&subjectId=<id>`.
- `PATCH /v1/decisions` (member+) → body `{ ids (1–200), status }`: the same status rules and
  history per decision, in one request — "Approve all" and a selection's bulk actions, so a
  big queue can't spend the workspace's request budget. `200 { results: [{ id, ok, error? }] }`:
  a decision that's gone, or a restore from the wrong status, is reported, not fatal.
- `DELETE /v1/decisions/:id` (**owner**) → `204`. Hard delete, for rows that should never have
  existed — archiving is the normal retire path. `404` for a decision in another org. The
  repository detaches the `supersedes`/`supersededBy` pointers on either side; findings that
  cited it survive with a null `decisionId`.
- `POST /v1/decisions` (member) → body `createDecisionSchema` + `repoId`; authors a decision
  by hand. Verifies the repo is in the session's org (else `404`), embeds title+rationale via
  `app.embedder`, and persists through `DecisionRepository.create`. Returns `201` `Decision`, or
  `409 { error, duplicateOf }` when the repo already states the same rule. The dashboard routes
  its single creates through `/batch`, but this route is public and documented; unguarded, a
  direct caller or a double-submit re-enters a rule the store already holds.
- `POST /v1/decisions/batch` (member) → body `{ repoId, decisions: CreateDecisionInput[] }`
  (1–50). Saves several rows at once (the confirmed rows of a doc import) with one embed call.
  Rows the store — or an earlier row in the same request — already states are **skipped**, not
  created, and come back in `skipped[]` with the decision they repeat, so a lower count than the
  caller selected is never unexplained. Returns `201 { decisions, skipped }`, or `200` when every
  row was a duplicate and the store is unchanged.
- `POST /v1/decisions/import` (member, `multipart/form-data`) → a file part + `repoId` field.
  Parses the upload to text (`.txt`/`.md`/`.docx`/`.pdf`; see `lib/doc-text.ts`), runs the
  **same** `extractDecisions` pipeline the worker's repo miner uses (`@repo/llm`, `app.getModel`,
  the shared `mine-markdown.md` prompt + `import-doc-addendum.md`), and returns `200`
  `{ decisions: [{ decision: CreateDecisionInput, sourceQuote }] }` — a **preview only**, nothing
  persisted (the user saves via `/batch`); `sourceQuote` is the verbatim excerpt each candidate
  came from, shown in review. **Scope**: a doc rarely names paths, so the repo's detected service
  manifest is appended to the prompt and the model returns a `serviceKey`; the route resolves it to
  that service's globs (paths the doc *did* name win; an unknown key → repo-wide). No manifest yet
  → unchanged behavior. **Duplicates**: same-document repeats are collapsed twice — by normalized
  title first, then by title cosine so a rule restated in different words yields one candidate, not
  two — and each survivor carries `duplicateOf`, the stored decision it repeats or `null`, so the
  reviewer sees it before saving. At most 50 candidates are previewed, matching what `/batch` can
  save in one call. The file and its text are never stored (CLAUDE.md §6). `415`
  unsupported type, `422` unparseable, `413` too large (15 MiB cap). Multipart parsing is
  registered plugin-scoped so the global JSON pipeline is untouched.
- `GET /v1/findings?repoId?&state?&category?&severity?&decision?&q?&limit?&cursor?` →
  `{ findings: StoredFinding[], nextCursor? }` via `FindingRepository.list`;
  `GET /v1/findings/counts` takes the same filters minus state/pagination.
- `GET /v1/findings/outcomes?repoId?&days?` → core's `findingOutcomesSchema` `{ total,
  resolved, helpful, notHelpful }` via `FindingRepository.outcomes`: the findings raised (all
  time, or in the last `days`), how many are resolved, and each one's latest 👍/👎 — the
  Overview's accept rate and "last 7 days" strip, over every finding rather than a loaded page.
- `GET /v1/findings/:id` → `StoredFinding` (404 if not in the org).
- `POST /v1/findings/:id/feedback` → body `{ signal: FindingFeedbackSignal | 'CLEAR' | null }`;
  `FindingRepository.recordFeedback(orgId, id, signal, actor = session.githubLogin)`. `null` /
  `CLEAR` take a 👍/👎 back (recorded as a `CLEARED` event, so the trail stays append-only).
  Returns the updated finding.
- `PATCH /v1/findings/:id` → body `{ state: FindingState }` via `FindingRepository.setState`.
  Returns the updated finding.
- `PATCH /v1/findings` (member) → body `{ ids: uuid[] (1–200), state }` →
  `{ updated }` via `FindingRepository.setStateMany` — the Findings list's bulk resolve /
  dismiss / reopen; another workspace's ids change nothing.
- `GET /v1/prs?repoId?&attention?&category?&q?&limit?&cursor?` / `GET /v1/prs/counts` /
  `GET /v1/prs/:repoId/:prNumber` → core's `PrSummary` (and `{ summary, findings }`): every PR
  Tently reviewed — a run in the review ledger, clean or failed — or posted a finding on, with
  its `lastReview` (status, head sha, when). `attention=open` is "needs attention" (open
  findings, or a failed last review), `clear` the rest. A PR with runs never 404s; one whose
  repo was deleted does. `GET /v1/prs/:repoId/:prNumber/diff` → `{ files, truncated,
  maxFiles }` (up to 300 files, fetched live, never stored).

Keyset cursors are opaque base64url tokens of the last row's `(updatedAt, id)`; echo a
`nextCursor` back as `cursor` for the next page. `dashboard.test.ts` drives all of it with a
fake session (a test-only `/__test__/login` route) and injected fake repositories.

## Transport security (`plugins/security.ts`)

A single non-encapsulated (`fastify-plugin`) layer applied globally before the routes:

- **Headers** — helmet, with the strict default CSP stripped only for the `/docs` subtree
  (Scalar needs inline scripts/styles).
- **CORS** — reflects only allow-listed origins (`WEB_ORIGIN`) with credentials; never `*`.
  An unknown origin gets no `Access-Control-Allow-Origin`, so the browser blocks the read.
- **Rate limiting** — in-memory, per-instance. Keyed by tenant identity where possible
  (API-key SHA-256, then session `orgId`, else client IP) so one tenant behind a NAT can't
  exhaust another's budget. Global cap `RATE_LIMIT_MAX`; tighter per-route caps on the
  webhook (`RATE_LIMIT_WEBHOOK_MAX`), decision search (`RATE_LIMIT_SEARCH_MAX`), and OAuth
  (`RATE_LIMIT_AUTH_MAX`), set via each route's `config.rateLimit`. `/health`, `/openapi.json`,
  and `/docs` are exempt. Over the cap → `429` with `Retry-After`.
- **CSRF** — an Origin/Referer allowlist check on unsafe (`POST/PUT/PATCH/DELETE`) requests
  that actually carry the session cookie. Cross-origin → `403`. Non-browser callers (no
  Origin/Referer, no ambient cookie) are unaffected, as are the HMAC-authed webhook and the
  API-key search route (neither sends a cookie).
- **Body-size limits** — a conservative global `BODY_LIMIT_BYTES` set at construction, with
  explicit per-route caps: larger on the webhook (`WEBHOOK_BODY_LIMIT_BYTES`, GitHub
  payloads), tighter on search (`SEARCH_BODY_LIMIT_BYTES`). Oversized → `413`.

**Error handling** (`lib/error-handler.ts`) — full detail is always logged server-side. zod
request-validation failures return `400` with per-field issues. Errors from an upstream SDK —
the AI SDK (`AI_…`) — become `502` with copy and are reported
to Sentry (except a workspace's own key failing → `400`, or a moderation refusal → `422`,
told apart with `classifyFailure`): they carry their provider's own status and message, which describe *our* request,
never the caller's. Other 4xx keep their status and message; 5xx return the message + stack
in dev but a **generic** body (no stack, no internal string) when `NODE_ENV === 'production'`.

**What a user sees is always copy, never an internal error.** Routes reply
`{ error: '<copy>' }`; nothing interpolates `err.message`. Invite accept maps the
`InviteAcceptError` reason (`@repo/db` turns the `accept_invite` RAISE into it) to a sentence
and lets anything else 500. Doc import that extracts nothing because the model call failed
says why (`classifyFailure`: the workspace's own key, our provider, too large) instead of
"no decisions found". The `index-status` SSE frame carries no `error` — that column holds the
raw failure, and every workspace member gets the stream.

Limits and origins are all env-configured (`config.ts`) and degrade to safe local defaults.

## Role in the product

Login + health + job enqueue, plus the GitHub App webhook receiver and the MCP decision
search. The API never runs jobs itself; it only produces onto the `JobQueue`.

## Dev

```
pnpm --filter @repo/api dev
pnpm --filter @repo/api test        # app.inject, no network
```
