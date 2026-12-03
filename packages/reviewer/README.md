# @repo/reviewer

The heart of the product: the AI agent that reviews a PR for **regressions** (a
change breaks a caller outside the diff) and **decision drift** (a change
violates or silently supersedes a ratified decision).

Two ways to run it, both pure/hexagonal (no I/O of their own — see below), both
driven by an injected `GetModel`:

- **`runReview`** (`src/reviewer.ts`) — the original single-loop reviewer: one
  AI SDK `generateText` tool loop, no triage gate, no separate verification
  pass. Kept as-is; `bench`'s `replay:review` is pinned to it.
- **`runOrchestratedReview`** (`src/orchestrate.ts`) — plan → investigate →
  (one optional re-plan round) → synthesize → evidence gate → verify. Several
  separate model calls/loops instead of one big one, each scoped to a narrow
  job, plus two post-synthesis precision filters (one mechanical, one a
  clean-context model pass).

Both consume the same deterministic, no-LLM **preamble** stage
(`buildReviewPreamble`, `src/preamble.ts`) ahead of any model call — today only
the orchestrated path actually wires it in; the single loop still reviews the
raw diff directly.

The worker selects which one runs via `REVIEWER_MODE` (`'loop'` |
`'orchestrated'`, default `'orchestrated'`) — see
`apps/worker/src/handlers/review-pr.ts`.

## How it works

`reviewer` does **no direct I/O**. It depends on the interfaces in `@repo/core`
— `CodeGraph`, `WorkspaceReader`, the `Finding`/`Hypothesis`/`EvidencePacket`/
`ReviewPlan` schemas — plus the Vercel AI SDK (`ai`) for its loop primitives. It
never imports a provider SDK, touches the network, or reads the filesystem: the
model is *injected* as `GetModel = (tier, attribution) => LanguageModel` (a
port), and the model does the I/O. The worker injects a cost-tracking
OpenRouter model from `@repo/llm`; `bench` replays the exact reviewer against
fixtures by swapping the model (a scripted mock in tests, a live model in
bench).

### The deterministic preamble — `buildReviewPreamble` (`src/preamble.ts`)

`buildReviewPreamble(input, deps) → Promise<ReviewPreamble>` is Stage A: everything
decidable about a diff *before* any model call, computed mechanically over the
same injected ports (`CodeGraph`, `WorkspaceReader`, optionally
`DecisionSearchDeps`). Pure logic — no prompt, no model output.

Given the raw unified PR diff and the merge-base ref, it:

1. Calls `CodeGraph.detectChanges(mergeBase)` for the changed exported symbols,
   affected processes, and coarse risk.
2. Hand-parses the unified diff into per-file sections (path, add/delete
   counts, removed lines) — no diff-parsing dependency.
3. **Strips** files matching `STRIPPED_PATH_PATTERNS` (lockfiles, snapshots,
   vendored/generated/build output, minified/source-map assets) out of
   `strippedDiff`/`fileChanges`, but always names them in `strippedPaths` —
   stripping is explicit, never silent.
4. Builds a mechanical, non-LLM **gist** per remaining file (change kind + path
   + any changed-symbol names touched in that file) — this is the cross-hunk
   guard material the orchestrated path's investigators get.
5. Runs the **deleted-symbol guard**: regex-detects exported symbols removed by
   the diff (`export function`, `export const`/`let`, `export class`,
   `export interface`/`type`/`enum`, `export default function`, and
   `export { NAME }` re-exports, alias-aware) and `grep`s the workspace for
   surviving references. Every removed exported symbol becomes a
   `preSeededCandidate` regardless of hit count — `planReview` always promotes
   these to hypotheses; the surviving-reference count is the signal.
6. Optionally embeds a deterministic query (changed-symbol names + file paths +
   gists) and runs `DecisionRepository.search` (opt-in, same
   `DecisionSearchDeps` shape as `ReviewDeps.decisions`) for up to 5
   `candidateDecisions`.
