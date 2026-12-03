# apps/web

The Tently dashboard: decision curation, findings history with
feedback, and usage. Every workspace is unlimited: there are no plans, allowances or repository
limits anywhere in the UI. Next.js 15 (App Router) + Tailwind v4 + shadcn-style primitives +
Framer Motion.

## Route groups

- **No marketing here.** This app is the dashboard only; `/` redirects to `/overview` (→
  `/login` when signed out).
- **`(auth)`** — `/login`. "Continue with GitHub" starts the API's OAuth flow when the API
  is up and configured. Where the demo exists (`DEMO_ENABLED` in `lib/auth.tsx`: dev and
  previews, never a production build), a dead API or an unconfigured OAuth app degrades into a
  **demo session** (localStorage) and "Explore the demo" issues one directly; in production
  those show a retryable error instead (and a 429 its own "too many attempts"). The API sends
  OAuth failures back here as `?error=` with copy (`oauth_cancelled`, `oauth_state`,
  `oauth_failed`). The OAuth start (`githubLoginUrl(next)`) carries only the in-app `next`.
- **`(app)`** — the console shell, gated by `AuthGate`: no session → redirect to
  `/login?next=…` (the `next` param is sanitized to in-app paths — see `safeInternalPath`).
  The shell has **two nav levels**. Workspace-level pages are account-wide: `/overview`,
  `/repos` (the hub — every connected repo, click one to enter it), `/usage`, `/connect`.
  `/repos` is where repositories are indexed and turned **on or off** (a switch per row). The
  list (a workspace can have hundreds) filters by status — **All / Active / Paused / Not indexed
  / Needs attention** (failed or disconnected; the tab shows only when something needs it) — by GitHub account when the repos span several, and by search; it sorts
  by status (the default: needs attention, active, paused, then not indexed — so indexed repos
  lead), name either way, or account, remembered per browser (`components/repos/repo-list.ts`:
  `repoStage`, `sortRepos`). Its sticky header is the select-all (checked, or "some" when part of
  the list is; shift-click selects a range) and, with a selection, the actions that fit it, each
  counting the repos it applies to: **Index N** for never-indexed ones
  (`components/repos/bulk-index-dialog.tsx`: one review mode and PR budget, `POST /v1/repos/index`
  via `useIndexRepos`), **Turn on / off N** (`PATCH /v1/repos/enabled`
  via `useSetReposEnabled`) and **Settings** for just the selection. A filter drops what it hides
  from the selection. A repo added but never indexed
  shows "Not indexed" and a slim **Index** pill (`components/repos/index-button.tsx`, also the Add
  repository dialog's) instead of the switch (`needsFirstIndex`); the
  switch pauses and resumes an indexed one. Turning on reports the repos it skipped because they
  were never indexed or are no longer connected (`RepoActivation.skipped`). The repo switcher
  lists the repos that are on, and under **Not indexed** the ones added but never indexed, each
  opening its first index. `needsFirstIndex` (never indexed, with no first index under way) is
  the one rule for "show Index, not the switch".
  **Indexing is its own step** (`components/repos/index-repo-dialog.tsx`, `useIndexRepo`): the
  dialog asks how Tently should review the repo (`ReviewModeChoice`) and how many PRs to mine.
  It adds a repo not in Tently yet (`POST /v1/repos`, off) and then indexes
  it (`POST /v1/repos/:id/reindex` with `enable` and the mode). The **Add repository** dialog
  lists what the GitHub App can see, each with its shared status (Ready, Off, Failed,
  Disconnected, …), **Indexing**, or **+ Index** (that dialog; owners only — anyone else is
  told to ask an owner). Below the list, each account the App is installed on (`installations` of
  `GET /v1/github/repos`) links straight to its installation's settings page on GitHub, where
  its repos are picked, and "Install on another account" to GitHub's install page. Both open a
  **new tab**: GitHub only sends someone back from an installation's settings page when they
  save a change, so a same-tab trip could strand the dashboard there. A **first** install (no
  installation yet) stays in this tab: the setup callback lands it on `/onboarding`. The dialog stays open,
  says to come back, refetches when the tab is back in focus (or on Refresh) and marks the
  repos granted meanwhile **New** — they come in off and not indexed. The delete toast's
  "Manage on GitHub" opens the settings page of the repo's own installation the same way.
  An Index button indexes a repo that is already on (its review mode chosen) straight away and
  opens the dialog only for one never set up (`useIndexFlow`). A repo not indexed yet looks off, and its switch stays disabled until it is.
  `/repos` also carries **Settings** (`components/repos/bulk-repo-settings-dialog.tsx`): every
  review setting for all repos at once (`PATCH /v1/repos/settings`), each opening on the value
  most repos have and only the ones changed applied; and an **Index now** button on a repo that
  is on but has no index yet (`NOT_INDEXED`). Every page of a repo that is off, not indexed,
  failed or disconnected shows a strip saying so — with the API's reason for a failure
  (`indexState.error`, customer copy) — and the way back for an owner: Turn on, Index, **Retry** (the first-index flow for a never-indexed repo,
  else `ReindexDialog`), **Reconnect on GitHub** (the repo's installation settings page from
  `GET /v1/github/repos`, else the install page); anyone else is told to ask an owner
  (`components/repos/repo-power.tsx`, in the repo layout). Where a repo stands is **one helper**,
  `repoStatus` in `components/repos/repo-status.tsx` (Off / Disconnected / Failed / Indexing /
  Pending — "Waiting for GitHub" when the index is deferred for the rate
  limit — / Ready / Not indexed), used by the list, the repo header, its settings, the
  switcher (with the status in words beside the dot) and the Add dialog; the sidebar's repo card shows it as
  Off, and the sidebar's Repositories item shows how many repos the workspace has.
  GitHub sends the owner back
  from an install through the API's setup callback
  to **`/onboarding`** (`app/(app)/onboarding/page.tsx` over `lib/queries/onboarding.ts`): the
  installation's repos come in off (`POST /v1/onboarding/installations/:id/sync`), the new ones
  pre-selected, the review mode pre-filled with the one picked (or the API's suggestion); the
  owner picks repos (search, select all), the review mode and whether repos granted later start
  on, and starts (`POST /v1/onboarding/start`): every picked repo is indexed, whatever the mode
  (it only says when Tently reviews) — or "Decide later" leaves everything off. There's no "keep this mode for later"
  choice: each repo added later gets its mode in its Index dialog. The workspace the repos go
  into can be changed right on the page (owners of several): switching reloads onboarding in
  the other workspace (`useSwitchWorkspace({ stay: true })`) — the top bar's switcher would
  leave for Overview and lose the installation. With nothing to offer, it says why (already
  on, or connected to another workspace — `claimedElsewhere`). The auth gate keeps the query
  string in `?next=`, so a signed-out owner comes back to the same onboarding. `/repos` still turns `?error=…` into one notice
  (`lib/install-notice.ts`); `?install=requested` (a GitHub org owner has to approve) becomes a
  notice that stays until the workspace's repositories change (remembered per browser). The Settings dialog picks its starting values when it opens, not
  on every repo-list update (indexing events replace the list every few seconds).
  `/usage` (every role) and each repo's `/repos/[repoId]/usage` tab render one
  `components/usage/usage-view.tsx`: for the chosen **7/30/90-day window**, headline numbers
  with deltas ("PRs reviewed, last N days"), reviews and findings per day, the estimated review
  cost (an all-in estimate at list prices, shown while the API's `USAGE_COST_VISIBILITY` is
  `all`), and per-repo / per-PR tables, on shadcn's `chart` (Recharts) and `table`. Numbers use
  `toLocaleString`. Data comes from `lib/queries/usage.ts` (`GET /v1/usage`,
  `GET /v1/usage/prs`); demo mode derives a stable series in `lib/usage.ts` (`demoUsage`,
  generated per PR so a repo's numbers add up to the workspace's).
  Repo-level pages live under `/repos/[repoId]/…` (`` = repo overview, `/decisions`,
  `/patterns`, `/prs`, `/findings`, `/settings`) and are scoped to that repo. The **overview**
  has the status and last index time, stat tiles that link to the queue / findings / PRs, the
  proposals (PROPOSED only) with a "Review queue (N)" link — no approve-all for rows it doesn't
  show — recent pull requests, and open findings; empty states say whether it's indexing, not
  indexed, or has no reviewed PR yet. Re-index is owners-only (Index for a never-indexed repo,
  Retry for a failed / disconnected one, hidden when off or paused). **Pull requests** lists
  every PR Tently reviewed — clean, with findings, or failed (`lastReview`) — under **Needs
  attention** (open findings or a failed review) / Clear / All; the PR page says "Last reviewed
  … at <sha> · <outcome>", links to GitHub, shows how to re-run (comment `@tently review`, a
  copy button — there's no re-run API), dims resolved/dismissed findings in the diff, links each
  file to GitHub at the reviewed commit, and says the diff's real cap (`maxFiles`). **Findings**
  filters by state tab, category and severity, keeps them and the search in the URL (and
  `?finding=` while the sheet is open), and bulk-resolves/dismisses/reopens a selection
  (`PATCH /v1/findings`, sent 200 ids per call, the toast after the server answers); the sheet links `#N` to the PR page and **Open on GitHub** to its
  review comment (`githubCommentId`) or its line. A finding's verbs patch every cached list, PR
  page, PR list row and the unfiltered PR counts at once and refetch them after (`lib/queries/
  findings.ts`); un-voting is a server verb (`signal: null`). Repo **settings** are read-only
  for non-owners (no save bar or danger zone), re-seed from the server while nothing is edited,
  ask before leaving with unsaved changes, and delete only once the server confirms. `/decisions` and
  `/patterns` are the same view (`components/decisions/decisions-view.tsx`) over one store,
  split on `enforcement`: decisions break something when violated, patterns only cost
  quality. `lib/decisions.ts` is the registry tying each enforcement value to its slug and
  its user-facing words. The view has a **Service / List** selector: **Service** (the default,
  `components/decisions/decision-tree.tsx`) groups decisions under the repo's detected services
  (`buildServiceForest` over the manifest from `GET /v1/repos`, unmatched → "Whole repository"), each
  service expanding into a flat decision list or — behind its folders toggle — the nested
  folder tree; **List** is flat. Folders exist only *inside* a service: a repo with no manifest
  yet has no service tier, so the page shows List and disables the Service option until
  indexing lands (the repo list is invalidated on the READY event, which is what carries the
  manifest — see `RepoEventsBridge` in `lib/queries/repos.ts`). The manual-create
  and doc-import editors expose a service picker (Whole repository / one service / read-only "Custom
  paths…") that sets a decision's scope to that service's paths; which option is selected comes
  from `lib/services.ts` — the one path→service rule (`serviceKeyForPaths`, mirroring
  `@repo/core`) that the tree groups by, so the picker and the tree can't disagree. Doc-import
  rows show that answer as a chip before you expand them, alongside an "already saved" chip for
  candidates the store already states — those arrive unchecked, and the batch save reports anything
  the server deduped away rather than silently adding fewer rows than you selected.
  Splitting the routes splits the review queue, so the queue tab
  links to the other page's pending count and re-classifying a decision toasts a link to
  where it moved. The **Queue** tab (the review queue — "awaiting review") is always the flat
  list: each row shows enforcement, scope chips and confidence; rows can be ticked
  (shift-click for a range) for bulk Approve/Reject (Archive on Active, Restore on Archive),
  and sort plus source (tier) / service filters run over the loaded rows (a repo's whole set
  loads in one page). **Approve all** approves exactly the rows on screen, listing them first. Bulk curation goes
  out as one `PATCH /v1/decisions` per 200 rows (`batchCuration`), each row still patching and
  rolling back on its own; a failed edit keeps the editor open with the draft.
  Curation is optimistic (a curated row leaves its tab and the counts move at once, so a
  double-click can't send twice); toasts wait for the server, reject/archive offer **Undo**
  (the `restore` verb), and bulk runs report once ("Approved 12 · 1 failed"). A search keeps
  the previous rows and counts on screen (`placeholderData`), and the page only moves on to
  Active when curation — not a search — empties the queue. The detail sheet
  (`decision-detail.tsx`) edits title, rationale, enforcement and scope (the editor's
  `DecisionScopeFields`), asks before Esc/overlay/X or a lineage link drops unsaved edits
  (prev/next and ←/→ are off while editing), offers **Approve & next** in the on-screen order
  and Restore for rejected/archived rows, and shows the decision's **History** from
  `GET /v1/audit?subjectType=decision` (demo records the session's own curation). Link to a
  decision with `decisionHref(decision)` from `lib/decisions.ts` — `/repos/<id>/<decisions|
  patterns>?d=<id>`; the page opens the tab (or the other page) that holds it, and a bad id
  shows "Decision not found". **Export** downloads the repo's active decisions and patterns as
  AGENTS.md-style Markdown or JSON, built client-side (`lib/decision-export.ts`). Shortcuts
  (`/`, `1`–`3`, `←`/`→`, `?`) are listed behind the keyboard button. The sidebar swaps between the
  workspace list and the repo list based on the route, so the active scope is visible in the
  breadcrumb and sidebar rather than hidden in a toggle. `/overview` is the workspace home:
  a first-run **Get set up** checklist (`components/overview/`: install → index → review the
  proposals → first PR reviewed → connect your agent → invite the team, owners only; every step
  ticks from live data via `setupSteps`, links to where it's done, and the card retires for good
  once complete or dismissed — remembered per workspace in `localStorage`), stat tiles that link
  to the queue/findings behind them (the stores are per repo, so a workspace link goes to the
  busiest repo), the accept rate from `GET /v1/findings/outcomes` (`useFindingOutcomes`; "—"
  until someone votes), a **Last 7 days** strip (reviews and PRs from `/v1/usage`, findings
  raised/resolved from the outcomes, the last review from the usage PR list), the PROPOSED
  queue with "+N more" links per repo, recent findings with severity, repo and state, and repo
  cards with the shared status, last index time and this week's PRs. `/connect` is for every
  role: members mint and revoke their own API keys (`keys.create`), owners see and revoke all
  (`keys.manage`), viewers get the setup and how to get a key. A new key is shown once, then
  the page polls until its first request ("Waiting for first use…" → "Connected"); revoked keys
  fold under "Revoked (N)". The setup (`components/connect/setup-guide.tsx`) keeps the key out
  of the repo and shell history: it goes in the shell profile as `TENTLY_API_KEY`, and the
  per-agent tabs (Claude Code, Cursor, others) only write the reference — `${TENTLY_API_KEY}` in
  `.mcp.json`, `${env:TENTLY_API_KEY}` in `.cursor/mcp.json` (the `init` one-liners pass it
  single-quoted, since `@tently/mcp init --api-key` writes its value verbatim).
  `/settings` is the **workspace** settings (General / Members / Invites / Repository defaults
  / AI provider / Activity). The tab is the URL's `?tab=` (`members`, `invites`, `repos`, `ai`,
  `activity`; General has none), replaced on change, so tabs are linkable and Back lands on the one you left; at phone
  width the tab row scrolls inside itself. General's rename re-reads the session
  (`refreshSession`); its Danger zone deletes the workspace after the name is typed (never the
  personal one). **Repository defaults** (`?tab=repos`,
  `components/workspace/repo-defaults-settings.tsx` over `lib/queries/repo-defaults.ts`) are
  the settings new repos start with — trigger, branches, check, dependency PRs, PR history, and
  whether repos granted on GitHub later start on; "Apply to all N repositories" sets them on
  every existing repo (`PATCH /v1/repos/settings`, after a confirm). Owners edit
  (`repos.manage`); the choices come from `components/repos/review-options.ts`, and the form is
  built from `components/settings/settings-ui.tsx` (cards, rows, choice tiles, switch rows, the
  save bar) — shared with the repository settings page, whose review settings save together and
  whose Status card turns Tently on or off for the repo. Native `<select>`s are replaced by the
  shared `components/ui/select.tsx` (the app's dropdown menu). **AI provider** sets the workspace's own OpenRouter key,
  `components/workspace/llm-key-settings.tsx` over `lib/queries/llm-key.ts`; owner-only via
  `llmKey.manage` — distinct from
  the repo-level `/repos/[repoId]/settings`. **Members** (`components/workspace/member-list.tsx`)
  confirms the changes that can't be undone casually (making someone an owner, demoting
  yourself — which refreshes your session), toasts each change, and tells the only owner why
  they can't leave. **Invites** is owners' (creating, the pending list); everyone sees the
  invitations they received there, with Accept and Decline. **Activity**
  (`components/workspace/activity-log.tsx`, `GET /v1/audit`, owners only) is the workspace's
  log: curation, members, invitations, API keys, repositories, the workspace — filterable, paged.
  `/invite/[token]` is the accept-invite landing (session-gated): who invited you, a warning
  when the invite was sent to an address this GitHub account hasn't verified (Join is off),
  "Open" when you're already a member, and Decline for an email invite. The **workspace switcher** in the top bar lists the caller's memberships
  (with role), switches the active workspace (server-validated), and opens create/settings.
  Creating a workspace is unlimited (`GET /v1/workspaces` returns `{ workspaces }` only).
  Role gates management UI to owners; the API enforces it regardless (viewers are read-only).

## Icons

One icon per product concept, from one registry: `lib/icons.ts` (`ICONS`) — overview, repos,
usage, decisions, patterns, findings, PRs, reviews, spend, … Nav items, stat tiles, section
headings, empty states, editors and badges all take their icon from it (`<ConceptIcon
concept="patterns" />` for the small muted label mark), so a concept looks the same
everywhere. Finding severities have their own shared set, `components/severity-icon.tsx`
(`<SeverityIcon severity=… />`), coloured with each severity's tone. Add a concept to the
registry before giving it an icon anywhere else.

## Data & auth wiring

Server state lives in a **React Query** cache; the app has no hand-rolled store.

- **`src/lib/api.ts`** — typed client for the dashboard REST API
  (`apps/api/src/routes/dashboard.ts` + `auth.ts`): repos, decisions (PATCH
  approve/reject/archive/restore + edits incl. scope, DELETE for owners, history via
  `GET /v1/audit`), findings (feedback, state), session (`/v1/auth/me`,
  logout). `NEXT_PUBLIC_API_URL` overrides the base (default `http://localhost:3001`).
  Cross-origin with cookies — the API's `securityPlugin` allows the `WEB_ORIGIN` with
  credentials.
- **`src/lib/errors.ts`** — the words a failure shows. `request()` turns every failed
  call into an `ApiError` whose message is copy: the API's `message` (the global handler's
  human text) over its `error`, then a status-based fallback, and a network failure becomes
  status `0` with "Couldn't reach Tently…" (still retried). Toasts and empty states can
  render `error.message` safely. `(app)/error.tsx` catches a page that throws while
  rendering — copy and a retry, never the error. The "Indexing failed" toast names the repo
  and the next step; the cause stays server-side. Workspace settings honour `?tab=ai`, the
  link a failed-key notice on a PR points at.
- **`src/lib/auth.tsx`** — session layer: a live cookie session (via `/v1/auth/me`,
  `probeSession`) wins; otherwise a demo session from localStorage; otherwise unauthenticated →
  gated. Only a 401/403 counts as signed out: a network error, a timeout or a 5xx is
  `offline` — `AuthGate` shows "Can't reach Tently right now" with a retry, not /login.
  `refreshSession()` re-reads `/me` after anything that changes what the session carries
  (rename, a role change); `expireSession()` drops it, so `AuthGate` redirects
  to `/login?next=<path + query>`.
- **`src/lib/query-provider.tsx`** — the QueryClient: 30s staleTime, refetch on window
  focus, no retries on 4xx, and a global 401 handler that calls `expireSession()` once
  instead of letting every widget error. (It used to navigate to /login itself, which left
  the session `authed` — the login page bounced straight back, a loop.)
- **`?ws=<orgId>`** (`components/layout/workspace-param-gate.tsx`) — links Tently posts on
  GitHub name their workspace; opened while another is active, the console switches (when the
  account is a member) and reloads the same page there, else says why. The API also reopens
  the workspace a browser last used at sign-in (`tently_ws` cookie), and "Repository not
  found" offers your other workspaces (`repos/[repoId]/layout.tsx`).
- **`src/lib/queries/`** — the data layer. Every key is prefixed with the data mode
  (`live`/`demo`) from `useDataMode` (`mode.ts`): live reads/writes through the API;
  demo serves `mock-data.ts` seeds with `staleTime: Infinity` and resolves mutations
  locally, so the cache *is* the demo store. `repos.ts` also hosts `RepoEventsBridge`,
  which folds the server's `index-status` SSE frames into the repos cache and — on a
  transition to READY or FAILED — refetches everything derived from the index
  (`invalidateRepoData`: the repo list, decisions and their counts, each repo's
  active decisions, findings and their counts, PR lists/counts/pages, usage), as do a repo
  delete (which waits for the server, then leaves for `/repos`) and a re-index (a slow
  invalidate-poll arms only after repeated SSE failures). Lists (`decisions.ts`, `findings.ts`) are
  infinite queries keyed by repo scope **and a normalized filter signature** — the tab's
  status/state set, the enforcement/category filters, and the debounced search all go to the
  server, so each page is exact rather than a client-side split of a partial page. The tab
  badges come from dedicated count hooks (`useDecisionCounts`/`useFindingCounts` → the
  `/v1/{decisions,findings}/counts` endpoints), so they reflect the whole filtered set, not
  the loaded rows. Demo mode derives both the filtered list and the counts from one seeded
  store so local curation moves the numbers immediately. Mutations patch every cached scope
  + the single-item entries optimistically, roll back on error, invalidate the count caches,
  and re-sync live caches after the last in-flight mutation settles. Deep links fall back to
  `GET /v1/{findings,decisions}/:id`.
- **`src/lib/scope.tsx`** — the small bit of view state that isn't server data: the active
  repo scope (**derived from the URL** via `repoIdFromPath` — `/repos/<id>/…` → that repo,
  everything else → `'all'`; `setActiveRepoId` navigates rather than sets state), org
  identity (live from the session; seeded in demo), plus `ConsoleGate` (skeleton while
  the root repos query loads, then `components/layout/console-error.tsx` on failure: a retry
  when the API is down, or — on a 403, the account removed from the workspace — its other
  workspaces and sign-out; never silently swapped-in demo data). The topbar shows a "Demo data" chip in demo mode.
  `src/lib/types.ts` mirrors `@repo/core`'s zod schemas; core stays the source of truth.
- **`src/lib/permissions.tsx`** — the central role→capability model. `CAPABILITIES`
  maps each gated action (e.g. `decisions.curate`, `members.manage`, `repos.manage`) to a
  minimum `Role`; `usePermissions().can('…')` and `<Can I="…">` gate UI, and nav items carry
  a `requires` capability (`NavList` hides what the role can't access). **Scaling: add one
  line to `CAPABILITIES`, then gate with `can`/`<Can>`/`requires` — nothing else.** The server
  is the real enforcer (403 via `authorize`); this only keeps the UI honest.
- **Design system.** Tokens in `src/app/globals.css` (Tailwind v4 `@theme`): neutral
  surfaces, one accent, semantic colors as small text/dots. Text tokens (`muted-foreground`,
  `faint`) meet WCAG AA 4.5:1 on background and surface — `faint` is real content, not
  decoration. Light, dark or system via `next-themes` (the top bar's theme menu keeps "system"
  as a choice). framer-motion honours reduced motion (`<MotionConfig reducedMotion="user">`
  in `theme-provider.tsx`), like the CSS rule does. Data renders in mono via `.readout`.
- **Focus.** Dialogs, sheets and menus give focus back to their trigger only after keyboard
  use (`lib/input-modality.ts`, `restoreFocusForKeyboard`) — after a click the browser would
  paint a stuck ring, after the keyboard losing it strands the user on `<body>`. Dialogs keep a
  1rem gutter on phones and scroll inside. `app/global-error.tsx` catches what throws above
  every other boundary (the root layout, the console chrome).
- **Shell.** `components/layout/topbar.tsx`: the workspace switcher (with invitations you
  received — join or decline — and a badge), the repo switcher, ⌘K
  (`command-palette.tsx`: pages, repositories, decisions searched on the server, actions, and
  the keyboard shortcuts), the theme menu and `account-menu.tsx` (search and shortcuts, the MCP
  client's docs, sign-out). The desktop sidebar and the phone drawer render one
  `sidebar-body.tsx` (the repo's status on both).

## Run & test

```sh
pnpm --filter @repo/web dev     # http://localhost:3000
pnpm --filter @repo/api dev     # http://localhost:3001 (optional — demo mode without it)
pnpm --filter @repo/web test    # vitest: adapters, optimistic updates/rollback, SSE bridge
pnpm --filter @repo/web build && pnpm --filter @repo/web typecheck
```

No env needed for demo mode. For live mode: run the API with `DATABASE_URL` (+ GitHub
OAuth vars for real sign-in) and set `NEXT_PUBLIC_API_URL` if the API isn't on `:3001`.

`dev` runs `scripts/dev.mjs`, which reads `WEB_PORT` (default 3000) and any `NEXT_PUBLIC_*`
from the repo-root `.env` — nothing else, since that file also holds server secrets. So a
machine where 3000/3001 are taken sets `WEB_PORT`, `NEXT_PUBLIC_API_URL` (and the API's
`API_PORT`, `WEB_ORIGIN`) in `.env` instead of editing code; see `.env.example`.

## Production image

`Dockerfile` builds the standalone Next.js server; `selfhost/compose.yml` runs it
beside the API, worker and Caddy. `NEXT_PUBLIC_API_URL` (build arg, default
`http://localhost:3001`) is baked into browser assets at build, so changing it means rebuilding
the image; no backend secret is ever passed to web, and the demo is off
(`NEXT_PUBLIC_ENABLE_DEMO=false`). Set the API's `WEB_ORIGIN` to the dashboard's origin (CORS
with credentials) and register the matching callback in the GitHub OAuth app. The Compose
health check loads `/login`, which verifies rendering, not OAuth sign-in.
