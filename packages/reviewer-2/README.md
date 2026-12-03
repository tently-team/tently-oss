# @repo/reviewer-2

A faithful, **standalone** TypeScript port of Tently's original Python design-intent
reviewer. It reproduces the Python package module-for-module —
its own `Tool`/`ToolResult`, an `AgentLoop`, its own port interfaces, a
Python-shaped `Finding`, and its own prompt — so the prompt, the tool schemas,
the workflow, and the precision filter can be compared one-to-one with the
original. It is **not** a variant of `@repo/reviewer` and shares no code with it
(that package is built around `@repo/core` types).

The one place this port deliberately does **not** hand-roll the Python
mechanics is the multi-step loop: that is owned by the **Vercel AI SDK's
`generateText`**. This is what makes the port production-grade — the SDK builds
the provider-correct assistant/tool messages, executes tools, feeds results
back, retries, and stops on `stopWhen` — while everything around it (tools,
findings, prompt, filter) stays a literal mirror of the Python design.

The package depends only on `ai` (the Vercel AI SDK). It does **no I/O** of its
own — no network, no filesystem, no provider SDK. The model is injected as an
`ai` `LanguageModel`; everything else it touches is an injected port interface,
so tests drive it with plain in-memory fakes and a scripted model.

## Architecture (mirrors the Python modules)

| This package                            | Python original                             | Role |
| --------------------------------------- | ------------------------------------------- | ---- |
| `AgenticReviewer` (`reviewer.ts`)       | `agentic/reviewer.py`                | Orchestrator: assemble tools, run the loop, filter findings |
| `AgentLoop` (`agent-loop.ts`)           | `agentic/agent_loop.py`              | The tool-use loop (here: a thin driver over `generateText`) |
| `Tool` / `ToolResult` (`tools/base.ts`) | `tools/base.py`                      | Tool protocol + `ok`/`err`/`succeeded` |
| four tools (`tools/*.ts`)               | `tools/*.py`                          | `search_decisions`, `query_impact_zone`, `read_file_context`, `report_finding` |
| diff packing (`diff-pack.ts`)           | —                                            | The diff the agent reads: noise out, risk order, whole files |
| `ReviewContext` (`review-context.ts`)   | —                                            | What the review has shown the model; backs the seen-code check |
| `Finding` / `Severity` (`models.ts`)    | `models.py`                          | Python-shaped finding |
| ports (`ports.ts`)                      | `DecisionStore` / `GraphClient` / disk read | This package's OWN interfaces |
| prompts (`prompts.ts`)                  | `agentic/prompts.py` (since rewritten) | System + user-prefix, inline module constants |

There is intentionally **no** `LlmClient`/`LlmCompletion` module — the Python
`llm.py` seam is replaced by the injected `LanguageModel` and the SDK's
own loop.

**Where it departs from the Python port:**

- **Two categories of finding.** The Python reviewer only reported decision
  contradictions. Here a finding is either **`DRIFT`** (contradicts a stored
  decision; cites `decisionId`, like the original) or **`REGRESSION`** (the diff
  changes behaviour existing code relied on, either in a caller/dependent or inside
  the changed code itself; no decision required).
- **The prompt is written for the judge model in use (Claude Sonnet 5.5).** It
  states the task, the evidence bar and the reasons in prose, rather than a step
  script, and puts tool mechanics in the tool descriptions. The PR's stated intent
  covers only the change it describes, not that change's unstated effects, and it
  never cancels a recorded decision.
- **A REGRESSION is admitted by its evidence, not by self-reported confidence**
  (see the precision filter below).

## The loop is the AI SDK's, the tools are ours

`AgentLoop.run(userMessage)` makes a single `generateText` call and lets the SDK
own the multi-step loop:

- Each of this package's `Tool`s is wrapped as an **execute-ful** AI SDK tool.
  Its `execute` delegates to `Tool.invoke` and returns the same payload the
  Python loop fed back: `{ summary, data }` on success, `{ summary, error }` on
  a graceful failure. A thrown `invoke` is caught and returned as `{ error }`,
  so a bad tool can never abort the review — the model self-corrects on the next
  turn.