7. Validates the assembled result with `reviewPreambleSchema.parse` before
   returning.

See `ReviewPreamble` (`@repo/core`, `src/reviewer/preamble.ts`) for the full
field-by-field rationale.

## The single-loop reviewer — `runReview` (`src/reviewer.ts`)

`runReview(input, deps)` drives the AI SDK's `generateText` multi-step tool loop
directly over the raw diff:

1. Build the system prompt + a user turn wrapping the (fenced) diff.
2. `generateText({ model: getModel(tier, attribution), system, prompt, tools,
   stopWhen: stepCountIs(maxSteps), maxOutputTokens })`.
3. The SDK runs the model, `execute`s any tools it requests (feeding results
   back), and repeats. `report_finding`'s `execute` collects findings into a
   shared array.
4. It stops when the model concludes or `stepCountIs(maxSteps)` fires (default
   `DEFAULT_MAX_STEPS = 30`, tier default `judge`). `stopReason` is `max_steps`
   iff the cap fired mid tool-call, else `completed`.
5. Return the collected `Finding[]` plus loop metadata (`steps`, `stopReason`).

There is **one pass** over the whole diff. Precision is a prompt instruction —
the agent must corroborate a break against a real call site before it calls
`report_finding` — not a second model round-trip.

### Tools (`runReview`)

| tool               | port                                                    |
| ------------------ | ------------------------------------------------------- |
| `find_impact_zone` | `CodeGraph.impact`                                      |
| `read_file`        | `WorkspaceReader.readFile`                              |
| `grep`             | `WorkspaceReader.grep`                                  |
| `search_decisions` | `Embedder.embed` + `DecisionRepository.search` (opt-in) |
| `report_finding`   | collected into `Finding[]`                              |

`report_finding` arguments are validated inside `execute` against the canonical
`findingSchema` (`@repo/core`) — the model's output is untrusted JSON, so we
parse, not cast. A malformed tool call (or a failing port) comes back as an
`{ error }` result the model can correct on the next turn; `execute` never
throws out of the loop.

## The orchestrated reviewer — `runOrchestratedReview` (`src/orchestrate.ts`)

Instead of one big agentic loop over the whole diff, the orchestrated path
splits the work into three narrow roles, each its own model call(s):

```
buildReviewPreamble (no LLM)
        │
        ▼
   planReview  ──────────────►  ReviewPlan { hypotheses: Hypothesis[] }
        │  (0 hypotheses → short-circuit, no investigators, no synthesis)
        ▼
 investigate × N (concurrent, budgeted)  ──►  EvidencePacket per hypothesis
        │
        │  any packet has surfacedConcerns? → ONE supplementary planReview
        │  round (≤3 new hypotheses), investigated the same way
        ▼
    synthesize  ────────────────►  Finding[]
        │
        ▼
 applyEvidenceGate (mechanical, no LLM)  ──►  drops findings with no real quote
        │
        ▼
 verifyFindings (clean-context, one call per finding)  ──►  Finding[] actually posted
```

### `planReview` (`src/plan.ts`) — judge tier

One structured (`generateObject`, `output: 'array'`) call over the
`ReviewPreamble` that proposes a bounded set of **falsifiable hypotheses** —
each with a `statement`, `category` (`regression`/`drift`), `targetHunks`,
narrow `materials` (symbols/decisionIds/files), and a `killCriteria` (what
would prove it false). Two rules are enforced in code, not left to the model:

1. Every `preamble.preSeededCandidates` entry (a deleted exported symbol with a
   surviving reference) is **always** present as a hypothesis, whether or not
   the model proposed it — injected and deduped after the call.
2. The plan is capped at 8 hypotheses; seeded ones are never dropped to make
   room, only model-generated extras are truncated.

