/**
 * Minimal structured logger for the worker. Emits one JSON line per event so job
 * logs carry queryable fields — `orgId` / `repoId` / `pr` / `traceId` — and can be
 * joined against traces, instead of the free-text `console.*` that's awkward to
 * grep or correlate. Deliberately tiny (no pino dependency): the worker has a
 * handful of call sites, and the goal is structured fields, not a logging stack.
 *
 * In development it prints a human-readable line — a colorized level, a short
 * timestamp, the message, then any structured fields — so a local run is legible
 * instead of a wall of JSON. In production (and test) it stays as newline-
 * delimited JSON for log aggregation. Toggle with NODE_ENV, or force either way
 * with LOG_PRETTY=1 / LOG_PRETTY=0.
 *
 * Every composed line passes through `redactSecrets` before it's written, so no
 * caller can leak GitHub credential material through a log field — the decision
 * that worker logs never emit plaintext secrets holds at the choke point, not
 * only at each call site.
 */
import { redactSecrets } from './redact.js';

type Fields = Record<string, unknown>;
type Level = 'info' | 'warn' | 'error';

const PRETTY =
  process.env.LOG_PRETTY === '1' ||
  (process.env.LOG_PRETTY !== '0' && process.env.NODE_ENV === 'development');

// Only emit ANSI when stdout is a real terminal — piping pretty logs to a file
// or a collector must not leave escape codes littered through the text.
const COLOR = PRETTY && process.stdout.isTTY;
const paint = (code: string, s: string): string => (COLOR ? `${code}${s}\x1b[0m` : s);
const COLORS: Record<Level, string> = {
  info: '\x1b[32m', // green
  warn: '\x1b[33m', // yellow
  error: '\x1b[31m', // red
};

/** `HH:MM:ss.mmm` in local time — enough to correlate events without the date. */
function timestamp(): string {
  const d = new Date();
  const pad = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

function formatFields(fields: Fields): string {
  const keys = Object.keys(fields);
  if (keys.length === 0) return '';
  return keys
    .map((k) => {
      const v = fields[k];
      const s = typeof v === 'string' ? v : JSON.stringify(v);
      return ` ${paint('\x1b[90m', k)}=${s}`;
    })
    .join('');
}

function emit(level: Level, msg: string, fields: Fields): void {
  const write = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;

  const line = PRETTY
    ? `${paint('\x1b[90m', timestamp())} ${paint(COLORS[level], level.toUpperCase().padEnd(5))} ${msg}${formatFields(fields)}`
    : JSON.stringify({ level, msg, ...fields });

  // Defence in depth: strip any GitHub credential material (tokens, tokenized
  // clone URLs, Authorization headers) from the fully-composed line — covering
  // msg, every field, and nested objects — before it reaches stdout/stderr. No
  // caller can leak a secret through a log field even if it forgets to redact.
  write(redactSecrets(line));
}

export const log = {
  info: (msg: string, fields: Fields = {}) => emit('info', msg, fields),
  warn: (msg: string, fields: Fields = {}) => emit('warn', msg, fields),
  error: (msg: string, fields: Fields = {}) => emit('error', msg, fields),
};
