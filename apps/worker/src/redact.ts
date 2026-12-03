/**
 * Secret redaction for text that crosses a trust boundary — Check Run output,
 * index-state error messages surfaced to the dashboard, logs. The clone path
 * keeps the install token out of git argv and `.git/config` (see `checkout.ts`),
 * so a token should never reach an error string; this is defence in depth for
 * the day one does. Cheap, allocation-light, and safe to wrap any error text in.
 */

const PATTERNS: Array<[RegExp, string]> = [
  // Tokenized clone URL, e.g. https://x-access-token:ghs_abc@github.com/…
  [/x-access-token:[^@\s]+@/gi, 'x-access-token:***@'],
  // A bare Authorization header value.
  [/Authorization:\s*(?:Basic|Bearer|token)\s+[A-Za-z0-9+/=._-]+/gi, 'Authorization: ***'],
  // GitHub token families (installation, PAT classic/fine-grained, OAuth, refresh).
  [/\bghs_[A-Za-z0-9]{10,}/g, 'ghs_***'],
  [/\bgithub_pat_[A-Za-z0-9_]{10,}/g, 'github_pat_***'],
  [/\bgh[pousr]_[A-Za-z0-9]{10,}/g, 'gh_***'],
  // OpenRouter / OpenAI-style API keys (platform or a workspace's own).
  [/\bsk-(?:or-v1-)?[A-Za-z0-9_-]{20,}/g, 'sk-***'],
];

/** Replace any GitHub credential material in `input` with a redacted marker. */
export function redactSecrets(input: string): string {
  let out = input;
  for (const [pattern, replacement] of PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

/**
 * Where an AI SDK error message starts quoting the model's output or a value:
 * `AI_JSONParseError` is "JSON parsing failed: Text: <whole output>",
 * `AI_TypeValidationError` is "Type validation failed: Value: <JSON>". That
 * output quotes customer code, which we never persist (CLAUDE.md §6) — not in
 * `review_runs.error`, not in logs.
 */
const MODEL_PAYLOAD = /\b(?:Text|Value):[\s\S]*$/;

/** `message` without any model output an AI SDK error quotes. */
export function withoutModelPayload(message: string): string {
  return message.replace(MODEL_PAYLOAD, '[model output dropped]');
}

/** The most a recorded failure keeps (the `review_runs.error` CHECK allows 8000). */
const MAX_FAILURE_CHARS = 4000;

/**
 * A redacted, bounded description of a failure for the admin console: the error
 * class and message, then the first frames of the stack (and the cause's
 * message, when there is one).
 */
export function describeFailure(err: unknown): string {
  if (!(err instanceof Error)) return redactSecrets(String(err)).slice(0, MAX_FAILURE_CHARS);
  const head = `${err.name}: ${withoutModelPayload(err.message)}`;
  const frames = (err.stack ?? '')
    .split('\n')
    .filter((line) => line.trimStart().startsWith('at '))
    .slice(0, 12);
  const cause =
    err.cause instanceof Error
      ? [`Caused by ${err.cause.name}: ${withoutModelPayload(err.cause.message)}`]
      : [];
  return redactSecrets([head, ...frames, ...cause].join('\n')).slice(0, MAX_FAILURE_CHARS);
}

/** Convenience: turn an unknown thrown value into a redacted message string. */
export function redactError(err: unknown): string {
  return redactSecrets(withoutModelPayload(err instanceof Error ? err.message : String(err)));
}