- Tool input schemas are passed through `jsonSchema(...)`, which does **no**
  client-side validation. Malformed arguments therefore reach `execute`, where
  the tool (e.g. `report_finding`) validates them the way the Python pydantic
  model did and returns a self-correcting `{ error }` string.
- The turn cap is enforced with `stopWhen: stepCountIs(maxIterations)` (default
  `DEFAULT_MAX_ITERATIONS = 15`, raised from the Python `AgentLoop(max_iterations)`
  default of 10 to leave room to trace callers before concluding).
- `maxOutputTokens`, `maxRetries`, and `temperature` are passed straight through
  to `generateText`.
- **Finishing decision check** (`beforeFinish`, `decisionCheck` in `prompts.ts`).
  When the review was shown decisions, the loop does not end when the model first
  concludes: it appends one message listing those decisions and asks for a verdict
  on each against everything the review found (a regression it reported can be
  the evidence that a decision was broken), then runs up to `CHECK_STEPS` (3) more
  turns. Agents otherwise judged decisions once and missed contradictions their own
  findings had shown. On an internal drift benchmark it caught both clear drift
  decisions in 2/2 runs (before: 1 decision in 1/2), with 0 false drift on a clean
  control PR, at about +1–2 turns per review.
  When the cap fires instead, the check rides along with the wrap-up message.
  On all 7 hand-labelled drift PRs × 2 runs (ranked decisions, 5 shown each):
  10/10 contradictions posted, 0 false drift. The check added $0.008–0.036 per
  review (median $0.014): at most 3 extra calls, input almost entirely cached.

After the SDK stops, `run` derives the Python-shaped `AgentLoopResult` from the
per-step results: `finalText`, `iterations` (step count), `toolCallsMade`,
`toolCallsByName`, `totalInputTokens` / `totalOutputTokens` (summed across
steps), and `terminatedByMaxIter` (true when the cap fired while the model still
wanted to call tools — `finishReason === 'tool-calls'`).

The model is **injected** as an `ai` `LanguageModel`, so the package needs no
provider SDK, and cost/telemetry ride on whatever middleware the host wrapped
the model with before handing it in.

## The reviewer and the precision filter

`AgenticReviewer.review(diff, request)`:

1. Assembles the tool set — `search_decisions` and `report_finding` are always
   present; `query_impact_zone` is added only when a `CodeGraphPort` was
   injected, and `read_file_context` only when a `WorkspacePort` was. There is
   no text-search tool on purpose: on 2026-10-09 a capped `search_code` caught
   nothing that file reads missed (3 leftover-rename regressions, 2 runs each),
   and it cut recall on vite#4708 from 3/3 to 1/3 by ending reviews early.
2. Builds the user turn with `buildUserMessage` — the fixed prefix (the task,
   plus the duty to verify callers with `read_file_context` **including callers
   the diff already modified**, because a call site appearing in the diff is not
   evidence it is correct, and closing on an explicit **both kinds** mandate:
   a confirmed broken caller is a REGRESSION even with no decision behind it, a
   contradicted decision is DRIFT even when the change looks deliberate), an
   optional **AUTHOR'S STATED INTENT** section (title
   + description, weighed heavily against firing on a documented change), an
   optional **REVIEWER REQUEST** section (`request.instruction` — free-text
   steering from a human who triggered the review by hand, e.g. `@tently review
   focus on the migrations`; it scopes the review and restates **both** duties
   affirmatively — report every contradiction backed by a decision, and every
   caller confirmed broken), and
   the diff. When a `CodeGraphPort` is present, the reviewer first asks it for
   the impact zone of the diff's reviewable paths (`reviewPaths`: noise left out,
   riskiest first; hops 1). If that finds changed
   symbols, a **CHANGED CODE** section (`renderChangedCode`) lists them and their
   callers, up to `MAX_LISTED_CALLERS = 25` with the rest counted. The agent starts
   from that list instead of deciding whether to look; test files are listed
   after production callers. A graph failure just leaves the section out. A
   **DECISIONS** section lists the decisions to check (see below). The diff is
   **packed** into `MAX_DIFF_CHARS = 20000` (`packDiff`): split per file,
   lockfiles, generated and binary files left out, the rest in risk order (source
   that changes existing lines, new source, config, tests, docs) and whole files
   while they fit; every file left out is named with its line counts, so the agent
   can read it. The description and instruction are clipped to their budgets
   (`MAX_PR_DESCRIPTION_CHARS = 4000`, `MAX_INSTRUCTION_CHARS = 2000`) with an
   explicit `... [truncated]` marker.
   The intent section is omitted entirely when neither title nor description is
   given.
