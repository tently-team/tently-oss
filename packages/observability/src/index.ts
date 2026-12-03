/**
 * @repo/observability
 *
 * Shared OpenTelemetry + Sentry bootstrap. Both initializers no-op cleanly when
 * their keys are absent (SENTRY_DSN, OTEL_EXPORTER_OTLP_ENDPOINT), so local dev
 * and CI stay quiet without any backend.
 */
export const PACKAGE_NAME = '@repo/observability';

export {
  captureError,
  captureErrorOnce,
  closeSentry,
  initSentry,
  MAX_TEXT_CHARS,
  reportLlmBackupKeyProblem,
  reportLlmKeyFailover,
  scrubBreadcrumb,
  scrubEvent,
  Sentry,
  trimText,
  withErrorScope,
  type CaptureContext,
  type SentryInitOptions,
} from './sentry.js';
export { initOtel, shutdownOtel, type OtelInitOptions } from './otel.js';

export interface ObservabilityOptions {
  service: string;
  version?: string;
  /** Masks secrets in error text sent to Sentry (see `SentryInitOptions.redact`). */
  redact?: (text: string) => string;
}

/** Convenience: init both Sentry and OTel for a service. Returns what was enabled. */
export function initObservability(options: ObservabilityOptions): {
  sentry: boolean;
  otel: boolean;
} {
  // Imported lazily-safe: functions are cheap and idempotent.
  const sentry = initSentryFor(options);
  const otel = initOtelFor(options);
  return { sentry, otel };
}

// Local wrappers to avoid re-importing symbols in the exported convenience fn.
import { initOtel as initOtelFn } from './otel.js';
import { initSentry as initSentryFn } from './sentry.js';

function initSentryFor(options: ObservabilityOptions): boolean {
  return initSentryFn({ service: options.service, redact: options.redact });
}
function initOtelFor(options: ObservabilityOptions): boolean {
  return initOtelFn({ service: options.service, version: options.version });
}
