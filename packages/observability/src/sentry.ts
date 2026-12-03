import * as Sentry from '@sentry/node';
import type { Breadcrumb, ErrorEvent, NodeOptions, Scope } from '@sentry/node';

export interface SentryInitOptions {
  /** Service name, used as the Sentry `serverName` / a tag. */
  service: string;
  /** Defaults to SENTRY_DSN. When absent, Sentry initializes disabled. */
  dsn?: string;
  environment?: string;
  /** Defaults to SENTRY_RELEASE (the image's git SHA, baked in at build). */
  release?: string;
  /** Masks secrets in error text before it leaves the process (e.g. tokens). */
  redact?: (text: string) => string;
  /** Replaces the network transport (tests capture events with it). */
  transport?: NodeOptions['transport'];
}

let initialized = false;

/**
 * Initialize Sentry for a service. No-ops cleanly when no DSN is configured:
 * Sentry's SDK treats an empty DSN as "disabled", so capture calls elsewhere
 * become harmless. Safe to call once at process start.
 *
 * Errors only. No `tracesSampleRate` key at all: in Sentry 8 its mere presence
 * turns tracing on, which loads the performance integrations and Sentry's own
 * OpenTelemetry provider (clashing with `initOtel`'s). No ESM loader hook
 * either: it re-wraps every later dynamic import, which breaks the
 * `typescript-7` import the code graph makes and slows the API's first pdfjs
 * import, while error capture gains nothing from it.
 */
export function initSentry(options: SentryInitOptions): boolean {
  if (initialized) return true;
  const dsn = options.dsn ?? process.env.SENTRY_DSN;
  if (!dsn) {
    // No DSN — leave Sentry uninitialized. Capture calls become no-ops.
    return false;
  }
  Sentry.init({
    dsn,
    environment: options.environment ?? process.env.NODE_ENV ?? 'development',
    release: options.release ?? (process.env.SENTRY_RELEASE || undefined),
    serverName: options.service,
    sendDefaultPii: false,
    registerEsmLoaderHooks: false,
    // Crashes stay crashes (Docker restarts the container). Sentry's own exit
    // path (`logAndExitProcess`) never exits when the flush fails — Sentry
    // unreachable leaves a broken process running — so both fatal paths exit
    // through `exitAfterFlush` instead. The rejection integration only captures
    // ('none'); its default ('warn') would also stop Node from crashing.
    integrations: [Sentry.onUnhandledRejectionIntegration({ mode: 'none' })],
    onFatalError: exitAfterFlush,
    initialScope: { tags: { service: options.service } },
    beforeSend: (event) => scrubEvent(event, options.redact),
    beforeBreadcrumb: (breadcrumb) => scrubBreadcrumb(breadcrumb, options.redact),
    ...(options.transport ? { transport: options.transport } : {}),
  });
  // After Sentry's listener, so the rejection is captured before the flush.
  process.on('unhandledRejection', exitAfterFlush);
  initialized = true;
  return true;
}

/** How long a crashing process waits for Sentry before exiting regardless. */
const FATAL_EXIT_DEADLINE_MS = 3_000;

/** Log, give Sentry up to 2s to send, then exit 1 — even when the flush fails or hangs. */
function exitAfterFlush(reason: unknown): void {
  console.error('Fatal error, exiting:', reason);
  setTimeout(() => process.exit(1), FATAL_EXIT_DEADLINE_MS).unref();
  void closeSentry(2_000).finally(() => process.exit(1));
}

/**
 * Keys never sent to Sentry, wherever they appear in an event's extra data or
 * contexts. The AI SDK's `APICallError` carries the whole request (prompts, so
 * customer source code) and the provider's response body; we never persist
 * source code (CLAUDE.md, convention 6), and a third-party error tracker is
 * no exception.
 */
const DROPPED_KEYS = new Set([
  'requestBodyValues',
  'responseBody',
  'responseHeaders',
  'prompt',
  'messages',
]);

const DROPPED_HEADERS = new Set(['authorization', 'cookie', 'x-api-key', 'x-hub-signature-256']);

/** How deep `stripKeys` walks; deeper values are dropped rather than walked. */
const MAX_DEPTH = 6;

/**
 * The most of any error, message or breadcrumb text that is sent. Below the
 * SDK's own `maxValueLength` (250), which already cuts exception values before
 * `beforeSend` runs, so this cap is the one that applies.
 */
export const MAX_TEXT_CHARS = 200;

/**
 * Where an AI SDK error message starts quoting the model's output or a value:
 * `AI_JSONParseError` is "JSON parsing failed: Text: <whole output>",
 * `AI_TypeValidationError` is "Type validation failed: Value: <JSON>", and the
 * wrappers (`AI_RetryError`, `AI_InvalidToolArgumentsError`) repeat them. That
 * output quotes customer code, so everything from the marker on is dropped,
 * whatever the error type (a wrapper may carry it in its own message).
 */
const PAYLOAD_MARKER = /\b(?:Text|Value):[\s\S]*$/;

/** `text` without any quoted model payload, capped at {@link MAX_TEXT_CHARS}. */
export function trimText(text: string, redact?: (text: string) => string): string {
  let out = text.replace(PAYLOAD_MARKER, '[payload dropped]');
  if (redact) out = redact(out);
  return out.length > MAX_TEXT_CHARS ? `${out.slice(0, MAX_TEXT_CHARS)}… [truncated]` : out;
}