3. Runs the `AgentLoop`. `report_finding` accumulates findings on its own tool
   instance (no external side effect); the reviewer reads them after the loop
   stops.
4. Applies the post-hoc precision filter:
   - DRIFT findings below `minConfidence` (default `DEFAULT_MIN_CONFIDENCE = 0.6`)
     are dropped, unless the decision ranker rated the cited decision likely
     contradicted (`contradicts ≥ FLAG_CONTRADICTS = 0.5`): two independent
     signals.
   - REGRESSION findings are admitted by the evidence `report_finding` checked.
     Their confidence sets how loudly they are posted: at or above
     `CONFIRMED_REGRESSION_CONFIDENCE = 0.5` a finding is confirmed; between
     `MIN_REGRESSION_CONFIDENCE = 0.2` and that it is marked `possible` (the
     worker posts it as an INFO note, which never blocks a check), at most
     `MAX_POSSIBLE_FINDINGS = 1` per review, after every confirmed one; below 0.2
     it is dropped.
   - Findings are sorted by confidence, duplicates are collapsed, the list is
     capped at `maxFindings` (default `DEFAULT_MAX_FINDINGS = 3`) and the
     survivors are renumbered 1-based.

**Decisions shown up front.** With a `DecisionRankerPort` (an optional seam; the
worker wires none, so it uses the embedding path below), the reviewer scores every active decision (`DecisionStorePort.listAll`, up to
`MAX_RANKED_DECISIONS = 300`; an embedding shortlist of 30 when the store can't
list) and shows the `MAX_SHOWN_DECISIONS = 5` most relevant plus any rated likely
contradicted. Without a ranker, or when it fails, it shows the nearest decisions
by embedding. The ranker only chooses what is shown and backs the two-signal
rule; it never files or drops a finding on its own.

`report_finding` validates its untrusted payload: required fields present and
typed, `confidence` in `[0,1]`, `severity` in the enum (unknown severity falls
back to `medium`).
- A DRIFT needs `decision_id` and `decision_title`.
- A REGRESSION needs its evidence: `input` (the concrete input or call),
  `old_behavior`, `new_behavior`, and a `quoted_diff` that actually comes from the
  diff under review. `quoteInDiff` checks the quote: at least one line of 12+
  characters must match a diff line, ignoring `+`/`-` markers and whitespace, and
  a quote of short fragments only is refused.
- Every symbol a REGRESSION names in `impacted_symbols` must appear in code the
  model was shown: the diff, the changed symbols or a file it read
  (`ReviewContext`). A caller picked from a list and never
  opened is refused with a request to read it. A descriptive entry with no
  identifier is not checked.

An invalid payload is rejected as a graceful `ToolResult` error naming the
problem. Nothing is recorded, and the model corrects it on its next turn.

Self-reported confidence was dropped as the REGRESSION gate after measurement.
On real vite regressions, Sonnet 5.5 reported exactly-right findings at 0.45 when
it had traced the code but not run it, and the 0.6 floor discarded them.

## Ports and adapters

The tools run over interfaces declared in `ports.ts`:

- **`DecisionStorePort`** — `searchSimilar(query, { k?, tier? })`, semantic search
  over the decision store (mirrors `DecisionStore.search_similar`).
- **`CodeGraphPort`** — `impactZone(paths, hops)`, the structural blast radius of
  changed paths (mirrors `GraphClient.impact_zone`).
- **`WorkspacePort`** — `readFile(path)`, raw file content from the checked-out
  repo; the tool owns the 1-based line numbering and the 400-line / 8000-char
  caps. The port implementation owns sandboxing (refusing paths that escape the
  repo root).
- **`DecisionRankerPort`** — `score({ prTitle, prDescription, diff, decisions })`,
  relevance and contradicts per decision; `DecisionStorePort.listAll` gives it the
  whole store.

