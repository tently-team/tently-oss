# @repo/codegraph

The implementation of the `CodeGraph` port (interface from `@repo/core`). It indexes a
checked-out repo and answers **blast-radius** queries — "who breaks if this symbol
changes?" — the backing for the reviewer's `query_impact_zone` tool.

**One engine**: `SdkCodeGraph`, [CodeGraph](https://github.com/colbymchenry/codegraph) 1.6
(MIT) in process. It replaced a GitNexus-based engine, measured against it like this:

| | CodeGraph 1.6 | GitNexus 1.6.9 |
| --- | --- | --- |
| caller recall, trpc (TS) | **80.6%** | 51.6% |
| caller recall, fastapi (Py) | **91.8%** | 45.9% |
| index time, trpc (966 TS files) | **0.9s** | 18.3s |

Recall was measured depth-1 against an independent oracle — the TypeScript LanguageService
for TS, Python's `ast` for Python — over 25 auto-selected, repo-unique exported functions
per corpus.

## The SDK engine — `SdkCodeGraph` (`sdk-codegraph.ts`)

Runs `@colbymchenry/codegraph` **in our own process** via its Node SDK. No CLI, no MCP
server, and `close()` genuinely releases the SQLite handle.

- `index()` → `CodeGraph.recreate(cwd)` + `indexAll()`. `recreate` discards any pre-existing
  `.codegraph/` at that path, so a reused temp directory can never inherit a stale graph.
  The index lives inside the checkout and dies with it — derived data, not persisted source
  (CLAUDE.md §6).
- `impact(query)` → breadth-first over `getCallers`/`getCallees` **one level at a time**. The
  SDK's own `getCallers(id, maxDepth)` flattens its result, which would make each entry's
  true `depth` unknowable, and the port promises a real depth.
- `detectChanges(baseRef)` → one `git diff --unified=0 <baseRef>` joined against
  `getNodesInFile`, **scoped to the hunks** — only symbols whose line range intersects a
  changed hunk are returned. Scoping to whole files instead was measured wrong on
  a Next.js dashboard PR we test against: 20 symbols for 5 files, with the one changed export buried
  behind unchanged local helpers and then truncated away by the consumer's per-path cap.
  The change kind is git's own (`ADDED`/`MODIFIED`), and `exported` is the indexed flag.
  Deleted files contribute no symbols — they are gone from the working tree, so the graph
  cannot enumerate them.
- `symbolContext` → `getCallers` + `getCallees`; `trace` → `findPath`.
- `search(query)` → `getNodesInFile` for a **path-shaped** query, then `searchNodes` for
  the rest, deduped. The text index ranks a path onto the file's own node rather than the
  symbols inside it (`src/app/campaigns/page.tsx` returned only `route:/campaigns` and
  `file:page.tsx`), and that is precisely the query the adapter issues for a path outside
  the diff — so answering it from the file index is what keeps the reviewer's impact zone
  non-empty when it explores a caller. Results put callable, exported declarations first.
- `file` and `import` nodes are filtered out of every result: `getCallers` returns them
  alongside real callers (they arrive on `imports` edges) and they are not callers.
- `epistemic` is always `APPROXIMATE`. Edges come from tree-sitter plus a name/import
  resolution pass, not a type checker, so claiming `EXACT` would be a lie.

The module is `require`d **lazily** (as `ts-resolver.ts` imports its compiler lazily):
the platform bundle is ~292 MB including the tree-sitter grammars, and the package is
CommonJS while its shipped `.d.ts` is ESM-shaped, which NodeNext will not reconcile — so the
surface we use is declared structurally in the module and required at runtime. `SdkLoader`
is injectable, which is how `sdk-codegraph.test.ts` runs with no native bundle at all.

Requires Node ≥ 22.5 for `node:sqlite` (the worker image is `node:22-slim`).

It is also exported on its own as **`@repo/codegraph/sdk`**, so a consumer that needs only
the engine doesn't pull in the rest of the package. The worker's E2B review sandbox bundles
its in-sandbox server from that entry point.

### Where the engine misses, and the TypeScript union that closes it

Measured with an internal recall study (TypeScript-compiler oracle, 40 auto-picked
exported functions per repo). Name-exact recall looks low — tently 77.4%, trpc 80.6%, vite
67.9% — but most "misses" are the engine naming a **coarser** caller: a call inside a vite
plugin's `transform` hook is attributed to `cssPlugin`, which still *encloses* the call site.
What a reviewer needs is **call-site coverage** (is the call inside some caller reported?):
95.1% / 90.9% / 99.5% from the engine alone. The true misses are four engine gaps:

| gap | example |
| --- | --- |
| generator functions are never indexed (`function*`, `async function*`) | trpc `withPing` — no node at all |
| calls inside a top-level object literal's methods are dropped | trpc `contentType.ts` `{ parse() {…} }` |
| aliased imports don't resolve (`import { a as b }`) | `initSentry as initSentryFn` |
| a same-named symbol elsewhere wins resolution | a test helper shadowing `postIssueComment` |

(Upstream: generators are fixed on `main` in #1743, unreleased as of 1.6.0; the Python
aliased-import fixes #1453/#1518 are open.) Plus one of ours: top-level calls reach the
engine as edges from the *file* node, which this adapter used to discard with the import
edges — they are now kept as `(module)` callers with the call line as their span.

For TypeScript **and JavaScript** targets, `impact` therefore unions the TypeScript resolver
below (`tsResolver` option; `null` turns it off), deduped **by call site**: a resolver hit
whose call line an engine-reported caller already encloses adds nothing, so only genuinely
missed call sites are added — with their spans — and consumers get no duplicates. When the
engine has no node at all (a generator), `impact` answers from the resolver alone, and
`detectChanges` adds the declarations the resolver finds in the changed hunks. Result:
**call-site coverage 100% on tently, trpc and vite**; on TypeScript 7, ~0.1 s to start the
resolver and build its program, 1–2 ms per query (p50). On a 5.1k-file repo in the base E2B
tier the graph queries of a review took 6 s (8–12 s on the 5.x LanguageService), with a
summed server + compiler peak of ~1.1 GB of the tier's 2 GB.

JavaScript: ES modules resolve precisely. **CommonJS does not** — the compiler's reference
finder stops at `module.exports = { fn }` and never reaches `require()` consumers (pinned by a
test); CommonJS callers stay graph-only.

Beyond TS/JS the engine indexes definitions essentially fully (an internal extraction study,
independent parser per language): Python/fastapi 100%, Rust/ripgrep 99.9%, Go/gin 99.6%,
Java/gson 98.6%, Ruby/sinatra 98.3% — against TypeScript/trpc's 69.9%, whose gap is
functions defined inside object literals. Caller-edge recall beyond TS/JS is unmeasured except
Python (91.8% on fastapi); closing it needs a per-language reference finder (a language
server: pyright, gopls, rust-analyzer…), which is the planned generalisation of this union.

## The TypeScript secondary resolver (§12)

The realistic-scale benchmark measured the previous
GitNexus engine alone at **57.4% caller recall** on this monorepo — 17/26 symbols returned 0
callers despite real ones (same-file calls included), self-reported as `exact`/LOW-risk. For
a regression tool a missed caller is a missed regression, so upstream (caller) queries are
**unioned** with a secondary resolver:

- `ts-resolver.ts` runs the TypeScript compiler's **find-all-references** (the engine behind
  an IDE's Find All References) over the checkout's TS/JS sources: no install needed, every
  **dependent** attributed to its named enclosing function/method — a call, `new` or JSX
  use as `CALLS`, a value use (a constant read, a function passed as a callback or
  aliased) as `REFERENCES`; imports/exports, type positions and doc comments are not
  dependents. Value uses were nearly every dependent the graph still missed on the
  worker's coverage benchmark (`apps/worker/scripts/coverage-bench.ts`: 18 → 1 of 497). It runs on **TypeScript 7**
  (the Go compiler), installed as the npm alias `typescript-7` → `typescript@7.0.2` so the
  package itself still builds with TypeScript 5 (its scripts call the 5.x `tsc` explicitly,
  because both packages ship a `tsc` bin). TS 7's API is synchronous IPC to a `tsc --api`
  child process: one per checkout, started lazily on the first query, stopped by `close()`.
  The project config (explicit file list + workspace path mappings) is written to a private
  temp dir, never into the checkout. Against the 5.x LanguageService it replaced: the same
  call sites (100% on tently/trpc/vite), ~0.1s to start instead of ~1s, 1–2ms per query
  instead of 4–21ms, ~135–180 MB in the child instead of +290–390 MB in-process. The API
  ships as `unstable/*`, so the version is pinned exactly.
- `union.ts` (pure, unit-tested) appends TS-only callers as depth-1 edges (`CALLS`, or
  `REFERENCES` for a value use). It never
  removes or reorders graph results, dedupes by call site (a hit inside a reported caller's
  span adds nothing) and otherwise by (bare name, file), raises an empty LOW-risk
  result to MEDIUM when real callers appear, and always records in `boundaries` whether the
  resolver added, corroborated, or couldn't run.
- **Never worse**: every failure mode (non-TS repo, >6k source files, the compiler binary
  missing or crashing, missing declaration, internal error) degrades to the graph-only result with a boundary note. Nothing throws.
- Measured effect (same oracle + targets): **57.4% → 100%
  recall, precision still 100%**, ~34s for 26 queries on this monorepo (the first query
  builds the program; the rest reuse it).

On by default: `SdkCodeGraph` builds one unless passed `tsResolver: null`. Hits carry the
call line and the caller's span; calls at module scope are reported as `(module)`.
Downstream (dependency) queries stay graph-only.

## ⚠️ Results are evidence, not truth

Static call graphs **silently miss callers** on real repos, and
the union only covers TypeScript. An empty `impacted` list is still **not** proof
of "no callers". Consumers must corroborate (grep + read) before concluding safety — this is
why the reviewer treats impact as one noisy signal, not an oracle. `epistemic` and
`boundaries` tell the agent when to dig harder.

## Not yet implemented

- **Secondary resolvers for other languages** (SCIP/LSP for Python, Go, …) — the union
  seam in `union.ts` is language-agnostic; only TS ships today. `detectChanges` /
  `symbolContext` / `trace` / `search` are graph-only (no TS-resolver union) — that union
  is specific to `impact`'s upstream/caller BFS.

## Dev / test

```
pnpm --filter @repo/codegraph test   # pure: SdkCodeGraph over a fake SDK, TS resolver, union
```

`sdk-codegraph.test.ts` drives the SDK engine through an injected fake loader, so it needs
neither the ~292 MB native bundle nor an indexed repo and runs on any platform.
