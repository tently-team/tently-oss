# @repo/observability

Shared OpenTelemetry + Sentry bootstrap. One place to initialize tracing and error
reporting so the api and worker wire it up identically.

## How it works

- `initObservability({ service, redact? })` — starts OTel spans and Sentry. Called once at
  process start in `api` (`tently-api`) and `worker` (`tently-worker`). The web app has
  no Sentry yet.
- Both **no-op when their env keys are absent** (`OTEL_EXPORTER_OTLP_ENDPOINT`,
  `SENTRY_DSN`), so local dev and CI stay quiet with no config.

### Sentry

- **Nothing is reported automatically except a process crash.** pg-boss catches what a
  job handler throws and Fastify's error handler catches route errors, so both report
  explicitly with `captureError(err, { tags, extra })`: the worker wraps every handler
  (`apps/worker/src/report-failures.ts`), the API reports each 5xx
  (`apps/api/src/lib/error-handler.ts`). `captureError` is a no-op without a DSN.
- **One isolation scope per job.** `withErrorScope(tags, fn)` runs a job in its own scope,
  tagged and with no breadcrumbs. The worker logs through `console.*`, which Sentry keeps
  as breadcrumbs; without the scope an event for one org would carry the log lines of every
  concurrent job. `captureErrorOnce(key, err)` reports a caught, repeated failure (a
  mining batch) once per job.
- **Scrubbing** — never let a prompt, diff, model output or token reach Sentry (we never
  persist source code, CLAUDE.md convention 6):
  - `scrubEvent` (`beforeSend`) drops request bodies, cookies, credential headers, and any
    `requestBodyValues` / `responseBody` / `responseHeaders` / `prompt` / `messages` key in
    extra and contexts.
  - Every exception text — the error *and each linked `cause`* — and the message go
    through `trimText`: everything from an AI SDK payload marker (`Text:` / `Value:`, how
    `AI_JSONParseError` / `AI_TypeValidationError` quote the model's output) is dropped,
    `redact` masks secrets, and the result is capped at `MAX_TEXT_CHARS` (200).
  - `scrubBreadcrumb` (`beforeBreadcrumb`) trims log lines the same way and drops the raw
    console `arguments`.
  - Stack frames carry source lines (ContextLines) — those are our own `dist/` files; the
    worker never runs customer code. `includeLocalVariables` stays off.
- **Crashes still crash.** Sentry's own fatal path never exits when its flush fails (Sentry
  unreachable), and its default unhandled-rejection mode stops Node exiting at all. Both
  fatal paths (`onFatalError`, an `unhandledRejection` listener) go through
  `exitAfterFlush`: log, flush up to 2s, exit 1 — with a 3s hard deadline.
- `reportLlmKeyFailover({ reason, status, model })` — our OpenRouter key failed and platform
  calls moved to the backup key (`@repo/llm`'s `onKeyFailover`, once per trip);
  `reportLlmBackupKeyProblem({ problem, detail })` — the backup key wouldn't work (checked at
  worker start). Both are warnings with one issue per reason (fixed fingerprint), tagged
  `llm_failure` for an alert rule, and sent from a **cleared isolation scope**: a platform
  key problem isn't the workspace whose job happened to notice it, so no `org_id`/`job` tags
  or breadcrumbs.
- **Errors only, no import hooks.** No `tracesSampleRate` key (in Sentry 8 its presence
  enables tracing and Sentry's own OTel provider, which would clash with `initOtel`) and
  `registerEsmLoaderHooks: false` (the hook re-wraps later dynamic imports; it breaks the
  code graph's `typescript-7` import and slows the API's first pdfjs import).
- `release` is `SENTRY_RELEASE`, the image's git SHA (a `GIT_SHA` build arg in the
  api/worker Dockerfiles, passed by `deploy.yml`). `environment` is `NODE_ENV`.
- `closeSentry()` flushes buffered events; both apps call it on shutdown.
- `sentry.pipeline.test.ts` checks all of this through a real `Sentry.init` with a
  capturing transport — hand-built events don't show what the SDK actually sends.

## Dev

```
pnpm --filter @repo/observability test
```