function stripKeys(value: unknown, depth = 0): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (depth >= MAX_DEPTH) return '[dropped]';
  if (Array.isArray(value)) return value.map((v) => stripKeys(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value)) {
    out[key] = DROPPED_KEYS.has(key) ? '[dropped]' : stripKeys(v, depth + 1);
  }
  return out;
}

/**
 * The `beforeSend` hook: drops request bodies, credential headers and any
 * prompt/response payload, and trims every exception text (the error and each
 * linked `cause`) and the message — see {@link trimText}. Exported for tests.
 */
export function scrubEvent(event: ErrorEvent, redact?: (text: string) => string): ErrorEvent {
  if (event.request) {
    event.request.data = undefined;
    event.request.cookies = undefined;
    if (event.request.headers) {
      for (const name of Object.keys(event.request.headers)) {
        if (DROPPED_HEADERS.has(name.toLowerCase())) delete event.request.headers[name];
      }
    }
  }
  if (event.extra) event.extra = stripKeys(event.extra) as ErrorEvent['extra'];
  if (event.contexts) event.contexts = stripKeys(event.contexts) as ErrorEvent['contexts'];
  if (event.message) event.message = trimText(event.message, redact);
  for (const ex of event.exception?.values ?? []) {
    if (ex.value) ex.value = trimText(ex.value, redact);
  }
  return event;
}

/**
 * The `beforeBreadcrumb` hook. A console breadcrumb is a log line; keep its
 * trimmed, redacted message and drop the raw `arguments` it also carries.
 */
export function scrubBreadcrumb(
  breadcrumb: Breadcrumb,
  redact?: (text: string) => string,
): Breadcrumb {
  if (breadcrumb.message) breadcrumb.message = trimText(breadcrumb.message, redact);
  if (breadcrumb.category === 'console' && breadcrumb.data) {
    const { arguments: _dropped, ...rest } = breadcrumb.data;
    breadcrumb.data = rest;
  }
  return breadcrumb;
}

export interface CaptureContext {
  tags?: Record<string, string>;
  extra?: Record<string, unknown>;
}

/** Report an error. A no-op when Sentry was not initialized (no DSN). */
export function captureError(err: unknown, context: CaptureContext = {}): void {
  if (!initialized) return;
  Sentry.captureException(err, { tags: context.tags, extra: context.extra });
}

/**
 * Report that a platform model call moved to the backup OpenRouter key: ours is
 * out of credits, rejected or rate limited, so someone should top up or replace
 * it. One Sentry issue per reason (fixed fingerprint), tagged `llm_failure` for
 * an alert rule. A warning — the call itself was served.
 */
export function reportLlmKeyFailover(event: {
  reason: string;
  status: number;
  model: string;
}): void {
  captureProcessWarning(`Platform LLM key failed over to the backup key (${event.reason})`, {
    tags: { llm_failure: event.reason, llm_status: String(event.status) },
    extra: { model: event.model },
    fingerprint: ['llm-key-failover', event.reason],
  });
}

/**
 * Report that the backup OpenRouter key wouldn't work in an emergency (checked
 * at worker start): invalid, out of credit, or unable to route a model.
 */
export function reportLlmBackupKeyProblem(found: { problem: string; detail: string }): void {
  captureProcessWarning(`Backup LLM key is not usable (${found.problem})`, {
    tags: { llm_failure: `backup_${found.problem}` },
    extra: { detail: found.detail },
    fingerprint: ['llm-backup-key', found.problem],
  });
}

/**
 * A warning about the process, not the job that happened to notice it: sent
 * from a cleared isolation scope, so it carries no job/org tags or breadcrumbs
 * (a platform key problem isn't one workspace's).
 */
function captureProcessWarning(
  message: string,
  context: Required<Pick<CaptureContext, 'tags' | 'extra'>> & { fingerprint: string[] },
): void {
  if (!initialized) return;
  Sentry.withIsolationScope((scope) => {
    scope.clear();
    Sentry.captureMessage(message, {
      level: 'warning',
      tags: context.tags,
      extra: context.extra,
      fingerprint: context.fingerprint,
    });
  });
}

/** What {@link captureErrorOnce} already sent, per isolation scope (one job). */
const reportedOnce = new WeakMap<Scope, Set<string>>();

/**
 * Report an error at most once per `key` within the current isolation scope —
 * one job under {@link withErrorScope}. For failures that are caught and
 * repeated per item (a mining batch, say), so a dead key reports once per job
 * rather than once per document.
 */
export function captureErrorOnce(key: string, err: unknown, context: CaptureContext = {}): void {
  if (!initialized) return;
  const scope = Sentry.getIsolationScope();
  let keys = reportedOnce.get(scope);
  if (!keys) {
    keys = new Set();
    reportedOnce.set(scope, keys);
  }
  if (keys.has(key)) return;
  keys.add(key);
  captureError(err, context);
}

/**
 * Run `fn` in its own Sentry isolation scope tagged with `tags`, starting with
 * no breadcrumbs. Concurrent jobs then never share log lines: an event carries
 * only the breadcrumbs its own job left. Just runs `fn` without a DSN.
 */
export function withErrorScope<T>(tags: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  if (!initialized) return fn();
  return Sentry.withIsolationScope((scope) => {
    scope.clearBreadcrumbs();
    scope.setTags(tags);
    return fn();
  });
}

/** Send buffered events before the process exits. Resolves at once without a DSN. */
export async function closeSentry(timeoutMs = 2_000): Promise<void> {
  if (!initialized) return;
  await Sentry.close(timeoutMs).catch(() => undefined);
}

export { Sentry };
