# Prompt changelog

Prompts are code: a change here changes what the miner and reviewer do. Record every
change below, newest first.

## 1.0.0

Baseline mining prompts for the open-source edition, written from what the code that
consumes each one needs. All five are structured-output prompts: they explain what each
schema field means and how to fill it well, not a JSON format.

- `mine-markdown.md` (decision extraction from one repository document, via
  `extractDecisions`). Explains the untrusted-data fence and the `RULES_FILE` / `DOC`
  source labels; defines a decision by four tests (deliberate, lasting, checkable,
  specific to this codebase); lists what is not a decision (descriptions of the current
  system, features, setup steps, plans and non-accepted ADRs, changelog-style
  statements, defaults and formatter settings, generic advice, workflow and agent
  instructions, runtime targets, examples, external facts); gives splitting and merging
  rules; and covers each field: self-contained imperative titles, rationale only from
  the source, `BLOCKING` vs `ADVISORY` by "does something break", `includePaths` glob
  syntax and scoping (including package-local documents and boundary rules), and a
  confidence scale tied to the 0.8 auto-accept gate. Ends with four worked examples.
- `mine-pr.md` (decision extraction from one merged pull request). Describes the
  `prSource` layout (title, description, discussion without author names, changed-file
  counts); names the five patterns that ratify a decision (forward-looking statement,
  rules document or ADR added, adopted review request, deliberate migration, guardrail
  with a stated purpose) and what never does (the change itself, local implementation
  choices and generated "design decisions" sections, maintenance, unresolved ideas,
  task-local constraints, template checklists, bot comments, removed rules, file-list
  inferences); explains how to combine and resolve a thread; adapts scoping to the
  changed-files list and confidence to pull-request evidence; and works through four
  positive and five negative examples. Long enough to stay above the prompt-cache floor
  that `apps/worker/src/prompts.test.ts` guards.
- `mine-judge.md` (second-opinion pass in `judgeDecisions`). Explains the rendered
  candidate format and that candidate text is data; keeps a candidate only when it is a
  rule rather than a description, checkable in a change, specific, lasting and agreed,
  and the team's own; guards both failure directions (keeping descriptions via "it
  constrains future modules", rejecting prohibitions that read like architecture
  choices); tells the judge not to reject near-duplicates; corrects enforcement; and
  closes with a table of sixteen keep/reject examples.
- `detect-services.md` (`classifyServices`). Documents the structure listing the worker
  renders (`path`, `name`, `lang`, `files`, `contains`, `signals`); says which units
  become services (cover all code-holding units, skip the root and `contains` filing
  directories, empty list for a single-package repo); requires globs copied from the
  listing with a concrete leading directory; uses the repository's own names for labels
  and path-derived stable keys; and includes a worked monorepo example.
- `import-doc-addendum.md` (appended to `mine-markdown.md` by
  `POST /v1/decisions/import`). Adapts extraction to uploaded PRDs, specs and design
  docs; orders candidates by consequence when there are more than the 50 the review
  screen shows; requires a verbatim `sourceQuote` and drops rules that cannot be quoted;
  and explains choosing a `serviceKey` from the fenced service list (paths in the
  document win; empty key means repository-wide; never invent a key).

## 0.1.0

- Baseline placeholder prompts for the open-source release: `mine-markdown.md`,
  `mine-pr.md`, `mine-judge.md`, `detect-services.md`, `import-doc-addendum.md`.