These are this package's own interfaces, deliberately **not** `@repo/core`'s
ports. Concrete adapters that implement them over the host's real services live
**outside** this package, in the worker. The model is the same kind of seam:
inject a host `LanguageModel` (already wrapped with cost/telemetry middleware) in
production, or a scripted fake in tests.

## Mapping findings at the boundary

`Finding` here is the **Python** shape (`decisionId`, `decisionTitle`,
`decisionSource`, `severity`, `confidence`, `explanation`, `quotedDiff`,
`quotedDecision`, `findingNumber`), not this monorepo's `@repo/core` `Finding`. A
thin adapter outside this package maps each `Finding` onto the host system's
finding type at the boundary — the same place the ports and the model are
adapted. Keeping the model Python-shaped is what makes this a faithful port
rather than a rewrite.

## Beyond review: the conversational mention (`classify` + `respond`)

The package also powers the `@tently …` PR-comment trigger, as two small pieces
that reuse the same seams (an injected `LanguageModel`, the `DecisionStorePort`):

- **`classifyMention(model, instruction)`** (`classify.ts`) — one cheap model call
  that routes a mention into `'review' | 'answer' | 'ignore'`. A bare mention is
  `ignore` without a call; an unparseable reply falls back to `answer`.
- **`respondToMention(request, deps)`** (`responder.ts`) — the conversational
  answer path. Given the maintainer's question, the findings Tently already posted
  on the PR (`priorFindings`), and the `DecisionStorePort`, it searches decisions
  and produces a **prose markdown reply** in one model call. Scope is deliberately
  narrow (v1): decisions + prior findings only, **no checkout** — the prompt tells
  it to decline and suggest a review when a real answer would need source it can't
  read. `buildResponderPrompt` is the pure prompt composer (unit-tested).

The worker's `mention` handler drives both: classify, then either enqueue a
`review-pr` job or post the responder's reply (see `apps/worker`).

## Selection in the worker

The worker chooses this reviewer via `REVIEWER_MODE=port`: it constructs an
`AgenticReviewer` with a host `LanguageModel` plus the port adapters, runs
`review`, and maps the returned `Finding[]` onto the host finding type. The other
`REVIEWER_MODE` values select the `@repo/reviewer` paths instead.

## Run / test

- `pnpm --filter @repo/reviewer-2 test` — pure unit tests, no network/LLM. A
  scripted, provider-free AI SDK `LanguageModel`
  (`src/__test-support__/fake-model.ts`) drives the SDK loop: its `doGenerate`
  pops the next scripted turn (text and/or `tool-call` parts), so
  `generateText` executes the **real** tools and loops exactly as in production,
  while every provider call is recorded for assertions.
  - `agent-loop.test.ts` — tool dispatch + result feedback, the final-text
    termination, summed token metrics, the `maxIterations` cutoff
    (`terminatedByMaxIter`), and that a throwing/`err()` tool never aborts the
    loop.
  - `reviewer.test.ts` — the happy path, malformed-finding self-correction, the
    min-confidence filter (DRIFT only), the confirmed / possible / dropped
    REGRESSION tiers, the seen-code refusal and its recovery after a read, the
    max-findings cap + sort + renumber, conditional tool exposure (observed via the
    recorded offered tool set), the changed-code worklist (rendered from the graph,
    omitted when it finds nothing or fails, capped callers), the decisions section
    (ranker, fallback, two-signal rule), and `buildUserMessage`. The
    `buildUserMessage` tests cover the intent section and its limits, the packed
    diff, the changed-code and caller-verification duties in the prefix, the prefix
    closing on the drift duty, and the manual-trigger wording.
  - `tools.test.ts` — each tool directly: body truncation and tier validation,
    impact-zone shape and error handling, file line-numbering and the two caps,
    finding validation and camelCase mapping, the REGRESSION evidence check
    (required fields, `quoteInDiff`) and `ReviewContext`.
  - `diff-pack.test.ts` — path classes, per-file splitting, risk order, whole-file
    packing and the "not shown" note.
- `pnpm --filter @repo/reviewer-2 typecheck` — note `tsconfig.json` excludes
  `*.test.ts`; the test files are type-checked as Vitest compiles them, so the
  test run is also the typecheck for them.