Zero hypotheses is valid and short-circuits the whole review. `planReview` also
runs in a **supplementary** mode (`PlanReviewInput.supplement`) for the
orchestrator's one allowed re-plan round: given the hypotheses already planned
and concerns investigators surfaced, it proposes at most
`SUPPLEMENT_MAX_NEW_HYPOTHESES` (3) new ones, deduped against the existing plan.

### `investigate` (`src/investigate.ts`) — classification tier

Resolves exactly **one** `Hypothesis` into one `EvidencePacket`, in a fresh
context containing *only* that hypothesis, its target hunks, the whole-diff
per-file change summary (`preamble.fileChanges` — the **cross-hunk guard**: the
prompt explicitly warns that the PR may already fix an issue in a hunk this
investigator wasn't assigned), its own decision texts (filtered from
`deps.decisions` by `hypothesis.materials.decisionIds`), and a tool set:

| tool                | port                                       |
| -------------------- | ------------------------------------------ |
| `symbol_context`      | `CodeGraph.symbolContext`                 |
| `trace_path`          | `CodeGraph.trace`                         |
| `graph_search`        | `CodeGraph.search`                        |
| `query_impact_zone`   | `CodeGraph.impact` (top 15 + total count) |
| `read_file`           | `WorkspaceReader.readFile` (±20-line window around a line of interest; hard-capped at 200 lines) |
| `grep`                | `WorkspaceReader.grep` (capped at 30 matches) |

Two hard budgets are enforced in code: `maxToolCalls` (default 8) and
`maxTurns` (default 4) — `stopWhen: [stepCountIs(maxTurns),
toolCallBudgetExceeded(maxToolCalls)]` on the gathering `generateText` call.
Whichever fires first cuts the loop off, but the investigator **always** still
emits a valid packet: a separate, forced `generateObject` call asks for the
final `EvidencePacket` regardless of how the gathering loop ended. Raw tool
output never leaves this module — only the packet (verdict, confidence,
quoted evidence, reasoning, `surfacedConcerns`) does.

### `synthesize` (`src/synthesize.ts`) — judge tier

One structured (`generateObject`, `output: 'array'` over `findingSchema`) call
over the plan plus every `EvidencePacket` — never investigator trajectories or
raw tool output. Turns `confirmed` hypotheses with grounded evidence into
`Finding[]`; `refuted`/`uncertain` packets produce nothing. The re-plan
decision itself lives in the orchestrator, not here — `synthesize` is always a
single call over whatever packets it's given.

### `applyEvidenceGate` (`src/evidence-gate.ts`) — mechanical, no LLM

A post-synthesis check over `synthesize`'s `Finding[]`: for each finding's
`evidence` entries, reads a window of the actual file around the cited line
(via `WorkspaceReader`) and verifies the quote literally occurs there
(`quoteMatchesText`, `@repo/core`) — closing the gap `findingSchema`'s
`evidence.min(1)` leaves open (a model can hallucinate a plausible-looking
quote at a plausible-looking line). A finding survives if **at least one**
cited quote verifies (evidence is narrowed to the survivors); it's dropped
only when **every** quote is fabricated or unlocatable. Mechanical, not
semantic — it never judges relevance, only whether a quote is real. Emits one
`evidence_gate_failed` event per dropped finding.

### `verifyFindings` (`src/verify.ts`) — clean-context, judge tier, one call per finding

The precision filter: every finding still standing after the evidence gate
gets its **own fresh model call** with a deliberately narrow, adversarial
context — the claim (`title`/`body`), `category`/`severity`, its own evidence
quotes, only the diff hunk(s) its `location` concerns
(`extractConcernedHunks`, isolates a `diff --git` section and narrows to the
`@@ ... @@` hunk(s) whose new-file line range covers/neighbors the cited
line), and the cited decision's text if any. It never sees the plan, the
evidence packets, investigator trajectories, tool logs, or the full diff — a
model immersed in all of that tends to rationalize its own prior conclusion
rather than re-examine it; a clean, narrow context is what makes this a real
second opinion instead of an echo.

`reject` drops the finding and emits a `verify_rejected` event. `uphold` keeps
it but **replaces** its `confidence` with the verifier's own independent
`[0,1]` estimate (clamped, then re-validated against `findingSchema`) — a
number produced without seeing how the finding was reached is worth more than
the one it arrived with. If the model call itself throws (outage, or a
malformed response that fails `generateObject`'s schema), the finding is
**upheld** with its original confidence rather than dropped — a verifier
outage is an infrastructure failure, not evidence against the finding. Every
finding is verified independently (`Promise.all`); the result preserves input
order regardless of which call resolves first.

### `runOrchestratedReview` (`src/orchestrate.ts`) — the glue

Pure and deterministic under a fake model (same seam as everything else here):

1. `planReview`. Zero hypotheses → return immediately (`{ findings: [], plan,
   packets: [], investigatorRuns: [] }`), no investigator, synthesis, gate, or
   verify calls.
2. `investigate` every hypothesis, batched to respect `concurrency` (default
   4), via `Promise.allSettled` — a rejected investigator **degrades** to an
   `uncertain`/confidence-0 packet instead of crashing the review.
3. **Self-consistency**: any packet that comes back `uncertain` with
   confidence in `[0.4, 0.7]` is genuinely ambiguous, so that hypothesis gets
   two more fresh-context reruns; the majority verdict across all three wins
   (representative packet = highest confidence within the winning group).
4. **Re-plan, once**: if any packet has `surfacedConcerns`, `planReview` runs
   one more time in supplementary mode (≤3 new hypotheses), those get
   investigated the same way, and their packets join the rest. This can only
   happen once per review, regardless of what the supplementary round's own
   packets surface.
5. `synthesize` over the final plan and every packet.
6. `applyEvidenceGate` over the synthesized findings.
7. `verifyFindings` over the gated findings — the last step before returning.

Returns `{ findings, plan, packets, investigatorRuns, budgetEvents, tokensUsed }`
— `findings` is what's actually posted, post-gate and post-verify.
`investigatorRuns` is per-hypothesis turn counts and tool-call logs (summed
across self-consistency reruns), material for `@repo/core`'s `summarizeReview`
and for `bench` to score individual layers (plan recall, investigator
precision, synthesis precision) rather than only the end-to-end findings.
`budgetEvents` carries every investigator event plus the gate's
`evidence_gate_failed` (tagged `stage: null`, a mechanical check) and verify's
`verify_rejected` (tagged `stage: 'verify'`) events.

### Attribution / cost stages

Each role tags its own `CallAttribution.stage` on every `getModel` call it
makes, so per-stage cost shows up in Langfuse/`summarizeReview` without the
orchestrator having to manage it: `planReview` → `'plan'`, `investigate` →
`` `investigate:${hypothesisId}` ``, `synthesize` → `'synthesize'`,
`verifyFindings` → `'verify'`.

## Prompts

Prompts live in files (CLAUDE.md §5), each with a changelog header:

- `prompts/review-system.md` — `runReview`.
- `prompts/plan-system.md` — `planReview`.
- `prompts/investigate-system.md` — `investigate`.
- `prompts/synthesize-system.md` — `synthesize`.
- `prompts/verify-system.md` — `verifyFindings`.

Because this package is I/O-free, none of it reads these files at runtime — a
non-pure caller (the worker's `loadReviewPrompts`, `apps/worker/src/prompts.ts`)
loads the `.md` files and injects the text as `systemPrompt`. The bench pins
results to prompt content hashes, so a prompt change is a code review.

## Public surface (`src/index.ts`)

Single loop: `runReview`; `TOOL_NAMES`, `wrapUntrusted` (+ the `UNTRUSTED_*`
markers — now defined in `@repo/core` and re-exported here, so this import site and
`investigate` are unchanged);
`DEFAULT_MAX_STEPS` / `DEFAULT_MAX_COMPLETION_TOKENS` /
`DEFAULT_MAX_TOOL_RESULT_CHARS`; and the `ReviewInput` / `ReviewDeps` /
`ReviewResult` / `GetModel` / `DecisionSearchDeps` types.

Preamble: `buildReviewPreamble`; `STRIPPED_PATH_PATTERNS`, `isStrippedPath`,
`detectRemovedExportedSymbolNames`; and the `BuildReviewPreambleInput` /
`BuildReviewPreambleDeps` types.

Orchestrated: `planReview`, `investigate`, `synthesize`, `applyEvidenceGate`,
`verifyFindings`, `runOrchestratedReview`; `INVESTIGATOR_TOOL_NAMES`; the
tuning constants (`DEFAULT_MAX_TOOL_CALLS`, `DEFAULT_MAX_TURNS`,
`DEFAULT_INVESTIGATOR_CONCURRENCY`, `SELF_CONSISTENCY_CONFIDENCE_LOW/HIGH`,
`SUPPLEMENT_MAX_NEW_HYPOTHESES`, `DEFAULT_EVIDENCE_WINDOW`,
`DEFAULT_VERIFY_MAX_TOKENS`, `HUNK_LINE_SLACK`, `MAX_HUNK_TOKENS`, …); the
pure helper `extractConcernedHunks` and `buildVerifyPrompt`; and the
`PlanReviewInput/Deps`, `InvestigateInput/Deps/Result`, `SynthesizeInput/Deps`,
`ApplyEvidenceGateDeps`, `EvidenceGateEvent/Result`, `VerifyInput/Deps/Result`,
`VerifyRejectedEvent`, `RunOrchestratedReviewInput/Deps`,
`OrchestratedReviewResult`, `InvestigatorRunSummary` types. `Hypothesis`,
`ReviewPlan`, `EvidencePacket`, `VerifyVerdict` themselves live in `@repo/core`
(`src/reviewer/plan.ts`, `src/reviewer/packet.ts`, `src/reviewer/verify.ts`).

## Run / test

- `pnpm --filter @repo/reviewer test` — pure unit tests (no network/db).
  - `reviewer.test.ts` — the single loop: scripted mock `LanguageModel`,
    asserts tool feedback, self-correcting malformed findings, the step cap,
    and opt-in drift.
  - `preamble.test.ts` — `buildReviewPreamble` against a fixture diff with a
    deleted exported symbol, a lockfile hunk, plus the stripping/export-regex
    unit tests.
  - `plan.test.ts` — seeded-candidate injection (always present even when the
    model returns none), the 8-hypothesis cap, and supplement-mode capping.
  - `investigate.test.ts` — budget cutoff still emits a valid packet, the
    cross-hunk guard (a hypothesis refuted by the whole-diff change summary),
    and decision-text filtering.
  - `synthesize.test.ts` — packet-to-finding conversion.
  - `evidence-gate.test.ts` — quote verified in-window survives, an all-
    fabricated finding is dropped, mixed evidence is narrowed to the real
    entry, and a throwing `WorkspaceReader` read is treated as unverifiable.
  - `verify.test.ts` — `extractConcernedHunks` (right hunk for the right file,
    whole-section fallback, unknown-path empty result, truncation), the
    <5k-token narrow-prompt acceptance, and `verifyFindings` (reject drops +
    events, uphold replaces confidence, a throwing model call upholds
    defensively, and multi-finding order preservation).
  - `orchestrate.test.ts` — the zero-hypothesis short-circuit (no investigator
    calls), the exactly-one-re-plan-round guarantee, investigator-failure
    degradation, the full happy-path flow, the evidence-gate drop, and the
    verify-stage rejection.
  - `__test-support__/fake-model.ts` — shared scripted-model/fake-port test
    helpers (not itself a test file).
- `pnpm --filter @repo/reviewer typecheck`
